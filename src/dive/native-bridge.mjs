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
// Steering (V3-03): a steer raises the intent revision first, so any action already planned for the old
// instruction is refused by the companion, then reaches the model at its next step.
//
// What is said or typed while SEEKER works is never dropped (instruct):
//   idle                     it is the next instruction (hooks.next)
//   working, a steer         held for the step in progress (hooks.steer), read by the model before its next step
//   working, a correction    "bukan", "salah", "wait"… (router.mjs isCorrection): the step stops at once
//                            (hooks.interrupt) and the words run next — heard in the partial transcript already,
//                            so the dive stops while the user is still talking
//   working, cannot steer    the provider takes nothing mid-step: the same as a correction, never silently lost
import { interactionLabel } from './capabilities.mjs';
import { earlyAction, isCorrection, routeInstruction } from './router.mjs';
import { DiveSession, stateLabel } from './session.mjs';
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
 * Joins the native engine's companion to this SEEKER. `hooks`: stop(message) — stop the step in progress (the
 * dive pauses); interrupt(reason) — stop the step in progress for a correction (the dive goes on); next(text,
 * { from }) — run `text` as the next instruction, now when idle or once the stopped step has ended; steer(text) —
 * hold it for the step in progress, true when taken; bargeIn() — SEEKER's own voice goes quiet; early(action);
 * ended(reason) — the app is gone. `agent.busy` says whether a step is in progress.
 * Returns { show(text, tone), ask(request, terminalAsk), instruct(text, from), detach() }.
 */
export function attachNativeBridge({ desktop, permissions, config = {}, agent = null, ui = null, hooks = {}, summarize = () => '' }) {
  const client = desktop.client;
  const backend = desktop.backend;
  let revision = backend?.revision ?? 0;
  let paused = false;
  // The dive's task state (§9), shown in the app: moves that the state model does not allow are simply not made.
  const session = new DiveSession();
  session.move('Preparing');
  session.move('Listening');
  const pause = (reason) => {
    paused = true;
    session.move('Paused', reason);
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
    session.move('Planning');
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
  const busy = () => Boolean(agent?.busy);
  // The step in progress stops for a correction: the revision goes up first, so the companion refuses anything
  // planned before it, then the model call and the step are stopped. The dive itself is not paused.
  const interrupt = async (reason) => {
    await bump();
    telemetry()?.count('corrections');
    telemetry()?.event('correction', reason);
    hooks.interrupt?.(reason);
  };
  let cutOff = false; // the step was already stopped by the partial words of this utterance
  /**
   * An instruction from the user while the dive is on (the composer, or the app's speech): see the top of this
   * file. Returns how it went: 'next', 'steered' or 'redirected'.
   */
  const instruct = async (said, from) => {
    const text = String(said ?? '').trim();
    if (!text) return null;
    const stopped = cutOff;
    cutOff = false;
    if (!busy() && !stopped) {
      await bump();
      hooks.next?.(text, { from });
      return 'next';
    }
    if (!stopped && !isCorrection(text)) {
      await bump();
      if (hooks.steer?.(text)) {
        telemetry()?.count('steers');
        telemetry()?.event('steer', 'Instruction changed');
        return 'steered';
      }
    }
    // A correction, or a provider that cannot take it mid-step: the step stops and the words run next. What was
    // held for the stopped step and never reached the model goes with them, ahead of them.
    if (!stopped) await interrupt(isCorrection(text) ? 'Corrected while working' : 'Changed while working');
    const held = agent?.takeSteers?.() ?? [];
    hooks.next?.([...held, text].join('\n'), { from });
    return 'redirected';
  };
  on('user.intent', async ({ text } = {}) => {
    if (!String(text ?? '').trim()) return;
    if (paused) {
      await bump();
      paused = false;
      session.move('Planning');
      await client.request('session.resume', { intentRevision: revision }).catch(() => {});
    }
    await instruct(text, 'native');
  });
  on('user.steer', ({ text } = {}) => instruct(text, 'native'));
  // The app's on-device speech (V3-01/V3-10): partial words are shown as they come and cut SEEKER's own voice off
  // (barge-in, V3-03); a correction stops the step while the user is still talking; a low-risk reversible command
  // may start before the sentence ends (V3-07); the final words are a new instruction (instruct).
  let earlyDone = null;
  on('speech.partial', async ({ text } = {}) => {
    if (!String(text ?? '').trim()) return;
    client.notify('ui.transcript', { partial: String(text) });
    hooks.bargeIn?.();
    if (!cutOff && busy() && isCorrection(text)) {
      cutOff = true;
      await interrupt('Corrected while working');
      return;
    }
    if (!earlyDone && !busy() && permissions.dive) {
      const action = earlyAction(text, { mode: permissions.dive.mode });
      if (action) {
        earlyDone = action;
        hooks.early?.(action);
      }
    }
  });
  on('speech.final', async ({ text } = {}) => {
    const said = String(text ?? '').trim();
    const early = earlyDone;
    earlyDone = null;
    if (!said) {
      cutOff = false;
      return;
    }
    client.notify('ui.transcript', { final: said });
    // Already done from the partial words: not done twice.
    const routed = routeInstruction(said, { mode: permissions.dive?.mode });
    if (early && routed.route === 'local' && routed.action.action === early.action && routed.action.dy === early.dy) return;
    await instruct(said, 'voice');
  });
  on('speech.error', ({ message } = {}) => ui?.warn?.(`  Listening in the Seeker Dive app: ${message}`));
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
    session,
    instruct,
    get revision() {
      return revision;
    },
    listening: false,
    /** Turns the app's microphone on or off for the dive (on-device speech; nothing is recorded to disk). */
    async listen(on, locale = 'id-ID') {
      const res = await client.request('audio.listen', { on: Boolean(on), locale }, { timeoutMs: 15_000 });
      this.listening = Boolean(res?.listening ?? on);
      return this.listening;
    },
    /** What the dive is doing, for the command center. */
    show(text, tone = 'work') {
      const dive = permissions.dive;
      if (!dive) return;
      if (!paused) {
        if (tone === 'ask') session.move('AwaitingApproval');
        else if (tone === 'work') session.move(/^Thinking/.test(String(text)) ? 'Planning' : session.state === 'Listening' ? 'Planning' : 'Executing') || session.move('Planning');
        else if (tone === 'idle' || tone === 'listen') session.move('Listening') || (session.move('Verifying') && session.move('Listening'));
      }
      client.notify('ui.status', { text: String(text ?? '').slice(0, 140), tone, interaction: interactionLabel(agent?.provider?.id).label, state: stateLabel(session.state), mode: dive.mode, actions: dive.actions, maxSteps: dive.maxSteps, model: String(config.diveModel || agent?.model || ''), provider: agent?.provider?.label ?? '' });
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
