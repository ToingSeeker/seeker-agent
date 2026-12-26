// `seeker dive-host`: a dive with no terminal (PRD V2-01, V2-13). The Seeker Dive app runs it when its menu bar's
// Start Dive is pressed and no SEEKER is attached (protocol/dive-ipc-v1.md, "Standalone start"); everything else
// happens in the app: the task and later instructions come from its composer, every question is its approval
// card, Stop and Pause are its buttons, and what SEEKER is doing is its status line and activity timeline.
//
//   seeker dive-host --task "<text>" --mode dry-run|guide|drive [--model <provider>:<model>]
//
// --model is the app's Model picker (src/dive/models.mjs): that model runs the whole dive (diveModel is set aside),
// for this dive only; the settings file is not changed.
//
// It connects to the companion that started it (it never launches one), uses the native engine only, and ends
// when the app's session ends or the connection is lost. Its replies go to the app's status, not to a terminal.
// Permission works as usual, with the app as the one asked; nothing is allowed that the terminal would ask about.
import { Agent } from '../agent.mjs';
import { loadConfig } from '../config.mjs';
import { setDesktop } from '../desktop.mjs';
import { beginDive, divePrompt, endDive, newDive, voiceOf } from '../dive.mjs';
import { Permissions } from '../permissions.mjs';
import { createProvider } from '../providers.mjs';
import { TOOL_BY_NAME } from '../tools.mjs';
import { attachNativeBridge } from './native-bridge.mjs';
import { NativeDesktop } from './native-desktop.mjs';
import { NativeClient } from './native-client.mjs';
import { parseModelRef } from './models.mjs';

/** `--task <text> --mode <mode> --model <provider:model>` → { task, mode, model }; unknown words are refused. */
export function parseHostArgs(argv) {
  const out = { task: '', mode: null, model: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--task') out.task = String(argv[++i] ?? '').trim();
    else if (a === '--mode') out.mode = String(argv[++i] ?? '').trim();
    else if (a === '--model') out.model = String(argv[++i] ?? '').trim();
    else throw new Error(`unknown argument: ${a}`);
  }
  if (out.mode !== null && !['dry-run', 'guide', 'drive'].includes(out.mode)) throw new Error('--mode is dry-run, guide or drive');
  return out;
}

/** The app's status line as the agent's UI: what it is doing, never the terminal's screen. */
function hostUi(show) {
  let text = '';
  const handlers = {
    answerStream: () => ({ push: (chunk) => (text = `${text}${chunk}`.slice(-400)), flush: () => text.trim() && show(text.trim().split('\n').at(-1), 'work') }),
    toolStart: (doing, _done, summary) => show(`${doing}${summary ? ` · ${summary}` : ''}`, 'work'),
    startSpinner: () => show('Thinking…', 'work'),
    warn: (message) => show(String(message).trim(), 'error'),
    error: (message) => show(String(message).trim(), 'error'),
    notice: () => {},
    reply: () => text,
  };
  return { ui: new Proxy(handlers, { get: (target, key) => (key in target ? target[key] : key === 'c' ? new Proxy({}, { get: () => (x) => String(x) }) : key === 'screen' || key === 'tool' ? undefined : () => {}) }), lastText: () => text, reset: () => (text = '') };
}

/** Runs the headless dive until the app ends it. `deps` replace the real pieces in tests. */
export async function runHost(argv, { connect = (opts) => NativeClient.connect({ ...opts, launch: false }), config: settings = loadConfig(), cwd = process.env.HOME || process.cwd(), makeAgent = null } = {}) {
  const { task, mode: asked, model: picked } = parseHostArgs(argv);
  let config = settings;
  let pickProblem = null;
  if (picked) {
    const ref = parseModelRef(picked, settings);
    if (ref) config = { ...settings, provider: ref.provider, model: ref.model, diveModel: '' };
    else pickProblem = `"${picked}" is not a model SEEKER knows (provider:model); the dive runs on ${settings.model}.`;
  }
  const mode = asked ?? config.diveMode ?? 'drive';
  const desktop = await NativeDesktop.open({ config, connect, mode });
  setDesktop(desktop);
  const permissions = new Permissions({ mode: config.permissionMode, cwd, ask: null, autoLearn: false });
  permissions.dive = newDive(mode, config.diveMaxSteps ?? 30, voiceOf('off'));
  let bridge = null;
  const show = (text, tone) => bridge?.show(text, tone);
  const { ui, lastText, reset } = hostUi(show);
  const provider = createProvider(config.provider, config);
  const info = await provider.describe(config.model).catch(() => ({ tools: true, vision: true }));
  const agent = makeAgent ? makeAgent({ config, ui, permissions, provider, info, cwd }) : new Agent({ config, ui, permissions, provider, info, cwd });
  beginDive(permissions.dive, { config, agent });
  const queue = [];
  let wake = null;
  let ended = null;
  let blind = false;
  const push = (text) => {
    if (blind) return bridge?.show(`${config.model} cannot see the screen. Stop, then pick a vision model in the Model menu.`, 'error');
    queue.push(text);
    wake?.();
  };
  bridge = attachNativeBridge({
    desktop,
    permissions,
    config,
    agent,
    summarize: ({ tool, args }) => String(TOOL_BY_NAME.get(tool?.name)?.summary?.(args) ?? ''),
    hooks: {
      stop: () => agent.controller?.abort(),
      // A correction stops the step; what was said is queued (next) and runs as soon as that step has ended.
      interrupt: () => agent.controller?.abort(),
      next: push,
      steer: (text) => agent.steer(text),
      ended: (reason) => {
        ended = reason;
        agent.controller?.abort();
        wake?.();
      },
    },
  });
  // Every question goes to the app's approval card; there is no terminal to fall back on.
  permissions.ask = (request) => bridge.ask(request, () => new Promise(() => {}));
  desktop.client.on('session.ended', ({ reason } = {}) => {
    ended = reason || 'session ended';
    agent.controller?.abort();
    wake?.();
  });
  // A model that cannot see the screen cannot dive: said in the app instead of failing on the first step.
  blind = info?.vision === false && !provider.ownTools;
  if (pickProblem) bridge.show(pickProblem, 'error');
  if (blind) bridge.show(`${config.model} cannot see the screen. Pick a vision model in Seeker Dive's Model menu.`, 'error');
  else if (task) push(divePrompt(task));
  if (!blind && !pickProblem) bridge.show(task ? 'Starting…' : 'Ready · type or say what to do', task ? 'work' : 'idle');
  try {
    while (!ended) {
      if (!queue.length) {
        await new Promise((resolve) => (wake = resolve));
        wake = null;
        continue;
      }
      const text = queue.shift();
      reset();
      await agent.runTurn(text);
      if (ended) break;
      const said = lastText().trim();
      bridge.show(said ? said.split('\n').at(-1).slice(0, 140) : 'Done · what next?', 'idle');
    }
  } finally {
    bridge.detach();
    endDive(permissions, config);
    await desktop.close().catch(() => {});
  }
  return { ended };
}
