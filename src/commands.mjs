// Slash commands for the interactive prompt.
import { saveClipboardImage } from './images.mjs';
import { SETTINGS, saveConfig, saveProviderConfig, saveTelegramSetting } from './config.mjs';
import { isConnectionRefused } from './http.mjs';
import { serverFingerprint } from './mcp.mjs';
import { configMenu, pickList, pickMany, shownValue } from './menu.mjs';
import { apiKey, createProvider, keyPool, keyedProviders, needsKey, providerDefs } from './providers.mjs';
import { renderSkill, skillChoices } from './skills.mjs';
import { contextSize, kilo, tildify } from './ui.mjs';

const INIT_PROMPT = `Explore this project (list the root, read the README and the main manifest/config files, look at the folder structure) and then write a SEEKER.md file in the working directory. It should give a future coding session what it needs: what the project is, the tech stack, how to install / run / test / build it (exact commands), the folder layout, and conventions or gotchas visible in the code. Keep it under 80 lines and include only what you verified.`;

export const COMMANDS = [
  ['/init', 'Set up project context (writes SEEKER.md)'],
  ['/model', 'Switch provider and model (local or cloud)'],
  ['/key', 'Set the API key for a cloud provider'],
  ['/resume', 'Continue a saved session'],
  ['/rollback', 'Undo file changes: restore a checkpoint taken before SEEKER edited (/rollback diff 2, /rollback 2 src/app.js)'],
  ['/goal', 'Set a goal SEEKER keeps working on until it is done (/goal pause · resume · clear)'],
  ['/loop', 'Re-run a prompt: /loop 5m check the deploy · /loop <prompt> paces itself (--times N, --until …)'],
  ['/heartbeat', 'Re-enter this session when idle: /heartbeat every 10m <instruction>'],
  ['/cron', 'Scheduled jobs: list them, pause, resume or remove one, let one change files'],
  ['/hooks', 'Your shell hooks: see them and approve one to let it run'],
  ['/mods', 'Mods: code of your own that adds commands, a status row, panels and hooks (/mods new <name> · reload)'],
  ['/memory', 'Show what SEEKER remembers across sessions'],
  ['/curator', 'Skills SEEKER wrote itself: usage, tidy up now, pin one'],
  ['/paste', 'Send the image on the clipboard (a screenshot), with an optional message'],
  ['/config', 'Open settings'],
  ['/skills', 'List skills — run one with /<name>'],
  ['/mcp', 'Tool servers (browser, PDF, …): see them, switch one on or off'],
  ['/clear', 'Start a new conversation'],
  ['/compact', 'Summarise the conversation to free up context'],
  ['/status', 'Show model and context usage'],
  ['/review', 'Review a change without touching it: /review · staged · commit <sha> · <branch>'],
  ['/agents', 'Agents of your own: helpers with a role, a model and a set of tools'],
  ['/board', 'The task board SEEKER shares with its workers: tasks, who is on each, results'],
  ['/checklist', 'The project checklist, kept across sessions: /checklist · new <title> · add · done <id> · undo <id>'],
  ['/swarm', 'Big work by a team: /swarm <goal> plans tasks · /swarm go runs workers, a reviewer, a report'],
  ['/orch', 'Orchestrator: /orch <goal> plans tasks with a tier and a check · /orch go runs them on models by tier · /orch off'],
  ['/dive', "Work a task on this Mac's screen: /dive [dry-run|guide|drive] <task> · /dive voice on · /dive off"],
  ['/sandbox', 'Run shell commands in a sandbox that writes only in the project: on · off'],
  ['/backend', 'Where shell commands run: local · docker:<image> · ssh:<host>[:<folder>]'],
  ['/effort', 'How hard the model works on a reply: low … max (Anthropic models)'],
  ['/context', 'What fills the context: instructions, tools, messages, tool results'],
  ['/usage', 'Tokens used: total, new and cached input, output, the last 7 days'],
  ['/think', 'Toggle thinking mode · /think show prints the last reasoning in full'],
  ['/yolo', 'Toggle running edits and commands without asking'],
  ['/full', 'Toggle full access: nothing is asked, not even risky commands'],
  ['/plan', 'Plan first: SEEKER looks and proposes, changes nothing (/plan go carries it out · /plan off)'],
  ['/help', 'Show this help'],
  ['/exit', 'Quit'],
];

const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;

export function resolveModel(name, models) {
  return models.find((m) => m.name === name) ?? models.find((m) => m.name.split(':')[0] === name) ?? null;
}

// Commands that step aside for a skill of the user's own with the same name: someone who already has
// a `review` skill keeps it.
const OVERRIDABLE = new Set(['review']);

/** What a message says before the list of files sent with it from the phone (see remote.mjs). */
export const PHONE_FILES = '[Sent from the phone, saved on this Mac:]';

/** Commands, mods' commands and skills whose name starts with what has been typed so far. */
export function matchCommands(text, skills, modCommands = []) {
  if (!/^\/\S*$/.test(text)) return [];
  // A skill of the user's own named like a command that gives way to one (see OVERRIDABLE) is listed in its place.
  const replaced = new Set(skills.filter((s) => OVERRIDABLE.has(s.name) && s.source !== 'bundled').map((s) => `/${s.name}`));
  const fromMods = new Set(modCommands.map(([name]) => name));
  const all = [...COMMANDS.filter(([name]) => !replaced.has(name)), ...modCommands, ...skills.filter((s) => !fromMods.has(`/${s.name}`)).map((s) => [`/${s.name}`, s.description])];
  const typed = text.toLowerCase();
  // The name itself first, then names that begin with what is typed, then names that contain it.
  const rank = ([name]) => (name === typed ? 0 : name.startsWith(typed) ? 1 : typed.length > 2 && name.includes(typed.slice(1)) ? 2 : 3);
  return all
    .map((entry, at) => [rank(entry), at, entry])
    .filter(([r]) => r < 3)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .map(([, , entry]) => entry);
}

/** Makes `model` on `provider` the active one, now and for the next start. */
export async function switchModel(provider, model, { agent, config }) {
  const info = await provider.describe(model);
  agent.setModel(model, info, provider);
  agent.primary = null; // a model chosen by hand ends any stand-in by a backup
  agent.usedTokens = 0;
  agent.lastStats = null;
  config.provider = provider.id;
  config.model = model;
  saveConfig({ provider: provider.id, model });
  saveProviderConfig(config, provider.id, { model });
}

/** Asks for a provider's API key (typed hidden) and stores it. Returns false if the user backed out. */
async function askKey(def, { term, ui, config }) {
  if (def.env && process.env[def.env]) ui.notice(`  ${def.env} is set in your shell and takes priority over a stored key.`);
  const key = await term.ask(`Paste your ${def.label} API key (hidden) — empty to cancel${config.providers?.[def.id]?.apiKey ? ', "none" to remove the saved one' : ''}`, { mask: true });
  if (!key) return false;
  if (key.toLowerCase() === 'none') {
    saveProviderConfig(config, def.id, { apiKey: undefined });
    ui.notice(`  ${def.label} key removed.${apiKey(def, config) ? ' Another one is still in use, from your shell or its apiKeys list.' : ''}`);
    return false;
  }
  saveProviderConfig(config, def.id, { apiKey: key });
  ui.notice(`  ${def.label} key saved to ~/.seeker/config.json (readable only by you).`);
  return true;
}

/** The /key flow, also behind apiKeys in /config: pick a provider (or take the one named), then type its key. */
async function chooseKey(ctx, named = '') {
  const { agent, ui, term, config } = ctx;
  const defs = keyedProviders(config);
  if (named) {
    const def = defs.find((d) => [d.id, d.label.toLowerCase()].includes(named.toLowerCase()));
    // What was typed is not repeated: it may be a key.
    return def ? askKey(def, ctx) : ui.warn(`  That is not a provider that takes a key. One of: ${defs.map((d) => d.id).join(', ')}. Give only its name; the key is then asked for, hidden.`);
  }
  const at = await pickList({
    term,
    ui,
    title: 'Set an API key for…',
    items: defs.map((d) => ({ label: d.label, hint: apiKey(d, config) ? 'key set — will be replaced' : `no key${d.env ? ` (or export ${d.env})` : ''}` })),
    initial: Math.max(0, defs.findIndex((d) => d.id === agent.provider.id)),
  });
  if (at !== -1) await askKey(defs[at], ctx);
}

function providerStatus(def, { agent, config }) {
  const where = def.local ? 'local' : 'cloud';
  if (def.id === agent.provider.id) return `${where} · active`;
  if (def.local) return where;
  if (def.kind === 'claude-code') return `${where} · your Claude Code login and its own tools, no key`;
  if (apiKey(def, config)) return `${where} · key set`;
  return def.kind === 'anthropic' ? `${where} · needs a key (or \`ant auth login\`)` : `${where} · needs an API key`;
}

/** The /model flow: pick a provider, give its key if it needs one, pick one of the models it lists. */
async function chooseModel(ctx) {
  const { agent, ui, term, config } = ctx;
  const defs = providerDefs(config);
  const at = await pickList({
    term,
    ui,
    title: 'Where should the model run?',
    items: defs.map((d) => ({ label: d.label, hint: providerStatus(d, ctx) })),
    initial: defs.findIndex((d) => d.id === agent.provider.id),
  });
  if (at === -1) return;
  const def = defs[at];
  if (needsKey(def, config) && !(await askKey(def, ctx))) return;

  const provider = def.id === agent.provider.id ? agent.provider : createProvider(def.id, config);
  let models;
  ui.startSpinner(`Asking ${def.label} for its models`);
  try {
    models = await provider.listModels();
  } catch (err) {
    ui.stopSpinner();
    if (isConnectionRefused(err)) return ui.warn(`  ${def.label} is not running at ${config.providers?.[def.id]?.baseUrl ?? def.baseUrl ?? config.host}.`);
    return ui.warn(`  ${err.message}${def.local ? '' : '\n  Set or replace the key with /key.'}`);
  }
  ui.stopSpinner();
  if (!models.length) return ui.warn(`  ${def.label} lists no chat models.`);

  const saved = def.id === agent.provider.id ? agent.model : (config.providers?.[def.id]?.model ?? def.defaultModel);
  const index = await pickList({
    term,
    ui,
    title: `${def.label} — ${models.length} model${models.length > 1 ? 's' : ''}`,
    items: models.map((m) => ({
      label: m.name,
      hint: [m.title, m.size ? `${(m.size / 1e9).toFixed(1)} GB` : null, m.context ? `${contextSize(m.context)} context` : null, m.name === agent.model && def.id === agent.provider.id ? 'active' : null]
        .filter(Boolean)
        .join(' · '),
    })),
    initial: Math.max(0, models.findIndex((m) => m.name === saved)),
    filter: models.length > 10,
  });
  if (index === -1) return;
  await switchModel(provider, models[index].name, ctx);
  ui.notice(`  Model: ${models[index].name} via ${def.label}`);
  const servers = def.kind === 'claude-code' ? 'Anthropic, through your Claude Code login and its usage limits' : `${def.label}'s servers`;
  if (!def.local) ui.warn(`  Your messages and the files SEEKER reads are now sent to ${servers}.`);
  if (!agent.caps.tools) ui.warn('  ⚠ This model cannot call tools — it can only chat.');
}

/** Where the model's shell commands run, in words; a malformed setting says so. */
async function whereCommandsRun(config, cwd) {
  const { backendOf, describeBackend } = await import('./backend.mjs');
  try {
    return describeBackend(backendOf(config, cwd));
  } catch (err) {
    return err.message;
  }
}

/** Saves one setting and pushes it into the running session. */
export async function applySetting(key, value, ctx) {
  const { agent, ui, config, permissions } = ctx;
  if (key === 'model') {
    await switchModel(agent.provider, value, ctx);
    if (!agent.caps.tools) throw new Error(`${value} is active but cannot call tools (chat only)`);
    return;
  }
  if (SETTINGS[key]?.telegram) return saveTelegramSetting(config, SETTINGS[key].telegram, value);
  config[key] = value;
  saveConfig({ [key]: value });
  if (key === 'permissionMode') permissions.mode = value;
  // The model is told where its commands run, and the copy it is told about changes with these.
  if (key === 'backend' || key === 'backendExclude') agent.reload();
  if (key === 'autoLearn') permissions.autoLearn = value;
  if (key === 'showThinking') ui.showThinking = value;
  if (key === 'animation') {
    ui.animation = value;
    ui.startMascot();
    ui.screen?.render();
  }
}

const ago = (date) => {
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
};

/**
 * /rollback            choose a checkpoint from a list
 * /rollback 2          restore the second-newest checkpoint
 * /rollback 2 src/a.js restore one file from it
 * /rollback diff 2     show what changed since it
 */
async function rollback(given, { agent, ui, term }) {
  const { c } = ui;
  // --files: restore the files and leave the conversation as it is.
  const keepChat = given.includes('--files');
  const words = given.filter((w) => w !== '--files');
  if (agent.config.checkpoints === false) return ui.notice('  Checkpoints are off ("checkpoints": false in ~/.seeker/config.json).');
  const checkpoints = await import('./checkpoints.mjs');
  const all = await checkpoints.list(agent.cwd);
  if (!all.length) return ui.notice('  No checkpoints for this folder yet. One is taken before SEEKER first changes a file in a message.');
  const numbered = (word) => (/^\d+$/.test(word ?? '') && all[Number(word) - 1]) || null;
  const describe = (cp) => `${ago(cp.when)}${cp.files ? ` · ${cp.files} file${cp.files > 1 ? 's' : ''} +${cp.added} −${cp.removed}` : ''}`;

  if (words[0] === 'diff') {
    const cp = numbered(words[1]);
    if (!cp) return ui.warn(`  /rollback diff <number> — there are ${all.length} checkpoints`);
    const changes = await checkpoints.diff(agent.cwd, cp.id);
    if (!changes?.stat) return ui.notice(`  Nothing has changed since checkpoint ${words[1]} (${cp.reason}).`);
    ui.line(`  ${c.dim(`Since checkpoint ${words[1]} — ${cp.reason} (${ago(cp.when)}):`)}`);
    ui.line(changes.stat.split('\n').map((l) => `  ${l}`).join('\n'));
    const lines = changes.text.split('\n');
    ui.line(lines.slice(0, 80).map((l) => (l.startsWith('+') ? c.green(l) : l.startsWith('-') ? c.red(l) : c.dim(l))).join('\n'));
    if (lines.length > 80) ui.line(c.dim(`  … ${lines.length - 80} more lines`));
    return;
  }

  let cp = numbered(words[0]);
  const file = cp ? words.slice(1).join(' ') || null : null;
  if (!cp) {
    if (words.length) return ui.warn(`  /rollback <number> [file] — there are ${all.length} checkpoints; /rollback alone lists them. Add --files to keep the conversation.`);
    const at = await pickList({ term, ui, title: 'Restore the folder to how it was…', items: all.map((x, i) => ({ label: `${i + 1}. ${x.reason}`, hint: describe(x) })) });
    if (at === -1) return;
    cp = all[at];
  }
  const result = await checkpoints.restore(agent.cwd, cp.id, file);
  if (!result.ok) return ui.warn(`  ${result.error}`);
  ui.notice(`  ↩ Restored ${file ?? 'the folder'} to checkpoint ${cp.short} (${cp.reason}, ${ago(cp.when)}).${result.removed.length ? ` Removed ${result.removed.length} file${result.removed.length > 1 ? 's' : ''} created since.` : ''}`);
  if (result.saved) ui.notice('  The state from just before this rollback is now the newest checkpoint, so it can be undone with /rollback 1.');

  // Undoing a rollback gives back the part of the conversation that rollback took away.
  if (!file && agent.rewound?.id === cp.id) {
    agent.messages.push(...agent.rewound.messages);
    ui.notice(`  The conversation is back as well (${agent.rewound.messages.length} message${agent.rewound.messages.length === 1 ? '' : 's'}).`);
    agent.rewound = null;
    agent.usedTokens = 0;
    return;
  }
  // The whole folder went back to before a message: so does the conversation, to before that message,
  // unless it was asked to stay. The model then no longer remembers changes that no longer exist.
  const at = file || keepChat ? -1 : agent.messages.findLastIndex((m) => m.role === 'user' && m.checkpoint === cp.id);
  if (at >= 0) {
    const removed = agent.messages.splice(at);
    agent.rewound = result.saved ? { id: result.saved, messages: removed } : null;
    agent.usedTokens = 0;
    const asked = removed[0].content.replace(/\s+/g, ' ').trim();
    ui.notice(`  The conversation went back too, to before "${asked.length > 60 ? `${asked.slice(0, 60)}…` : asked}" (${removed.length} message${removed.length === 1 ? '' : 's'}). /rollback ${cp ? all.indexOf(cp) + 1 : ''} --files keeps the conversation.`);
    return;
  }
  // The model still believes what it read and wrote after that point; it is told otherwise.
  if (agent.messages.length) {
    agent.messages.push(
      { role: 'user', content: `[The user rolled ${file ? `the file ${file}` : 'the working folder'} back to a checkpoint taken ${ago(cp.when)} ("${cp.reason}"). Changes made to ${file ? 'it' : 'files'} after that point are no longer on disk. Read a file again before relying on what you remember of it.]` },
      { role: 'assistant', content: 'Understood. I will re-read files before relying on their earlier contents.' },
    );
  }
}

/**
 * @returns {Promise<'exit' | { prompt: string, label?: string } | void>} `prompt` means: run this as the next user message.
 */
export async function runCommand(input, ctx) {
  const { agent, ui, term, config, permissions, session, hub } = ctx;
  const [name, ...rest] = input.slice(1).trim().split(/\s+/);
  // What follows the command as it was written: a note on more lines (files sent from the phone) keeps its lines.
  const arg = input.slice(1).trim().slice(name.length).trim();
  const { c } = ui;
  const apply = (k, v) => applySetting(k, v, ctx);

  switch (name.toLowerCase()) {
    case 'help':
    case '?':
      for (const [cmd, text] of COMMANDS) ui.line(`  ${c.accent(cmd.padEnd(12))} ${text}`);
      ui.line(`  ${c.accent('!command'.padEnd(12))} Run a shell command yourself`);
      ui.line(`\n  ${c.dim('Alt+Enter (or a trailing \\) starts a new line · ↑↓ recalls earlier messages · Tab completes a command')}`);
      return;

    case 'exit':
    case 'quit':
    case 'q':
      return 'exit';

    case 'clear':
    case 'new':
      agent.messages = [];
      agent.state.todos = [];
      agent.board.clear();
      agent.swarm = null;
      agent.orch = null;
      if (permissions.dive) (await import('./dive.mjs')).endDive(permissions, config);
      agent.usedTokens = 0;
      session.startNew();
      ui.notice('  Started a new conversation.');
      return;

    case 'compact':
      if (!(await agent.compact())) ui.notice('  Nothing to summarise yet.');
      return;

    case 'ctx':
    case 'status': {
      if (arg) {
        const n = SETTINGS.numCtx.parse(arg);
        if (n === undefined) return ui.warn('  /ctx needs a token count of at least 2048');
        if (agent.provider.kind === 'ollama') await apply('numCtx', n);
        else saveProviderConfig(config, agent.provider.id, { contextWindow: n });
      }
      const used = agent.contextTokens();
      const limit = agent.contextLimit();
      ui.line(`  ${c.dim('provider')} ${agent.provider.label} ${c.dim(agent.provider.local ? '(local)' : '(cloud)')}`);
      ui.line(`  ${c.dim('model   ')} ${agent.model}`);
      ui.line(`  ${c.dim('context ')} ${kilo(used)} / ${contextSize(limit)} tokens (${Math.round((used / limit) * 100)}%)`);
      ui.line(`  ${c.dim('thinking')} ${config.think && agent.caps.thinking ? 'on' : 'off'}`);
      ui.line(`  ${c.dim('images  ')} ${agent.provider.ownTools || agent.caps.vision ? 'yes' : 'no, this model cannot see images'}`);
      ui.line(`  ${c.dim('approval')} ${permissions.planning ? 'plan mode: nothing is changed until /plan go' : permissions.mode === 'full' ? 'full access: nothing is asked' : permissions.mode === 'auto' ? 'automatic (YOLO)' : 'ask first'}`);
      {
        const { fallbackChain } = await import('./failover.mjs');
        const chain = fallbackChain(config);
        const keys = ['openai', 'anthropic'].includes(agent.provider.kind) ? keyPool(agent.provider, config).summary() : null;
        if (keys?.total > 1) ui.line(`  ${c.dim('api keys')} ${keys.total}${keys.resting ? ` (${keys.resting} resting after being turned away)` : ''}`);
        ui.line(`  ${c.dim('fallback')} ${chain.length ? chain.map((f) => `${f.model} via ${f.provider}`).join(' → ') : c.dim('none — add "fallback" to ~/.seeker/config.json')}`);
        if (agent.primary) ui.line(`  ${c.dim('        ')} ${c.yellow(`standing in for ${agent.primary.model} via ${agent.primary.provider.label}`)}`);
        ui.line(`  ${c.dim('undo    ')} ${config.checkpoints === false ? 'checkpoints off' : 'checkpoints on (/rollback)'}`);
        ui.line(`  ${c.dim('sandbox ')} ${config.sandbox ? 'on: shell commands write only in the project' : 'off'}`);
        ui.line(`  ${c.dim('commands')} run on ${await whereCommandsRun(config, agent.cwd)}`);
      }
      return;
    }

    case 'think':
      if (arg === 'show') {
        if (!ui.showLastThought?.()) ui.notice('  No reasoning to show yet: the model has not written any in this session.');
        return;
      }
      if (!agent.caps.thinking) return ui.warn(`  ${agent.model} has no thinking mode`);
      await apply('think', !config.think);
      ui.notice(`  Thinking mode ${config.think ? 'on' : 'off'}.`);
      return;

    case 'review': {
      // A skill of your own named review replaces the built-in one.
      const own = agent.skills.find((s) => s.name === 'review' && s.source !== 'bundled');
      if (own) {
        import('./skill-manage.mjs').then((m) => m.recordUse(own.name), () => {});
        return { prompt: renderSkill(own, arg), label: `/review${arg ? ` ${arg}` : ''}` };
      }
      const { REVIEWING, reviewPrompt, reviewTarget } = await import('./code-review.mjs');
      const target = await reviewTarget(agent.cwd, rest);
      if (target.error) return ui.notice(`  ${target.error}`);
      const lines = target.diff.split('\n').filter((l) => /^[+-](?![+-]{2} )/.test(l)).length;
      ui.notice(`  Reviewing ${target.label}: ${lines} changed line${lines === 1 ? '' : 's'}${target.untracked.length ? `, ${target.untracked.length} new file${target.untracked.length === 1 ? '' : 's'}` : ''}. Nothing will be changed.`);
      // The turn that follows may only look, whatever the approval mode is.
      agent.lookOnlyNext = REVIEWING;
      return { prompt: reviewPrompt(target), label: `/review${arg ? ` ${arg}` : ''}` };
    }

    case 'agents': {
      const { AGENTS_DIR, loadAgents, projectAgentsDir } = await import('./agents.mjs');
      // Read again, so a file added just now can be used by name. The instructions the model already has are
      // left as they are: rewriting them mid-conversation would throw away what the provider has cached.
      agent.agents = loadAgents(agent.cwd);
      if (!agent.agents.length) {
        ui.notice(`  No agents yet. An agent is a file: ${AGENTS_DIR}/<name>.md (yours) or ${projectAgentsDir(agent.cwd)}/<name>.md (this project's).`);
        return ui.notice('  It starts with ---, then name:, description:, optionally model: and tools:, then ---, then the helper\'s instructions. See the README.');
      }
      const wide = Math.max(...agent.agents.map((a) => a.name.length));
      for (const a of agent.agents) {
        ui.line(`  ${c.accent(a.name.padEnd(wide))}  ${a.description}`);
        ui.line(`  ${' '.repeat(wide)}  ${c.dim([a.source === 'project' ? 'this project' : 'yours', a.model ? `model ${a.model}` : 'the model helpers run on', a.tools ? `tools: ${a.tools.join(', ')}` : 'all tools a helper has'].join(' · '))}`);
      }
      ui.line(`  ${c.dim('SEEKER hands work to one through its task tool. Ask for it by name: "have the reviewer look at this change".')}`);
      return;
    }

    case 'board': {
      const { BOARD_MARK } = await import('./board.mjs');
      const board = agent.board;
      if (board.empty) return ui.notice('  The board is empty. SEEKER puts tasks on it when it splits big work between workers ("split this into tasks and use workers").');
      const counts = board.counts();
      ui.line(`  ${c.dim(Object.entries(counts).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(' · '))}`);
      for (const t of board.tasks) {
        const status = board.statusOf(t);
        const mark = status === 'done' ? c.green(BOARD_MARK[status]) : status === 'failed' || status === 'blocked' ? c.yellow(BOARD_MARK[status]) : BOARD_MARK[status];
        ui.line(`  ${mark} ${c.accent(t.id)} ${t.title}${t.deps.length ? c.dim(` (after ${t.deps.join(', ')})`) : ''}${t.owner ? c.dim(` — ${t.owner}`) : ''}`);
        if (t.result) ui.line(`      ${c.dim(t.result.split('\n')[0].slice(0, 160))}`);
      }
      if (board.notes.length) ui.line(`  ${c.dim(`${board.notes.length} note(s); SEEKER sees them with the tasks.`)}`);
      return;
    }

    case 'checklist':
      return checklistCommand(rest, arg, ctx);

    case 'backend': {
      const { LOCAL, backendOf, checkBackend, describeBackend, parseBackend } = await import('./backend.mjs');
      const given = rest.join(' ').trim();
      if (given) {
        const value = parseBackend(given);
        if (value === undefined) return ui.warn('  /backend local | docker:<image> | ssh:<host>[:<folder>]   e.g. docker:node:22, ssh:me@build-box:work/app');
        if (value !== LOCAL) {
          const backend = backendOf({ ...config, backend: value }, agent.cwd);
          ui.line(`  ${c.dim('Checking…')}`);
          const check = await checkBackend(backend);
          if (!check.ok) return ui.warn(`  Not switched: ${check.detail}`);
          ui.line(`  ${c.dim(check.detail)}`);
        }
        await apply('backend', value);
        return ui.notice(value === LOCAL ? '  Shell commands run on this machine again.' : `  Shell commands now run on ${describeBackend(backendOf(config, agent.cwd))}. Approvals are asked as before.`);
      }
      ui.line(`  ${c.dim('backend')} ${parseBackend(config.backend ?? LOCAL) ?? config.backend}`);
      ui.line(`  ${c.dim('runs on')} ${await whereCommandsRun(config, agent.cwd)}`);
      ui.line(`  ${c.dim('/backend docker:<image> runs each command in a fresh container with the project mounted; /backend ssh:<host>[:<folder>] runs it on another machine with the project copied there and back. Your own !commands, and a provider that runs its own tools (Claude Code), stay on this machine.')}`);
      return;
    }

    case 'sandbox': {
      const { NO_SANDBOX, sandboxAvailable, sandboxKind, writablePlaces } = await import('./sandbox.mjs');
      const word = (rest[0] ?? '').toLowerCase();
      if (word === 'on' || word === 'off') {
        if (word === 'on' && !sandboxAvailable()) return ui.warn(`  Shell commands cannot be sandboxed here: ${NO_SANDBOX}.`);
        await apply('sandbox', word === 'on');
        return ui.notice(word === 'on' ? `  Sandbox on: shell commands write only in the project, the temporary folders and the package caches, and ${config.sandboxNetwork === true ? 'may use the network' : 'reach no network beyond this machine (/config sandboxNetwork on allows it)'}. Approvals are asked as before.` : '  Sandbox off: shell commands run with your own access.');
      }
      if (word) return ui.warn('  /sandbox on | off');
      ui.line(`  ${c.dim('sandbox')} ${config.sandbox ? 'on' : 'off'}${sandboxAvailable() ? c.dim(` (${sandboxKind() === 'bwrap' ? 'bubblewrap' : 'Seatbelt'})`) : c.yellow(' — not available: ' + NO_SANDBOX)}`);
      if (config.sandbox && sandboxAvailable()) {
        ui.line(`  ${c.dim('network')} ${config.sandboxNetwork === true ? 'allowed' : 'this machine only'}`);
        ui.line(`  ${c.dim('writes ')} ${writablePlaces(agent.cwd, { write: config.sandboxWrite ?? [] }).join('\n          ')}`);
      }
      if ((config.backend ?? 'local') !== 'local') ui.line(`  ${c.yellow(`Commands run on ${await whereCommandsRun(config, agent.cwd)}: that is their guard instead; the sandbox here applies only its network setting there.`)}`);
      ui.line(`  ${c.dim('It covers the shell commands SEEKER starts — not the tools of a provider that runs its own (Claude Code), and not your own !commands.')}`);
      return;
    }

    case 'effort': {
      const levels = agent.info?.effort ?? [];
      const said = (level) => level || 'the model\'s default';
      if (!arg) {
        ui.line(`  ${c.dim('effort ')} ${said(config.effort)}`);
        ui.line(`  ${c.dim(levels.length ? `${agent.model} takes: ${levels.join(', ')}. /effort <level> sets it, /effort default clears it.` : `${agent.model} has no effort setting; it applies to Anthropic models that offer one.`)}`);
        return;
      }
      const value = SETTINGS.effort.parse(arg);
      if (value === undefined) return ui.warn('  /effort low | medium | high | xhigh | max | default');
      await apply('effort', value);
      ui.notice(`  Effort: ${said(value)}.`);
      if (value && !levels.length) ui.warn(`  ${agent.model} has no effort setting, so nothing changes until a model that has one is chosen.`);
      else if (value && !levels.includes(value)) ui.warn(`  ${agent.model} does not offer "${value}"; the nearest lower level it has is used.`);
      // The level is part of the request the provider caches against.
      if (levels.length && agent.messages.length) ui.notice('  The next message is read by the provider without its cache, once.');
      return;
    }

    case 'context': {
      const b = agent.contextBreakdown();
      const share = (n) => `${((n / b.limit) * 100).toFixed(n / b.limit < 0.1 ? 1 : 0)}%`;
      const wide = Math.max(...b.parts.map((p) => p.label.length));
      ui.line(`  ${c.bold(`${kilo(b.used)} of ${contextSize(b.limit)} tokens`)} ${c.dim(`(${share(b.used)}) · ${b.messages} message${b.messages === 1 ? '' : 's'}`)}`);
      for (const p of b.parts) {
        const cells = Math.max(p.tokens ? 1 : 0, Math.round((p.tokens / b.limit) * 30));
        ui.line(`  ${p.label.padEnd(wide)}  ${kilo(p.tokens).padStart(7)}  ${share(p.tokens).padStart(5)}  ${c.accent('█'.repeat(cells))}`);
      }
      const free = Math.max(0, b.limit - b.used);
      ui.line(`  ${c.dim(`${'Free'.padEnd(wide)}  ${kilo(free).padStart(7)}  ${share(free).padStart(5)}`)}`);
      ui.line(`  ${c.dim(b.used >= b.ceiling ? `Over ${kilo(b.ceiling)}: the conversation is summarised at the next step.` : `Summarised at ${kilo(b.ceiling)} tokens (${kilo(b.ceiling - b.used)} to go). /compact does it now.`)}`);
      ui.line(`  ${c.dim('Sizes are estimates from the text; the total uses the model\'s own count when it has one.')}`);
      return;
    }

    case 'usage': {
      const { usageSummary } = await import('./usage.mjs');
      const { view, compact, percent, dayLabel, approx, chargedPart, costKind } = await import('../remote-server/public/usage.js');
      const v = view(usageSummary(), { range: '7' });
      if (v.empty) return ui.notice('  No token usage recorded yet. Counts appear after the first reply of a model.');
      const t = v.lifetime;
      ui.line(`  ${c.bold(`${compact(t.total)} tokens`)} ${c.dim(`(${t.total.toLocaleString()})${v.sinceDay ? ` since ${v.sinceDay}` : ''}`)}`);
      ui.line(`  ${c.dim('new input   ')} ${compact(t.newInput).padStart(8)}`);
      ui.line(`  ${c.dim('cached input')} ${(t.cacheRatio == null ? '—' : compact(t.cachedInput)).padStart(8)}  ${c.dim(t.cacheRatio == null ? 'not reported by the provider' : `${percent(t.cacheRatio)} of input${t.partial ? ' that reports its cache' : ''}`)}`);
      if (t.written) ui.line(`  ${c.dim('cache writes')} ${compact(t.written).padStart(8)}  ${c.dim('part of new input')}`);
      ui.line(`  ${c.dim('output      ')} ${compact(t.output).padStart(8)}`);
      ui.line(`  ${c.dim('replies     ')} ${t.replies.toLocaleString().padStart(8)}`);
      if (v.lifetimeCost.usd != null) {
        const cost = v.lifetimeCost;
        const kind = cost.charged > 0 && cost.usd - cost.charged <= 1e-9 ? 'estimated charges' : 'at API prices';
        const notes = [kind, chargedPart(cost), cost.unpriced && `${compact(cost.unpriced)} tokens without a price left out`].filter(Boolean).join('; ');
        ui.line(`  ${c.dim('cost        ')} ${approx(cost.usd).padStart(8)}  ${c.dim(notes)}`);
      }
      ui.line('');
      const top = Math.max(1, ...v.days.map((d) => d.counts?.total ?? 0));
      for (const d of [...v.days].reverse()) {
        const label = dayLabel(d.day, v.today).padEnd(12);
        if (d.coverage === 'unavailable') ui.line(`  ${c.dim(`${label} not recorded`)}`);
        else ui.line(`  ${label} ${compact(d.counts.total).padStart(8)}  ${c.accent('█'.repeat(d.counts.total ? Math.max(1, Math.round((d.counts.total / top) * 24)) : 0))}`);
      }
      // By model, over everything counted (the phone also splits each range).
      const { byModel, modelName, sharePercent } = await import('../remote-server/public/usage.js');
      const { models, unattributed } = byModel([usageSummary().total]);
      if (models.length || unattributed) {
        const { providerDefs } = await import('./providers.mjs');
        const labels = new Map(providerDefs(config).map((p) => [p.id, p.label]));
        const rows = [...models.map((m) => [modelName(m.model), `${labels.get(m.provider) ?? m.provider}${m.local ? ', local' : ''}`, m]), ...(unattributed ? [['not attributed', 'before per-model counting', unattributed]] : [])];
        const wide = Math.min(32, Math.max(...rows.map(([n]) => n.length)));
        ui.line('');
        ui.line(`  ${c.bold('By model')} ${c.dim('since counting began')}`);
        for (const [n, sub, m] of rows) {
          const cache = `${m.counts.cacheRatio == null ? '' : `  ${percent(m.counts.cacheRatio)} cached`}${m.usd != null && !m.local ? `  ${approx(m.usd)} ${costKind(m.provider)}` : ''}`;
          ui.line(`  ${(n.length > wide ? `${n.slice(0, wide - 1)}…` : n).padEnd(wide)} ${compact(m.counts.total).padStart(8)} ${sharePercent(m.share).padStart(6)}  ${c.dim(`${sub}${cache}`)}`);
        }
      }
      ui.line(`  ${c.dim('Counted on this machine (~/.seeker/usage.json). ≈ amounts are estimates: Claude Code at API list prices (a subscription is not charged per token), other providers their estimated charge. The provider\'s dashboard is the bill.')}`);
      return;
    }

    case 'plan': {
      const word = (rest[0] ?? '').toLowerCase();
      if (['go', 'run', 'approve', 'yes'].includes(word)) {
        if (!permissions.planning) return ui.notice('  Plan mode is off. /plan turns it on.');
        permissions.planning = false;
        // A plan made by /swarm is carried out the swarm's way: workers, a reviewer, a report.
        if (agent.swarm) return runSwarm(ctx);
        // One made by /orch, by the orchestrator: code runs the tasks and their checks.
        if (agent.orch?.state === 'planning') return runOrch(ctx);
        ui.notice('  Plan approved: SEEKER carries it out now, asking as usual.');
        return { prompt: 'The plan is approved. Carry it out now.' };
      }
      permissions.planning = word === 'off' ? false : word === 'on' ? true : !permissions.planning;
      if (!permissions.planning) agent.swarm = null;
      if (!permissions.planning && agent.orch?.state === 'planning') agent.orch = null;
      ui.notice(permissions.planning ? '  Plan mode on: SEEKER looks and proposes; nothing is changed or run. /plan go carries the plan out, /plan off leaves.' : '  Plan mode off.');
      ui.screen?.render();
      return;
    }

    case 'swarm': {
      const word = (rest[0] ?? '').toLowerCase();
      const { SWARM_HELP, swarmPlanPrompt } = await import('./swarm.mjs');
      if (!arg) return ui.notice(agent.swarm ? `  Planning a swarm for: ${agent.swarm.goal}\n${SWARM_HELP}` : SWARM_HELP);
      if (rest.length === 1 && ['go', 'run', 'approve', 'yes'].includes(word)) {
        if (!agent.swarm || !permissions.planning) return ui.notice('  No swarm plan to approve. /swarm <goal> makes one.');
        permissions.planning = false;
        return runSwarm(ctx);
      }
      if (rest.length === 1 && ['off', 'cancel', 'stop'].includes(word)) {
        if (!agent.swarm) return ui.notice('  No swarm is being planned.');
        agent.swarm = null;
        permissions.planning = false;
        ui.screen?.render();
        return ui.notice('  Swarm cancelled; plan mode off. Nothing was changed.');
      }
      agent.swarm = { goal: arg };
      agent.orch = null;
      permissions.planning = true;
      ui.screen?.render();
      ui.notice('  Swarm: SEEKER plans the tasks and changes nothing. /swarm go starts the workers, /swarm off cancels.');
      return { prompt: swarmPlanPrompt(arg), label: `/swarm ${arg}` };
    }

    case 'orch':
    case 'orchestrate': {
      const word = (rest[0] ?? '').toLowerCase();
      const { ORCH_HELP, orchPlanPrompt, orchProjects } = await import('./orchestrator.mjs');
      if (!arg) return ui.notice(agent.orch?.state === 'planning' ? `  Planning an orchestration for: ${agent.orch.goal}\n${ORCH_HELP}` : ORCH_HELP);
      if (rest.length === 1 && ['go', 'run', 'approve', 'yes'].includes(word)) {
        if (agent.orch?.state !== 'planning' || !permissions.planning) return ui.notice('  No orchestration plan to approve. /orch <goal> makes one.');
        return runOrch(ctx);
      }
      // After a run, "retry <task>" tries a failed task again, with what the user adds; the tasks done stay
      // done. At any other time those words start a new goal.
      if (word === 'retry' && rest.length >= 2 && agent.orch?.state === 'done') {
        let task;
        try {
          task = agent.board.reset(rest[1], rest.slice(2).join(' '));
        } catch (err) {
          return ui.notice(`  ${err.message}`);
        }
        agent.orch = { ...agent.orch, state: 'approved', resume: true };
        ui.notice(`  ${task.id} goes back to the workers${rest.length > 2 ? ', with your note' : ''}; the tasks that waited for it follow.`);
        return { prompt: `Run the approved orchestration again for: ${agent.orch.goal} (${task.id} is retried)`, label: `/orch retry ${task.id}` };
      }
      if (rest.length === 1 && ['off', 'cancel', 'stop'].includes(word)) {
        if (agent.orch?.state !== 'planning') return ui.notice('  No orchestration is being planned.');
        agent.orch = null;
        permissions.planning = false;
        ui.screen?.render();
        return ui.notice('  Orchestration cancelled; plan mode off. Nothing was changed.');
      }
      agent.swarm = null;
      agent.orch = { goal: arg, state: 'planning' };
      permissions.planning = true;
      ui.screen?.render();
      ui.notice('  Orchestrator: SEEKER plans the tasks, each with a tier and a check, and changes nothing. /orch go runs it, /orch off cancels.');
      const projects = orchProjects(config, agent.cwd ?? process.cwd());
      if (projects.length > 1) ui.notice(`  Projects it may work in: ${projects.map((p) => p.name).join(', ')} (orchProjects).`);
      return { prompt: orchPlanPrompt(arg, projects), label: `/orch ${arg}` };
    }

    case 'dive': {
      const { DIVE_HELP, beginDive, describeDive, describeVoice, divePrompt, endDive, newDive, parseDive, parseVoice, voiceOf } = await import('./dive.mjs');
      const { desktopEnabled } = await import('./desktop.mjs');
      const word = (rest[0] ?? '').toLowerCase();
      if (word === 'voice' && rest.length <= 2) {
        const setting = parseVoice(rest[1] ?? 'on');
        if (!setting) return ui.warn('  /dive voice on|speak|listen|off');
        if (!permissions.dive) return ui.notice(`  No dive is on. Start one with /dive <task>; diveVoice in /config gives every dive a voice (now ${config.diveVoice ?? 'off'}).`);
        permissions.dive.voice = voiceOf(setting);
        ui.screen?.render();
        return ui.notice(`  Dive voice: ${describeVoice(permissions.dive.voice)}.${permissions.dive.voice.listen ? ' Type anything to stop the voice and the listening; say "stop" to end the dive.' : ''}`);
      }
      if (['off', 'stop', 'end'].includes(word) && rest.length === 1) {
        if (!permissions.dive) return ui.notice('  No dive is on.');
        const record = endDive(permissions, config);
        ui.screen?.render();
        return ui.notice(`  Dive off.${config.desktop ? '' : ' The screen tools are put away.'}${record?.spans && Object.keys(record.spans).length ? `\n  Timings (P50): ${(await import('./dive/telemetry.mjs')).describeTimings(record)}` : ''}`);
      }
      if (['status', 'timings', 'stats'].includes(word) && rest.length === 1) {
        if (!permissions.dive) return ui.notice('  No dive is on.');
        const { describeTimings, telemetry } = await import('./dive/telemetry.mjs');
        const t = telemetry();
        return ui.notice(`  Dive on (${describeDive(permissions.dive)}).\n  Timings: ${t ? describeTimings(t.summary()) : 'not measured'}`);
      }
      // Recipes, preferences, the audit and the display (V4): src/dive/recipes.mjs, memory.mjs, audit.mjs.
      const handled = await diveExtras(word, rest, { agent, ui, config, permissions, arg });
      if (handled !== undefined) return handled;
      const { mode, task } = parseDive(arg, config.diveMode);
      if (!task) return ui.notice(permissions.dive ? `  Dive on (${describeDive(permissions.dive)}).\n${DIVE_HELP}` : DIVE_HELP);
      if (!desktopEnabled({ desktop: true })) return ui.warn('  /dive works on macOS only.');
      if (!agent.caps.vision && !agent.provider.ownTools) return ui.warn(`  ${agent.model} cannot see images, so it cannot look at the screen. Switch to a vision model with /model.`);
      if (permissions.planning) return ui.warn('  Plan mode is on: /plan off first, or use /dive dry-run, which only writes the steps.');
      {
        // The local profile never puts a dive's screen in front of a cloud model (V3-09).
        const { profileRefusal } = await import('./dive/capabilities.mjs');
        const { providerDefs } = await import('./providers.mjs');
        const prefix = String(config.diveModel ?? '').includes(':') ? String(config.diveModel).split(':')[0] : null;
        const diveProvider = prefix ? providerDefs(config).find((p) => p.id === prefix) ?? null : null;
        const refused = profileRefusal(config.diveProfile ?? 'balanced', { provider: agent.provider, diveProvider });
        if (refused) return ui.warn(`  ${refused}`);
      }
      if (permissions.dive) endDive(permissions, config);
      permissions.dive = newDive(mode, config.diveMaxSteps ?? 30, voiceOf(config.diveVoice));
      beginDive(permissions.dive, { config, agent });
      // The engine that sees and drives the screen (diveEngine, src/dive/engine.mjs): chosen once, for the whole dive.
      if ((config.diveEngine ?? 'legacy') !== 'legacy') {
        const { useEngine } = await import('./dive/engine.mjs');
        try {
          const { notice } = await useEngine(config, { mode });
          if (notice) ui.warn(`  ${notice}`);
        } catch (err) {
          endDive(permissions, config);
          return ui.warn(`  The native dive engine could not start: ${err.message}. Set diveEngine to auto or legacy in /config to dive without it.`);
        }
      }
      ui.screen?.render();
      const { parseHotkey } = await import('./dive-overlay.mjs');
      const hotkey = config.diveHotkey === 'off' ? null : parseHotkey(config.diveHotkey ?? 'ctrl+option+d');
      ui.notice(`  Dive on: ${describeDive(permissions.dive)}. Esc stops a step${hotkey ? ` (${hotkey.label} from any app, which also brings SEEKER back)` : ''}, /dive off ends it.${mode === 'drive' ? ' Moving the mouse yourself makes SEEKER stop and ask.' : ''}`);
      return { prompt: divePrompt(task), label: `/dive ${arg}` };
    }

    case 'yolo':
      permissions.mode = permissions.mode === 'auto' ? 'ask' : 'auto';
      ui.notice(
        permissions.mode === 'auto'
          ? '  YOLO on: edits and commands run without asking (risky commands are still confirmed).'
          : '  YOLO off: SEEKER asks before editing files or running commands.',
      );
      return;

    case 'full':
      permissions.mode = permissions.mode === 'full' ? 'ask' : 'full';
      ui.screen?.render();
      if (permissions.mode === 'full') ui.warn('  Full access on: nothing is asked any more — risky commands, files outside the project and secret files run too. /full again turns it off.');
      else ui.notice('  Full access off: SEEKER asks before editing files or running commands.');
      return;

    case 'init':
      return { prompt: INIT_PROMPT, label: '/init' };

    case 'paste': {
      let file;
      try {
        file = saveClipboardImage();
      } catch (err) {
        return ui.warn(`  ${err.message}`);
      }
      return { prompt: `${arg || 'Look at this image.'} "${file}"` };
    }

    case 'provider':
    case 'model': {
      if (!arg) return chooseModel(ctx);
      const models = await agent.provider.listModels();
      const picked = resolveModel(arg, models);
      if (!picked) {
        const hint = agent.provider.kind === 'ollama' ? `run: ollama pull ${arg}` : 'type /model to pick from the list';
        return ui.warn(`  "${arg}" is not a model on ${agent.provider.label} — ${hint}`);
      }
      try {
        await apply('model', picked.name);
        ui.notice(`  Model: ${picked.name} via ${agent.provider.label}`);
      } catch (err) {
        ui.warn(`  ⚠ ${err.message}`);
      }
      return;
    }

    case 'key': {
      await chooseKey(ctx);
      return;
    }

    case 'resume': {
      const saved = session.list();
      if (!saved.length) return ui.notice('  No saved sessions for this folder yet.');
      const index = await pickList({
        term,
        ui,
        title: 'Continue a session',
        items: saved.map((s) => ({ label: s.preview, hint: `${s.when} · ${s.count} messages` })),
      });
      if (index === -1) return;
      const messages = session.load(saved[index].file);
      if (!messages) return ui.warn('  That session could not be read.');
      agent.messages = messages;
      agent.usedTokens = 0;
      ui.notice(`  Resumed: ${saved[index].preview} (${messages.length} messages)`);
      return;
    }

    case 'mcp': {
      const servers = hub.status();
      if (!servers.length) {
        ui.line(`  ${c.dim('No MCP servers are set up. Add them under "mcpServers" in ~/.seeker/config.json (or .seeker/mcp.json in a project):')}`);
        ui.line('    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] }');
        return;
      }
      if (agent.provider.ownTools) ui.notice(`  ${agent.provider.label} runs its own tools; these servers are used with the other providers.`);
      const describe = (s) => (s.status === 'ready' ? `on · ${s.tools} tools` : s.status === 'failed' ? `failed · ${s.error}` : s.status === 'disabled' ? 'off' : s.status === 'untrusted' ? 'from this project · not approved' : s.status);
      const at = await pickList({ term, ui, title: 'Tool servers — Enter switches one on or off', items: servers.map((s) => ({ label: s.name, hint: describe(s) })) });
      if (at === -1) return;
      const { name, status } = servers[at];
      const entry = hub.servers.get(name);
      const turnOn = status !== 'ready';
      if (entry.config.untrusted) {
        // Show exactly what would run before anything does.
        const { command, args = [], env, url } = entry.config;
        ui.line(`  ${c.dim(`${name} is defined by this project (.seeker/mcp.json), not by you. Starting it runs:`)}`);
        ui.line(`    ${url ? url : [command, ...args].join(' ')}`);
        if (env && Object.keys(env).length) ui.line(`    ${c.dim(`with ${Object.keys(env).join(', ')} set`)}`);
        const choice = await pickList({ term, ui, title: `Trust ${name} in this folder?`, items: [{ label: 'No, leave it off' }, { label: 'Yes, start it now and from now on' }] });
        if (choice !== 1) return ui.notice(`  ${name} left off.`);
        const { untrusted, ...rest } = entry.config;
        config.trustedMcp = [...new Set([...(config.trustedMcp ?? []), serverFingerprint(agent.cwd, name, rest)])];
        saveConfig({ trustedMcp: config.trustedMcp });
        entry.config = rest;
      }
      // Remembered for next time, but only for servers that come from the user's own config.
      if (config.mcpServers?.[name]) {
        const { disabled, ...rest } = config.mcpServers[name];
        config.mcpServers = { ...config.mcpServers, [name]: turnOn ? rest : { ...rest, disabled: true } };
        saveConfig({ mcpServers: config.mcpServers });
        entry.config = config.mcpServers[name];
      }
      if (!turnOn) {
        await hub.disconnect(name);
        entry.status = 'disabled';
        return ui.notice(`  ${name} switched off.`);
      }
      ui.startSpinner(`Starting ${name}`);
      const result = await hub.connect(name);
      ui.stopSpinner();
      if (result === 'ready') ui.notice(`  ${name} is on: ${entry.tools.length} tools, named mcp__${name}__…`);
      else ui.warn(`  ${name} could not start: ${entry.error}`);
      return;
    }

    case 'skill':
    case 'skills': {
      agent.reload();
      if (!agent.skills.length) {
        ui.line(`  ${c.dim('No skills yet. Create one:')}`);
        ui.line(`    ~/.seeker/skills/<name>/SKILL.md      ${c.dim('available in every project')}`);
        ui.line(`    .seeker/skills/<name>/SKILL.md        ${c.dim('this project only')}`);
        ui.line(`  ${c.dim('The file needs `name` and `description` frontmatter, then the instructions.')}`);
        return;
      }
      const at = await pickList({
        term,
        ui,
        title: `Skills — ${agent.skills.length}`,
        items: agent.skills.map((s) => ({ label: `/${s.name}`, hint: s.description })),
        filter: agent.skills.length > 10,
      });
      if (at === -1) return;
      const picked = agent.skills[at];
      import('./skill-manage.mjs').then((m) => m.recordUse(picked.name), () => {});
      ui.notice(`  Running /${picked.name}`);
      return { prompt: renderSkill(picked, arg), label: `/${picked.name}` };
    }

    case 'configure':
    case 'settings':
    case 'config': {
      const [key, ...valueParts] = rest;
      if (!key) {
        const modelNames = await agent.provider.listModels().then((list) => list.map((m) => m.name), () => [agent.model]);
        await configMenu({ term, ui, config, modelNames, apply, open: () => chooseKey(ctx) });
        return;
      }
      const setting = SETTINGS[key];
      if (!setting) return ui.warn(`  Unknown setting: ${key} — type /config to open the menu`);
      if (key === 'model') return runCommand(`/model ${valueParts.join(' ')}`, ctx);
      if (key === 'apiKeys') return void (await chooseKey(ctx, valueParts.join(' ')));
      let given = valueParts.join(' ');
      if (setting.secret && !['none', 'off', '-'].includes(given.toLowerCase())) {
        // Typed on the command line it would stay on the screen, so it is always asked for hidden.
        if (given) ui.warn(`  ${key} is not taken from the command line, where it stays readable. Paste it below instead.`);
        given = await term?.ask(`${key} (hidden) — empty to cancel`, { mask: true });
        if (!given) return;
      }
      const value = setting.parse(given);
      if (value === undefined) return ui.warn(`  Not a valid value for ${key} (${setting.help})`);
      await apply(key, value);
      ui.notice(`  ${key} = ${setting.telegram ? shownValue(key, config) : value} (saved)`);
      if (setting.telegram) ui.notice('  Start `seeker gateway` in the project folder to use it; one that is already running has to be restarted.');
      return;
    }

    case 'goal':
    case 'loop':
    case 'proactive':
    case 'hb':
    case 'heartbeat': {
      if (!ctx.autonomy) return ui.warn(`  /${name} works in an interactive session.`);
      const auto = await ctx.autonomy();
      const kind = name.toLowerCase();
      const out = kind === 'goal' ? auto.goalCommand(arg) : kind === 'loop' || kind === 'proactive' ? auto.loopCommand(arg) : auto.heartbeatCommand(arg);
      for (const line of out.lines) ui.notice(`  ${line}`);
      return out.prompt ? { prompt: out.prompt, label: out.label } : undefined;
    }

    case 'cron': {
      const cron = await import('./cron.mjs');
      const [action, id] = rest;
      if (['pause', 'resume', 'remove'].includes(action)) {
        const out = cron.manageJobs({ action, job_id: id }, { cwd: agent.cwd });
        return out.success ? ui.notice(`  Job ${id} ${action === 'remove' ? 'removed' : `${action}d`}.`) : ui.warn(`  ${out.error}`);
      }
      if (action === 'changes') {
        const on = rest[2];
        if (!['on', 'off'].includes(on)) return ui.warn('  /cron changes <id> on|off');
        const job = cron.readJobs().find((j) => j.id === id);
        if (!job) return ui.warn(`  No job with id "${id ?? ''}". /cron lists them.`);
        if (on === 'on') {
          // The job will change files later with nobody watching: agreed to here, every time.
          if (!term) return ui.warn('  Letting a job change files is agreed to in the terminal, or on the phone’s Schedule screen.');
          ui.line(`  ${c.yellow(`"${job.name}" will write and edit files and run ordinary commands in ${job.workdir}, by itself, every time it runs (${job.schedule.display}). Risky commands are still refused.`)}`);
          const choice = await pickList({ term, ui, title: 'Let this job change files?', items: [{ label: 'No' }, { label: 'Yes, let it change files' }] });
          if (choice !== 1) return ui.notice('  Left read-only.');
        }
        const out = cron.manageJobs({ action: 'update', job_id: id, allow_changes: on === 'on' }, { cwd: agent.cwd });
        return out.success ? ui.notice(`  ${job.name} is ${on === 'on' ? 'allowed to change files' : 'read-only'} from its next run.`) : ui.warn(`  ${out.error}`);
      }
      const jobs = cron.readJobs();
      if (!jobs.length) return ui.line(`  ${c.dim('No scheduled jobs. Ask for one in plain words: "every weekday at 9, check the open pull requests and summarise them".')}`);
      for (const j of jobs) {
        ui.line(`  ${c.accent(j.id)}  ${j.name}`);
        ui.line(`    ${c.dim(`${j.schedule.display} · ${j.state}${j.next_run_at ? ` · next ${new Date(j.next_run_at).toLocaleString()}` : ''} · ran ${j.repeat.completed}×${j.last_status === 'error' ? ` · last run failed: ${j.last_error}` : j.last_note ? ` · last run done, but ${j.last_note}` : ''}${j.allow_changes ? ' · may change files' : ' · read-only'}`)}`);
      }
      ui.line(`  ${c.dim('/cron pause <id> · /cron resume <id> · /cron remove <id> · /cron changes <id> on|off · replies are kept in ~/.seeker/cron/output')}`);
      return;
    }

    case 'hooks': {
      const hooks = await import('./hooks.mjs');
      const all = hooks.configuredHooks(config);
      if (!all.length) {
        ui.line(`  ${c.dim('No shell hooks are configured. In ~/.seeker/config.json:')}`);
        ui.line('    "hooks": { "pre_tool_call": [{ "matcher": "bash", "command": "~/bin/guard.sh" }] }');
        ui.line(`  ${c.dim(`Events: ${hooks.EVENTS.join(', ')}. A hook gets JSON on stdin; pre_tool_call may answer {"action":"block","message":"…"}.`)}`);
        return;
      }
      const at = await pickList({ term, ui, title: 'Shell hooks — Enter approves one', items: all.map((h) => ({ label: `${h.event}${h.matcher ? ` [${h.matcher}]` : ''}  ${h.command}`, hint: hooks.isApproved(h) ? 'approved' : 'NOT approved — does not run' })) });
      if (at === -1 || hooks.isApproved(all[at])) return;
      ui.line(`  ${c.yellow('This command will run on your behalf, with your full user rights, every time the event happens:')}`);
      ui.line(`    ${all[at].command}`);
      const choice = await pickList({ term, ui, title: 'Allow this hook to run?', items: [{ label: 'No' }, { label: 'Yes, approve it' }] });
      if (choice !== 1) return ui.notice('  Left unapproved.');
      hooks.approve(all[at]);
      return ui.notice('  Approved. It runs from now on.');
    }

    case 'undo':
    case 'rollback':
      return rollback(rest, ctx);

    case 'memory': {
      const { STORES, readStore, usage } = await import('./memory.mjs');
      let any = false;
      for (const target of ['user', 'memory', 'project']) {
        const entries = readStore(target, agent.cwd);
        if (!entries.length) continue;
        any = true;
        ui.line(`  ${c.accent(STORES[target].title)} ${c.dim(`[${usage(target, entries)}]`)}`);
        for (const entry of entries) ui.line(`    ${c.dim('·')} ${entry.replace(/\n/g, '\n      ')}`);
      }
      if (!any) ui.line(`  ${c.dim('Nothing remembered yet. SEEKER saves durable facts with its memory tool as you work; tell it "remember that …" to save one now.')}`);
      else ui.line(`  ${c.dim(`Files: ${STORES.memory.file().replace(/[^/]+$/, '')} — edit them by hand, or ask SEEKER to forget something.`)}`);
      return;
    }

    case 'curator': {
      const { agentSkills, curate, setPinned } = await import('./skill-manage.mjs');
      const [action, target] = rest;
      if (action === 'pin' || action === 'unpin') {
        if (!target) return ui.warn(`  /curator ${action} <skill name>`);
        setPinned(target.toLowerCase(), action === 'pin');
        return ui.notice(`  ${target} ${action === 'pin' ? 'pinned: it will not be retired or deleted' : 'unpinned'}.`);
      }
      if (action === 'run') {
        const report = curate();
        agent.reload();
        return ui.notice(`  Curator: ${report.archived.length} archived${report.archived.length ? ` (${report.archived.join(', ')})` : ''}, ${report.stale.length} marked stale, ${report.reactivated.length} active again.`);
      }
      const own = agentSkills();
      if (!own.length) return ui.line(`  ${c.dim('SEEKER has not written any skills yet. It records a workflow as a skill after working one out; skills you installed yourself are never touched by the curator.')}`);
      for (const s of own) ui.line(`  ${c.accent(s.name.padEnd(28))} ${s.state.padEnd(8)} ${c.dim(`used ${s.uses}× · patched ${s.patches}×${s.pinned ? ' · pinned' : ''}`)}`);
      ui.line(`  ${c.dim('Unused for 14 days → stale; 30 days → moved to ~/.seeker/skills/.archive. /curator run · /curator pin <name>')}`);
      return;
    }

    case 'restart':
      return ui.notice('  /restart restarts `seeker remote` and is sent from the phone app. To restart it here, press Ctrl+C where it runs and start it again.');

    case 'mods':
      return modsCommand(arg, ctx);

    default: {
      // A command a mod added comes before a skill of the same name.
      const fromMod = ctx.mods?.command(name);
      if (fromMod) {
        if (ctx.fromPhone && !fromMod.phone) return ui.warn(`  /${name.toLowerCase()} comes from the ${fromMod.mod} mod and works only in the terminal on your Mac.`);
        const prompt = await ctx.mods.runCommand(fromMod, arg, { phone: Boolean(ctx.fromPhone) });
        return prompt ? { prompt, label: input.trim() } : undefined;
      }
      const skill = agent.skills.find((s) => s.name === name.toLowerCase());
      if (skill) import('./skill-manage.mjs').then((m) => m.recordUse(skill.name), () => {});
      // A skill with a list to choose from, called with nothing after it: the list is offered to tick,
      // instead of expecting its names to be remembered.
      // Files sent from the phone along with the command are a note after it, not a choice already made.
      const at = arg.indexOf(PHONE_FILES);
      const own = (at < 0 ? arg : arg.slice(0, at)).trim();
      const attachment = at < 0 ? '' : arg.slice(at).trim();
      const choices = skill && !own ? skillChoices(skill) : [];
      if (choices.length >= 2) {
        const title = `/${skill.name} — tick what to use`;
        if (term) {
          const picked = await pickMany({ term, ui, title, items: choices.map((choice) => ({ label: choice.value, hint: choice.description })) });
          if (picked === null) return ui.notice(`  /${skill.name} cancelled.`);
          const chosen = picked.map((i) => choices[i].value).join(', ');
          return { prompt: renderSkill(skill, chosen), label: `/${skill.name}${chosen ? ` ${chosen}` : ''}` };
        }
        // On the phone the list is shown there; what is ticked comes back as `/skill a, b`, with the
        // note of any files sent along carried back after it.
        if (ctx.choose) return void ctx.choose({ skill: skill.name, title, items: choices, ...(attachment ? { attachment } : {}) });
      }
      if (skill) return { prompt: renderSkill(skill, arg), label: `/${skill.name}${arg ? ` ${arg}` : ''}` };
      ui.warn(`  Unknown command: /${name} — type /help`);
    }
  }
}

/** /mods: the mods in ~/.seeker/mods, approving, turning off and reloading them; /mods new <name> starts one. */
async function modsCommand(arg, ctx) {
  const { ui, term, mods } = ctx;
  const { c } = ui;
  if (!mods) return ui.warn('  Mods run in an interactive terminal session.');
  const lib = await import('./mods.mjs');
  const [sub = '', ...more] = arg.split(/\s+/).filter(Boolean);
  const where = tildify(lib.MODS_DIR());

  if (sub === 'new') {
    const name = more[0];
    if (!name) return ui.notice('  /mods new <name> writes a mod to start from.');
    const file = lib.createMod(name);
    ui.notice(`  Wrote ${tildify(file)}: a status segment (the git branch), /${name}, and a hook that refuses force pushes.`);
    return ui.notice('  Read it, change it, then approve it in /mods to let it run.');
  }
  if (sub === 'reload') {
    mods.unloadAll();
    const report = await mods.loadAll();
    ui.notice(`  Mods reloaded: ${report.loaded.length ? report.loaded.join(', ') : 'none running'}.`);
    if (report.waiting.length) ui.notice(`  Waiting for approval in /mods: ${report.waiting.join(', ')}.`);
    for (const f of report.failed) ui.warn(`  ⚠ mod ${f.name} did not start: ${f.error}`);
    return;
  }

  const all = mods.list();
  if (!all.length) {
    ui.line(`  ${c.dim(`No mods yet. A mod is a folder in ${where}/ with a mod.mjs (JavaScript) that adds`)}`);
    ui.line(`  ${c.dim('commands, a status segment, panels above the input box, toasts and hooks on tool calls.')}`);
    return ui.line(`  ${c.dim('/mods new <name> writes one to start from.')}`);
  }
  if (!term) {
    for (const m of all) ui.notice(`  ${m.name.padEnd(16)} ${m.state}${m.error ? ` — ${m.error}` : ''}`);
    return;
  }
  const hint = (m) => ({ on: 'on', new: 'NOT approved — does not run', changed: 'changed since approved — does not run', error: `failed: ${m.error}` })[m.state];
  const at = await pickList({ term, ui, title: `Mods in ${where} — Enter for more`, items: all.map((m) => ({ label: m.name, hint: hint(m) })) });
  if (at === -1) return;
  const mod = all[at];
  const approved = mod.state === 'on' || mod.state === 'error';
  const actions = approved ? [['reload', 'Reload it'], ['off', 'Turn it off (takes the approval back)']] : [['approve', 'Approve it and turn it on']];
  const choice = await pickList({ term, ui, title: `${mod.name} — ${tildify(mod.main)}`, items: [{ label: 'Cancel' }, ...actions.map(([, label]) => ({ label }))] });
  const action = actions[choice - 1]?.[0];
  if (!action) return;
  if (action === 'off') {
    mods.unload(mod.name);
    lib.revokeMod(mod);
    return ui.notice(`  ${mod.name} is off, and stays off until you approve it again.`);
  }
  if (action === 'approve') {
    ui.line(`  ${c.yellow('A mod runs inside SEEKER with your full user rights: it can read and change files, run programs and use the network.')}`);
    ui.line(`  ${c.yellow(`Approve it only if you wrote it or have read it: ${tildify(mod.dir)}`)}`);
    const yes = await pickList({ term, ui, title: `Let ${mod.name} run?`, items: [{ label: 'No' }, { label: 'Yes, approve it as its files are now' }] });
    if (yes !== 1) return ui.notice('  Left unapproved.');
    lib.approveMod(mod);
  }
  const error = await mods.load(mod);
  if (error) return ui.warn(`  ⚠ ${mod.name} did not start: ${error}`);
  ui.notice(`  ${mod.name} is on.`);
}

// ── Typed on the phone ──────────────────────────────────────────────────────
//
// The phone has no picker and no hidden prompt, so what needs one is done on its own screens
// (/model, /new, the settings tab). And a phone may be lost or borrowed: nothing here approves
// code to run (shell hooks, a project's MCP server), restores files, runs a shell line or quits.

/** The approved swarm plan, set going: the prompt that has the model carry it out. */
async function runSwarm({ agent, ui }) {
  const { swarmRunPrompt } = await import('./swarm.mjs');
  const { goal } = agent.swarm;
  agent.swarm = null;
  ui.notice('  Swarm plan approved: SEEKER puts the tasks on the board, starts the workers, has the result reviewed and reports. /board shows the progress.');
  return { prompt: swarmRunPrompt(goal), label: '/swarm go' };
}

/**
 * The approved orchestration plan, set going. The plan is read from the lead's last answer; one that
 * does not parse is sent back to be written again, and plan mode stays on.
 */
async function runOrch({ agent, ui, permissions, config }) {
  const { bindProjects, describePlan, orchProjects, parsePlan } = await import('./orchestrator.mjs');
  const { goal } = agent.orch;
  const answer = [...agent.messages].reverse().find((m) => m.role === 'assistant' && m.content?.trim())?.content ?? '';
  let plan;
  try {
    plan = bindProjects(parsePlan(answer), orchProjects(config, agent.cwd ?? process.cwd()));
  } catch (err) {
    ui.warn(`  ⚠ The plan cannot be run: ${err.message} SEEKER asks for it again; nothing was changed.`);
    return { prompt: `The plan cannot be run: ${err.message} Write the whole plan again, ending with the \`\`\`json block in the shape you were given. Change nothing.`, label: '/orch go' };
  }
  permissions.planning = false;
  agent.orch = { goal, plan, state: 'approved' };
  ui.screen?.render();
  ui.notice(`  Orchestration approved: ${plan.tasks.length} task(s), ${plan.workers} worker(s). Code runs each check; the lead reports and changes nothing.\n${describePlan(plan)}`);
  return { prompt: `Run the approved orchestration for: ${goal}`, label: '/orch go' };
}

export const CHECKLIST_HELP = '/checklist · new <title> · add [<section> |] <item> · start|done|undo|rm <id> [proof] · path';

/**
 * /checklist: the project checklist (src/checklist.mjs). On its own it shows the list; the words after it
 * change it. Your own tick needs no proof; SEEKER's does.
 */
async function checklistCommand(rest, arg, { agent, ui }) {
  const cl = await import('./checklist.mjs');
  const { c } = ui;
  const cwd = agent.cwd;
  const [verb = '', ...words] = rest;
  const tail = arg.slice(verb.length).trim();
  const show = (list) => ui.line(cl.renderChecklist(list, { color: c }).split('\n').map((l) => `  ${l}`).join('\n'));
  try {
    switch (verb.toLowerCase()) {
      case '':
      case 'show': {
        const list = cl.loadChecklist(cwd);
        if (!list) return ui.notice(`  This project has no checklist yet. Start one with /checklist new <title>, or ask SEEKER to make one from a plan.\n  ${CHECKLIST_HELP}`);
        return show(list);
      }
      case 'new': {
        if (cl.loadChecklist(cwd)) return ui.warn(`  This project already has a checklist. Edit it by hand at ${tildify(cl.checklistFile(cwd))} to start over.`);
        const list = cl.saveChecklist(cwd, { title: tail || 'Checklist', sections: [] });
        return ui.notice(`  Started "${list.title}". Add items with /checklist add [<section> |] <item>.`);
      }
      case 'add': {
        const bar = tail.indexOf('|');
        const section = bar >= 0 ? tail.slice(0, bar).trim() : null;
        const text = bar >= 0 ? tail.slice(bar + 1) : tail;
        return cl.updateChecklist(cwd, (list) => {
          if (!list) list = { title: 'Checklist', sections: [] };
          // Without a section, the item joins the last one.
          const [item] = cl.addItems(list, section ?? list.sections.at(-1)?.title ?? '', text);
          ui.notice(`  Added ${item.id}: ${item.text}`);
          return { list };
        });
      }
      case 'start':
      case 'done':
      case 'undo':
      case 'reopen': {
        const status = verb === 'start' ? 'doing' : verb === 'done' ? 'done' : 'open';
        return cl.updateChecklist(cwd, (list) => {
          if (!list) throw new Error('This project has no checklist yet.');
          const item = cl.setStatus(list, words[0], status, { by: 'user', proof: words.slice(1).join(' ') });
          const { done, total, percent } = cl.progressOf(list);
          ui.notice(`  ${cl.CHECK_MARK[status]} ${item.id} ${item.text} — ${done}/${total} (${percent}%)`);
          return { list };
        });
      }
      case 'rm':
      case 'remove':
        return cl.updateChecklist(cwd, (list) => {
          if (!list) throw new Error('This project has no checklist yet.');
          const item = cl.removeItem(list, words[0]);
          ui.notice(`  Removed ${item.id}: ${item.text}`);
          return { list };
        });
      case 'path':
        return ui.notice(`  ${tildify(cl.checklistFile(cwd))} — plain markdown: [ ] open, [~] in progress, [x] done.`);
      default:
        return ui.warn(`  ${CHECKLIST_HELP}`);
    }
  } catch (err) {
    return ui.warn(`  ${err.message}`);
  }
}

/** A /command or /skill, not a message that merely starts with a path such as /Users/me/shot.png. */
export const isSlashCommand = (text) => /^\/[^\s/]+(\s|$)/.test(text);

export const PHONE_COMMANDS = [
  ['/yolo', 'Toggle running edits and commands without asking'],
  ['/full', 'Toggle full access: nothing is asked, not even risky commands'],
  ['/plan', 'Plan first, change nothing: /plan · /plan go carries it out · /plan off'],
  ['/status', 'Show model, context and approval mode'],
  ['/review', 'Review a change without touching it: /review · staged · commit <sha> · <branch>'],
  ['/swarm', 'Big work by a team: /swarm <goal> plans · /swarm go runs it · /swarm off'],
  ['/orch', 'Orchestrator: /orch <goal> plans · /orch go runs it with checks · /orch off'],
  ['/board', 'The task board: tasks, who is on each, results'],
  ['/checklist', 'The project checklist: /checklist · add [<section> |] <item> · done <id> · undo <id>'],
  ['/context', 'What fills the context, part by part'],
  ['/usage', 'Tokens used: total, cached share, the last 7 days'],
  ['/compact', 'Summarise the conversation to free up context'],
  ['/think', 'Toggle thinking mode'],
  ['/config', '/config <setting> <value> — e.g. /config permissionMode auto'],
  ['/skills', 'List skills (/skills <word> filters) — run one with /<name>'],
  ['/memory', 'Show what SEEKER remembers across sessions'],
  ['/cron', 'Scheduled jobs: list them, pause, resume or remove one, let one change files'],
  ['/goal', 'Set a goal SEEKER keeps working on until it is done'],
  ['/loop', 'Re-run a prompt: /loop 5m check the deploy'],
  ['/heartbeat', 'Re-enter this session when idle: /heartbeat every 10m <instruction>'],
  ['/resume', 'Continue a saved conversation of this project: /resume shows them, /resume 2 picks one'],
  ['/restart', 'Restart SEEKER remote on the Mac safely (after an update)'],
  ['/help', 'Show the commands that work from the phone'],
];

const PHONE_SAFE = new Set(['init', 'status', 'compact', 'memory', 'cron', 'goal', 'loop', 'proactive', 'hb', 'heartbeat', 'plan', 'context', 'usage', 'agents', 'review', 'swarm', 'orch', 'orchestrate']);
const PHONE_SETTINGS = new Set(['yolo', 'full', 'think', 'config', 'configure', 'settings', 'ctx']);
const PHONE_ELSEWHERE = {
  model: 'Type /model on its own: the app opens its model list.',
  provider: 'Type /model on its own: the app opens its model list.',
  key: 'API keys are entered in the app: Settings → model.',
  new: 'Type /new on its own.',
  clear: 'Type /new on its own.',
};
/**
 * The /dive words that are not a task (PRD V4): recipe, recipes, prefer, prefs, forget, audit, export, display, remote.
 * Returns undefined when `word` is none of them, so the words are a task after all.
 */
async function diveExtras(word, rest, { agent, ui, config, permissions }) {
  const { HOME_DIR } = await import('./config.mjs');
  if (word === 'recipes' && rest.length === 1) {
    const { listRecipes } = await import('./dive/recipes.mjs');
    const names = listRecipes(HOME_DIR);
    return ui.notice(names.length ? `  Recipes: ${names.join(', ')}. /dive recipe run <name> runs one.` : '  No recipes yet. After a dive, /dive recipe draft shows its steps as one.');
  }
  if (word === 'recipe') {
    const R = await import('./dive/recipes.mjs');
    const { desktop } = await import('./desktop.mjs');
    const sub = (rest[1] ?? '').toLowerCase();
    const name = rest[2];
    if (sub === 'draft' || sub === 'save') {
      const keepText = rest.includes('--keep-text');
      const { recipe, skipped } = R.draftRecipe(desktop().history ?? [], { name: sub === 'save' ? name : 'draft', keepText, app: desktop().last?.app ?? '' });
      if (!recipe.steps.length) return ui.notice('  Nothing to make a recipe of: no steps were done in this session.');
      const review = `${R.describeRecipe(recipe)}${recipe.params.length ? `\n  Parameters: ${recipe.params.map((p) => p.name).join(', ')} (typed text is not stored; add --keep-text to keep it)` : ''}${skipped.length ? `\n  Left out: ${skipped.join('; ')}` : ''}`;
      if (sub === 'draft') return ui.notice(`  Draft recipe (not saved):\n${review.replace(/^/gm, '  ')}\n  Save it with /dive recipe save <name>.`);
      try {
        const file = R.saveRecipe(HOME_DIR, recipe);
        return ui.notice(`  Saved recipe "${name}" (${file}):\n${review.replace(/^/gm, '  ')}`);
      } catch (err) {
        return ui.warn(`  ${err.message}`);
      }
    }
    if (sub === 'show' || sub === 'delete') {
      if (sub === 'delete') return ui.notice(R.deleteRecipe(HOME_DIR, name) ? `  Deleted recipe "${name}".` : `  There is no recipe "${name}".`);
      try {
        return ui.notice(`  ${name}:\n${R.describeRecipe(R.loadRecipe(HOME_DIR, name)).replace(/^/gm, '  ')}`);
      } catch (err) {
        return ui.warn(`  ${err.message}`);
      }
    }
    if (sub === 'run') {
      if (!permissions.dive || permissions.dive.mode !== 'drive') return ui.warn('  A recipe runs inside a drive dive: start one with /dive drive <what it is for> first.');
      let recipe;
      try {
        recipe = R.loadRecipe(HOME_DIR, name);
      } catch (err) {
        return ui.warn(`  ${err.message}`);
      }
      const { DESKTOP_TOOLS } = await import('./desktop.mjs');
      const tool = DESKTOP_TOOLS.find((t) => t.name === 'screen_act');
      const controller = new AbortController();
      agent.controller = controller;
      try {
        const result = await R.runRecipe(recipe, R.parseParams(rest.slice(3)), { desktop: desktop(), check: (args) => permissions.check(tool, args, { cwd: agent.cwd }), signal: controller.signal, onStep: (i, step) => ui.toolLine?.(`  ${i + 1}. ${R.describeRecipe({ steps: [step] }).replace(/^1\. /, '')}`) });
        agent.pendingNotes.push(`[Between messages the user ran the dive recipe "${name}" (${result.done.length} of ${recipe.steps.length} steps${result.ok ? '' : `; stopped: ${result.stopped}`}). The screen has changed since your last look.]`);
        return result.ok ? ui.notice(`  Recipe "${name}" done.`) : ui.warn(`  Recipe "${name}" stopped after ${result.done.length} of ${recipe.steps.length}: ${result.stopped}`);
      } catch (err) {
        return ui.warn(`  ${err.message}`);
      } finally {
        if (agent.controller === controller) agent.controller = null;
      }
    }
    return ui.notice('  /dive recipe draft · save <name> [--keep-text] · run <name> [param=value …] · show <name> · delete <name> · /dive recipes');
  }
  if (word === 'prefer') {
    const { addPref } = await import('./dive/memory.mjs');
    try {
      const list = addPref(HOME_DIR, rest.slice(1).join(' '));
      return ui.notice(`  Remembered for every dive (${list.length} saved; /dive prefs lists them).`);
    } catch (err) {
      return ui.warn(`  ${err.message}`);
    }
  }
  if (word === 'prefs' && rest.length === 1) {
    const { loadPrefs } = await import('./dive/memory.mjs');
    const list = loadPrefs(HOME_DIR);
    return ui.notice(list.length ? list.map((p, i) => `  ${i + 1}. ${p.text}  (${p.at})`).join('\n') + '\n  /dive forget <n|all> deletes.' : '  No dive preferences saved. /dive prefer <text> saves one.');
  }
  if (word === 'forget' && rest.length === 2) {
    const { forgetPref } = await import('./dive/memory.mjs');
    const n = forgetPref(HOME_DIR, rest[1]);
    return ui.notice(n ? `  Deleted ${n} preference${n > 1 ? 's' : ''}.` : '  No such preference. /dive prefs lists them.');
  }
  if ((word === 'audit' || word === 'export') && rest.length === 1) {
    const { auditLines, exportDiagnostics, readRecords } = await import('./dive/audit.mjs');
    const { metricsFile } = await import('./dive.mjs');
    const path = await import('node:path');
    const records = readRecords(metricsFile(HOME_DIR));
    if (word === 'audit') return ui.notice(auditLines(records).map((l) => `  ${l}`).join('\n'));
    if (!records.length) return ui.notice('  No dives recorded yet, so there is nothing to export.');
    return ui.notice(`  Wrote ${exportDiagnostics(records, path.join(HOME_DIR, 'dive'))} (timings and outcomes only).`);
  }
  if (word === 'remote' && rest.length <= 2) {
    // What a linked phone may do in this dive (V4-06/07), chosen at the Mac for this dive only (a phone cannot run
    // /dive at all): off — no screenshots and no approving screen actions on the phone (the default); monitor —
    // screenshot previews too; approve — and approving screen actions that carry no warning. A sensitive action
    // (sends, deletes, pays…) is always approved here, at the Mac.
    if (!permissions.dive) return ui.notice('  No dive is on. Start one, then /dive remote off|monitor|approve.');
    if (rest.length === 1) return ui.notice(`  Phone in this dive: ${permissions.dive.remote ?? 'off'}. /dive remote off|monitor|approve.`);
    const scope = rest[1].toLowerCase();
    if (!['off', 'monitor', 'approve'].includes(scope)) return ui.warn('  /dive remote off|monitor|approve');
    permissions.dive.remote = scope;
    return ui.notice(`  Phone in this dive: ${scope === 'off' ? 'no screenshots, no approvals' : scope === 'monitor' ? 'screenshot previews, no approvals' : 'screenshot previews and approving actions without a warning (sensitive ones stay at the Mac)'}. Ends with the dive.`);
  }
  if (word === 'display' && rest.length <= 2) {
    // Which display a native dive captures (V4-04): chosen here, never widened by itself.
    if (rest.length === 1) return ui.notice(`  Dive display: ${config.diveDisplay ? `display ${config.diveDisplay}` : 'the main display'}. /dive display <id|main> changes it for the next dive (native engine).`);
    const value = rest[1].toLowerCase() === 'main' ? '' : rest[1];
    if (value && !/^\d{1,12}$/.test(value)) return ui.warn('  /dive display <display id|main>');
    config.diveDisplay = value;
    const { saveConfig } = await import('./config.mjs');
    saveConfig({ diveDisplay: value });
    return ui.notice(`  The next dive captures ${value ? `display ${value}` : 'the main display'}.`);
  }
  return undefined;
}

export const BUILT_IN = new Set(['help', '?', 'exit', 'quit', 'q', 'clear', 'new', 'compact', 'ctx', 'status', 'think', 'yolo', 'full', 'plan', 'context', 'usage', 'effort', 'sandbox', 'backend', 'agents', 'review', 'swarm', 'orch', 'orchestrate', 'init', 'paste', 'provider', 'model', 'key', 'resume', 'mcp', 'skill', 'skills', 'configure', 'settings', 'config', 'goal', 'loop', 'proactive', 'hb', 'heartbeat', 'cron', 'hooks', 'mods', 'undo', 'rollback', 'memory', 'curator', 'restart', 'dive']);

/**
 * A /command or /skill typed on the phone. Returns what runCommand returns (`prompt`: run it as a message).
 * @param {object} ctx  as for runCommand, with `term` null, plus:
 *   `terminal`  the conversation belongs to a terminal on the Mac: its settings are changed there, not here;
 *   `configure(key, raw)`  saves a /config setting for every project opened from the phone.
 */
export async function runPhoneCommand(input, ctx) {
  const { agent, ui, config, permissions } = ctx;
  const [word = '', ...rest] = input.slice(1).trim().split(/\s+/);
  const name = word.toLowerCase();
  const arg = rest.join(' ');

  if (!BUILT_IN.has(name) || PHONE_SAFE.has(name)) return runCommand(input, { ...ctx, term: null, fromPhone: true });
  if (name === 'help' || name === '?') {
    for (const [cmd, text] of PHONE_COMMANDS) ui.notice(`  ${cmd.padEnd(11)} ${text}`);
    return ui.notice('  /<skill> runs a skill, e.g. /code-review. /init, /model, /new, /stop and /image are in the app’s / menu.');
  }
  if (name === 'skill' || name === 'skills') {
    agent.reload();
    const words = arg.toLowerCase().split(/\s+/).filter(Boolean);
    const found = agent.skills.filter((s) => words.every((w) => `${s.name} ${s.description}`.toLowerCase().includes(w)));
    if (!found.length) return ui.notice(words.length ? `  No skill matches "${arg}".` : '  No skills yet.');
    // On its own, the phone shows them as a list to search and tap, instead of a wall of names.
    if (ctx.choose && !words.length) {
      const brief = (text) => (text.length > 140 ? `${text.slice(0, 140).replace(/\s+\S*$/, '')}…` : text);
      return void ctx.choose({ mode: 'one', title: `${found.length} skill${found.length > 1 ? 's' : ''}${words.length ? ` matching "${arg}"` : ''}`, items: found.map((s) => ({ value: s.name, description: brief(String(s.description ?? '').replace(/\s+/g, ' ')) })) });
    }
    const shown = found.slice(0, 60);
    ui.notice(`  ${found.length} skill${found.length > 1 ? 's' : ''}${words.length ? ` matching "${arg}"` : ''} — run one with /<name>:\n${shown.map((s) => `  /${s.name}`).join('\n')}${found.length > shown.length ? `\n  … ${found.length - shown.length} more; narrow it with /skills <word>` : ''}`);
    return;
  }
  if (PHONE_ELSEWHERE[name]) return ui.notice(`  ${PHONE_ELSEWHERE[name]}`);
  if (name === 'resume') {
    if (!ctx.resume) return ui.warn('  This conversation runs in a terminal on your Mac; /resume it there.');
    const saved = ctx.session.list();
    if (!saved.length) return ui.notice('  No saved conversations for this folder yet.');
    const about = (s) => `${s.file === ctx.session.file ? 'open now · ' : ''}${s.preview} — ${s.when} · ${s.count} messages`;
    if (!arg) {
      // The phone shows them to tap; each tap sends /resume <n>.
      if (ctx.choose) return void ctx.choose({ mode: 'send', title: 'Continue a conversation', items: saved.map((s, i) => ({ value: `resume ${i + 1}`, description: about(s) })) });
      return ui.notice(`  Saved conversations — continue one with /resume <n>:\n${saved.map((s, i) => `  ${i + 1}. ${about(s)}`).join('\n')}`);
    }
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1 || n > saved.length) return ui.warn(`  /resume 1 to ${saved.length}, or /resume on its own for the list.`);
    if (saved[n - 1].file === ctx.session.file) return ui.notice('  That is the conversation open now.');
    const messages = ctx.resume(saved[n - 1].file);
    if (!messages) return ui.warn('  That conversation could not be read.');
    return ui.notice(`  Continuing: ${saved[n - 1].preview} (${messages.length} messages)`);
  }
  if (name === 'restart') {
    if (!ctx.restart) return ui.warn('  /restart is sent from a project opened on the phone; this conversation runs in a terminal on your Mac.');
    await ctx.restart(); // says why not when it cannot, e.g. another project is still working
    return ui.notice('  Restarting SEEKER remote on your Mac. The app reconnects by itself in a few seconds, and terminal sessions join again.');
  }
  if (PHONE_SETTINGS.has(name)) {
    if (name === 'ctx' && !arg) return runCommand('/status', { ...ctx, term: null });
    if (ctx.terminal) return ui.warn(`  This conversation runs in a terminal on your Mac; /${name} is changed there.`);
    if (!ctx.configure) return ui.warn(`  /${name} cannot be changed from here.`);
    if (name === 'yolo') {
      const mode = permissions.mode === 'auto' ? 'ask' : 'auto';
      ctx.configure('permissionMode', mode);
      return ui.notice(
        mode === 'auto'
          ? '  YOLO on for the projects opened from the phone, and saved: edits and commands run without asking (risky commands are still confirmed).'
          : '  YOLO off: SEEKER asks before editing files or running commands.',
      );
    }
    if (name === 'full') {
      const mode = permissions.mode === 'full' ? 'ask' : 'full';
      ctx.configure('permissionMode', mode);
      return mode === 'full'
        ? ui.warn('  Full access on for the projects opened from the phone, and saved: nothing is asked any more — risky commands, files outside the project and secret files run too. /full again turns it off.')
        : ui.notice('  Full access off: SEEKER asks before editing files or running commands.');
    }
    if (name === 'think') {
      if (arg === 'show') return ui.warn('  The reasoning is not kept on the phone; /think show works in the terminal.');
      if (!agent.caps.thinking) return ui.warn(`  ${agent.model} has no thinking mode`);
      ctx.configure('think', String(!config.think));
      return ui.notice(`  Thinking mode ${config.think ? 'on' : 'off'}.`);
    }
    const [key, ...valueParts] = name === 'ctx' ? ['numCtx', arg] : rest;
    // /config on its own: the phone shows every setting with its value, to change with a tap.
    if (!key && name !== 'ctx' && ctx.settings) {
      const { CHOICES } = await import('./menu.mjs');
      const shown = (v) => (Array.isArray(v) ? v.join(', ') : v === true ? 'on' : v === false ? 'off' : v === '' || v == null ? 'default' : String(v));
      return void ctx.settings(
        Object.keys(SETTINGS)
          // numCtx and host are Ollama's: a cloud model's context is its own, and a tap on 8192 would cap it there.
          .filter((k) => k !== 'model' && !SETTINGS[k].terminalOnly && ((k !== 'host' && k !== 'numCtx') || (k === 'numCtx' && agent.provider?.kind === 'ollama')))
          .map((k) => ({ key: k, value: shown(config[k]), help: SETTINGS[k].help, options: (CHOICES[k] ?? []).map(shown) })),
      );
    }
    if (!key || !valueParts.length) return ui.notice(`  /config <setting> <value>. Settings: ${Object.keys(SETTINGS).filter((k) => k !== 'model' && !SETTINGS[k].terminalOnly).join(', ')}. The app’s Settings tab has them too.`);
    if (key === 'model') return ui.notice(`  ${PHONE_ELSEWHERE.model}`);
    ctx.configure(key, valueParts.join(' '));
    return ui.notice(`  ${key} = ${valueParts.join(' ')} (saved)`);
  }
  ui.warn(`  /${name} works only in the terminal on your Mac.`);
}
