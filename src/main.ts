import './style.css';
import {
  ACTION_HELP,
  DEFAULT_SETTINGS,
  DIE_ACTIONS,
  DOUBLE_COMBOS,
  TRIPLE_COMBOS,
  CONVERT_MAX,
  PIPE_HALF_WIDTH,
  OVERHEAT_AT,
  OVERHEAT_TURNS,
  BREAK_MIN,
  BREAK_MAX,
  dieLabel,
  normalizeSettings,
  CHOOSABLE_COMBOS,
  chooseCombo,
  applyAction,
  canPass,
  dieAction,
  balance,
  dieIsPlayable,
  newGame,
  playableActions,
  playerName,
  resolveStacks,
  roll,
  skipDie,
  other,
  type Action,
  type ActionKind,
  type DieFace,
  type GameState,
  type PlayableAction,
  type Player,
  type Settings,
} from './rules';
import { renderBoard } from './view3d';
import { GuestSession, HostSession, newRoomCode, type Intent, type NetStatus } from './net';
import { BOT_LEVELS, BOT_NAMES, botIntent, type BotLevel } from './bot';

// ---------- State ----------

interface Online {
  mode: 'local' | 'host' | 'guest';
  code: string | null;
  status: NetStatus | null;
  detail: string | null;
}

let state: GameState = newGame(loadSettings());
/** The stack the player has picked up, if any. Everything else is derived from the dice. */
let selected: number | null = null;
/** When a picked-up stack can both move and split onto the same tiles, which one a tap does. */
let splitMode = false;
let online: Online = { mode: 'local', code: null, status: null, detail: null };
let host: HostSession | null = null;
let guest: GuestSession | null = null;
/** Camera yaw in radians: 0 views from Blue's edge, π from Red's. Online players view from their own edge. */
let viewYaw = 0;
let targetYaw = 0;
let yawAnim: number | null = null;
const flipped = () => Math.cos(targetYaw) < 0;

/** The single-player opponent, or null for two players on this device. A per-device preference. */
let opponent: BotLevel | null = loadOpponent();

/** Start menu (no board) → setup (opponent, style, rules) → the game. Online links go straight to the game. */
type Screen = 'title' | 'setup' | 'game';
let screen: Screen = 'title';
/** The opponent chosen on the setup screen; applied when the game starts. */
let setupOpponent: BotLevel | null = opponent;
/** Rule edits on the setup screen, kept while it redraws (picking an opponent or style). */
let setupDraft: Settings | null = null;
let rulesOpen = false;

function loadOpponent(): BotLevel | null {
  try {
    const saved = localStorage.getItem('hex-balance-opponent');
    return BOT_LEVELS.includes(saved as BotLevel) ? (saved as BotLevel) : null;
  } catch {
    return null;
  }
}

function saveOpponent(next: BotLevel | null) {
  opponent = next;
  try {
    localStorage.setItem('hex-balance-opponent', next ?? 'local');
  } catch {
    // preference lasts for this visit only
  }
}

/** Single player: the bot plays Blue and you play Red. Off online, where a person is the opponent. */
const botColor = (): Player | null => (online.mode === 'local' && opponent ? 'blue' : null);
const myColor = (): Player | null =>
  online.mode === 'host' ? 'red' : online.mode === 'guest' ? 'blue' : botColor() ? other(botColor()!) : null;
const canAct = () => state.phase !== 'over' && (myColor() === null || state.turn === myColor());
const gameInProgress = () => state.phase !== 'over' && state.log.length > 1;

function loadSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem('hex-balance-settings') ?? 'null');
    if (saved) return normalizeSettings(saved);
  } catch {
    // fall through to defaults
  }
  return DEFAULT_SETTINGS;
}

function saveSettings(settings: Settings) {
  try {
    localStorage.setItem('hex-balance-settings', JSON.stringify(settings));
  } catch {
    // storage unavailable; settings still apply for this session
  }
}

const hostKey = (code: string) => `hex-balance-host-${code}`;

function saveHostState() {
  if (online.mode !== 'host' || !online.code) return;
  try {
    localStorage.setItem(hostKey(online.code), JSON.stringify(state));
  } catch {
    // a reload will start a fresh game instead of resuming
  }
}

function loadHostState(code: string): GameState | null {
  try {
    return JSON.parse(localStorage.getItem(hostKey(code)) ?? 'null');
  } catch {
    return null;
  }
}

// ---------- What the player can do right now ----------

const playable = (): PlayableAction[] => (canAct() ? playableActions(state) : []);
const fromOf = (a: Action) => ('from' in a ? a.from : null);
/** Spawn and reinforce act on a cell directly; move, merge and strike start from a stack. */
const inPlace = (a: Action) => a.kind === 'spawn' || a.kind === 'reinforce';

/** Highlights for the board: stacks you can pick up, and destinations with their action kind. */
function boardHints(): { sources: Set<number>; targets: Map<number, ActionKind> } {
  const acts = playable();
  const sources = new Set<number>();
  const targets = new Map<number, ActionKind>();
  if (selected !== null) {
    for (const { action } of selectedOptions()) targets.set(action.to, action.kind);
    return { sources, targets };
  }
  for (const { action } of acts) {
    const from = fromOf(action);
    if (from !== null) sources.add(from);
    else if (state.stacks[action.to]) sources.add(action.to);
    else targets.set(action.to, action.kind); // spawning on an empty slot is a single tap
  }
  return { sources, targets };
}

/** Whether the picked-up stack has both moves and splits available (they share tiles). */
function canMoveAndSplit(): boolean {
  if (selected === null) return false;
  const kinds = new Set(playable().filter((p) => fromOf(p.action) === selected).map((p) => p.action.kind));
  return kinds.has('move') && kinds.has('split');
}

/** Actions from the picked-up stack; where a move and a split share a tile, only the chosen one. */
function selectedOptions(): PlayableAction[] {
  const acts = playable().filter((p) => fromOf(p.action) === selected);
  if (!canMoveAndSplit()) return acts;
  const hidden = splitMode ? 'move' : 'split';
  const shown = splitMode ? 'split' : 'move';
  return acts.filter((p) => p.action.kind !== hidden || !acts.some((q) => q.action.kind === shown && q.action.to === p.action.to));
}

/** In-place actions offered on the selected stack (shown as buttons above it). */
function selectedInPlace(): PlayableAction[] {
  if (selected === null) return [];
  return playable().filter((p) => inPlace(p.action) && p.action.to === selected);
}

// ---------- Intents (shared by local play, the host and the guest) ----------

function resolveIntent(current: GameState, intent: Intent): GameState {
  switch (intent.type) {
    case 'roll':
      return roll(current);
    case 'act':
      return applyAction(current, intent.die, intent.action);
    case 'pass':
      return skipDie(current, intent.die);
    case 'new':
      return newGame(current.settings);
    case 'choose':
      return chooseCombo(current, intent.face);
  }
}

const LOCAL_KEY = 'hex-balance-game';

/** A hot-seat or bot game is kept on this device so a reload or a closed tab doesn't lose it. */
function saveLocalGame() {
  if (online.mode !== 'local') return;
  try {
    if (gameInProgress()) localStorage.setItem(LOCAL_KEY, JSON.stringify({ state: { ...state, log: state.log.slice(-40) }, opponent }));
    else localStorage.removeItem(LOCAL_KEY);
  } catch {
    // storage unavailable: the game simply won't survive a reload
  }
}

function loadLocalGame(): GameState | null {
  try {
    const saved = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? 'null');
    if (!saved?.state?.stacks || (saved.opponent ?? null) !== opponent) return null;
    const loaded: GameState = { ...saved.state, settings: normalizeSettings(saved.state.settings) };
    return loaded.phase === 'over' ? null : loaded;
  } catch {
    return null;
  }
}

function setState(next: GameState) {
  transition(state, next);
  state = next;
  selected = null;
  saveLocalGame();
  saveHostState();
  host?.send(state);
  render();
}

function dispatch(intent: Intent) {
  if (online.mode === 'guest') {
    guest?.send(intent);
    selected = null;
    render();
    return;
  }
  try {
    setState(resolveIntent(state, intent));
  } catch (err) {
    console.warn('Rejected intent', intent, err);
  }
}

/** Pass every unused die (one message per die so the host can validate each). */
function passRemaining() {
  const unused = state.dice.flatMap((d, i) => (d.used ? [] : [i]));
  if (online.mode === 'guest') {
    for (const i of unused) guest?.send({ type: 'pass', die: i });
    return;
  }
  try {
    setState(unused.reduce((s, i) => (s.phase === 'act' ? skipDie(s, i) : s), state));
  } catch (err) {
    console.warn('Could not pass', err);
  }
}

/** The host applies the guest's intents only on Blue's turn (or to restart a finished game). */
function onGuestIntent(intent: Intent) {
  // Only the host restarts or changes settings; the guest may only play Blue's turns.
  const allowed = intent.type !== 'new' && state.turn === 'blue';
  if (!allowed) return host?.send(state);
  try {
    setState(resolveIntent(state, intent));
  } catch {
    host?.send(state);
  }
}

// ---------- Auto-pass when no die can be used ----------

const AUTO_PASS_MS = 1700;
let autoPassTimer: ReturnType<typeof setTimeout> | null = null;
let autoPassKey = '';

function remainingDiceDead(): boolean {
  if (state.phase !== 'act') return false;
  const unused = state.dice.flatMap((d, i) => (d.used ? [] : [i]));
  return unused.length > 0 && unused.every((i) => !dieIsPlayable(state, i));
}

function scheduleAutoPass() {
  const key = `${state.turnNumber}|${state.turn}|${JSON.stringify(state.dice)}|${state.log.length}`;
  if (!canAct() || !remainingDiceDead()) {
    if (autoPassTimer) clearTimeout(autoPassTimer);
    autoPassTimer = null;
    autoPassKey = '';
    return;
  }
  if (key === autoPassKey) return;
  if (autoPassTimer) clearTimeout(autoPassTimer);
  autoPassKey = key;
  autoPassTimer = setTimeout(() => {
    autoPassTimer = null;
    if (screen === 'game' && remainingDiceDead() && canAct()) passRemaining();
    else autoPassKey = ''; // the menu is open: start the pass again on return
  }, AUTO_PASS_MS);
}

// ---------- Bot turns ----------

const BOT_ROLL_MS = 700;
const BOT_ACT_MS = 950;
let botWorker: Worker | null = null;
let botJob = 0;
let botKey = '';
let botTimer: ReturnType<typeof setTimeout> | null = null;

/** The bot thinks in a worker; if workers are unavailable it thinks on the main thread. */
function askBot(snapshot: GameState, level: BotLevel): Promise<Intent | null> {
  if (snapshot.phase === 'roll') return Promise.resolve({ type: 'roll' });
  try {
    botWorker ??= new Worker(new URL('./botWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    botWorker = null;
  }
  if (!botWorker) return Promise.resolve(botIntent(snapshot, level));
  const id = ++botJob;
  const worker = botWorker;
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent<{ id: number; intent: Intent | null }>) => {
      if (event.data.id !== id) return;
      worker.removeEventListener('message', onMessage);
      resolve(event.data.intent);
    };
    worker.addEventListener('message', onMessage);
    worker.postMessage({ id, state: snapshot, level });
  });
}

/** Apply the bot's choice; if it is somehow not legal, fall back to anything legal so the game never stalls. */
function playBot(intent: Intent | null) {
  const fallback = (): Intent => {
    const p = playableActions(state)[0];
    if (p) return { type: 'act', die: p.die, action: p.action };
    return { type: 'pass', die: Math.max(0, state.dice.findIndex((d) => !d.used)) };
  };
  for (const attempt of [intent, fallback()]) {
    if (!attempt) continue;
    try {
      return setState(resolveIntent(state, attempt));
    } catch (err) {
      console.warn('Bot move rejected', attempt, err);
    }
  }
}

/** On the bot's turn, think (with a short minimum pause so its moves can be followed), then play one step. */
function scheduleBot() {
  const level = opponent;
  const mine = botColor();
  const key = `${state.log.length}|${state.lastAction?.seq ?? 0}|${state.turn}|${state.phase}`;
  if (!level || !mine || state.turn !== mine || state.phase === 'over' || screen !== 'game') {
    if (botTimer) clearTimeout(botTimer);
    botTimer = null;
    botKey = '';
    return;
  }
  if (key === botKey) return;
  botKey = key;
  if (botTimer) clearTimeout(botTimer);
  const snapshot = state;
  const started = performance.now();
  const wait = state.phase === 'roll' ? BOT_ROLL_MS : BOT_ACT_MS;
  askBot(snapshot, level).then((intent) => {
    if (state !== snapshot) return; // a new game started meanwhile
    botTimer = setTimeout(() => {
      botTimer = null;
      if (state === snapshot && screen === 'game') playBot(intent);
    }, Math.max(0, wait - (performance.now() - started)));
  });
}

// ---------- Online sessions ----------

function setStatus(status: NetStatus, detail?: string) {
  online = { ...online, status, detail: detail ?? null };
  render();
}

function startHost(code = newRoomCode(), resume = false) {
  leaveOnline(false);
  if (resume) {
    const saved = loadHostState(code);
    if (saved) state = { ...saved, settings: normalizeSettings(saved.settings) };
  } else {
    state = newGame(state.settings);
  }
  online = { mode: 'host', code, status: 'starting', detail: null };
  setYaw(Math.PI);
  history.replaceState(null, '', `?host=${code}`);
  saveHostState();
  host = new HostSession(code, { onStatus: setStatus, onIntent: onGuestIntent, getState: () => state });
  render();
}

function startGuest(code: string) {
  leaveOnline(false);
  online = { mode: 'guest', code, status: 'starting', detail: null };
  setYaw(0);
  history.replaceState(null, '', `?join=${code}`);
  guest = new GuestSession(code, {
    onStatus: setStatus,
    onState: (next) => {
      const incoming = { ...next, settings: normalizeSettings(next.settings) };
      transition(state, incoming);
      state = incoming;
      selected = null;
      render();
    },
  });
  render();
}

function leaveOnline(rerender = true) {
  host?.destroy();
  guest?.destroy();
  host = null;
  guest = null;
  if (online.mode !== 'local') {
    online = { mode: 'local', code: null, status: null, detail: null };
    setYaw(opponent ? Math.PI : 0);
    history.replaceState(null, '', location.pathname);
    if (rerender) {
      state = newGame(state.settings);
      screen = 'title';
      render();
    }
  }
}

const canShare = () => typeof navigator.share === 'function' && matchMedia('(hover: none)').matches;
const inviteLink = () => `${location.origin}${location.pathname}?join=${online.code}`;

// ---------- Board input ----------

function onCellTap(id: number) {
  if (!canAct() || state.phase !== 'act') return;
  const acts = playable();

  // With a stack picked up, a highlighted destination performs that action.
  if (selected !== null) {
    const hit = selectedOptions().find((p) => p.action.to === id);
    if (hit) return dispatch({ type: 'act', die: hit.die, action: hit.action });
    if (id === selected) {
      selected = null;
      return render();
    }
  }

  // Spawning on an empty slot is a single tap.
  if (!state.stacks[id]) {
    const spawn = acts.find((p) => p.action.kind === 'spawn' && p.action.to === id);
    if (spawn && selected === null) return dispatch({ type: 'act', die: spawn.die, action: spawn.action });
    selected = null;
    return render();
  }

  // Tapping one of your stacks: act immediately when there is exactly one thing to do with it,
  // otherwise pick it up and show its options.
  const fromHere = acts.filter((p) => fromOf(p.action) === id);
  const onHere = acts.filter((p) => inPlace(p.action) && p.action.to === id);
  if (!fromHere.length && onHere.length === 1) return dispatch({ type: 'act', die: onHere[0].die, action: onHere[0].action });
  selected = fromHere.length || onHere.length ? id : null;
  splitMode = false;
  render();
}

function previewRatio(action: Action | null): number | null {
  if (!action) return null;
  return balance({ settings: state.settings, stacks: resolveStacks(state.stacks, state.turn, action) }).ratio;
}

/** The action a tap on this cell would perform right now, for the balance preview. */
function actionForCell(id: number): Action | null {
  const acts = playable();
  if (selected !== null) return selectedOptions().find((p) => p.action.to === id)?.action ?? null;
  if (!state.stacks[id]) return acts.find((p) => p.action.kind === 'spawn' && p.action.to === id)?.action ?? null;
  const fromHere = acts.filter((p) => fromOf(p.action) === id);
  const onHere = acts.filter((p) => inPlace(p.action) && p.action.to === id);
  return !fromHere.length && onHere.length === 1 ? onHere[0].action : null;
}

// ---------- Board animation ----------

const app = document.querySelector<HTMLDivElement>('#app')!;
let shownLean = 0;
let leanAnim: number | null = null;
let shakeLean = 0;
let shakeRaf: number | null = null;
let lastShakeFrame = 0;

/** Radians. A small lean while standing (visual only), a big one once it tips. */
function targetLean(): number {
  if (state.phase === 'over') return state.loser === 'blue' ? 0.5 : -0.5;
  return Math.max(-1, Math.min(1, balance(state).ratio)) * 0.1;
}

function drawBoard() {
  try {
    drawBoardUnsafe();
  } catch (err) {
    // Never leave the player with a blank, unclickable board: log it and redraw plainly.
    console.error('Board render failed; redrawing plainly', err);
    selected = null;
    drawBoardUnsafe();
  }
}

function drawBoardUnsafe() {
  const host = app.querySelector<HTMLElement>('.board-host');
  if (!host) return;
  const hints = boardHints();
  const view = renderBoard({
    stacks: state.stacks,
    pipeHalfWidth: PIPE_HALF_WIDTH,
    holes: new Set(state.holes ?? []),
    heat: state.settings.overheat ? new Map(Object.entries(state.heat ?? {}).map(([k, v]) => [Number(k), v])) : new Map(),
    lean: shownLean + shakeLean,
    yaw: viewYaw,
    sources: hints.sources,
    targets: hints.targets,
    from: selected,
  });
  host.innerHTML = view.under + view.board;
}

/**
 * Between 80% and 100% of the way to tipping, the plate trembles about the pipe toward
 * the sinking side. It is redrawn in 3D (about 30 frames a second) so only the plate and
 * its stacks move; the pipe and stands stay still.
 */
function updateShake() {
  const ratio = balance(state).ratio;
  const active = state.phase !== 'over' && Math.abs(ratio) >= 0.8;
  if (!active) {
    if (shakeRaf !== null) cancelAnimationFrame(shakeRaf);
    shakeRaf = null;
    if (shakeLean !== 0) {
      shakeLean = 0;
      drawBoard();
    }
    return;
  }
  if (shakeRaf !== null) return;
  const frame = (now: number) => {
    shakeRaf = requestAnimationFrame(frame);
    if (now - lastShakeFrame < 33 || leanAnim !== null || yawAnim !== null) return;
    lastShakeFrame = now;
    const r = balance(state).ratio;
    const severity = Math.min(1, Math.max(0, (Math.abs(r) - 0.8) / 0.2));
    const amp = 0.02 + 0.02 * severity;
    const t = now / 1000;
    // A slow rock toward the drop with a fine tremor on top; never leans back past level.
    const wave = 0.55 + 0.37 * Math.sin(t * 2 * Math.PI * 1.1) + 0.08 * Math.sin(t * 2 * Math.PI * 5.5);
    shakeLean = Math.sign(r) * amp * wave;
    drawBoard();
  };
  shakeRaf = requestAnimationFrame(frame);
}

function setYaw(yaw: number) {
  if (yawAnim !== null) cancelAnimationFrame(yawAnim);
  yawAnim = null;
  viewYaw = targetYaw = yaw;
}

/** Spin the table half a turn so the other player's edge is nearest. */
function rotateView() {
  if (yawAnim !== null) cancelAnimationFrame(yawAnim);
  const start = viewYaw;
  targetYaw = Math.round(targetYaw / Math.PI + 1) * Math.PI;
  const end = targetYaw;
  const t0 = performance.now();
  const frame = (now: number) => {
    const t = Math.min(1, (now - t0) / 650);
    const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    viewYaw = start + (end - start) * eased;
    if (t < 1) {
      yawAnim = requestAnimationFrame(frame);
      drawBoard();
    } else {
      yawAnim = null;
      viewYaw = targetYaw = end % (2 * Math.PI);
      render();
    }
  };
  yawAnim = requestAnimationFrame(frame);
}

function animateLean() {
  if (leanAnim !== null) cancelAnimationFrame(leanAnim);
  const start = shownLean;
  const end = targetLean();
  if (Math.abs(end - start) < 1e-4) {
    shownLean = end;
    leanAnim = null;
    drawBoard();
    return;
  }
  const tipping = state.phase === 'over';
  const duration = tipping ? 900 : 450;
  const t0 = performance.now();
  const frame = (now: number) => {
    const t = Math.min(1, (now - t0) / duration);
    const eased = tipping ? t * t * t : 1 - Math.pow(1 - t, 3);
    shownLean = start + (end - start) * eased;
    leanAnim = t < 1 ? requestAnimationFrame(frame) : null;
    drawBoard();
  };
  leanAnim = requestAnimationFrame(frame);
}

// ---------- Rendering ----------

const PIPS: Record<DieFace, [number, number][]> = {
  1: [[50, 50]],
  2: [[28, 28], [72, 72]],
  3: [[28, 28], [50, 50], [72, 72]],
  4: [[28, 28], [72, 28], [28, 72], [72, 72]],
  5: [[28, 28], [72, 28], [50, 50], [28, 72], [72, 72]],
  6: [[28, 26], [72, 26], [28, 50], [72, 50], [28, 74], [72, 74]],
};

const dieFace = (face: DieFace) =>
  `<svg viewBox="0 0 100 100" class="die-face"><rect x="4" y="4" width="92" height="92" rx="20" />${PIPS[face]
    .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="9" />`)
    .join('')}</svg>`;

/** The dice are a display: they show which actions are available this turn. */
const waitingText = () =>
  state.turn === botColor() ? `The ${BOT_NAMES[opponent!].toLowerCase()} bot is thinking…` : `Waiting for ${playerName(state.turn)} to roll…`;

function dicePanel(): string {
  if (state.phase === 'over') return '';
  const mine = canAct();
  if (state.phase === 'roll') {
    const ev = eventBanner();
    if (ev) return ev + (mine ? `<button class="roll-btn turn-${state.turn}" data-act="roll">${state.isBonusRoll ? 'Bonus roll!' : 'Roll dice'} <kbd>Space</kbd></button>` : `<div class="waiting turn-${state.turn}">${waitingText()}</div>`);
    return mine
      ? `<button class="roll-btn turn-${state.turn}" data-act="roll">${state.isBonusRoll ? 'Bonus roll!' : 'Roll dice'} <kbd>Space</kbd></button>`
      : `<div class="waiting turn-${state.turn}">${waitingText()}</div>`;
  }
  if (state.comboChoice) {
    const banner = state.combo ? `<div class="combo combo-good"><strong>${state.combo.name}!</strong> ${state.combo.text}</div>` : '';
    if (!mine) return `${banner}<div class="waiting turn-${state.turn}">${playerName(state.turn)} is choosing a combo…</div>`;
    return `${banner}<div class="combo-choice">${CHOOSABLE_COMBOS.map((f) => {
      const c = DOUBLE_COMBOS[f].combo;
      return `<button class="choice-btn tone-${c.tone}" data-choose="${f}">${dieFace(f)}<span><strong>${c.name}</strong><small>${c.text.replace(/,? then roll again\.?/, '.')}</small></span></button>`;
    }).join('')}</div>`;
  }
  const dice = state.dice
    .map((die, i) => {
      const meaning = dieAction(die);
      const dead = !die.used && !dieIsPlayable(state, i);
      const status = die.used ? 'used' : dead ? 'no legal move' : die.forced ? 'forced' : die.bonus ? 'bonus' : 'available';
      return `<div class="die ${die.used ? 'used' : ''} ${dead ? 'dead' : ''} ${die.forced ? 'forced' : ''} ${die.bonus ? 'bonus' : ''} kind-${meaning}">
        ${dieFace(die.face)}
        <span class="die-text"><span class="die-label">${dieLabel(meaning)}</span><span class="die-status">${status}</span></span>
      </div>`;
    })
    .join('');
  const unused = state.dice.flatMap((d, i) => (d.used ? [] : [i]));
  const endTurn =
    mine && !remainingDiceDead() && unused.every((i) => canPass(state, i))
      ? `<button class="ghost-btn end-turn" data-act="end-turn">End turn</button>`
      : '';
  const banner = state.combo
    ? `<div class="combo combo-${state.combo.tone}"><strong>${state.combo.name}!</strong> ${state.combo.text}</div>`
    : '';
  const modes = canMoveAndSplit() && mine
    ? `<div class="mode-row"><button class="mode-btn ${splitMode ? '' : 'active'}" data-mode="move">Move whole stack</button><button class="mode-btn k-split ${splitMode ? 'active' : ''}" data-mode="split">Split off ${Math.floor((state.stacks[selected!]?.count ?? 0) / 2)}</button></div>`
    : '';
  return `${banner}${eventBanner()}<div class="dice-row dice-${state.dice.length > 3 ? 'many' : state.dice.length}">${dice}</div>${modes}${inPlaceButtons()}${endTurn}`;
}

/** Overheats and breakthroughs from the last action, shown until the next one. */
function eventBanner(): string {
  return state.event ? `<div class="combo combo-bad event">${state.event}</div>` : '';
}

const KIND_WORD: Record<ActionKind, string> = {
  split: '<span class="k-split">½ split</span>',
  spawn: '<span class="k-spawn">+ spawn</span>',
  move: '<span class="k-move">● move</span>',
  merge: '<span class="k-merge">merge</span>',
  strike: '<span class="k-strike">✕ strike</span>',
  reinforce: '<span class="k-reinforce">+1 reinforce</span>',
  convert: '<span class="k-convert">⟳ convert</span>',
};

function hint(): string {
  if (state.phase === 'over') return `Game over: the board tipped toward ${playerName(state.loser!)}. ${online.mode === 'guest' ? 'Waiting for the host to start a new game.' : 'Start a new game to play again.'}`;
  if (!canAct() && state.turn === botColor()) return `The bot is playing ${playerName(state.turn)}. Watch its moves on the board and in the log.`;
  if (!canAct()) return `${playerName(state.turn)} is playing. You'll see their moves here.`;
  if (state.phase === 'roll') {
    const roll = `${myColor() ? 'Your' : `${playerName(state.turn)}'s`} turn. Roll ${state.settings.diceCount === 3 ? 'three' : 'two'} dice; each die is one action.`;
    if (state.turnNumber > 2) return roll;
    const rival = other(state.turn);
    return `<strong>Goal:</strong> tip the plate toward <strong class="c-${rival}">${playerName(rival)}</strong>. Weight far from the middle line counts most, so march your stacks onto ${playerName(rival)}'s half and build them up. ${roll}`;
  }
  if (state.comboChoice) return 'Mother lode: pick the double combo you want. You roll again after using it.';
  if (remainingDiceDead()) return 'No legal move for the remaining dice. Passing the turn…';
  if (selected !== null) {
    const kinds = [...new Set(playable().filter((p) => fromOf(p.action) === selected).map((p) => p.action.kind))];
    const tiles = kinds.length ? `Tap a marked tile: ${kinds.map((k) => KIND_WORD[k]).join(' · ')}.` : '';
    const buttons = selectedInPlace().length ? ' Or use the button above.' : '';
    return `Stack picked up. ${tiles}${buttons} Tap the stack again to put it down.`;
  }
  const kinds = [...new Set(playable().map((p) => p.action.kind))];
  return `Tap a highlighted stack or spawn slot. Available: ${kinds.map((k) => KIND_WORD[k]).join(' · ')}`;
}

/**
 * Actions that stay on the picked-up stack (reinforce, spawn onto it). They live in the
 * action panel rather than over the board so they never cover a destination tile.
 */
function inPlaceButtons(): string {
  const opts = selectedInPlace();
  if (!opts.length) return '';
  return `<div class="inplace-row">${opts
    .map(
      (p) =>
        `<button class="pop-btn k-${p.action.kind}" data-inplace="${p.action.kind}">${p.action.kind === 'reinforce' ? '+1 Reinforce this stack' : '+1 Spawn onto this stack'}</button>`,
    )
    .join('')}</div>`;
}

/** Meter position (percent from the top) for a balance ratio; the marker moves toward the winning player's end. */
function meterPos(ratio: number): number {
  const towardFar = (flipped() ? -1 : 1) * Math.max(-1, Math.min(1, ratio)); // ratio > 0 means Red is winning
  return 50 - towardFar * 50;
}

/** Who a colour is, in words: you, the bot, or the colour name. */
function sideName(p: Player): string {
  if (botColor() === p) return `${BOT_NAMES[opponent!]} bot`;
  if (myColor() === p) return 'You';
  return playerName(p);
}

/** One line above the board: the turn, which way the plate leans, and the raw torque. */
function statusLine(): string {
  const b = balance(state);
  const pct = Math.round(Math.abs(b.ratio) * 100);
  const sinking = Math.abs(b.ratio) < 0.02 ? null : b.ratio > 0 ? 'blue' : 'red';
  const lean = state.loser
    ? `Tipped toward <strong class="c-${state.loser}">${playerName(state.loser)}</strong>`
    : sinking
      ? `Leaning toward <strong class="c-${sinking}">${playerName(sinking)}</strong> · ${pct}%`
      : 'Level';
  const turn = state.phase === 'over' ? 'Game over' : `Turn ${state.turnNumber}`;
  return `<div class="status">
    <span class="status-turn">${turn}</span>
    <span class="status-lean">${lean}</span>
    <span class="status-meta" title="Torque now, out of the torque that tips the plate; pieces on the board">τ ${b.torque.toFixed(1)} / ${b.threshold.toFixed(1)} · ${b.totalPieces} pcs</span>
  </div>`;
}

/** A player's plate beside their edge of the board: who they are, pieces in play, and how close their side is to tipping. */
function playerChip(p: Player): string {
  const b = balance(state);
  const sinking = b.ratio > 0 ? 'blue' : b.ratio < 0 ? 'red' : null;
  const risk = sinking === p ? Math.min(100, Math.round(Math.abs(b.ratio) * 100)) : 0;
  const pieces = state.stacks.reduce((n, st) => n + (st?.owner === p ? st.count : 0), 0);
  const active = state.phase !== 'over' && state.turn === p;
  const name = sideName(p);
  return `<div class="pchip p-${p} ${active ? 'active' : ''} ${state.loser === p ? 'lost' : ''}">
    <span class="pchip-hex"></span>
    <span class="pchip-name">${name}${name === playerName(p) ? '' : ` <small>${playerName(p)}</small>`}</span>
    <span class="pchip-turn">${active ? (state.phase === 'roll' ? 'to roll' : 'playing') : ''}</span>
    <span class="pchip-stat" title="Pieces on the board"><b>${pieces}</b> pcs</span>
    <span class="pchip-risk ${risk >= 80 ? 'hot' : ''}" title="How close the plate is to tipping toward this side"><i style="width:${risk}%"></i><b>${risk}%</b></span>
  </div>`;
}

/** Vertical gauge beside the board, oriented like the board: each player's end sits on their side. */
function meter(far: Player, near: Player): string {
  const ratio = balance(state).ratio;
  const pos = meterPos(ratio);
  const pct = Math.round(Math.min(1, Math.abs(ratio)) * 100);
  return `<div class="meter" aria-label="Balance gauge">
    <span class="meter-cap c-${far}">${playerName(far)}<br />wins</span>
    <div class="meter-track" style="--far: var(--${far}); --near: var(--${near})">
      <div class="meter-danger top"></div><div class="meter-danger bottom"></div>
      <div class="meter-ticks"></div>
      <div class="meter-center"></div>
      <div class="meter-ghost" style="top:${pos}%"></div>
      <div class="meter-marker ${pct >= 80 ? 'hot' : ''}" style="top:${pos}%"><span>${pct}</span></div>
    </div>
    <span class="meter-cap c-${near}">${playerName(near)}<br />wins</span>
  </div>`;
}

const STATUS_TEXT: Record<NetStatus, string> = {
  starting: 'Opening the room…',
  waiting: 'Waiting for your friend to open the link.',
  connecting: 'Connecting…',
  connected: 'Connected',
  disconnected: 'Disconnected',
  full: 'This room already has two players.',
  error: 'Connection problem',
};

function onlinePanel(): string {
  if (online.mode === 'local') return '';
  const s = online.status ? STATUS_TEXT[online.status] : '';
  const good = online.status === 'connected';
  const peer = online.mode === 'host' ? (good ? 'Your friend is connected.' : s) : good ? 'Connected to the host.' : s;
  return `<div class="panel online">
    <h3>Online · room ${online.code}</h3>
    <p>You are <strong class="c-${myColor()}">${playerName(myColor()!)}</strong>.</p>
    <p class="net-status ${good ? 'ok' : 'pending'}"><span class="dot"></span>${peer}${online.detail ? ` <span class="muted">${online.detail}</span>` : ''}</p>
    ${
      online.mode === 'host'
        ? `<label class="invite">Send this link to your friend<span class="invite-row"><input readonly value="${inviteLink()}" /><button class="ghost-btn" data-act="copy">${canShare() ? 'Share' : 'Copy'}</button></span></label>`
        : ''
    }
    <button class="ghost-btn wide" data-act="leave">Leave online game</button>
  </div>`;
}

function settingsFields(): string {
  const off = '';
  const s = setupDraft ?? state.settings;
  const edgePieces = Math.ceil((PIPE_HALF_WIDTH * s.boardMass) / (3.5 - PIPE_HALF_WIDTH));
  const check = (name: string, on: boolean, label: string) =>
    `<label class="check"><input type="checkbox" name="${name}" ${on ? 'checked' : ''} ${off} /><span>${label}</span></label>`;
  return `<h4>Weight</h4>
    <label>Plate mass <span>(piece-weights)</span><input type="number" name="boardMass" min="0" step="5" value="${s.boardMass}" ${off} /></label>
    <label>Starting pieces per spawn slot<input type="number" name="startingPieces" min="0" max="5" step="1" value="${s.startingPieces}" ${off} /></label>
    <p class="muted">Pipe half-width is locked at ${PIPE_HALF_WIDTH}. With these values, about ${edgePieces} unopposed pieces on a far edge tip the board.</p>
    <h4>Rules</h4>
    ${check('forcedMoves', s.forcedMoves, '<strong>Forced moves</strong>: you must use every die that has a legal move, even a bad one')}
    <h4>Experiments</h4>
    ${check('threeDice', s.diceCount === 3, '<strong>Three dice</strong>: roll three dice a turn; three of a kind is a triple combo')}
    ${check('overheat', s.overheat, `<strong>Overheating spawns</strong>: each spawn heats its slot; ${OVERHEAT_AT} heat locks it for your next ${OVERHEAT_TURNS} turns. Slots cool by one each of your turns`)}
    ${check('towerBreak', s.towerBreak, `<strong>Breaking point</strong>: one hidden tower height limit (${BREAK_MIN}-${BREAK_MAX}) for the whole board. Grow a tower past it and it punches through, leaving a permanent hole; then a new hidden limit is set`)}
    <label>Piece limit per player <span>(0 = no limit)</span><input type="number" name="pieceLimit" min="0" max="99" step="1" value="${s.pieceLimit}" ${off} /></label>`;
}

/** Read the setup screen's rule fields. */
function readSettingsForm(): Settings {
  const input = (name: string) => app.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const num = (name: string) => Number(input(name).value);
  const starting = Math.max(0, Math.min(5, Math.round(num('startingPieces') || 0)));
  const limit = Math.max(0, Math.min(99, Math.round(num('pieceLimit') || 0)));
  return {
    boardMass: Math.max(0, num('boardMass') || 0),
    startingPieces: Math.max(0, Math.min(5, Math.round(num('startingPieces') || 0))),
    forcedMoves: input('forcedMoves').checked,
    overheat: input('overheat').checked,
    towerBreak: input('towerBreak').checked,
    diceCount: input('threeDice').checked ? 3 : 2,
    // Three spawn slots each start with `starting` pieces; a lower cap would block every spawn and reinforce.
    pieceLimit: limit > 0 ? Math.max(limit, starting * 3 + 1) : 0,
  };
}

// ---------- Start menu ----------

const LOGO = `<svg class="logo" viewBox="0 0 48 48" aria-hidden="true">
  <defs>
    <linearGradient id="lg-r" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff95a1" /><stop offset="1" stop-color="#b8162d" /></linearGradient>
    <linearGradient id="lg-b" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#a8d6ff" /><stop offset="1" stop-color="#1b52a6" /></linearGradient>
  </defs>
  <path d="M13 5h22l11 17H2z" fill="url(#lg-r)" /><path d="M2 26h44L35 43H13z" fill="url(#lg-b)" />
  <rect x="0" y="22.5" width="48" height="3" rx="1.5" fill="#f1ecef" />
</svg>`;

function titleView(): string {
  const resume = gameInProgress() ? '<button class="ghost-btn menu-wide" data-act="resume">Continue current game</button>' : '';
  return `<div class="menu-screen title-screen">
    <div class="menu-hexes" aria-hidden="true"></div>
    <div class="title-inner">
      <div class="title-mark">${LOGO}</div>
      <h1 class="title-name">Hex<br />Balance</h1>
      <p class="title-tag">Load the steel plate. Tip it toward your rival before it tips toward you.</p>
      <button class="cta-btn menu-wide title-start" data-act="to-setup">Start game</button>
      ${resume}
      <p class="title-foot">Two players · dice · torque</p>
    </div>
  </div>`;
}

function setupView(): string {
  const opp = (id: BotLevel | null, name: string, blurb: string) =>
    `<button class="theme-opt ${setupOpponent === id ? 'active' : ''}" data-opponent="${id ?? 'local'}"><span><strong>${name}</strong><small>${blurb}</small></span></button>`;
  return `<div class="menu-screen setup-screen">
    <div class="setup-card">
      <header class="setup-head">
        <button class="ghost-btn" data-act="to-title">← Back</button>
        <h2>New game</h2>
      </header>
      <section class="setup-section">
        <h3>Opponent</h3>
        <div class="theme-row">
          ${opp(null, 'Two players', 'Pass and play on this device')}
          ${opp('easy', 'Easy bot', 'Loose, makes mistakes')}
          ${opp('medium', 'Medium bot', 'Plans its whole turn')}
          ${opp('hard', 'Hard bot', 'Plans for your reply too')}
        </div>
        <p class="muted">${setupOpponent ? 'You play <strong class="c-red">Red</strong> and move first; the bot plays <strong class="c-blue">Blue</strong>.' : 'Red moves first. Hand the device over each turn.'}</p>
      </section>
      <details class="setup-section settings" ${rulesOpen ? 'open' : ''}>
        <summary>Rules and experiments</summary>
        ${settingsFields()}
      </details>
      <button class="cta-btn menu-wide" data-act="start">Start game</button>
      <section class="setup-section setup-online">
        <h3>Play a friend online</h3>
        <p class="muted">Opens a room with these rules: you are Red and get a link to send; your friend plays Blue on their device.</p>
        <button class="ghost-btn menu-wide" data-act="host">Create online room</button>
      </section>
    </div>
  </div>`;
}

function menuRender() {
  const form = app.querySelector<HTMLDetailsElement>('.setup-screen details.settings');
  if (form) {
    setupDraft = readSettingsForm();
    rulesOpen = form.open;
  }
  app.innerHTML = screen === 'title' ? titleView() : setupView();
  scheduleBot();
}

function comboTable(): string {
  const row = (c: { combo: { name: string; text: string; tone: string } }, dice: string) =>
    `<tr><td>${dice}</td><td class="tone-${c.combo.tone}">${c.combo.name}</td><td>${c.combo.text}</td></tr>`;
  const faces = [1, 2, 3, 4, 5, 6] as DieFace[];
  const doubles = faces.map((f) => row(DOUBLE_COMBOS[f], `${f}${f}`)).join('');
  const triples = state.settings.diceCount === 3 ? faces.map((f) => row(TRIPLE_COMBOS[f], `${f}${f}${f}`)).join('') : '';
  return `<h4>Combos</h4><table class="combos">${doubles}${triples}</table>
    <p class="muted">A pair is any two dice showing the same face, in any position. Convert takes over an adjacent enemy stack of up to ${CONVERT_MAX}. Combos work on bonus rolls too, but a bonus roll never earns another roll.</p>`;
}

function rulesPanel(): string {
  const rows = ([1, 2, 3, 4, 5, 6] as DieFace[])
    .map((f) => {
      const m = DIE_ACTIONS[f];
      const help = m === 'wild' ? 'Any of the actions above.' : m === 'mergesplit' ? `${ACTION_HELP.merge} Or: ${ACTION_HELP.split.toLowerCase()}` : ACTION_HELP[m];
      return `<tr><td>${f}</td><td>${dieLabel(m)}</td><td>${help}</td></tr>`;
    })
    .join('');
  return `<details class="panel rules">
    <summary>Rules</summary>
    <p>The plate balances on a square pipe across its middle. Each player owns the half on their side of the pipe, with three spawn slots on its outer edge. Weight far from the pipe counts more. If the board tips toward you, you lose — so push your stacks onto your opponent's side.</p>
    <table>${rows}</table>
    ${comboTable()}
    ${state.settings.overheat ? `<p class="muted">Overheating spawns: each spawn adds heat to its slot. At ${OVERHEAT_AT} heat the slot locks for your next ${OVERHEAT_TURNS} turns; otherwise it cools by one at the start of each of your turns.</p>` : ''}
    ${state.settings.towerBreak ? `<p class="muted">Breaking point: the board hides one tower height limit between ${BREAK_MIN} and ${BREAK_MAX}, the same for every tile. Reinforcing, spawning onto or merging into a tower so it goes past the limit makes it fall through, leaving a permanent hole nothing can enter. Reaching the limit exactly is safe, and moving a tower never breaks it. After each breakthrough a new hidden limit is set.</p>` : ''}
    ${state.settings.pieceLimit > 0 ? `<p class="muted">Piece limit: each player may have at most ${state.settings.pieceLimit} pieces on the board. Spawn and reinforce stop at the cap.</p>` : ''}
    <p class="muted">Each turn roll ${state.settings.diceCount === 3 ? 'three' : 'two'} dice; each die is one action, used in any order. Tap a stack to pick it up and see where it can go, or tap a spawn slot to spawn. Dice with no legal move are skipped automatically. Enemy stacks block movement, and an enemy stack on your spawn slot stops you spawning there. The board can tip after any action, including toward the player who moved.</p>
  </details>`;
}

function resultCard(): string {
  if (state.phase !== 'over') return '';
  const winner = other(state.loser!);
  const me = myColor();
  const title = me ? (winner === me ? 'You win' : 'You lose') : `${playerName(winner)} wins`;
  const again =
    online.mode === 'guest'
      ? '<p class="muted">Waiting for the host to start a new game.</p>'
      : `<button class="cta-btn" data-act="new">Play again</button>${online.mode === 'local' ? '<button class="ghost-btn" data-act="to-title">Menu</button>' : ''}`;
  return `<div class="result"><div class="result-card win-${winner}">
    <div class="result-kicker">Tipped over · turn ${state.turnNumber}</div>
    <h2 class="c-${winner}">${title}</h2>
    <p>The plate tipped toward ${playerName(state.loser!)}, and every stack on it went with it.</p>
    <div class="result-actions">${again}</div>
  </div></div>`;
}

const ICON_ROTATE = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5" /></svg>';
const ICON_SOUND_ON = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9zM16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" /></svg>';
const ICON_SOUND_OFF = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9zM17 9.5l5 5M22 9.5l-5 5" /></svg>';
const ICON_MENU = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>';

function render() {
  if (screen !== 'game') return menuRender();
  const far: Player = flipped() ? 'blue' : 'red';
  const near = other(far);
  const corner =
    online.mode === 'local'
      ? `<button class="ghost-btn" data-act="to-title" title="Back to the menu">${ICON_MENU}<span class="long">Menu</span></button>`
      : online.mode === 'host'
        ? '<button class="ghost-btn" data-act="new">New<span class="long"> game</span></button>'
        : '';

  app.innerHTML = `
    <header class="top">
      <div class="brand">${LOGO}<span>Hex Balance</span></div>
      <div class="top-actions">
        <button class="ghost-btn icon-btn" data-act="mute" title="${muted ? 'Turn sound on' : 'Turn sound off'}" aria-label="${muted ? 'Turn sound on' : 'Turn sound off'}" aria-pressed="${muted}">${muted ? ICON_SOUND_OFF : ICON_SOUND_ON}</button>
        <button class="ghost-btn" data-act="rotate" title="Turn the board around">${ICON_ROTATE}<span class="long">Rotate</span></button>
        ${corner}
      </div>
    </header>
    <main class="layout">
      <section class="stage">
        ${statusLine()}
        ${playerChip(far)}
        <div class="stage-row">
          <div class="tilt"><div class="board-host"></div></div>
          ${meter(far, near)}
        </div>
        ${playerChip(near)}
        ${resultCard()}
      </section>
      <aside class="sidebar">
        <div class="panel actions-panel turn-${state.turn}">
          ${dicePanel()}
          <p class="hint">${hint()}</p>
        </div>
        ${onlinePanel()}
        <div class="panel log"><h3>Log</h3><ol>${state.log
          .slice(-14)
          .reverse()
          .map((l) => `<li>${l}</li>`)
          .join('')}</ol></div>
        ${rulesPanel()}
      </aside>
    </main>`;
  drawBoard();
  animateLean();
  updateShake();
  scheduleAutoPass();
  scheduleBot();
}

// ---------- Events ----------

app.addEventListener('click', (event) => {
  const el = event.target as HTMLElement;
  const act = el.closest<HTMLElement>('[data-act]')?.dataset.act;
  if (act === 'roll') return canAct() && dispatch({ type: 'roll' });
  if (act === 'new') {
    if (online.mode === 'guest') return;
    if (gameInProgress() && !confirm('Start a new game? The current game will be lost.')) return;
    return dispatch({ type: 'new' });
  }
  if (act === 'rotate') return rotateView();
  if (act === 'mute') {
    muted = !muted;
    try {
      localStorage.setItem('hex-balance-muted', muted ? '1' : '0');
    } catch {
      // preference lasts for this visit only
    }
    if (!muted) SOUNDS.place();
    return render();
  }
  const opp = el.closest<HTMLElement>('[data-opponent]')?.dataset.opponent;
  if (opp) {
    setupOpponent = BOT_LEVELS.includes(opp as BotLevel) ? (opp as BotLevel) : null;
    return render();
  }
  if (act === 'to-setup') {
    setupOpponent = opponent;
    setupDraft = null;
    rulesOpen = false;
    screen = 'setup';
    return render();
  }
  if (act === 'to-title') {
    slamLayer.replaceChildren();
    selected = null;
    screen = 'title';
    return render();
  }
  if (act === 'resume') {
    screen = 'game';
    return render();
  }
  if (act === 'start' || (act === 'host' && screen === 'setup')) {
    if (gameInProgress() && !confirm('Start a new game? The current game will be lost.')) return;
    const settings = readSettingsForm();
    saveSettings(settings);
    state = newGame(settings);
    screen = 'game';
    if (act === 'host') return startHost();
    saveOpponent(setupOpponent);
    setYaw(opponent ? Math.PI : 0); // against a bot you play Red, so view from Red's edge
    return setState(newGame(settings));
  }
  if (act === 'host') return startHost();
  if (act === 'leave') {
    if (gameInProgress() && !confirm('Leave the online game? The current game will end.')) return;
    return leaveOnline();
  }
  if (act === 'end-turn') return canAct() && passRemaining();
  const mode = el.closest<HTMLElement>('[data-mode]')?.dataset.mode;
  if (mode) {
    splitMode = mode === 'split';
    return render();
  }
  const choose = el.closest<HTMLElement>('[data-choose]')?.dataset.choose;
  if (choose && canAct() && state.comboChoice) return dispatch({ type: 'choose', face: Number(choose) as DieFace });
  if (act === 'copy') {
    if (canShare()) {
      navigator.share({ title: 'Hex Balance', text: 'Join my Hex Balance game', url: inviteLink() }).catch(() => undefined);
      return;
    }
    navigator.clipboard?.writeText(inviteLink()).catch(() => undefined);
    el.textContent = 'Copied';
    return;
  }
  const kind = el.closest<HTMLElement>('[data-inplace]')?.dataset.inplace;
  if (kind) {
    const pick = selectedInPlace().find((p) => p.action.kind === kind);
    if (pick) dispatch({ type: 'act', die: pick.die, action: pick.action });
  }
});

// Board taps use pointer events: the plate is redrawn while it shakes, so a click
// (which needs the same element under both press and release) would be unreliable.
let pressAt: { x: number; y: number } | null = null;
app.addEventListener('pointerdown', (event) => {
  pressAt = (event.target as Element).closest('.board') ? { x: event.clientX, y: event.clientY } : null;
});
app.addEventListener('pointerup', (event) => {
  if (!pressAt) return;
  const moved = Math.hypot(event.clientX - pressAt.x, event.clientY - pressAt.y);
  pressAt = null;
  if (moved > 12) return;
  const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest<SVGElement>('.board [data-id]');
  if (hit) onCellTap(Number(hit.dataset.id));
  else if (selected !== null) {
    selected = null;
    render();
  }
});

/** Show where the balance marker would land if the hovered cell were played. */
function previewCell(cell: number | null) {
  const ghost = app.querySelector<HTMLElement>('.meter-ghost');
  if (!ghost) return;
  const ratio = previewRatio(cell === null ? null : actionForCell(cell));
  if (ratio === null) {
    ghost.classList.remove('show', 'fatal');
    return;
  }
  ghost.style.top = `${meterPos(ratio)}%`;
  ghost.classList.add('show');
  ghost.classList.toggle('fatal', Math.abs(ratio) >= 1);
}

app.addEventListener('mouseover', (event) => {
  const cell = (event.target as Element).closest<SVGElement>('[data-id]')?.dataset.id;
  previewCell(cell === undefined ? null : Number(cell));
});

window.addEventListener('keydown', (event) => {
  if ((event.target as HTMLElement).tagName === 'INPUT' || screen !== 'game') return;
  if (event.code === 'Space' || event.code === 'Enter') {
    if (state.phase === 'roll' && canAct()) {
      event.preventDefault();
      dispatch({ type: 'roll' });
    }
  } else if (event.code === 'Escape' && selected !== null) {
    selected = null;
    render();
  }
});

// ---------- Callouts ----------

/** Stamped callouts over the board for combos, breakthroughs and overheats. Outside #app so re-rendering never cuts one short. */
const slamLayer = document.createElement('div');
slamLayer.className = 'slam-layer';
document.body.append(slamLayer);

// ---------- Sound ----------

let muted = (() => {
  try {
    return localStorage.getItem('hex-balance-muted') === '1';
  } catch {
    return false;
  }
})();
let audio: AudioContext | null = null;

/** A short synthesised tone; nothing is loaded. Browsers only allow sound after a tap or key press. */
function tone(freq: number, ms: number, type: OscillatorType = 'sine', gain = 0.06, slideTo?: number, delayMs = 0) {
  if (muted) return;
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') void audio.resume();
    const t = audio.currentTime + delayMs / 1000;
    const osc = audio.createOscillator();
    const g = audio.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t + ms / 1000);
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
    osc.connect(g).connect(audio.destination);
    osc.start(t);
    osc.stop(t + ms / 1000 + 0.02);
  } catch {
    // no audio on this device
  }
}

const SOUNDS = {
  roll: () => [0, 55, 110, 170].forEach((d, i) => tone(520 + i * 70, 45, 'square', 0.03, undefined, d)),
  place: () => tone(190, 90, 'triangle', 0.09, 120),
  move: () => tone(300, 70, 'triangle', 0.06, 240),
  strike: () => tone(140, 140, 'sawtooth', 0.06, 60),
  combo: () => [0, 90, 180].forEach((d, i) => tone(440 * [1, 1.25, 1.5][i], 140, 'triangle', 0.06, undefined, d)),
  bad: () => tone(200, 260, 'sawtooth', 0.05, 90),
  tip: () => tone(260, 900, 'sawtooth', 0.08, 40),
  win: () => [0, 130, 260, 420].forEach((d, i) => tone([523, 659, 784, 1047][i], 220, 'triangle', 0.07, undefined, 700 + d)),
};

function soundFor(prev: GameState, next: GameState) {
  if (screen !== 'game' || next === prev) return;
  if (next.phase === 'over' && prev.phase !== 'over') {
    SOUNDS.tip();
    if (myColor() === null || next.loser !== myColor()) SOUNDS.win();
    return;
  }
  if (next.combo && next.combo.name !== prev.combo?.name) return next.combo.tone === 'bad' ? SOUNDS.bad() : SOUNDS.combo();
  if (next.event && next.event !== prev.event) return SOUNDS.bad();
  if (next.phase === 'act' && prev.phase === 'roll') return SOUNDS.roll();
  const kind = next.lastAction && next.lastAction.seq !== prev.lastAction?.seq ? next.lastAction.action.kind : null;
  if (kind === 'strike' || kind === 'convert') SOUNDS.strike();
  else if (kind === 'move' || kind === 'split') SOUNDS.move();
  else if (kind) SOUNDS.place();
}

function slam(title: string, sub: string, tone: string) {
  if (screen !== 'game') return;
  const el = document.createElement('div');
  el.className = `slam slam-${tone}`;
  el.innerHTML = `<strong>${title}</strong>${sub ? `<span>${sub}</span>` : ''}`;
  slamLayer.replaceChildren(el);
  setTimeout(() => el.remove(), 1900);
}

/** Called with the old and new state on every change, local or from the network. */
function transition(prev: GameState, next: GameState) {
  soundFor(prev, next);
  if (next.combo && next.combo.name !== prev.combo?.name) slam(next.combo.name, next.combo.text, next.combo.tone);
  else if (next.event && next.event !== prev.event) slam(/broke through/.test(next.event) ? 'Breakthrough' : 'Overheated', '', 'bad');
}

// ---------- Boot ----------

// Development only: lets browser checks read the game and set up positions.
if (import.meta.env.DEV) {
  Object.assign(window, { __hex: { get state() { return state; }, setState, dispatch } });
}

const params = new URLSearchParams(location.search);
const joinCode = params.get('join')?.toUpperCase();
const hostCode = params.get('host')?.toUpperCase();
if (joinCode || hostCode) screen = 'game';
if (joinCode) startGuest(joinCode);
else if (hostCode) startHost(hostCode, true);
else {
  if (opponent) setYaw(Math.PI);
  state = loadLocalGame() ?? state;
  render();
}
