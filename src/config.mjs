import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseBackend, parseExclude } from './backend.mjs';
import { budgetSetting } from './budget.mjs';
import { DEFAULT_HOTKEY, parseHotkeySetting } from './dive-overlay.mjs';
import { parseProjects, parseTiers } from './orchestrator.mjs';

export const VERSION = '0.4.0';
// In a test with no SEEKER_HOME given, a scratch folder stands in: a test run must never read or
// write the user's real settings, memory, skills, jobs or checkpoints. A test file run directly
// (`node test/x.test.mjs`, without --test) counts too: only its name says so.
const TESTING = Boolean(process.env.NODE_TEST_CONTEXT) || /\.test\.mjs$/.test(process.argv[1] ?? '');
export const HOME_DIR =
  process.env.SEEKER_HOME || (TESTING ? fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-test-home-')) : path.join(os.homedir(), '.seeker'));
const CONFIG_FILE = path.join(HOME_DIR, 'config.json');
/** The folder name a working directory maps to under ~/.seeker (sessions, project memory). */
export const projectSlug = (cwd) => cwd.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '') || 'root';

export const DEFAULTS = {
  provider: 'ollama',
  model: 'qwen3.5:27b',
  // Per-provider settings: { apiKey, model, baseUrl, contextWindow }. An entry with a
  // baseUrl whose id is not built in becomes a custom OpenAI-compatible provider.
  providers: {},
  host: 'http://127.0.0.1:11434',
  // Ollama's own default context is far too small for agent work.
  numCtx: 32768,
  think: true,
  showThinking: true,
  animation: true, // the robot in the header blinks
  permissionMode: 'ask', // 'ask' | 'auto' (YOLO) | 'full' (full access: nothing is asked)
  maxSteps: 60,
  keepAlive: '30m',
  // Extra folders to load skills from, besides ~/.seeker/skills and <project>/.seeker/skills.
  skillDirs: [],
  // The skills that ship with SEEKER (its skills/ folder). A skill of yours with the same name replaces one.
  bundledSkills: true,
  // MCP servers that add tools, as in Claude Code: { name: { command, args, env } | { url, headers }, disabled? }.
  mcpServers: {},
  // Backup models tried, in order, when the chosen one is rate limited, out of credit or down:
  // [{ provider: 'openrouter', model: '…' }, { provider: 'ollama', model: 'qwen3.5:27b' }].
  // Several API keys for one provider go in providers.<id>.apiKeys (rotated when one is turned away).
  fallback: [],
  // Snapshot the folder before the first change of a message, so /rollback can undo it.
  checkpoints: true,
  // After a reply, look back for facts and lessons worth keeping (memory and skills).
  review: true,
  // Let SEEKER save memory and skills without asking each session. Off: it asks the first time (and the
  // unattended review saves nothing until you have said "always").
  autoLearn: false,
  // Run the shell commands the model starts under a sandbox (Seatbelt on macOS, bubblewrap on Linux): they
  // read as usual and write only in the project, the temporary folders and the package caches, and reach no
  // network beyond this machine. Extra folders they may write to go in sandboxWrite; sandboxNetwork true
  // lets them out (package installs, git push).
  sandbox: false,
  sandboxWrite: [],
  sandboxNetwork: false,
  // Where those commands run: 'local' (this machine), 'docker:<image>' (a fresh container, the project
  // mounted at the same path) or 'ssh:<host>[:<folder>]' (another machine, the project copied there before
  // each command and back after it). backendExclude: what that copy leaves out, both ways.
  backend: 'local',
  backendExclude: ['node_modules', '.venv', 'venv', '__pycache__', '.next', 'target', '.DS_Store'],
  // How hard an Anthropic model works on a reply: low, medium, high, xhigh or max. Empty: the model's own
  // default. Lower is cheaper and faster; it applies where the model has such a setting.
  effort: '',
  // How many helper agents run side by side (1 to 20). A `task` call may hand out up to 20 jobs; beyond this
  // number they wait their turn. Lower it for a local model, or a provider with tight rate limits.
  maxHelpers: 20,
  // The model helper agents (the task tool) and the unattended review run on: "model" on the provider
  // in use, or "provider:model". Empty: the same model as the conversation.
  subagentModel: '',
  // Summarise the conversation once it holds this many tokens, even in a larger window: every step
  // sends the whole of it again. 0: only when the window is nearly full.
  compactAt: 300_000,
  // How long a provider that caches the conversation keeps it between requests (Anthropic): '5m' or '1h'.
  // An hour costs more to write and survives a pause — reading an answer, waiting for an approval.
  cacheTtl: '1h',
  // The most the helpers (task tool: helpers, workers, a reviewer) may spend while SEEKER answers one
  // message: tokens ('500k', '2m') or dollars ('$2'). When they pass it, they are stopped and SEEKER
  // reports what was done. Dollars count only replies with a known price. Empty: no limit.
  swarmBudget: '',
  // Orchestrator mode (/orch, src/orchestrator.mjs): the model of each tier of task, as
  // "easy=haiku,normal=sonnet,hard=opus" ("model" or "provider:model"). A tier left out runs on the
  // default for the provider in use (Claude Code and Anthropic: Haiku, Sonnet, Opus), else where helpers run.
  orchTiers: '',
  // How many times a task is tried before it fails: two on its own tier, then one tier up.
  orchAttempts: 3,
  // Folders besides the current one an orchestration may plan work in and send workers to, such as
  // ['~/orfy', '~/Aksylo']. A worker changes files only in its own task's project.
  orchProjects: [],
  // Voice notes from the phone (src/transcribe.mjs): what turns speech into text — 'auto' (whisper.cpp on
  // this machine if it is installed, else Groq, else OpenAI, with the keys already set), 'whisper-cpp',
  // 'groq', 'openai' or 'off'. voiceLanguage: a language code such as 'id' or 'en', several ('id,en') to let
  // it tell among those only, or '' to let it tell. voiceWords: words to spell right (SEEKER is always one).
  // voiceWhisperModel: the ggml model file for whisper.cpp ('' finds the largest in the usual folders).
  // voiceAutoSend: send the text at once instead of putting it in the box to check first.
  voiceEngine: 'auto',
  voiceLanguage: '',
  voiceWords: '',
  voiceWhisperModel: '',
  voiceAutoSend: false,
  // Let the model see and work this Mac's screen (src/desktop.mjs): screen_look takes a screenshot,
  // screen_act clicks and types. macOS only; the terminal needs Screen Recording and Accessibility.
  desktop: false,
  // /dive (src/dive.mjs): the mode used when none is named, and how many screen actions one message may take.
  diveMode: 'drive',
  diveMaxSteps: 30,
  // The model a dive's messages run on ('' for the conversation's own), as "model" or "provider:model"; and
  // whether a dive's requests are lean: a short prompt, only the screen tools and the last few messages.
  diveModel: '',
  diveLean: true,
  // A dive's voice (src/dive-voice.mjs): off, speak (replies read aloud), listen (the Mac's microphone), or on (both);
  // and the voice that reads: a macOS `say` voice name, an Azure voice name, or '' for the system voice.
  diveVoice: 'off',
  diveSayVoice: '',
  // While a dive is on (src/dive-overlay.mjs): a hotkey heard in every app that stops the step and brings the
  // terminal back ('off' for none), and a strip at the top of the screen saying what the dive is doing.
  diveHotkey: DEFAULT_HOTKEY,
  diveOverlay: true,
  // Each dive's timings saved as one line of text in ~/.seeker/dive/metrics.jsonl (no task, screenshots or audio).
  diveMetrics: true,
  // What sees and drives the screen (src/dive/engine.mjs): legacy (screencapture + osascript), native (the Seeker
  // Dive companion app), or auto (native when it is installed and answers, legacy otherwise).
  diveEngine: 'legacy',
  // How a dive picks its model (src/dive/capabilities.mjs PROFILES): balanced, fast or local; and the most one dive
  // may spend ('' for no limit; tokens such as '500k' or dollars such as '$1').
  diveProfile: 'balanced',
  // The display a native dive captures ('' for the main one), by its id (/dive display).
  diveDisplay: '',
  diveSpendCap: '',
};

/**
 * Settings `/config` may change, with how to read each from text. Returns undefined when the text is invalid.
 * `telegram`: kept under gateway.telegram by that name, not at the top level. `secret`: typed hidden, never shown.
 * `terminalOnly`: not offered to, nor accepted from, the phone. `opens`: a screen of its own instead of one value.
 */
const bool = (v) => ({ true: true, on: true, yes: true, ya: true, false: false, off: false, no: false, tidak: false })[v.toLowerCase()];
const int = (min) => (v) => (/^\d+$/.test(v) && Number(v) >= min ? Number(v) : undefined);
export const SETTINGS = {
  model: { parse: (v) => v, help: 'default Ollama model' },
  numCtx: { parse: int(2048), help: 'context window in tokens (min 2048)' },
  think: { parse: bool, help: 'let the model reason before answering' },
  showThinking: { parse: bool, help: 'show a one-line "thought for Ns" after reasoning (full text: /think show)' },
  animation: { parse: bool, help: 'animate the robot in the header' },
  permissionMode: { parse: (v) => (['ask', 'auto', 'full'].includes(v) ? v : undefined), help: 'ask before edits and commands, run them (auto), or ask about nothing (full)' },
  maxSteps: { parse: int(1), help: 'tool steps allowed per message' },
  checkpoints: { parse: bool, help: 'snapshot files before changing them, for /rollback' },
  autoLearn: { parse: bool, help: 'save memory and skills without asking' },
  bundledSkills: { parse: bool, help: "offer the skills that ship with SEEKER (yours always load)" },
  review: { parse: bool, help: 'learn from finished work: save facts and skills after a reply' },
  sandbox: { parse: bool, help: 'run shell commands in a sandbox that writes only in the project (macOS, Linux with bubblewrap)' },
  sandboxNetwork: { parse: bool, help: 'let sandboxed commands reach the network (package installs, git push)' },
  sandboxWrite: { parse: (v) => (['none', 'off', '-', ''].includes(v.toLowerCase()) ? [] : v.split(',').map((p) => p.trim()).filter(Boolean)), help: 'extra folders sandboxed commands may write to, comma separated ("none" to clear)' },
  backend: { parse: (v) => parseBackend(v), help: 'where shell commands run: local, docker:<image>, or ssh:<host>[:<folder>]' },
  backendExclude: { parse: (v) => parseExclude(v), help: 'what ssh: leaves out of the copy both ways, comma separated ("default" or "none")' },
  effort: { parse: (v) => (['', 'default', 'none', 'off', '-'].includes(v.toLowerCase()) ? '' : ['low', 'medium', 'high', 'xhigh', 'max'].includes(v.toLowerCase()) ? v.toLowerCase() : undefined), help: 'how hard Anthropic models work on a reply: low, medium, high, xhigh, max ("default" to clear)' },
  maxHelpers: { parse: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 20 ? Number(v) : undefined), help: 'helper agents that run side by side (1 to 20)' },
  subagentModel: { parse: (v) => (['same', 'none', 'off', '-'].includes(v.toLowerCase()) ? '' : v), help: 'model for helper agents and the review: "model" or "provider:model" ("same" to clear)' },
  compactAt: { parse: int(0), help: 'summarise the conversation at this many tokens (0: only when the window is full)' },
  cacheTtl: { parse: (v) => (['5m', '1h'].includes(v) ? v : undefined), help: 'how long Anthropic keeps the conversation cached: 5m or 1h' },
  orchTiers: { parse: (v) => parseTiers(v), help: 'models for orchestrator tasks: easy=haiku,normal=sonnet,hard=opus ("default" to clear)' },
  orchProjects: { parse: (v) => parseProjects(v), help: 'other project folders /orch may send workers to, comma separated ("none" to clear)' },
  orchAttempts: { parse: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 6 ? Number(v) : undefined), help: 'tries per orchestrator task before it fails (1 to 6)' },
  swarmBudget: { parse: (v) => budgetSetting(v), help: 'most the helpers may spend per message: tokens (500k, 2m) or dollars ($2); "off" for no limit' },
  voiceEngine: { parse: (v) => (['auto', 'whisper-cpp', 'groq', 'openai', 'off'].includes(v.toLowerCase()) ? v.toLowerCase() : undefined), help: 'what turns phone voice notes into text: auto, whisper-cpp, groq, openai or off' },
  voiceLanguage: {
    parse: (v) => {
      if (['', 'auto', 'none', '-'].includes(v.trim().toLowerCase())) return '';
      const codes = v.toLowerCase().split(/[\s,]+/).filter(Boolean);
      return codes.length && codes.every((c) => /^[a-z]{2,3}$/.test(c)) ? [...new Set(codes)].join(',') : undefined;
    },
    help: 'language of voice notes: id or en, several to choose among (id,en), or "auto" to let it tell',
  },
  voiceWords: { parse: (v) => (['-', 'none'].includes(v.trim().toLowerCase()) ? '' : v.split(',').map((w) => w.trim()).filter(Boolean).join(', ')), help: 'words voice notes should spell right, comma-separated (SEEKER is always one); "-" to clear' },
  voiceWhisperModel: { parse: (v) => (['', 'auto', 'none', '-'].includes(v.toLowerCase()) ? '' : v), help: 'whisper.cpp model file for voice notes ("auto" finds the largest installed)' },
  voiceAutoSend: { parse: bool, help: 'send a voice note as soon as it is text, instead of putting it in the box to check' },
  // Not from the phone: switching on control of the Mac's mouse and keyboard is decided at the Mac.
  desktop: { parse: bool, help: "let SEEKER see and use this Mac's screen, mouse and keyboard (macOS; needs Screen Recording + Accessibility)", terminalOnly: true },
  diveMode: { parse: (v) => (['dry-run', 'guide', 'drive'].includes(v.toLowerCase()) ? v.toLowerCase() : undefined), help: '/dive without a mode: dry-run (only write the steps), guide (point, you click) or drive (do it)', terminalOnly: true },
  diveMaxSteps: { parse: int(1), help: 'screen actions /dive may take per message before it stops and reports', terminalOnly: true },
  diveModel: { parse: (v) => (['same', 'none', 'off', '-'].includes(v.toLowerCase()) ? '' : v), help: 'model for dive steps, e.g. a small fast vision model: "model" or "provider:model" ("same" to clear)', terminalOnly: true },
  diveLean: { parse: bool, help: 'dive requests carry a short prompt, only the screen tools and the last 3 messages (no skills or memory): faster steps', terminalOnly: true },
  diveVoice: { parse: (v) => (['off', 'speak', 'listen', 'on'].includes(v.toLowerCase()) ? v.toLowerCase() : undefined), help: "every dive's voice: speak (read replies aloud), listen (on the Mac's mic), on (both) or off", terminalOnly: true },
  diveSayVoice: { parse: (v) => (['', 'default', 'none', '-'].includes(v.trim().toLowerCase()) ? '' : /^[\w .()'-]{1,80}$/.test(v.trim()) ? v.trim() : undefined), help: 'voice that reads dive replies: a macOS voice (say -v ?), an Azure voice (id-ID-ArdiNeural), or "default"', terminalOnly: true },
  diveHotkey: { parse: parseHotkeySetting, help: 'pressed in any app during a dive: stops the step and brings SEEKER back, e.g. ctrl+option+d, cmd+shift+f12 or f19 ("off" for none)', terminalOnly: true },
  diveMetrics: { parse: bool, help: "save each dive's stage timings (text only: no task, screenshots or audio) to ~/.seeker/dive/metrics.jsonl", terminalOnly: true },
  diveEngine: { parse: (v) => (['legacy', 'native', 'auto'].includes(v.toLowerCase()) ? v.toLowerCase() : undefined), help: 'what sees and drives the screen in a dive: legacy (screencapture + osascript), native (the Seeker Dive app, beta) or auto', terminalOnly: true },
  diveProfile: { parse: (v) => (['balanced', 'fast', 'local'].includes(v.toLowerCase()) ? v.toLowerCase() : undefined), help: 'balanced (long tasks on your model, short steps on diveModel), fast (diveModel for everything) or local (never a cloud model in a dive)', terminalOnly: true },
  diveDisplay: { parse: (v) => (['', 'main', '-'].includes(v.trim().toLowerCase()) ? '' : /^\d{1,12}$/.test(v.trim()) ? v.trim() : undefined), help: 'the display a native dive captures, by id ("main" for the main display); /dive display lists the choice', terminalOnly: true },
  diveSpendCap: { parse: budgetSetting, help: "the most one dive may spend: tokens ('500k') or dollars ('$1'); '' for no limit", terminalOnly: true },
  diveOverlay: { parse: bool, help: 'during a dive, show what it is doing in a strip at the top of the screen (left out of its screenshots)', terminalOnly: true },
  apiKeys: { parse: () => undefined, help: 'API keys of the cloud providers: Enter to choose one and paste its key', opens: true, terminalOnly: true },
  telegramToken: {
    parse: (v) => (['none', 'off', '-'].includes(v.trim().toLowerCase()) ? '' : /^\d{5,}:[\w-]{30,}$/.test(v.trim()) ? v.trim() : undefined),
    help: 'bot token from @BotFather, for `seeker gateway` ("none" to clear)',
    telegram: 'token',
    secret: true,
    terminalOnly: true,
  },
  telegramAllow: {
    parse: (v) => {
      if (['none', 'off', '-'].includes(v.trim().toLowerCase())) return [];
      const ids = v.split(/[\s,]+/).filter(Boolean);
      return ids.length && ids.every((id) => /^\d+$/.test(id)) ? [...new Set(ids)] : undefined;
    },
    help: 'Telegram user ids the bot answers, comma separated; message the bot to learn yours ("none" to clear)',
    telegram: 'allow',
    terminalOnly: true,
  },
  keepAlive: { parse: (v) => v, help: 'how long the model stays in memory' },
  host: {
    parse: (v) => {
      try {
        return /\s/.test(v) ? undefined : normalizeHost(v);
      } catch {
        return undefined;
      }
    },
    help: 'Ollama server address',
  },
};

export const configPath = () => CONFIG_FILE;

/** Accepts the loose forms OLLAMA_HOST allows ("0.0.0.0:11434", "localhost"). */
export function normalizeHost(host) {
  if (!host) return DEFAULTS.host;
  let h = String(host).trim();
  if (!/^https?:\/\//i.test(h)) h = `http://${h}`;
  const url = new URL(h);
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (!url.port && url.protocol === 'http:') url.port = '11434';
  return url.origin;
}

function readFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Makes SEEKER's folder private to its owner (0700). Conversations, prompt history and logs kept
 * in it can hold whatever was pasted, a key included; other accounts on the machine must not read them.
 */
export function secureHomeDir() {
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
    if (fs.statSync(HOME_DIR).mode & 0o077) fs.chmodSync(HOME_DIR, 0o700);
  } catch {
    // A folder that cannot be changed (not ours, read-only) must not stop SEEKER from starting.
  }
}

export function loadConfig() {
  secureHomeDir();
  const config = { ...DEFAULTS, ...readFile() };
  if (process.env.OLLAMA_HOST) config.host = process.env.OLLAMA_HOST;
  if (process.env.SEEKER_MODEL) config.model = process.env.SEEKER_MODEL;
  config.host = normalizeHost(config.host);
  return config;
}

/** Persists only the given keys, leaving the rest of the file as it was. */
export function saveConfig(patch) {
  secureHomeDir();
  const next = { ...readFile(), ...patch };
  // The file can hold API keys, so only the owner may read it.
  fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(CONFIG_FILE, 0o600);
}

/** Saves one of the Telegram settings under gateway.telegram, in memory and on disk, leaving the rest of gateway alone. */
export function saveTelegramSetting(config, name, value) {
  const put = (gateway) => ({ ...(gateway ?? {}), telegram: { ...(gateway?.telegram ?? {}), [name]: value } });
  config.gateway = put(config.gateway);
  saveConfig({ gateway: put(readFile().gateway) });
}

/** Updates one provider's entry, in memory and on disk. A value of `undefined` removes that key. */
export function saveProviderConfig(config, id, patch) {
  const entry = { ...(config.providers?.[id] ?? {}), ...patch };
  for (const key of Object.keys(entry)) if (entry[key] === undefined) delete entry[key];
  config.providers = { ...(config.providers ?? {}), [id]: entry };
  saveConfig({ providers: { ...(readFile().providers ?? {}), [id]: entry } });
}
