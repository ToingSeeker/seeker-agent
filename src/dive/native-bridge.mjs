// While a dive runs on the native engine, the Seeker Dive app is its face (PRD V2-08, UX-04…UX-09): this joins it
// to the running SEEKER.
//
//   to the app    what the dive is doing (ui.status), each step on the activity timeline (ui.timeline), the
//                 stages' P50 timings (ui.metrics), the models (ui.config), and an approval card for every
//                 question asked in the dive — answered there or in the terminal, whichever is first
//   from the app  Stop / takeover (the step in progress stops; the companion has already paused input itself),
//                 Pause and Resume, the composer (a new instruction when idle, a steer while working), the mode,
//                 and a lost connection (the dive ends: the legacy engine is never put in its place mid-dive)
//
// Steering: a steer raises the intent revision first, so any action already planned for the old
// instruction is refused by the companion, then reaches the model at its next step.
import { telemetry } from './telemetry.mjs';

const METRIC_SPANS = { capture: 'capture', ax: 'ax', model: 'model', input: 'dispatch', verify: 'verify' };

/** The card a question in the dive shows in the app: title, app, rows and the warning. */
export function approvalCard({ tool, args, warning }, { app = '', summary = '' } = {}) {
  const rows = [{ label: 'Action', value: String(summary || tool?.name || 'action').slice(0, 200) }];
  if (app) rows.push({ label: 'App', value: String(app).slice(0, 80) });
  if (args?.text) rows.push({ label: 'Text', value: `${String(args.text).slice(0, 120)}${String(args.text).length > 120 ? '…' : ''}` });
  return { title: warning ? 'Approval required' : 'Allow this action?', app: String(app || ''), rows, warning: warning ?? null };
}

/**
 * Joins the native engine's companion to this SEEKER. `hooks`: stop() — stop the step in progress; inject(text)
 * — a new instruction typed in the app while idle; steer(text) — while working; ended(reason) — the app is gone.
 * Returns { show(text, tone), ask(request, terminalAsk), detach() }.
 */
export function attachNativeBridge({ desktop, permissions, config = {}, agent = null, ui = null, hooks = {}, summarize = () => '' }) {
  const client = desktop.client;
  const backend = desktop.backend;
  let revision = backend?.revision ?? 0;
  let paused = false;
  const pause = () => {
    paused = true;
  };
  const waiting = new Map(); // approvalId → resolve
  let approvals = 0;
  const off = [];
  const on = (event, fn) => {
    client.on(event, fn);
    off.push(() => client.off(event, fn));
  };

  const bump = async () => {
    revision += 1;
    await backend?.setRevision?.(revision);
  };

  on('user.stop', () => {
    pause('stopped');
    hooks.stop?.('Stopped in the Seeker Dive app.');
  });
  on('takeover', ({ source } = {}) => {
    pause('takeover');
    hooks.stop?.(`You took over the ${source === 'keyboard' ? 'keyboard' : 'mouse'}, so the dive paused.`);
  });
  on('user.pause', () => {
    pause('paused');
    hooks.stop?.('Paused in the Seeker Dive app.');
  });
  on('user.resume', async () => {
    // Resuming is explicit and starts a new revision: nothing planned before the pause runs after it.
    await bump();
    paused = false;
    await client.request('session.resume', { intentRevision: revision }).catch(() => {});
    ui?.notice?.('  Resumed from the Seeker Dive app.');
  });
  on('user.mode', ({ mode } = {}) => {
    if (permissions.dive && ['dry-run', 'guide', 'drive'].includes(mode)) {
      permissions.dive.mode = mode;
      // Going up to drive takes effect in the app only once SEEKER confirms it.
      client.notify('session.mode', { mode });
      ui?.notice?.(`  Dive mode: ${mode} (changed in the Seeker Dive app).`);
    }
  });
  on('user.intent', async ({ text } = {}) => {
    if (!String(text ?? '').trim()) return;
    await bump();
    if (paused) {
      paused = false;
      await client.request('session.resume', { intentRevision: revision }).catch(() => {});
    }
    hooks.inject?.(String(text).trim());
  });
  on('user.steer', async ({ text } = {}) => {
    if (!String(text ?? '').trim()) return;
    await bump();
    telemetry()?.count('steers');
    telemetry()?.event('steer', 'Instruction changed');
    hooks.steer?.(String(text).trim());
  });
  on('approval.decision', ({ approvalId, approved } = {}) => {
    const resolve = waiting.get(approvalId);
    if (!resolve) return;
    waiting.delete(approvalId);
    resolve(approved ? 'y' : 'n');
  });
  on('close', () => {
    for (const resolve of waiting.values()) resolve(null);
    waiting.clear();
    hooks.ended?.('The Seeker Dive app closed, so the dive stopped. Start it again with /dive, or set diveEngine to legacy.');
  });

  // Timings and the activity timeline, as they happen.
  const t = telemetry();
  let metricsTimer = null;
  const pushMetrics = () => {
    metricsTimer = null;
    const s = telemetry()?.summary();
    if (!s) return;
    const spans = {};
    for (const [key, name] of Object.entries(METRIC_SPANS)) spans[key] = s.spans[name]?.p50 ?? null;
    client.notify('ui.metrics', { spans });
  };
  const onSpan = (span) => {
    if (span.name === 'dispatch') client.notify('ui.timeline', { item: { id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, at: new Date().toISOString(), kind: span.error ? 'error' : 'action', text: span.error ? 'Action failed' : 'Action sent' } });
    if (span.name === 'verify') client.notify('ui.timeline', { item: { id: `v-${Date.now()}`, at: new Date().toISOString(), kind: 'verify', text: 'Looked at the result' } });
    metricsTimer ??= setTimeout(pushMetrics, 400);
  };
  const onEvent = (e) => client.notify('ui.timeline', { item: { id: `e-${Date.now()}`, at: new Date().toISOString(), kind: e.kind === 'error' ? 'error' : 'info', text: e.text } });
  t?.on('span', onSpan);
  t?.on('event', onEvent);
  off.push(() => {
    t?.off('span', onSpan);
    t?.off('event', onEvent);
    if (metricsTimer) clearTimeout(metricsTimer);
  });

  client.notify('ui.config', { models: [], model: String(config.diveModel || agent?.model || ''), provider: agent?.provider?.label ?? agent?.provider?.id ?? '', local: Boolean(agent?.provider?.local) });

  return {
    get paused() {
      return paused;
    },
    get revision() {
      return revision;
    },
    /** What the dive is doing, for the command center. */
    show(text, tone = 'work') {
      const dive = permissions.dive;
      if (!dive) return;
      client.notify('ui.status', { text: String(text ?? '').slice(0, 140), tone, mode: dive.mode, actions: dive.actions, maxSteps: dive.maxSteps, model: String(config.diveModel || agent?.model || ''), provider: agent?.provider?.label ?? '' });
    },
    /**
     * A question in the dive: asked in the terminal (`terminalAsk`) and on the app's approval card at once;
     * whichever answers first decides, and the other is withdrawn (`withdrawTerminal`).
     */
    async ask(request, terminalAsk, withdrawTerminal = () => {}) {
      if (client.closed) return terminalAsk(request);
      const approvalId = `ap-${++approvals}`;
      const card = approvalCard(request, { app: desktop.last?.app ?? '', summary: summarize(request) });
      const native = new Promise((resolve) => waiting.set(approvalId, resolve));
      client.notify('ui.approval', { approvalId, ...card, ttlMs: 10 * 60_000 });
      const first = await Promise.race([terminalAsk(request).then((answer) => ({ answer, by: 'terminal' })), native.then((answer) => ({ answer, by: 'native' }))]);
      if (first.by === 'terminal') {
        waiting.delete(approvalId);
        client.notify('ui.approval.cancel', { approvalId });
      } else {
        withdrawTerminal();
        ui?.toolLine?.(`› answered in the Seeker Dive app: ${first.answer === 'y' ? 'yes' : 'no'}`);
      }
      telemetry()?.event('approval', first.answer === 'y' ? 'Approved' : 'Denied');
      return first.answer;
    },
    detach() {
      for (const f of off.splice(0)) f();
      for (const resolve of waiting.values()) resolve(null);
      waiting.clear();
    },
  };
}
