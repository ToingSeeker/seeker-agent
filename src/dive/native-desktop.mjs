// The native engine of a dive (diveEngine native/auto, PRD V2): the same Desktop as the legacy engine — the same
// pictures-to-points arithmetic, safety checks, batching rules and messages to the model (src/desktop.mjs) — with
// its eyes and hands in the Seeker Dive companion app instead of screencapture, sips and osascript:
//
//   info      state.get (screen, mouse, front app) and ax.snapshot (focused window's controls, from a cache the
//             companion keeps current with AXObserver), asked at the same time
//   capture   capture.frame: the newest ScreenCaptureKit frame, already in memory, as JPEG. A look that finds no
//             new frame since the picture the model was sent this message sends no picture (V3-05)
//   dispatch  input.act: one typed step with an action id and the intent revision; the companion checks again
//             that the session is not paused, the user has not taken over and the revision still holds (V2-06)
//   settle    wait.until: until the screen is still (or the app opened is in front), bounded (V2-07)
//
// Any failure of the channel ends the dive's use of it (the dive stops, see src/cli.mjs): the legacy engine is
// never swapped in mid-action (V2-11).
import { Desktop, PASSWORD_FIELD, PAUSED } from '../desktop.mjs';
import { ToolError } from '../tools.mjs';
import { telemetry } from './telemetry.mjs';
import { NativeClient, NativeError, writeCompanionFile } from './native-client.mjs';

const MODS = { 'command down': 'cmd', 'shift down': 'shift', 'option down': 'option', 'control down': 'ctrl' };

export const STOPPED = 'Not done: the dive is paused in the Seeker Dive app — the user pressed Stop or Pause, or took over the mouse or keyboard. Stop here, say what you did so far, and wait for the user.';
export const REVISED = 'Not done: the user changed the instruction while this action was being planned, so it no longer applies. Read the newest instruction, look at the screen again, and act on that.';

/** A companion error as what the model and the user are told. */
export function explain(err) {
  if (!(err instanceof NativeError)) return err;
  switch (err.code) {
    case 'takeover':
      return new ToolError(PAUSED);
    case 'paused':
      return new ToolError(STOPPED);
    case 'stale_revision':
    case 'expired':
      return new ToolError(REVISED);
    case 'secure_field':
      return new ToolError(PASSWORD_FIELD);
    case 'wrong_app':
      return new ToolError('Not done: another app came to the front since this action was planned. Look at the screen again before acting.');
    case 'not_trusted':
      return new ToolError('The Seeker Dive app needs Accessibility (System Settings → Privacy & Security → Accessibility) to use the mouse and keyboard.');
    case 'no_capture':
      return new ToolError('The Seeker Dive app cannot see the screen: it needs Screen Recording (System Settings → Privacy & Security → Screen Recording).');
    default:
      return new ToolError(`The Seeker Dive app: ${err.message}`);
  }
}

/** Desktop's step (src/desktop.mjs #step) as the protocol's `input.act` step. */
export function toProtocolStep(step) {
  const out = { ...step };
  if (Array.isArray(step.modifiers)) out.modifiers = step.modifiers.map((m) => MODS[m] ?? m);
  return out;
}

/** The Desktop backend over a connected NativeClient. */
export class NativeBackend {
  constructor(client, { sessionId = `dive-${Date.now().toString(36)}`, displayId = null } = {}) {
    this.client = client;
    this.displayId = displayId;
    this.sessionId = sessionId;
    this.revision = 0;
    this.seq = 0;
    this.sentFrame = null; // the newest frame the model has been sent this message
    this.last = null; // that frame's size, for a look that finds nothing new
    this.writer = Promise.resolve(); // one physical-input writer (V3-08): steps from a turn and an instant command never interleave
  }

  async info({ elements = false, focus = false, max = 150, axMs = 3000 } = {}) {
    try {
      const wantsAx = elements || focus;
      const [state, ax] = await Promise.all([this.client.request('state.get'), wantsAx ? this.#ax({ elements, max, axMs }) : null]);
      // The display this dive captures (diveDisplay, V4-04) or the main one, with its place in the global space.
      const chosen = (this.displayId && state.displays?.find((d) => String(d.id) === String(this.displayId))) || state.displays?.find((d) => d.main) || null;
      const screen = chosen ? { x: chosen.x, y: chosen.y, w: chosen.w, h: chosen.h } : state.screen;
      return { screen, mouse: state.mouse, app: ax?.app ?? state.app ?? '', ...(ax?.focus && { focus: ax.focus }), ...(elements && { window: ax?.window ?? null, elements: ax?.elements ?? [], partial: Boolean(ax?.partial), ...(ax?.axError && { axError: ax.axError }) }) };
    } catch (err) {
      throw explain(err);
    }
  }

  async #ax({ elements, max, axMs }) {
    const t = elements ? telemetry() : null;
    const end = t?.start('ax');
    try {
      const snap = await this.client.request('ax.snapshot', { max, budgetMs: Math.max(200, axMs - 500), elements }, { timeoutMs: axMs + 1500 });
      end?.();
      if (snap.cached) t?.count('axCached');
      return snap;
    } catch (err) {
      end?.({ error: true });
      if (!elements) throw err;
      // As with the legacy engine: a picture without controls, and clicks from it asked about.
      t?.count('axFallbacks');
      return { axError: err.code === 'timeout' ? 'the app took too long to list them' : err.message, elements: [] };
    }
  }

  async capture({ info, zoom = null, maxSide = 1440 }) {
    const t = telemetry();
    const end = t?.start('capture');
    const frame = this.client
      .request('capture.frame', { maxSide, quality: 0.7, ...(zoom && { zoom }), ...(!zoom && this.sentFrame !== null && { ifChangedSince: this.sentFrame }) })
      .then((v) => (end?.(), v))
      .catch((err) => {
        end?.({ error: true });
        throw explain(err);
      });
    const [read, took] = await Promise.allSettled([info, frame]);
    if (read.status === 'rejected') throw read.reason;
    if (took.status === 'rejected') throw took.reason;
    const f = took.value;
    if (!zoom && f.changed === false && !f.jpeg && this.last) {
      t?.count('framesUnchanged');
      return { info: read.value, shot: { ...this.last, unchanged: true } };
    }
    if (!f.jpeg) throw new ToolError('The Seeker Dive app sent no picture.');
    const bytes = Math.floor((f.jpeg.length * 3) / 4);
    t?.count('screenshots');
    t?.count('imageBytes', bytes);
    if (Number.isFinite(f.ageMs)) t?.record('frameAge', f.ageMs);
    const shot = { scale: f.scale, width: f.width, height: f.height, image: { name: zoom ? 'screen-zoom.jpg' : 'screen.jpg', mime: 'image/jpeg', data: f.jpeg }, bytes, frameId: f.frameId };
    if (!zoom) {
      this.sentFrame = f.frameId ?? null;
      this.last = { scale: f.scale, width: f.width, height: f.height, image: shot.image, bytes };
    }
    return { info: read.value, shot };
  }

  dispatch(step, opts = {}) {
    const run = this.writer.then(() => this.#dispatch(step, opts));
    this.writer = run.catch(() => {});
    return run;
  }

  async #dispatch(step, { expect } = {}) {
    // Where the agent is about to act, shown on screen (UX-05); a pointing move in guide mode is the guide's arrow.
    if (step.x !== undefined && ['click', 'move', 'drag'].includes(step.kind)) this.client.notify('ui.highlight', { x: step.x - 18, y: step.y - 18, w: 36, h: 36, label: step.kind === 'move' ? 'Here' : step.kind, kind: step.kind === 'move' ? 'guide' : 'target', ttlMs: 1500 });
    try {
      const res = await this.client.request('input.act', { actionId: `a-${++this.seq}`, intentRevision: this.revision, ttlMs: 5000, step: toProtocolStep(step) });
      return { mouse: res.mouse ?? expect ?? null };
    } catch (err) {
      throw explain(err);
    }
  }

  async settle(last, ms) {
    const opened = String(last?.action ?? last?.kind ?? '') === 'open';
    try {
      // Bounded by the legacy engine's own pause: a display where something always moves (a clock, an animation)
      // never reads as still, and must not make the native engine slower than the fixed pause it replaces.
      await this.client.request('wait.until', { predicate: { kind: 'stable', quietMs: 120 }, timeoutMs: opened ? Math.max(1500, ms) : Math.max(150, ms) }, { timeoutMs: 12_000 });
    } catch (err) {
      if (err instanceof NativeError && err.code !== 'timeout') throw explain(err);
    }
  }

  /** A new message to the model: the next look sends a picture again, whatever changed. */
  newTurn() {
    this.sentFrame = null;
  }

  /** The user's instruction changed (V3-03): actions planned for the old one are refused by the companion. */
  async setRevision(revision) {
    this.revision = revision;
    await this.client.request('session.intent', { intentRevision: revision }).catch(() => {});
  }

  async close() {
    try {
      await this.client.request('session.stop', {}, { timeoutMs: 2000 });
    } catch {}
    this.client.close();
  }
}

/** Opening the native engine: connect (launching the app if needed), start the session, and wrap it in a Desktop. */
export const NativeDesktop = {
  async open({ config = {}, connect = NativeClient.connect, mode = 'drive', platform = process.platform } = {}) {
    const client = await connect({ config });
    try {
      writeCompanionFile();
    } catch {}
    const displayId = config.diveDisplay ? Number(config.diveDisplay) : null;
    const backend = new NativeBackend(client, { displayId });
    try {
      await client.request('session.start', { sessionId: backend.sessionId, mode, scope: displayId ? { displayId } : {} });
    } catch (err) {
      client.close();
      throw explain(err);
    }
    const desktop = new Desktop({ backend, settle: config.diveSettleMs ?? 400, platform });
    desktop.client = client;
    desktop.close = () => backend.close();
    desktop.newTurn = () => backend.newTurn();
    return desktop;
  },
};
