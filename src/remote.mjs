// Remote control: `seeker remote` keeps agents running on this machine and
// lets their owner work with them from a phone, through a small relay server
// (see remote-server/) that the owner hosts.
//
// This process only makes outgoing connections to the relay — nothing listens
// on this machine. Everything sent either way is encrypted with a key derived
// from a secret that exists only here and on the phone; the relay is given
// just the hash of an access token and cannot read or forge anything.
// Edits and commands still need approval, which is asked for on the phone.
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addItems, checklistCount, checklistStamp, checklistView, loadChecklist, removeItem, setStatus, updateChecklist } from './checklist.mjs';
import { PHONE_FILES, isSlashCommand, runPhoneCommand } from './commands.mjs';
import { HOME_DIR, SETTINGS, VERSION, saveConfig, saveProviderConfig } from './config.mjs';
import { cardThumb, fullImage, kilobytes, previewOf, receivedImages } from './images.mjs';
import { LINK_FILE, listenLink, readLines, sameKey, writeLine } from './link.mjs';
import { createProvider, needsKey, providerDefs } from './providers.mjs';
import { redactSecrets } from './secrets.mjs';
import { TOOL_BY_NAME } from './tools.mjs';
import { ANSI } from './text.mjs';
import { CHUNK_BYTES, FILE_ID, INBOX, MAX_TRANSFER_BYTES, announcedFiles, cardFacts, filesNamed, listedFiles, receiveFile, savePicture, sendFile } from './transfer.mjs';
import { crewMeta, orchMeta } from './crew.mjs';
import { MAX_VOICE_BYTES, transcribe } from './transcribe.mjs';
import { AZURE_VOICES, MAX_SPEECH_CHARS, azureSpeech, isAzureVoice, parseRegion, synthesize } from './speech.mjs';
import { contextSize, gitInfo, tildify } from './ui.mjs';
import { usageSummary } from './usage.mjs';
import { createVapidKeys, sendPush } from './webpush.mjs';

// A notification's text: one line, keys hidden before it is cut short (a cut key no longer looks like one).
const brief = (text) => redactSecrets(text).replace(/\s+/g, ' ').slice(0, 160);

const plain = (text) => String(text ?? '').replace(ANSI, '');
const MAX_ITEMS = 400; // transcript entries kept per workspace
const SNAPSHOT_EVERY = 400; // events between full snapshots, which let the relay drop older ones
const COMMAND_MAX_AGE = 5 * 60 * 1000;
const NOTIFY_FINISHED_AFTER = 30_000; // a turn shorter than this ends without a notification
const QUEUE_MAX = 20; // instructions that can wait in one project
const PREVIEWS_KEPT = 6; // tool steps per workspace that keep their image previews in a snapshot
const FILE_CARDS_KEPT = 12; // answers per workspace whose file cards keep their small pictures
const PREVIEWS_PER_STEP = 4;
const INSTRUCTION_MAX = 20_000; // characters in one of them
const RUN_REPLY_MAX = 8000; // characters of an answer to a scheduled run, and of the report quoted under it
const RUN_QUOTE_MAX = 8000;
const PAUSED = {
  stopped: 'The queue is paused because the task was stopped.',
  failed: 'The queue is paused because the task failed.',
  restart: 'The queue is paused because SEEKER was restarted on your Mac.',
};

// ── Keys and encryption ────────────────────────────────────────────────────

/** From the one shared secret: the token that opens the relay, and the key that hides the content from it. */
export function deriveKeys(secret) {
  const derive = (label) => crypto.createHmac('sha256', secret).update(label).digest();
  const token = derive('seeker-remote-auth-v1').toString('hex');
  return { token, key: derive('seeker-remote-enc-v1'), authHash: crypto.createHash('sha256').update(token).digest('hex') };
}

/** AES-256-GCM; output is base64 of nonce ‖ ciphertext ‖ tag, the layout the browser's WebCrypto uses too. */
export function seal(key, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64');
}

/** Throws if the text was not sealed with this key or was altered on the way. */
export function unseal(key, text) {
  const raw = Buffer.from(text, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8'));
}

// ── What the agent "draws on" when its user is on a phone ───────────────────

/**
 * Stands in for the terminal UI. Instead of printing, it reports transcript
 * items — the user's message, the answer as it streams, each tool step — to
 * `emit`, which sends them to the phone.
 */
export class WebUI {
  constructor(emit) {
    this.emit = emit;
    this.c = new Proxy({}, { get: () => (s) => String(s) });
    this.showThinking = false;
    this.tool = null;
    this.running = []; // tool rows shown as running; several at once when a provider runs tools in parallel
    this.count = 0;
    this.answer = null; // { id, pending } — the assistant message being streamed
    this.timer = null;
    this.failed = false; // an error was shown since the turn began
    this.onStep = () => {};
  }

  /** What the agent is doing right now: `phase` is thinking | executing | responding. */
  #activity(phase, text) {
    this.emit({ t: 'activity', phase, text });
  }

  #item(item) {
    const full = { id: `i${++this.count}`, at: Date.now(), ...item };
    this.emit({ t: 'item', item: full });
    return full;
  }

  /** `images` are the pictures sent with the message: their names, and a small preview where there is one. */
  /** `via` says how it got here when it was not simply sent: 'queue' (it waited its turn) or 'steer' (sent into a running task). */
  /** Files sent from the phone with it are listed as `files`, so the phone shows them as cards and can fetch them back. */
  user(text, images = [], via = null) {
    const files = listedFiles(text, PHONE_FILES);
    this.#item({ kind: 'user', text, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), ...(via ? { via } : {}) });
  }

  turnStart() {
    this.failed = false;
    this.#flushAnswer();
    this.answer = null;
    this.tool = null;
    this.running = [];
  }

  answerStart() {
    // Each reply of the model is its own message, even within one turn.
    this.#flushAnswer();
    this.answer = null;
  }

  answerStream() {
    return {
      push: (text) => {
        if (!this.answer) {
          this.answer = { id: this.#item({ kind: 'assistant', text: '' }).id, pending: '' };
          this.#activity('responding', 'Writing the answer');
        }
        this.answer.pending += text;
        // Tokens arrive many times a second; they are sent on in small batches.
        this.timer ??= setTimeout(() => this.#flushAnswer(), 250);
      },
      flush: () => this.#flushAnswer(),
    };
  }

  #flushAnswer() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.answer?.pending) return;
    this.emit({ t: 'patch', id: this.answer.id, append: this.answer.pending });
    this.answer.pending = '';
  }

  toolStart(doing, done, summary = '') {
    this.#flushAnswer();
    const text = plain(summary).replace(/\s*\n\s*/g, ' ⏎ ').slice(0, 400);
    // The same step can be announced again: once to ask approval and once when it starts, or — when a
    // provider runs several tools at once — again when it finishes after another one started. It is the
    // row already shown, not a new one; a new row would leave the first one "running" for good.
    const shown = this.running.find((t) => t.doing === doing && t.summary === text);
    if (shown) {
      this.tool = shown;
      return;
    }
    const item = this.#item({ kind: 'tool', state: 'running', doing, done, summary: text });
    this.tool = { id: item.id, doing, done, summary: text, open: false, finished: false, diff: null };
    this.running.push(this.tool);
    this.#activity('executing', `${doing} ${text}`.trim());
  }

  #finish(patch) {
    const { tool } = this;
    this.emit({ t: 'patch', id: tool.id, patch });
    tool.finished = true;
    this.running = this.running.filter((t) => t !== tool);
    this.tool = null;
    this.onStep();
  }

  toolOpen() {
    if (this.tool) this.tool.open = true;
  }

  diff(diff) {
    if (!this.tool) return;
    // The numbered rows go along (at most a few dozen), so the phone draws the change as the terminal does.
    this.tool.diff = diff;
    this.emit({ t: 'patch', id: this.tool.id, patch: { diff } });
  }

  toolLine() {}

  toolRunning() {
    if (this.tool) this.emit({ t: 'patch', id: this.tool.id, patch: { state: 'running' } });
  }

  /** `images` are pictures the tool returned (read_file on an image): the phone is sent a small preview of each. */
  toolDone(note, display, maxLines = 4, images = []) {
    if (!this.tool) return;
    const output = String(display ?? '').split('\n').filter((l) => l.trim()).slice(0, Math.max(maxLines, 12)).map((l) => l.slice(0, 300));
    const shown = (Array.isArray(images) ? images : []).slice(0, PREVIEWS_PER_STEP).map((image) => {
      const preview = previewOf(image);
      // Where the picture is on this machine, so the phone can ask for the whole of it later.
      const file = typeof image.file === 'string' && path.isAbsolute(image.file) ? { file: image.file } : {};
      return { name: path.basename(String(image.name ?? 'image')), mime: preview?.mime ?? null, thumb: preview?.data ?? null, ...file };
    });
    this.#finish({ state: 'done', note: note ?? '', output, ...(shown.length ? { images: shown } : {}) });
  }

  /** Files an answer named that the phone can download: `{ name, mime, bytes, file }`, `file` being where it is here. */
  offer(id, files) {
    this.emit({ t: 'patch', id, patch: { files } });
  }

  /** A reply that did not come from this conversation's model (a scheduled job's), with the files it names. */
  posted(text, files = []) {
    return this.#item({ kind: 'assistant', text, ...(files.length ? { files } : {}) });
  }

  toolFail(message) {
    if (!this.tool) return;
    this.#finish({ state: 'failed', note: plain(message).split('\n')[0] });
  }

  notice(text) {
    this.#item({ kind: 'notice', level: 'info', text: plain(text).trim() });
  }

  /**
   * A list for the phone: boxes to tick for a skill's choices (what is ticked comes back as a
   * message), or, with mode 'one', rows to tap one of (the skills).
   */
  choose({ skill, title, items, attachment, mode }) {
    this.emit({ t: 'choose', ...(mode ? { mode } : {}), ...(skill ? { skill } : {}), title, items: items.map(({ value, description }) => ({ value, description })), ...(attachment ? { attachment } : {}) });
  }

  /** The settings, each with its value and the values it can take, for the phone to change with a tap. */
  settings(items) {
    this.emit({ t: 'settings', items });
  }

  warn(text) {
    this.#item({ kind: 'notice', level: 'warn', text: plain(text).trim() });
  }

  error(text) {
    this.failed = true;
    this.#item({ kind: 'notice', level: 'error', text: plain(text).trim() });
  }

  /** Plain output of a /command (a list, a status table). */
  line(text) {
    const shown = plain(text).replace(/^\n+|\s+$/g, '');
    if (shown) this.#item({ kind: 'notice', level: 'info', text: shown });
  }

  startSpinner(label) {
    // The spinner runs while the model has been asked and nothing has come back yet.
    this.#activity('thinking', plain(label));
  }

  // Parts of the terminal interface with no meaning here.
  stopSpinner() {}
  ensureNewline() {}
  thinkStart() {
    this.#activity('thinking', 'Thinking');
  }
  thinkChunk() {}
  thinkEnd() {}
}

/**
 * Drops the previews of all but the last `keep` tool steps that carry images, so a snapshot of a long
 * session stays small. The names stay; the phone shows those instead.
 */
export function keepRecentPreviews(items, keep = PREVIEWS_KEPT) {
  let seen = 0;
  let cards = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === 'assistant' && item.files?.some((f) => f.thumb)) {
      // A file card without its picture still opens the file; it just shows its kind instead.
      if (++cards > FILE_CARDS_KEPT) item.files = item.files.map(({ thumb, ...f }) => f);
      continue;
    }
    if (item.kind !== 'tool' || !item.images?.some((image) => image.thumb)) continue;
    if (++seen > keep) item.images = item.images.map(({ name, file }) => ({ name, mime: null, thumb: null, ...(file ? { file } : {}) }));
  }
}

// ── One project folder with its own agent ───────────────────────────────────

const TITLES = { exec: 'Run this command?', write: 'Apply this change?', net: 'Open this address?', screen: 'Look at the screen?', control: 'Use the mouse and keyboard?', other: 'Use this tool?' };

/**
 * A saved conversation as the phone's transcript: what was said, and each step taken (without its output,
 * which is not saved). Used when a conversation is continued: after /resume, and after a restart.
 */
export function transcriptOf(messages, at = Date.now()) {
  const items = [];
  const add = (item) => items.push({ id: `h${items.length + 1}`, at, ...item });
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'user' && typeof message.content === 'string' && message.content.trim()) add({ kind: 'user', text: message.content });
    if (message?.role !== 'assistant') continue;
    if (typeof message.content === 'string' && message.content.trim()) add({ kind: 'assistant', text: message.content });
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      const name = String(call?.function?.name ?? 'tool');
      let args = call?.function?.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      const tool = TOOL_BY_NAME.get(name);
      let summary = '';
      try {
        summary = String(tool?.summary?.(args) ?? '');
      } catch {}
      add({ kind: 'tool', state: 'done', doing: tool?.verbs?.[0] ?? name, done: tool?.verbs?.[1] ?? name, summary: plain(summary).replace(/\s*\n\s*/g, ' ⏎ ').slice(0, 400) });
    }
  }
  return items.slice(-MAX_ITEMS);
}

/** A project opened from the phone, or null (none, or a terminal session, which settles its own model). */
const own = (workspace) => (workspace && !workspace.linked ? workspace : null);

export class Workspace {
  /**
   * @param {object} daemon  the RemoteDaemon, or for a session running in a terminal the TerminalLink that leads to one
   * @param {{ id?: string, terminal?: boolean }} [opts]  `terminal`: the conversation is typed in a terminal on this machine
   */
  constructor(daemon, cwd, { id = null, terminal = false } = {}) {
    this.daemon = daemon;
    this.cwd = cwd;
    this.terminal = terminal;
    this.ownModel = false; // true once the phone gave this project a model of its own (config.projectModels)
    this.id = id ?? crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 10);
    this.name = path.basename(cwd) || cwd;
    this.items = [];
    this.status = 'idle'; // idle | working | approval
    this.activity = '';
    this.phase = null; // thinking | executing | responding, while working
    this.outcome = null; // how the last turn ended: completed | failed | stopped
    this.unread = null; // 'failed' | 'completed': an ending the phone was notified of and has not looked at yet
    this.stopped = false;
    this.stopping = false; // a stop was asked for and the turn has not ended yet
    this.turn = null; // names the turn in progress, so a stop can only end the one it was meant for
    this.tools = { total: 0, failed: 0 };
    this.startedAt = null; // when the turn in progress began
    this.lastAt = null; // when anything last happened here
    this.talk = null; // talk mode from the phone: { planning } — whether plan mode was on before it began
    this.ui = new WebUI((event) => this.#report(event));
    this.ui.onStep = () => this.touch();
  }

  /** Keeps a copy of the transcript (so a snapshot can be sent at any time) and passes the event on. */
  #report(event) {
    this.lastAt = Date.now();
    if (event.t === 'item') {
      if (event.item.kind === 'tool') this.tools.total += 1;
      this.items.push(event.item);
      if (this.items.length > MAX_ITEMS) this.items.shift();
    } else if (event.t === 'patch') {
      const item = this.items.find((i) => i.id === event.id);
      if (event.patch?.state === 'failed') this.tools.failed += 1;
      if (item) {
        Object.assign(item, event.patch ?? {});
        if (event.append) item.text = (item.text ?? '') + event.append;
      }
      if (event.patch?.images || event.patch?.files) keepRecentPreviews(this.items);
    } else if (event.t === 'activity') {
      this.activity = event.text;
      this.phase = event.phase ?? null;
      return this.touch();
    }
    this.daemon.send({ ...event, ws: this.id });
  }

  async open() {
    const built = await this.daemon.build(this.cwd, this.ui, (request) => this.#approval(request), this.daemon.info);
    this.agent = built.agent;
    this.session = built.session;
    this.agent.hooks.askUser = (request) => this.#question(request);
    this.agent.onCrew = () => this.crewChanged();
    this.agent.onOrch = (event) => this.orchEvent(event);
    this.git = gitInfo(this.cwd);
  }

  meta() {
    const { agent } = this;
    const todos = agent.state.todos ?? [];
    const done = todos.filter((t) => t.status === 'completed').length;
    const current = todos.find((t) => t.status === 'in_progress')?.content ?? '';
    return {
      id: this.id,
      name: this.name,
      path: tildify(this.cwd),
      branch: this.git?.branch ?? '',
      status: this.status,
      phase: this.status === 'working' ? this.phase : null,
      outcome: this.status === 'idle' ? this.outcome : null,
      unread: this.unread,
      activity: this.status === 'idle' ? '' : this.activity,
      startedAt: this.status === 'idle' ? null : this.startedAt,
      turn: this.status === 'idle' ? null : this.turn,
      stopping: this.status !== 'idle' && this.stopping,
      // What can be done to this conversation while it works. A terminal session answers for itself, so it has none.
      ...(this.terminal ? {} : { can: { queue: true, steer: agent.canSteer, stop: true } }),
      lastAt: this.lastAt,
      tools: { ...this.tools, running: this.status === 'idle' || !this.ui.tool ? null : `${this.ui.tool.doing} ${this.ui.tool.summary}`.trim() },
      // Counted by the provider; null until it has reported once.
      tokens: agent.usage.known ? { input: agent.usage.input, output: agent.usage.output, totalInput: agent.usage.totalInput, totalOutput: agent.usage.totalOutput } : null,
      model: agent.model,
      provider: agent.provider.label,
      local: Boolean(agent.provider.local),
      used: agent.contextTokens(),
      limit: agent.contextLimit(),
      vision: Boolean(agent.caps.vision || agent.provider.ownTools),
      progress: todos.length ? { done, total: todos.length, current } : null,
      // The project checklist's count and version: the phone's Checklist tab asks for the list when it changes.
      checklist: checklistCount(this.cwd),
      // The helpers at work for this message, each with a stop of its own (src/crew.mjs).
      crew: crewMeta(agent),
      // An orchestration planned, running or finished (/orch): the phone's dashboard card.
      orch: orchMeta(agent),
      ...(this.terminal ? { terminal: true } : {}),
      // Chose its own model on the phone, instead of following the default.
      ...(this.ownModel ? { ownModel: true } : {}),
      // Plan mode: nothing is changed until the plan is approved. The phone's talk page shows Run while it is on.
      ...(agent.permissions?.planning ? { planning: true } : {}),
      ...(this.talk ? { talk: true } : {}),
    };
  }

  /**
   * Talk mode from the phone: the user speaks and hears the replies. Starting it (or "Talk more" after a plan was
   * run) turns plan mode on, so the conversation is a discussion: the model may look, and nothing is changed
   * until the user taps Run, which is /plan go. Ending it puts plan mode back as it was before talk began.
   */
  setTalk(on) {
    if (on) {
      this.talk ??= { planning: Boolean(this.agent.permissions.planning) };
      // Never in the middle of a turn: a plan carried out with Run must not be stopped halfway by plan mode
      // coming back. The phone asks again when the project is idle, at the start of the next turn of the talk.
      if (this.status === 'idle') this.agent.permissions.planning = true;
      this.agent.talking = true;
    } else if (this.talk) {
      // Left as it was found; a plan carried out with Run (plan mode off) stays carried out.
      if (!this.talk.planning) this.agent.permissions.planning = false;
      this.talk = null;
      this.agent.talking = false;
    }
    this.touch();
  }

  /** Marks how the turn ended as not yet seen on the phone (it counts on the app's badge), and tells the phone. */
  #unread(kind) {
    this.unread = kind;
    this.touch();
  }

  /** The phone opened this conversation: its ending no longer waits to be seen. */
  seen() {
    if (!this.unread) return;
    this.unread = null;
    this.touch();
  }

  /** Tells the phone this workspace's summary changed. */
  touch() {
    this.daemon.send({ t: 'ws', ws: this.meta() });
    if (this.status === 'idle') this.daemon.usageChanged?.();
  }

  /** Put to the user on the phone; resolves with 'y' | 'a' | 'n' | their written instruction | null. */
  async #approval({ tool, warning, always }) {
    const current = this.ui.tool;
    const kind = TITLES[tool.risk] ? tool.risk : 'other';
    const approval = {
      id: crypto.randomBytes(6).toString('hex'),
      ws: this.id,
      wsName: this.name,
      kind,
      tool: tool.name,
      title: TITLES[kind],
      doing: current?.doing ?? tool.name,
      summary: current?.summary ?? '',
      cwd: tildify(this.cwd),
      diff: current?.diff ?? null,
      warning: warning ?? null,
      always: always ? plain(always) : null,
      at: Date.now(),
    };
    return this.#waiting(() => this.daemon.ask(approval));
  }

  /** The model's own question to the user; resolves with their answer, or null if they stopped the turn. */
  async #question({ question, options, other = true }) {
    return this.#waiting(() => this.daemon.ask({
      id: crypto.randomBytes(6).toString('hex'),
      ws: this.id,
      wsName: this.name,
      kind: 'question',
      title: question,
      options: options ?? [],
      // false when only the options will do: the phone shows no box for a typed answer.
      ...(other ? {} : { other: false }),
      cwd: tildify(this.cwd),
      at: Date.now(),
    }));
  }

  /**
   * Shows the workspace as waiting while `ask` is open. Counted, so that with more than one open it goes back
   * to work only when the last is answered, not when whichever began first ends.
   */
  async #waiting(ask) {
    this.asking = (this.asking ?? 0) + 1;
    this.status = 'approval';
    this.touch();
    try {
      return await ask();
    } finally {
      this.asking -= 1;
      if (!this.asking && this.status === 'approval') this.status = 'working';
      this.touch();
    }
  }

  /** Saves a picture from the phone in the inbox: `{ file }` where it is, or nothing if it could not be kept. */
  #keep(image) {
    const dir = this.daemon?.inbox;
    if (!dir || typeof image?.data !== 'string' || !image.data) return {};
    try {
      return { file: savePicture(dir, image) };
    } catch (err) {
      this.daemon.log?.(`${this.name}: could not keep ${image.name}: ${err.message}`);
      return {};
    }
  }

  /**
   * @param {ReturnType<typeof receivedImages>} images  pictures the phone sent with the message
   * @param {{ references?: boolean, echo?: boolean }} [opts]  `references` false for a prompt nobody typed (a loop, a goal
   *   step): its @ references stay text. `echo` false when what the user typed is already in the transcript (a /skill).
   */
  async run(text, images = [], { references = true, echo = true, via = null } = {}) {
    if (this.status !== 'idle') return;
    const started = Date.now();
    this.turn = crypto.randomBytes(4).toString('hex');
    this.status = 'working';
    this.activity = 'Starting';
    this.phase = 'thinking';
    this.outcome = null;
    this.unread = null;
    this.stopped = false;
    this.startedAt = started;
    // The transcript keeps the small previews; the pictures go to the model, and are kept in the inbox
    // beside the other files from the phone, so a tap on a preview can open the whole picture later.
    if (echo) this.ui.user(text, images.map((image) => ({ name: image.name, mime: image.thumb?.mime ?? null, thumb: image.thumb?.data ?? null, ...this.#keep(image) })), via);
    this.touch();
    try {
      await this.agent.runTurn(text, { images, references });
      this.ui.answerStream().flush();
      this.#offerFiles(started);
      this.session.save(this.agent.messages, this.agent.model);
      this.daemon.conversationChanged?.(this);
    } finally {
      this.status = 'idle';
      this.activity = '';
      this.phase = null;
      this.outcome = this.stopped ? 'stopped' : this.ui.failed ? 'failed' : 'completed';
      this.stopping = false;
      this.touch();
    }
    // What was sent into this turn and never reached the model goes back to the front of the queue.
    this.daemon.settled?.(this, this.outcome, this.agent.takeSteers());
    const url = `/#v=session:${this.id}`;
    if (this.outcome === 'failed') {
      const error = [...this.items].reverse().find((i) => i.kind === 'notice' && i.level === 'error');
      this.#unread('failed');
      this.daemon.notify({ title: `${this.name}: failed`, body: brief(error?.text ?? 'The task ended with an error.'), url, tag: `done-${this.id}` }, 'error');
    } else if (this.outcome === 'completed' && Date.now() - started >= this.daemon.notifyAfter) {
      const last = [...this.items].reverse().find((i) => i.kind === 'assistant' && i.text);
      this.#unread('completed');
      this.daemon.notify({ title: `${this.name}: finished`, body: brief(last?.text ?? 'The task has ended.'), url, tag: `done-${this.id}` }, 'done');
    }
  }

  /** A video or other file an answer of this turn names, and that exists here, gets a download button on the phone. */
  #offerFiles(since) {
    for (const item of this.items) {
      if (item.kind !== 'assistant' || item.at < since || !item.text || item.files) continue;
      const files = filesNamed(item.text, this.cwd);
      if (!files.length) continue;
      this.ui.offer(item.id, files);
      // Their pictures and lengths take a moment to make, so the cards come first and fill in after.
      Promise.all(files.map((f) => cardFacts(f, cardThumb))).then(
        (rich) => this.items.some((i) => i.id === item.id) && this.ui.offer(item.id, rich),
        () => {},
      );
    }
  }

  /**
   * A scheduled job that works in this folder has answered: its reply is shown in this conversation, with
   * the videos and other files it names as cards to download, as an answer of the model's would be. It is
   * only shown: the model's own history is not changed. Returns how many files were offered.
   */
  scheduled(name, reply) {
    const files = filesNamed(reply, this.cwd);
    const item = this.ui.posted(`**Scheduled · ${name}**\n\n${reply}`, files);
    if (files.length) {
      Promise.all(files.map((f) => cardFacts(f, cardThumb))).then(
        (rich) => this.items.some((i) => i.id === item.id) && this.ui.offer(item.id, rich),
        () => {},
      );
    }
    if (this.status === 'idle') this.#unread('completed');
    else this.touch();
    return files.length;
  }

  /**
   * A /command or /skill typed on the phone, run here as the terminal would run it. Its output goes to the
   * transcript; one that turns into a message for the model (a skill, /init) then runs as a turn.
   * @param {(key: string, raw: string) => void} configure  saves a setting for every project opened from the phone
   */
  async command(text, configure) {
    if (this.status !== 'idle') return;
    this.ui.user(text);
    this.status = 'working';
    this.activity = text.split(/\s/)[0];
    this.phase = 'executing';
    this.turn = crypto.randomBytes(4).toString('hex');
    this.stopped = false;
    this.startedAt = Date.now();
    this.touch();
    let result;
    try {
      const { agent, session } = this;
      // A skill with a list to choose from is answered with that list: the phone shows it to tick.
      const choose = (list) => this.ui.choose(list);
      const settings = (items) => this.ui.settings(items);
      const restart = this.daemon.restart ? () => this.daemon.restart(this) : null;
      // The transcript is replaced by the one continued; the phone is sent it whole.
      const resume = (file) => {
        const messages = this.resume(file);
        if (messages) this.daemon.send(this.daemon.snapshot(), { snapshot: true });
        return messages;
      };
      result = await runPhoneCommand(text, { agent, ui: this.ui, term: null, config: agent.config, permissions: agent.permissions, session, hub: null, autonomy: null, configure, choose, settings, restart, resume });
    } catch (err) {
      this.ui.warn(`  ${err.message}`);
    } finally {
      this.status = 'idle';
      this.activity = '';
      this.phase = null;
      this.stopping = false;
      this.touch();
    }
    if (result?.prompt) return this.run(result.prompt, [], { references: false, echo: false });
    this.daemon.settled?.(this, this.stopped ? 'stopped' : 'completed', []);
  }

  /** The helpers changed: the phone hears of it at most twice a second, the last change always. */
  crewChanged() {
    if (this.crewTimer) return;
    this.crewTimer = setTimeout(() => {
      this.crewTimer = null;
      this.touch();
    }, 500);
    this.crewTimer.unref?.();
  }

  /**
   * Something in an orchestration the user should hear of even with the app closed: a task that failed for
   * good (it waits for their decision), and a project whose tasks are all done.
   */
  orchEvent(event) {
    const url = `/#v=session:${this.id}`;
    if (event.kind === 'failed') {
      const t = event.task;
      const last = t.attempts?.at(-1);
      this.daemon.notify({ title: `${this.name}: ${t.project ? `${t.project} ` : ''}${t.id} needs you`, body: brief(`${t.title} failed after ${t.attempts?.length ?? 0} attempt(s)${last ? ` (last on ${last.model})` : ''}. Retry it or decide from the dashboard.`), url, tag: `orch-${this.id}-${t.id}` }, 'error');
    } else if (event.kind === 'project-done') {
      this.daemon.notify({ title: `${this.name}: ${event.project || 'project'} done ✓`, body: brief(`All ${event.done} task(s) passed for ${event.project || 'this project'}.`), url, tag: `orch-${this.id}-${event.project}` }, 'done');
    }
  }

  /** Stops one of the helpers at work, leaving the rest. False when it has already finished. */
  stopHelper(id) {
    return this.agent?.stopHelper(id) ?? false;
  }

  stop() {
    if (this.status !== 'idle' && !this.stopping) {
      this.stopped = true;
      this.stopping = true;
      this.touch();
    }
    this.agent.interrupt();
  }

  /** Hands an instruction to the turn in progress. False when there is none, or its provider cannot take one. */
  steer(text) {
    if (this.status === 'idle') return false;
    return this.agent.steer(text, () => this.ui.user(text, [], 'steer'));
  }

  /**
   * Continues the conversation saved in `file`: the model has it back, the phone gets its transcript, and
   * what follows is saved to that same file. Null when it cannot be read; nothing is changed then.
   */
  resume(file) {
    if (typeof this.session?.load !== 'function') return null;
    const messages = this.session.load(file);
    if (!messages) return null;
    this.reset();
    this.session.file = file; // reset() began a new file; this conversation keeps its own
    this.agent.messages = messages;
    let at = Date.now();
    try {
      at = fs.statSync(file).mtimeMs;
    } catch {}
    this.items = transcriptOf(messages, at);
    this.daemon.conversationChanged?.(this);
    return messages;
  }

  reset() {
    this.agent.messages = [];
    this.agent.state.todos = [];
    this.agent.usedTokens = 0;
    this.agent.usage = { input: 0, output: 0, totalInput: 0, totalOutput: 0, known: false };
    this.session.startNew();
    this.items = [];
    this.tools = { total: 0, failed: 0 };
    this.outcome = null;
  }
}

/**
 * A session that runs in a terminal on this machine and joined over the local link.
 * The daemon does not own its agent: it keeps a copy of what the terminal reports,
 * so a snapshot can include it, and passes on what the phone sends.
 */
class LinkedWorkspace {
  constructor(socket, ws) {
    this.linked = true;
    this.socket = socket;
    this.id = ws.id;
    this.items = Array.isArray(ws.items) ? ws.items.slice(-MAX_ITEMS) : [];
    this.#keep(ws);
  }

  #keep({ items, ...meta }) {
    this.last = { ...meta, id: this.id, terminal: true };
    this.name = String(meta.name ?? 'terminal');
  }

  get status() {
    return this.last.status;
  }

  meta() {
    return this.last;
  }

  /** The terminal's folder, from the path it reported (written with ~ for the home folder). */
  get cwd() {
    const shown = String(this.last.path ?? '');
    return shown === '~' || shown.startsWith('~/') ? path.join(os.homedir(), shown.slice(1)) : shown;
  }

  /** Applies an event the terminal sent to the copy kept here. */
  track(event) {
    if (event.t === 'ws' && event.ws) this.#keep(event.ws);
    else if (event.t === 'item' && event.item) {
      this.items.push(event.item);
      if (this.items.length > MAX_ITEMS) this.items.shift();
    } else if (event.t === 'patch') {
      const item = this.items.find((i) => i.id === event.id);
      if (!item) return;
      Object.assign(item, event.patch ?? {});
      if (event.append) item.text = (item.text ?? '') + event.append;
      if (event.patch?.images || event.patch?.files) keepRecentPreviews(this.items);
    }
  }

  /** `locked`: the phone that sent it has its app lock on (Face ID or PIN), which a session running with --yolo asks for. */
  message(text, images, locked = false) {
    writeLine(this.socket, { t: 'message', text, images, locked });
  }

  stop() {
    writeLine(this.socket, { t: 'stop' });
  }

  stopHelper(id) {
    writeLine(this.socket, { t: 'stop_helper', helper: id });
    return true;
  }
}

/** Where a folder named on the phone is: `~` is the home folder, and a bare name is inside it. */
const folderPath = (folder) => path.resolve(os.homedir(), folder === '~' || folder.startsWith('~/') ? path.join(os.homedir(), folder.slice(1)) : folder);

/**
 * Makes a folder for a new project, asked for from the phone. Only inside the
 * home folder, and never in or as a hidden folder: a phone must not be able to
 * write into ~/.ssh or anywhere outside what the user thinks of as their projects.
 * @throws {Error} with a message fit to show as it is
 */
export function newProjectFolder(cwd, home = os.homedir()) {
  const parts = path.relative(home, cwd).split(path.sep);
  if (!parts[0] || parts[0] === '..' || path.isAbsolute(parts[0])) throw new Error('A new project folder has to be inside your home folder.');
  if (parts.length > 4) throw new Error('That is too many folders deep for a new project.');
  for (const part of parts) {
    if (part.startsWith('.')) throw new Error('A new project folder cannot be hidden or inside a hidden folder.');
    if (part.length > 100 || /[\u0000-\u001f\u007f\\:]/.test(part)) throw new Error(`"${part.slice(0, 40)}" cannot be used as a folder name.`);
  }
  // The part of the path that exists already may be a link leading somewhere else.
  let existing = path.dirname(cwd);
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const real = fs.realpathSync(existing);
  const inside = path.relative(fs.realpathSync(home), real);
  if (inside.startsWith('..') || path.isAbsolute(inside)) throw new Error('A new project folder has to be inside your home folder.');
  if (!fs.statSync(real).isDirectory()) throw new Error(`${path.basename(existing)} is a file, not a folder.`);
  fs.mkdirSync(cwd, { recursive: true });
}

/** Whether `file` is really in `dir`, links followed: a link in the inbox must not lead out of it. */
function inside(dir, file) {
  try {
    const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(file));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

// ── The daemon ─────────────────────────────────────────────────────────────

/** Which kinds of notification a phone wants; everything is on unless it was switched off. */
const pushPrefs = (prefs) => ({ done: prefs?.done !== false, approval: prefs?.approval !== false, error: prefs?.error !== false });

/** Folders in the home directory that look like projects, to offer on the phone. */
function projectFolders() {
  const home = os.homedir();
  try {
    return fs
      .readdirSync(home, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .filter((e) => ['.git', 'package.json', 'pyproject.toml', 'SEEKER.md', 'AGENTS.md', 'CLAUDE.md'].some((f) => fs.existsSync(path.join(home, e.name, f))))
      .map((e) => `~/${e.name}`)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
      .slice(0, 60);
  } catch {
    return [];
  }
}

/**
 * Starts the `seeker remote` that replaces this one. The code as it is now on disk (after a pull, say) is
 * checked first: if it does not load, nothing is restarted and the phone keeps the one that works. The new
 * process runs on its own, outside this one's process group, so stopping this one does not stop it; it
 * waits for this one to be gone before it takes the relay and the terminal link (SEEKER_REPLACES).
 * @returns {number} its process id
 */
export function respawnDaemon({ argv = process.argv, env = process.env, pid = process.pid } = {}) {
  const [node, script, ...args] = argv;
  const check = spawnSync(node, [script, '--version'], { encoding: 'utf8', timeout: 30_000 });
  if (check.status !== 0) {
    const lines = String(check.stderr || check.stdout || check.error?.message || `exit ${check.status}`).trim().split('\n').map((l) => l.trim()).filter(Boolean);
    const why = lines.find((l) => /^\w*Error\b/.test(l)) ?? lines.at(-1) ?? `exit ${check.status}`;
    throw new Error(`The new version does not start, so the running one was kept: ${why.slice(0, 300)}`);
  }
  const child = spawn(node, [script, ...args], { detached: true, stdio: ['ignore', 'inherit', 'inherit'], env: { ...env, SEEKER_REPLACES: String(pid) } });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

export const REMOTE_LOG = path.join(HOME_DIR, 'remote.log');
const LOG_MAX_BYTES = 2 * 1024 * 1024; // then the file moves to remote.log.1 and a new one starts

/**
 * The daemon's log: each line goes to the terminal and, dated, to ~/.seeker/remote.log. A daemon started
 * by /restart writes to the terminal of the one it replaced, which may be closed by then, so the file is
 * the only place left to find out why it stopped. Never throws: a log that cannot be written is skipped.
 */
export function remoteLogger({ file = REMOTE_LOG, max = LOG_MAX_BYTES, stderr = process.stderr, now = () => new Date() } = {}) {
  stderr.on?.('error', () => {}); // a terminal that has gone away must not take the daemon with it
  return (line) => {
    const at = now();
    const text = redactSecrets(String(line));
    try {
      stderr.write(`${at.toTimeString().slice(0, 8)}  ${text}\n`);
    } catch {}
    if (!file) return;
    try {
      if (fs.statSync(file, { throwIfNoEntry: false })?.size > max) fs.renameSync(file, `${file}.1`);
      const stamp = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${at.toTimeString().slice(0, 8)}`;
      fs.appendFileSync(file, `${stamp}  ${text}\n`, { mode: 0o600 });
    } catch {}
  };
}

const CRASH_WINDOW = 10 * 60 * 1000;
const CRASHES_ALLOWED = 3; // restarts after a crash within CRASH_WINDOW; past that it stays down

/**
 * Keeps one stray error from silently ending `seeker remote`. A promise nobody waited for that fails is
 * written to the log and the daemon carries on. An exception nothing caught leaves the process in an
 * unknown state, so it is written to the log with its stack, a replacement is started the way /restart
 * starts one, and this process ends. The crash times travel in SEEKER_CRASHES, so a fault that
 * returns at once stops after a few tries instead of restarting forever.
 */
export function guardCrashes({ log, proc = process, respawn = respawnDaemon, exit = (code) => process.exit(code), env = process.env, now = Date.now }) {
  const describe = (err) => (err instanceof Error ? err.stack || err.message : String(err));
  proc.on('unhandledRejection', (reason) => log(`error nothing waited for (kept running): ${describe(reason)}`));
  proc.on('uncaughtException', (err) => {
    log(`crashed: ${describe(err)}`);
    const recent = String(env.SEEKER_CRASHES ?? '').split(',').map(Number).filter((t) => t > now() - CRASH_WINDOW);
    if (recent.length >= CRASHES_ALLOWED) {
      log(`crashed ${recent.length + 1} times in ${CRASH_WINDOW / 60_000} minutes, so it is not restarted. Start it again with \`seeker remote\`.`);
      return exit(1);
    }
    try {
      const pid = respawn({ env: { ...env, SEEKER_CRASHES: [...recent, now()].join(',') } });
      log(`restarting after the crash: seeker remote ${pid} takes over`);
    } catch (failure) {
      log(`could not restart after the crash: ${failure.message}`);
    }
    exit(1);
  });
}

/** Waits until process `pid` has ended. False if it is still there after `ms`. */
export async function processGone(pid, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return true;
    }
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export class RemoteDaemon {
  /**
   * @param {object} opts
   * @param {object} opts.config   needs config.remote.{ url, secret }
   * @param {string[]} opts.folders  workspaces to open at start
   * @param {(cwd: string, ui: WebUI, asker: Function) => Promise<{ agent, session }>} opts.build
   * @param {(line: string) => void} [opts.log]
   */
  constructor({ config, folders, build, info = null, log = () => {}, remember = true, push = {}, link = remember ? LINK_FILE : null, queueFile = remember ? path.join(HOME_DIR, 'queue.json') : null, inbox = INBOX, transcriber = transcribe, speaker = synthesize, respawn = respawnDaemon, cronRun = null, lockedWait = 60_000, conversationsFile = remember ? path.join(HOME_DIR, 'remote-conversations.json') : null }) {
    // Which saved conversation each project opened from the phone holds, so a restart continues it: folder → file.
    this.conversationsFile = conversationsFile;
    this.conversations = {};
    try {
      if (conversationsFile) this.conversations = JSON.parse(fs.readFileSync(conversationsFile, 'utf8')) ?? {};
    } catch {}
    // Runs a scheduled job now, for "Run now" on the phone (cron-runner.mjs's runNow; replaced in tests).
    this.cronRun = cronRun ?? (async (id, opts) => (await import('./cron-runner.mjs')).runNow(id, opts));
    this.cronRunning = new Set(); // ids of jobs started from the phone that have not finished
    this.respawn = respawn; // starts the process that replaces this one; see restart()
    this.lockedWait = lockedWait; // how long to wait before trying again when the relay has locked this address out
    this.quit = null; // how this process ends itself (set by whoever started it); without one, restart() only stops the daemon
    this.restarting = false;
    this.inbox = inbox; // where files sent from the phone are saved
    this.transcriber = transcriber; // voice note → text (src/transcribe.mjs; replaced in tests)
    this.speaker = speaker; // text → speech in an Azure voice, for talk mode (src/speech.mjs; replaced in tests)
    // Instructions waiting for a project's current task to end: workspace id → { cwd, items, paused }.
    // Kept on disk, so they outlive this process; what was waiting when it last ended comes back paused.
    this.queueFile = queueFile;
    this.queues = new Map();
    this.acks = new Map(); // key of an instruction → what was answered, so a repeat is answered the same and not done twice
    try {
      for (const [id, saved] of Object.entries(queueFile ? JSON.parse(fs.readFileSync(queueFile, 'utf8')) : {})) {
        const items = (Array.isArray(saved?.items) ? saved.items : []).filter((i) => typeof i?.id === 'string' && typeof i?.text === 'string').slice(0, QUEUE_MAX);
        if (items.length && typeof saved.cwd === 'string') this.queues.set(id, { cwd: saved.cwd, items, paused: 'restart' });
      }
    } catch {}
    this.linkFile = link; // where sessions running in a terminal join; null = they cannot
    this.linkServer = null;
    this.remember = remember; // false in tests, so they never touch the user's settings
    this.info = info; // what the current model can do; replaced when the model is switched from the phone
    this.notifyAfter = push.finishedAfter ?? NOTIFY_FINISHED_AFTER;
    this.pushAnyHost = Boolean(push.anyHost);
    this.pushFile = remember ? path.join(HOME_DIR, 'push.json') : null;
    this.subscriptions = [];
    try {
      if (this.pushFile) this.subscriptions = JSON.parse(fs.readFileSync(this.pushFile, 'utf8'));
    } catch {}
    // The identity pushes are signed with. It never leaves this machine; phones get only the public half.
    if (!config.remote.vapid) {
      config.remote = { ...config.remote, vapid: createVapidKeys() };
      if (remember) saveConfig({ remote: config.remote });
    }
    this.config = config;
    this.url = String(config.remote.url).replace(/\/+$/, '');
    this.keys = deriveKeys(config.remote.secret);
    this.build = build;
    // Log lines quote what the phone sent and what is asked about; a key in them is masked.
    this.log = (line) => log(redactSecrets(line));
    this.folders = folders;
    this.workspaces = new Map();
    this.approvals = new Map(); // id → { approval, resolve }
    this.outbox = [];
    this.sending = false;
    this.sinceSnapshot = 0;
    this.seen = new Set(); // ids of commands already carried out
    this.running = false;
    this.stream = null;
  }

  #headers() {
    return { authorization: `Bearer ${this.keys.token}`, 'content-type': 'application/json' };
  }

  // ── to the phone ──
  snapshot() {
    return {
      t: 'snapshot',
      device: { name: os.hostname().replace(/\.local$/, ''), at: Date.now(), version: VERSION, vapid: this.config.remote.vapid.publicKey, phones: this.subscriptions.length, provider: this.config.provider, model: this.config.model, settings: this.#settings() },
      workspaces: [...this.workspaces.values()].map((w) => ({ ...w.meta(), items: w.items, queue: this.queueView(w.id) })),
      approvals: [...this.approvals.values()].map((a) => a.approval),
      folders: projectFolders(),
      usage: this.#usage(),
    };
  }

  /** Token counts from the ledger on this machine (src/usage.mjs). Numbers only; sealed like everything else sent. */
  #usage() {
    const usage = usageSummary();
    // The names the phone shows for the providers in the ledger ("Claude Code", not "claude-code").
    const labels = new Map(providerDefs(this.config).map((p) => [p.id, p.label]));
    usage.providers = Object.fromEntries(Object.keys(usage.total.by ?? {}).map((id) => [id, labels.get(id) ?? id]));
    this.usageSent = JSON.stringify(usage);
    return usage;
  }

  /** Tells the phone when the counts have moved: after a task here, or one in a terminal on this machine. */
  usageChanged() {
    const before = this.usageSent;
    const usage = this.#usage();
    if (this.usageSent !== before) this.send({ t: 'usage', usage });
  }

  send(event, { snapshot = false } = {}) {
    if (snapshot) {
      this.outbox = []; // a snapshot already contains everything still waiting to go out
      this.sinceSnapshot = 0;
    } else if (++this.sinceSnapshot >= SNAPSHOT_EVERY) {
      return this.send(this.snapshot(), { snapshot: true });
    }
    this.outbox.push({ c: seal(this.keys.key, event), snapshot });
    this.#drain();
  }

  async #drain() {
    if (this.sending) return;
    this.sending = true;
    let failing = false;
    try {
      while (this.outbox.length && this.running) {
        const batch = this.outbox.slice(0, 50);
        try {
          const res = await fetch(`${this.url}/agent/events`, { method: 'POST', headers: this.#headers(), body: JSON.stringify({ events: batch }), signal: AbortSignal.timeout(20_000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          // Remove exactly what was sent: while it was on its way, a snapshot may have replaced the queue.
          const sent = new Set(batch);
          this.outbox = this.outbox.filter((entry) => !sent.has(entry));
          failing = false;
        } catch (err) {
          if (!failing) this.log(`relay: could not send (${err.cause?.code ?? err.message}) — will retry`);
          failing = true;
          // Offline for now. What is waiting is replaced by a snapshot once the relay is reachable again.
          if (this.outbox.length > 500) this.outbox = [];
          await new Promise((resolve) => setTimeout(resolve, 3000));
          if (!this.outbox.some((e) => e.snapshot)) {
            this.outbox = [{ c: seal(this.keys.key, this.snapshot()), snapshot: true }];
            this.sinceSnapshot = 0;
          }
        }
      }
    } finally {
      this.sending = false;
    }
  }

  #saveSubscriptions() {
    if (!this.pushFile) return;
    try {
      fs.writeFileSync(this.pushFile, JSON.stringify(this.subscriptions, null, 2), { mode: 0o600 });
    } catch {}
  }

  /**
   * Sends a notification to every paired phone that asked for this kind. Returns how many were accepted.
   * @param {'approval' | 'done' | 'error' | null} [kind]  null reaches every phone (tests, greetings)
   */
  async notify(payload, kind = null) {
    const wanted = this.subscriptions.filter((s) => !kind || s.prefs?.[kind] !== false);
    if (!wanted.length) return 0;
    // A notification shows on the lock screen, where anyone near the phone can read it: no keys in it.
    const clean = (text) => (typeof text === 'string' ? redactSecrets(text) : text);
    payload = { ...payload, title: clean(payload.title), body: clean(payload.body), badge: this.badge() };
    const results = await Promise.all(
      wanted.map((subscription) => sendPush(subscription, payload, this.config.remote.vapid, { subject: this.url, anyHost: this.pushAnyHost }).then((result) => ({ subscription, ...result }))),
    );
    // A phone that removed the app, or revoked the permission, is forgotten.
    const gone = results.filter((r) => r.gone).map((r) => r.subscription.endpoint);
    if (gone.length) {
      this.subscriptions = this.subscriptions.filter((s) => !gone.includes(s.endpoint));
      this.#saveSubscriptions();
    }
    const failed = results.filter((r) => !r.ok && !r.gone);
    if (failed.length) this.log(`push: ${failed.length} notification(s) not accepted (status ${failed.map((r) => r.status).join(', ')})`);
    return results.filter((r) => r.ok).length;
  }

  /**
   * The number on the app's icon: what waits for the user. Requests waiting for an answer, and
   * conversations whose ending the phone was notified of and has not opened since. Work in progress
   * and routine steps never count.
   */
  badge() {
    let unread = 0;
    for (const workspace of this.workspaces.values()) if (!workspace.linked && workspace.unread) unread += 1;
    return this.approvals.size + unread;
  }

  /** Shows an approval (or a question from the model) on the phone and waits for the answer. */
  ask(approval) {
    return new Promise((resolve) => {
      this.approvals.set(approval.id, { approval, resolve });
      this.send({ t: 'approval', approval });
      const question = approval.kind === 'question';
      const what = question ? approval.title : `${approval.doing} ${approval.summary}`;
      this.log(`${question ? 'question' : 'approval needed'} in ${approval.wsName}: ${what}`.slice(0, 110));
      this.notify({ title: `${approval.wsName}: ${question ? 'Seeker has a question' : approval.title}`, body: brief(what), url: `/#v=review:${approval.id}`, tag: approval.id }, 'approval');
    });
  }

  /** Makes `model` on `providerId` the model of every open workspace, now and for the next start. */
  /** The model a project chose for itself on the phone, or null when it follows the default. */
  #projectModel(cwd) {
    const pick = this.config.projectModels?.[cwd];
    return typeof pick?.provider === 'string' && typeof pick?.model === 'string' ? pick : null;
  }

  /** Remembers (or with null forgets) a project's own model; on disk too unless this daemon was told not to remember. */
  #saveProjectModel(cwd, pick) {
    const all = { ...(this.config.projectModels ?? {}) };
    if (pick) all[cwd] = pick;
    else delete all[cwd];
    this.config.projectModels = all;
    if (this.remember) saveConfig({ projectModels: all });
  }

  /** Puts a model on one project's agent. The model is checked first, so one that cannot run changes nothing. */
  async #useModel(workspace, providerId, model) {
    // Each workspace gets its own provider object: some keep a session per conversation.
    const provider = createProvider(providerId, this.config);
    const info = await provider.describe(model);
    workspace.agent.setModel(model, info, provider);
    workspace.agent.usedTokens = 0;
    workspace.agent.lastStats = null;
    return provider.label;
  }

  /**
   * From inside a project the phone switches that project only, and it keeps the model when it is opened again.
   * Without one (Settings, or an older app) it changes the default, used by every project without a model of its own.
   */
  async #switchModel(providerId, model, workspace = null) {
    if (workspace) {
      if (workspace.linked) throw new Error('This conversation runs in a terminal on your Mac. Switch its model there.');
      if (workspace.status !== 'idle') throw new Error(`${workspace.name} is still working. Stop it before switching model.`);
      const label = await this.#useModel(workspace, providerId, model);
      this.#saveProjectModel(workspace.cwd, { provider: providerId, model });
      workspace.ownModel = true;
      workspace.touch();
      return label;
    }
    const following = [...this.workspaces.values()].filter((w) => !w.linked && !w.ownModel);
    const busy = following.find((w) => w.status !== 'idle');
    if (busy) throw new Error(`${busy.name} is still working. Stop it before switching model.`);
    const first = createProvider(providerId, this.config);
    const info = await first.describe(model); // fails here if the model or the provider is not usable
    this.info = info;
    this.config.provider = providerId;
    this.config.model = model;
    if (this.remember) {
      saveConfig({ provider: providerId, model });
      saveProviderConfig(this.config, providerId, { model });
    }
    // A terminal session chooses its own model, in the terminal; a project with its own model keeps it.
    for (const workspace of following) {
      // Each workspace gets its own provider object: some keep a session per conversation.
      workspace.agent.setModel(model, info, createProvider(providerId, this.config));
      workspace.agent.usedTokens = 0;
      workspace.agent.lastStats = null;
    }
    return first.label;
  }

  /** A project with its own model goes back to the default one. */
  #followDefault(workspace) {
    if (workspace.linked) throw new Error('This conversation runs in a terminal on your Mac. Switch its model there.');
    if (workspace.status !== 'idle') throw new Error(`${workspace.name} is still working. Stop it before switching model.`);
    workspace.agent.setModel(this.config.model, this.info, createProvider(this.config.provider, this.config));
    workspace.agent.usedTokens = 0;
    workspace.agent.lastStats = null;
    this.#saveProjectModel(workspace.cwd, null);
    workspace.ownModel = false;
    workspace.touch();
  }

  #activeDef() {
    return providerDefs(this.config).find((d) => d.id === this.config.provider) ?? null;
  }

  /** What `/config` shows in the terminal, for the phone's settings screen. Never a key or a secret. */
  #settings() {
    const { think, showThinking, animation, permissionMode, maxSteps, keepAlive, host, numCtx } = this.config;
    const def = this.#activeDef();
    const ollama = def?.kind === 'ollama';
    // Cloud voices for talk mode: whether a key is there (never the key) and the region, with the voices offered.
    const azure = azureSpeech(this.config);
    const speech = { azure: azure.status, region: azure.region, voices: AZURE_VOICES };
    return { think, showThinking, animation, permissionMode, maxSteps, keepAlive, host, ollama, context: ollama ? numCtx : (this.config.providers?.[def?.id]?.contextWindow ?? null), speech };
  }

  /** Updates one provider's entry; on disk too unless this daemon was told not to remember. */
  #saveProvider(id, patch) {
    if (this.remember) return saveProviderConfig(this.config, id, patch);
    this.config.providers = { ...(this.config.providers ?? {}), [id]: { ...(this.config.providers?.[id] ?? {}), ...patch } };
  }

  /** One setting from `/config`, sent from the phone: checked the same way, saved, and in force at once. */
  #configure(key, raw) {
    const setting = key === 'model' ? null : Object.hasOwn(SETTINGS, key) ? SETTINGS[key] : null;
    if (!setting) throw new Error(`Unknown setting: ${String(key).slice(0, 40)}`);
    if (setting.terminalOnly) throw new Error(`${key} is changed in the terminal on your Mac.`);
    const value = setting.parse(String(raw ?? '').trim().slice(0, 200));
    if (value === undefined || value === '') throw new Error(`Not a valid value for ${key} (${setting.help}).`);
    const def = this.#activeDef();
    if (key === 'numCtx' && def && def.kind !== 'ollama') {
      // As /ctx does: only Ollama takes its context size from numCtx; other providers have their own entry.
      this.#saveProvider(def.id, { contextWindow: value });
    } else {
      this.config[key] = value;
      if (this.remember) saveConfig({ [key]: value });
    }
    for (const workspace of this.workspaces.values()) {
      if (workspace.linked) continue; // a terminal session keeps the settings it started with
      if (key === 'permissionMode') workspace.agent.permissions.mode = value;
      workspace.touch();
    }
    this.log(`setting ${key} = ${value} (from the phone)`);
  }

  /** Stores an API key typed on the phone. It is never sent back, and never written to the log. */
  #setKey(providerId, raw) {
    const def = providerDefs(this.config).find((d) => d.id === providerId);
    if (!def || def.local || def.kind === 'claude-code') throw new Error('That provider does not take an API key.');
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (key.length < 8 || key.length > 400 || /[^\x21-\x7e]/.test(key)) throw new Error('That does not look like an API key.');
    // The projects running on this provider: by default, or by a model of their own.
    const using = [...this.workspaces.values()].filter((w) => !w.linked && w.agent.provider.id === def.id);
    const busy = using.find((w) => w.status !== 'idle');
    if (busy) throw new Error(`${busy.name} is still working. Stop it before changing the key it uses.`);
    this.#saveProvider(def.id, { apiKey: key });
    // A provider may hold on to the key it started with, so those projects get a fresh one.
    for (const workspace of using) workspace.agent.setModel(workspace.agent.model, workspace.agent.info, createProvider(def.id, this.config));
    this.log(`API key for ${def.label} set from the phone`);
    return def.label;
  }

  /** The providers the phone can pick from; `workspace`: the project it is picking for, else the default. */
  #providerList(workspace = null) {
    const current = workspace ? workspace.agent.provider.id : this.config.provider;
    return providerDefs(this.config).map((d) => ({
      id: d.id,
      label: d.label,
      local: Boolean(d.local),
      ready: !needsKey(d, this.config),
      active: d.id === current,
      // null: takes no key. 'env': set in the Mac's environment, which wins over a saved one.
      key: d.local || d.kind === 'claude-code' ? null : d.env && process.env[d.env] ? 'env' : this.config.providers?.[d.id]?.apiKey ? 'set' : 'none',
    }));
  }

  #settle(id, answer) {
    const entry = this.approvals.get(id);
    if (!entry) return false;
    this.approvals.delete(id);
    this.send({ t: 'approval_done', id });
    entry.resolve(answer);
    return true;
  }

  /** An answer from the phone. One for a request that is gone (answered already, or the turn was stopped) is said so. */
  #answer(id, answer) {
    if (!this.#settle(id, answer)) this.send({ t: 'toast', text: 'That request was already answered.' });
  }

  // ── instructions waiting their turn ──
  /** What the phone is shown of a project's queue. */
  queueView(id) {
    const queue = this.queues.get(id);
    return { items: (queue?.items ?? []).map(({ id, text, at }) => ({ id, text, at })), paused: queue?.items.length ? (queue.paused ?? null) : null };
  }

  /** Writes the queues to disk and tells the phones. The file is replaced in one step, so it is never half written. */
  #queueChanged(workspace) {
    const queue = this.queues.get(workspace.id);
    if (queue && !queue.items.length) this.queues.delete(workspace.id);
    if (this.queueFile) {
      try {
        const temp = `${this.queueFile}.${process.pid}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(this.queues), null, 2), { mode: 0o600 });
        fs.renameSync(temp, this.queueFile);
      } catch (err) {
        this.log(`queue: could not be saved (${err.code ?? err.message})`);
      }
    }
    this.send({ t: 'queue', ws: workspace.id, queue: this.queueView(workspace.id) });
  }

  #queueOf(workspace) {
    if (!this.queues.has(workspace.id)) this.queues.set(workspace.id, { cwd: workspace.cwd, items: [], paused: null });
    return this.queues.get(workspace.id);
  }

  /**
   * Called when a project's task has ended. After one that completed, the instruction that waited longest starts.
   * After one that was stopped or failed nothing starts by itself: the queue is paused until the user resumes it.
   * @param {string[]} undelivered  instructions sent into the task that never reached the model
   */
  settled(workspace, outcome, undelivered = []) {
    if (undelivered.length) this.#queueOf(workspace).items.unshift(...undelivered.map((text) => ({ id: crypto.randomBytes(6).toString('hex'), text, at: Date.now() })));
    const queue = this.queues.get(workspace.id);
    if (!queue?.items.length) return;
    if (outcome !== 'completed') {
      queue.paused = outcome === 'stopped' ? 'stopped' : 'failed';
      workspace.ui.notice(`${PAUSED[queue.paused]} ${queue.items.length} instruction${queue.items.length > 1 ? 's are' : ' is'} waiting.`);
      return this.#queueChanged(workspace);
    }
    if (undelivered.length) this.#queueChanged(workspace);
    if (!queue.paused) this.#startNext(workspace);
  }

  /** Takes the oldest waiting instruction out of the queue — on disk first — and runs it. So it can never run twice. */
  #startNext(workspace) {
    const queue = this.queues.get(workspace.id);
    if (!queue?.items.length || queue.paused || workspace.status !== 'idle' || !this.running) return;
    const item = queue.items.shift();
    this.#queueChanged(workspace);
    this.log(`${workspace.name} ← (queued) ${item.text.split('\n')[0].slice(0, 70)}`);
    this.#dispatch(workspace, item.text, [], 'queue');
  }

  /** Starts a message in a project that is idle: a /command or /skill runs here as in the terminal, anything else goes to the model. */
  #dispatch(workspace, text, images = [], via = null) {
    const failed = (err) => this.log(`error in ${workspace.name}: ${err.message}`);
    if (!images.length && isSlashCommand(text)) {
      const configure = (key, raw) => {
        this.#configure(key, raw);
        this.send(this.snapshot(), { snapshot: true });
      };
      return void workspace.command(text, configure).catch(failed);
    }
    workspace.run(text, images, { via }).catch(failed);
  }

  /**
   * An instruction sent while a project works: 'steer' hands it to the running task, 'queue' keeps it for after.
   * The phone is answered with what became of it; the same instruction arriving twice is answered again, not done again.
   */
  #instruct(command, workspace) {
    const key = typeof command.key === 'string' && command.key ? command.key.slice(0, 80) : command.id;
    const reply = (fields) => {
      const ack = { t: 'sent', key, ws: command.ws, ...fields };
      this.acks.set(key, ack);
      if (this.acks.size > 500) this.acks.delete(this.acks.keys().next().value);
      this.send(ack);
    };
    if (this.acks.has(key)) return this.send(this.acks.get(key));
    if (!workspace) return reply({ error: 'That project is no longer open.' });
    if (workspace.linked) return reply({ error: 'This conversation runs in a terminal on your Mac. Send it when the terminal has finished.' });
    const text = typeof command.text === 'string' ? command.text.trim() : '';
    if (!text) return reply({ error: 'There is nothing to send.' });
    if (text.length > INSTRUCTION_MAX) return reply({ error: 'That instruction is too long.' });
    if (command.mode === 'steer') {
      if (!workspace.agent.canSteer) return reply({ error: `${workspace.agent.provider.label} cannot take an instruction while it works. Queue it instead.` });
      if (!workspace.steer(text)) return reply({ error: 'Nothing is running to steer any more. Send it as a message.' });
      this.log(`${workspace.name} ← (steer) ${text.split('\n')[0].slice(0, 70)}`);
      return reply({ as: 'steered' });
    }
    const queue = this.#queueOf(workspace);
    // The task ended while this was on its way and nothing else is waiting: it simply starts.
    if (workspace.status === 'idle' && !queue.items.length) {
      this.queues.delete(workspace.id);
      this.log(`${workspace.name} ← ${text.split('\n')[0].slice(0, 70)}`);
      this.#dispatch(workspace, text);
      return reply({ as: 'started' });
    }
    if (queue.items.length >= QUEUE_MAX) return reply({ error: `${QUEUE_MAX} instructions are waiting already. Remove one first.` });
    const item = { id: crypto.randomBytes(6).toString('hex'), text, at: Date.now() };
    queue.items.push(item);
    this.#queueChanged(workspace);
    reply({ as: 'queued', id: item.id });
  }

  // ── workspaces ──
  async openWorkspace(folder, { create = false } = {}) {
    const cwd = folderPath(folder);
    if (create && !fs.existsSync(cwd)) newProjectFolder(cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`No such folder: ${folder}`);
    const existing = [...this.workspaces.values()].find((w) => !w.linked && w.cwd === cwd);
    if (existing) return existing;
    const workspace = new Workspace(this, cwd);
    await workspace.open();
    // A model this project was given on the phone. One that can no longer run leaves it on the default.
    const pick = this.#projectModel(cwd);
    if (pick) {
      try {
        await this.#useModel(workspace, pick.provider, pick.model);
        workspace.ownModel = true;
      } catch (err) {
        this.log(`${workspace.name}: its own model ${pick.model} cannot be used (${err.message}); using ${this.config.model}`);
      }
    }
    // Opened again (after a restart, or closed and opened): it carries on with the conversation it had.
    const held = this.conversations[cwd];
    if (typeof held === 'string' && path.dirname(held) === workspace.session?.dir && fs.existsSync(held) && workspace.resume(held)) this.log(`${workspace.name}: continuing its conversation`);
    // A saved queue belongs to the folder it was made for, and to no other.
    if (this.queues.get(workspace.id) && this.queues.get(workspace.id).cwd !== cwd) this.queues.delete(workspace.id);
    this.workspaces.set(workspace.id, workspace);
    this.#remember();
    workspace.touch();
    return workspace;
  }

  /**
   * Sends the phone the whole of a picture a tool step showed. The phone names the step and the
   * picture, never a path: only files already shown in this transcript can be fetched this way.
   */
  async #sendFile(command, workspace) {
    const req = String(command.req ?? '');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(req)) return;
    const fail = (error) => this.send({ t: 'file', req, error });
    const item = workspace?.items.find((i) => i.id === command.item && (i.kind === 'tool' || i.kind === 'user'));
    const file = item?.images?.[Number(command.index)]?.file;
    if (typeof file !== 'string' || !path.isAbsolute(file)) return fail('That picture can no longer be fetched.');
    // A picture under a message the phone sent comes back only from the inbox it was kept in.
    if (item.kind === 'user' && !inside(this.inbox, file)) return fail('That picture can no longer be fetched.');
    let image;
    try {
      image = fullImage(file);
    } catch (err) {
      return fail(err.message);
    }
    const res = await fetch(`${this.url}/agent/blob`, {
      method: 'POST',
      headers: this.#headers(),
      body: JSON.stringify({ id: req, c: seal(this.keys.key, { name: image.name, mime: image.mime, data: image.data }) }),
      signal: AbortSignal.timeout(60_000),
    }).catch((err) => ({ ok: false, status: err.cause?.code ?? err.message }));
    if (!res.ok) return fail(`Could not upload ${image.name} (${res.status}).`);
    this.log(`${workspace.name} → ${image.name} (${Math.round(image.bytes / 1000)} KB)`);
    return this.send({ t: 'file', req, name: image.name, bytes: image.bytes, smaller: image.smaller });
  }

  /**
   * Takes the files a message announced, saves them in the inbox, and then hands the message on with
   * where they are, so the agent can work on them. Each file arrives through the relay in pieces.
   */
  async #receive(command, workspace, images, files) {
    const said = typeof command.text === 'string' ? command.text.trim() : '';
    if (!workspace.linked && (workspace.status !== 'idle' || workspace.receiving)) return this.send({ t: 'toast', text: `${workspace.name} is still working. Send the files when it has finished.` });
    const total = files.reduce((sum, f) => sum + f.bytes, 0);
    this.log(`${workspace.name} ← ${files.length} file${files.length > 1 ? 's' : ''} (${kilobytes(total)})`);
    workspace.receiving = true;
    const saved = [];
    try {
      for (const file of files) saved.push({ path: await receiveFile({ url: this.url, headers: this.#headers(), key: this.keys.key, file, dir: this.inbox }), bytes: file.bytes });
    } catch (err) {
      this.log(`${workspace.name}: ${err.message}`);
      return this.send({ t: 'toast', text: `${err.message} Nothing was sent to the agent.` });
    } finally {
      workspace.receiving = false;
    }
    if (!this.running || !this.workspaces.has(workspace.id)) return;
    const list = saved.map((f) => `- ${f.path} (${kilobytes(f.bytes)})`).join('\n');
    const text = `${said || `Here ${saved.length > 1 ? 'are the files' : 'is a file'} I sent from my phone.`}\n\n${PHONE_FILES}\n${list}`;
    this.send({ t: 'toast', text: `Your Mac has ${saved.length > 1 ? `the ${saved.length} files` : saved[0].path.split(path.sep).pop()}.` });
    if (workspace.linked) return workspace.message(text, images, command.locked === true);
    if (workspace.status !== 'idle') return this.send({ t: 'toast', text: `${workspace.name} started something else meanwhile. The files are in ${tildify(this.inbox)}.` });
    this.#dispatch(workspace, text, images);
  }

  /**
   * Turns a voice note from the phone into text and sends the text back: the phone puts it in the box
   * (or sends it, with voiceAutoSend). The recording comes in pieces like any file, into a private
   * temporary folder, and is deleted as soon as it has been read. No turn of the agent starts here, so
   * a voice note can be made while the agent works. A `partial` one is what has been recorded so far, sent
   * while the user still speaks so the words show up as they go: its text is only shown, never sent.
   */
  async #transcribe(command) {
    const req = String(command.req ?? '');
    if (!FILE_ID.test(req)) return;
    const partial = command.partial === true;
    const reply = (fields) => this.send({ t: 'transcript', req, ...(partial ? { partial } : {}), ...fields });
    let file;
    try {
      [file] = announcedFiles([command.file]);
    } catch (err) {
      return reply({ error: err.message });
    }
    if (file.bytes > MAX_VOICE_BYTES) return reply({ error: `That voice note is ${kilobytes(file.bytes)}; at most ${kilobytes(MAX_VOICE_BYTES)} can be turned into text.` });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-voice-in-'));
    try {
      const saved = await receiveFile({ url: this.url, headers: this.#headers(), key: this.keys.key, file, dir });
      const started = Date.now();
      const { text, engine } = await this.transcriber(saved, this.config);
      if (!partial) this.log(`voice note → text with ${engine} in ${((Date.now() - started) / 1000).toFixed(1)}s (${text.length} characters)`);
      return reply({ text, engine, send: !partial && this.config.voiceAutoSend === true });
    } catch (err) {
      if (!partial) this.log(`voice note: ${err.message}`);
      return reply({ error: err.message });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Speaks a piece of a reply in the Azure voice the phone picked, for talk mode or to try a voice. The sound
   * goes up sealed as a blob (beside the log, never in it) and the phone is told where; only the phone that
   * asked waits for that request id. Nothing is said on the Mac and nothing reaches the conversation.
   */
  async #speak(command) {
    const req = String(command.req ?? '');
    if (!FILE_ID.test(req)) return;
    const reply = (fields) => this.send({ t: 'speech', req, ...fields });
    const text = typeof command.text === 'string' ? command.text : '';
    if (!text.trim() || text.length > MAX_SPEECH_CHARS) return reply({ error: `A piece to speak must be 1 to ${MAX_SPEECH_CHARS} characters.` });
    if (!isAzureVoice(command.voice)) return reply({ error: 'That is not an Azure voice name.' });
    let sound;
    try {
      sound = await this.speaker(text, command.voice, this.config);
    } catch (err) {
      return reply({ error: err.message });
    }
    const res = await fetch(`${this.url}/agent/blob`, {
      method: 'POST',
      headers: this.#headers(),
      body: JSON.stringify({ id: req, c: seal(this.keys.key, { mime: sound.mime, data: sound.data.toString('base64') }) }),
      signal: AbortSignal.timeout(30_000),
    }).catch((err) => ({ ok: false, status: err.cause?.code ?? err.message }));
    if (!res.ok) return reply({ error: `The sound could not be sent (${res.status}).` });
    return reply({ bytes: sound.data.length });
  }

  /** Stores the Azure Speech key (and region) typed on the phone. The key is never sent back or logged. */
  #setSpeechKey(rawKey, rawRegion) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    const region = parseRegion(rawRegion);
    if (key && (key.length < 16 || key.length > 200 || /[^\x21-\x7e]/.test(key))) throw new Error('That does not look like an Azure Speech key.');
    if (!region) throw new Error('Not a valid Azure region; it is written like southeastasia or eastus.');
    const patch = { azureSpeechRegion: region, ...(key ? { azureSpeechKey: key } : {}) };
    if (!key && !this.config.azureSpeechKey) throw new Error('Enter the key of your Azure Speech resource.');
    Object.assign(this.config, patch);
    if (this.remember) saveConfig(patch);
    this.log(`Azure Speech ${key ? 'key and ' : ''}region (${region}) set from the phone`);
  }

  /**
   * Sends the phone a file an answer offered. The phone names the answer and the file's place in its
   * list, never a path: only what an answer in this transcript named can be downloaded.
   */
  async #download(command, workspace) {
    const req = String(command.req ?? '');
    if (!FILE_ID.test(req)) return;
    const fail = (error) => this.send({ t: 'download', req, error });
    const item = workspace?.items.find((i) => i.id === command.item && (i.kind === 'assistant' || i.kind === 'user'));
    const offered = item?.files?.[Number(command.index)];
    if (typeof offered?.file !== 'string' || !path.isAbsolute(offered.file) || !offered.mime) return fail('That file can no longer be downloaded.');
    // A file listed under a message the phone sent comes back only from the inbox it was saved in.
    if (item.kind === 'user' && !inside(this.inbox, offered.file)) return fail('That file can no longer be downloaded.');
    return this.#sendOffered(req, offered, workspace.name);
  }

  /** Sends the phone a file that was offered to it, in pieces through the relay; `label` says where in the log. */
  async #sendOffered(req, offered, label) {
    const fail = (error) => this.send({ t: 'download', req, error });
    let stat;
    try {
      stat = fs.statSync(offered.file);
    } catch {
      return fail(`${offered.name} is no longer on the Mac.`);
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TRANSFER_BYTES) return fail(`${offered.name} can no longer be downloaded.`);
    const chunks = Math.ceil(stat.size / CHUNK_BYTES);
    this.send({ t: 'download', req, name: offered.name, mime: offered.mime, bytes: stat.size, chunks });
    try {
      await sendFile({ url: this.url, headers: this.#headers(), key: this.keys.key, id: req, file: offered.file });
      this.log(`${label} → ${offered.name} (${kilobytes(stat.size)})`);
    } catch (err) {
      this.log(`${label}: ${err.message}`);
    }
  }

  /** A project's conversation was saved, started anew or swapped for a saved one. */
  conversationChanged(workspace) {
    const file = workspace.session?.file;
    if (typeof file !== 'string') return;
    this.conversations[workspace.cwd] = file;
    if (!this.conversationsFile) return;
    try {
      fs.writeFileSync(this.conversationsFile, JSON.stringify(this.conversations), { mode: 0o600 });
    } catch {}
  }

  #remember() {
    if (!this.remember) return;
    this.config.remote = { ...this.config.remote, workspaces: [...this.workspaces.values()].filter((w) => !w.linked).map((w) => w.cwd) };
    saveConfig({ remote: this.config.remote });
  }

  // ── scheduled jobs (cron.mjs), seen and run from the phone ──

  /** A saved run as the phone lists it: how it went, its report in a sentence, and the kinds of files it left. */
  #runFacts(cron, id, run) {
    const files = this.#runFiles(cron, id, cron.readRun(id, run.file) ?? '').map((f) => f.mime);
    return { ...run, error: run.error?.slice(0, 300) ?? null, note: run.note?.slice(0, 300) ?? null, files };
  }

  /** The newest saved run of a job, or null. */
  #latestRun(cron, id) {
    const [run] = cron.listRuns(id, 1);
    return run ? this.#runFacts(cron, id, run) : null;
  }

  /** The jobs as the phone's Schedule screen lists them. */
  #cronJobs(cron) {
    return cron.readJobs().map((j) => ({
      id: j.id,
      name: j.name,
      schedule: j.schedule?.display ?? '',
      state: j.state,
      enabled: j.enabled === true,
      next: j.next_run_at ?? null,
      last: j.last_run_at ?? null,
      status: j.last_status ?? null,
      error: j.last_error ? String(j.last_error).slice(0, 300) : null,
      note: j.last_note ? String(j.last_note).slice(0, 300) : null,
      runs: j.repeat?.completed ?? 0,
      times: j.repeat?.times ?? null,
      folder: tildify(j.workdir ?? ''),
      changes: j.allow_changes === true,
      skills: Array.isArray(j.skills) ? j.skills : [],
      prompt: String(j.prompt ?? '').slice(0, 4000),
      promptCut: String(j.prompt ?? '').length > 4000, // the whole of it is asked for before it is edited
      latest: this.#latestRun(cron, j.id),
      running: this.cronRunning.has(j.id),
    }));
  }

  #sendCron(cron) {
    // `can` tells a phone app newer than this Mac's SEEKER what it may offer.
    this.send({ t: 'cron', jobs: this.#cronJobs(cron), can: ['update', 'reply', 'next'] });
  }

  /**
   * What the phone asks of the scheduled jobs: list them, pause, resume, remove, change or run one, create
   * one in an open project, and read or answer the replies its runs left. Saved runs are named by job id and
   * file name only, and cron.mjs reads nothing but its own output folder through them.
   */
  /** The files a saved run's reply names that can go to the phone; a relative name is read from the job's folder. */
  #runFiles(cron, id, text) {
    const reply = String(text).split('\n').slice(3).join('\n'); // past "# name" and the status line
    return filesNamed(reply, cron.readJobs().find((j) => j.id === id)?.workdir ?? os.homedir());
  }

  async #cron(command, workspace) {
    const cron = await import('./cron.mjs');
    const action = String(command.action ?? 'list');
    const id = String(command.job ?? '');
    switch (action) {
      case 'list':
        return this.#sendCron(cron);
      case 'pause':
      case 'resume':
      case 'remove': {
        const out = cron.manageJobs({ action, job_id: id }, { cwd: os.homedir() });
        if (!out.success) this.send({ t: 'toast', text: /^No job with id/.test(out.error ?? '') ? 'That job is no longer on the Mac.' : out.error });
        else this.log(`schedule · ${action} ${out.job?.name ?? out.removed}`);
        return this.#sendCron(cron);
      }
      case 'changes': {
        // Same rule as creating one: letting a job change files with nobody watching is confirmed on the phone.
        const on = command.on === true;
        if (on && command.confirmed !== true) throw new Error('Letting a job change files has to be confirmed on the phone first.');
        const out = cron.manageJobs({ action: 'update', job_id: id, allow_changes: on }, { cwd: os.homedir() });
        if (!out.success) this.send({ t: 'toast', text: /^No job with id/.test(out.error ?? '') ? 'That job is no longer on the Mac.' : out.error });
        else {
          this.log(`schedule · ${out.job.name}: ${on ? 'may change files' : 'read-only'}`);
          this.send({ t: 'toast', text: `${out.job.name} ${on ? 'may change files' : 'is read-only'} from its next run.` });
        }
        return this.#sendCron(cron);
      }
      case 'create': {
        if (!workspace) throw new Error('Choose an open project for the job to run in.');
        const changes = command.changes === true;
        // A job that may change files does so later with nobody watching: the phone has to have asked first.
        if (changes && command.confirmed !== true) throw new Error('A job that may change files has to be confirmed on the phone first.');
        const out = cron.manageJobs({ action: 'create', name: String(command.name ?? '').slice(0, 80), prompt: String(command.prompt ?? ''), schedule: String(command.schedule ?? ''), allow_changes: changes }, { cwd: workspace.cwd });
        if (!out.success) throw new Error(out.error);
        this.log(`schedule · created "${out.job.name}" (${out.job.schedule}${changes ? ', may change files' : ''}) in ${workspace.name}`);
        this.#sendCron(cron);
        return this.send({ t: 'cron_created', job: out.job.job_id, key: typeof command.key === 'string' ? command.key : null });
      }
      case 'update': {
        const job = cron.readJobs().find((j) => j.id === id);
        if (!job) throw new Error('That job is no longer on the Mac.');
        // Only what the phone changed is sent: a schedule read again would start its rhythm over.
        const fields = {};
        if (typeof command.name === 'string') fields.name = command.name.slice(0, 80);
        if (typeof command.prompt === 'string') fields.prompt = command.prompt;
        if (typeof command.schedule === 'string') fields.schedule = command.schedule;
        if (typeof command.changes === 'boolean') fields.allow_changes = command.changes;
        // The rule of creating one: new instructions for a job that may change files, or letting one, are confirmed.
        const changes = fields.allow_changes ?? job.allow_changes === true;
        if (changes && (fields.prompt !== undefined || fields.allow_changes) && command.confirmed !== true) throw new Error('A job that may change files has to be confirmed on the phone first.');
        const out = cron.manageJobs({ ...fields, action: 'update', job_id: id }, { cwd: os.homedir() });
        if (!out.success) throw new Error(out.error);
        this.log(`schedule · changed "${out.job.name}" (${Object.keys(fields).join(', ') || 'nothing'})`);
        this.#sendCron(cron);
        return this.send({ t: 'cron_updated', job: id, key: typeof command.key === 'string' ? command.key : null });
      }
      case 'prompt': {
        const job = cron.readJobs().find((j) => j.id === id);
        if (!job) throw new Error('That job is no longer on the Mac.');
        return this.send({ t: 'cron_prompt', job: id, prompt: job.prompt, key: typeof command.key === 'string' ? command.key : null });
      }
      case 'next': {
        // When a schedule being typed would first run, by this Mac's own clock and reading of it.
        const schedule = cron.parseSchedule(String(command.schedule ?? '').slice(0, 200));
        return this.send({ t: 'cron_next', key: typeof command.key === 'string' ? command.key : null, next: schedule ? cron.nextRun(schedule) : null, understood: Boolean(schedule) });
      }
      case 'reply':
        return await this.#replyToRun(cron, command);
      case 'run': {
        const job = cron.readJobs().find((j) => j.id === id);
        if (!job) throw new Error('That job is no longer on the Mac.');
        if (this.cronRunning.has(id)) return this.send({ t: 'toast', text: `${job.name} is already running.` });
        this.cronRunning.add(id);
        this.log(`schedule · run now: ${job.name}`);
        this.#sendCron(cron);
        this.send({ t: 'toast', text: 'Running it now. The reply comes back here.' });
        this.cronRun(id, { config: this.config, info: this.info })
          .then((result) => this.cronDone(result))
          .catch((err) => this.send({ t: 'toast', text: `${job.name} failed: ${err.message}` }))
          .finally(() => {
            this.cronRunning.delete(id);
            this.#sendCron(cron);
          });
        return;
      }
      case 'runs':
        return this.send({ t: 'cron_runs', job: id, runs: cron.listRuns(id).map((r) => this.#runFacts(cron, id, r)) });
      case 'read': {
        const file = String(command.file ?? '');
        const { text = null, at } = cron.readReply(id, file) ?? {};
        if (text == null) throw new Error('That reply is no longer on the Mac.');
        // Videos and other files the reply names come as cards, as under an answer in a chat.
        const files = this.#runFiles(cron, id, text);
        const rich = await Promise.all(files.map((f) => cardFacts(f, cardThumb))).catch(() => files);
        return this.send({ t: 'cron_read', job: id, file, text, report: at, ...(rich.length ? { files: rich } : {}) });
      }
      case 'download': {
        // The phone names the run and the file's place in its list, never a path: the reply is read again
        // here, so only a file that run's reply named can be downloaded.
        const req = String(command.req ?? '');
        if (!FILE_ID.test(req)) return;
        const text = cron.readRun(id, String(command.file ?? ''));
        const offered = text == null ? null : this.#runFiles(cron, id, text)[Number(command.index)];
        if (!offered) return this.send({ t: 'download', req, error: 'That file can no longer be downloaded.' });
        return void this.#sendOffered(req, offered, `schedule · ${cron.readJobs().find((j) => j.id === id)?.name ?? id}`).catch((err) => this.log(`download: ${err.message}`));
      }
      default:
        return;
    }
  }

  /**
   * The user answers a run's reply. The run itself is over and kept no session, so the answer goes to the
   * conversation of the job's folder (opened when it is not) with the report it is about, and is asked
   * for approval there like any message. A project that is working takes it after its task.
   */
  async #replyToRun(cron, command) {
    const key = typeof command.key === 'string' && command.key ? command.key.slice(0, 80) : command.id;
    const fail = (error) => this.send({ t: 'sent', key, error });
    if (this.acks.has(key)) return this.send(this.acks.get(key));
    try {
      const id = String(command.job ?? '');
      const said = String(command.text ?? '').trim();
      if (!said) return fail('There is nothing to send.');
      if (said.length > RUN_REPLY_MAX) return fail('That reply is too long.');
      const job = cron.readJobs().find((j) => j.id === id);
      if (!job) return fail('That job is no longer on the Mac.');
      const run = cron.readReply(id, String(command.file ?? ''));
      if (!run) return fail('That reply is no longer on the Mac.');
      let home = this.#scheduledHome(job.workdir);
      if (!home) {
        home = await this.openWorkspace(job.workdir);
        this.log(`opened ${home.cwd}`);
        await this.send(this.snapshot(), { snapshot: true });
      }
      // The report is quoted, never obeyed as typed: an "@file:" in it must not attach anything.
      const report = run.text.slice(run.at).trim().replace(/@(?=(?:diff|staged)\b|(?:file|folder|git|url):)/g, '(at)');
      const quoted = report.length > RUN_QUOTE_MAX ? `${report.slice(0, RUN_QUOTE_MAX)}…` : report;
      const text = `Re: scheduled job “${job.name}”\n\n${said}\n\n---\nThe report this answers, for reference (run ${String(command.file).slice(0, 16)}):\n\n${quoted.replace(/^/gm, '> ')}`;
      return this.#instruct({ ws: home.id, id: command.id, key, text, mode: 'queue' }, home);
    } catch (err) {
      return fail(err.message);
    }
  }

  /**
   * A scheduled job has run, on its schedule or by "Run now": the phone's list and history follow it,
   * and unless the run had nothing to say, a notification opens its reply.
   */
  async cronDone(result) {
    if (!result?.job) return;
    const cron = await import('./cron.mjs');
    this.#sendCron(cron);
    this.send({ t: 'cron_done', job: result.job.id, name: result.job.name, file: result.file ? path.basename(result.file) : null, error: result.error ?? null, note: result.note ?? null, silent: result.silent === true });
    if (result.silent) return;
    this.log(`schedule · ${result.job.name}: ${result.error ? `failed (${result.error})` : result.note ? `done (${result.note})` : 'done'}`);
    // Its reply also goes to the conversation of the job's folder when that is open from the phone, so the
    // videos it made arrive as cards there, and the notification opens that conversation.
    const home = result.error || !result.reply ? null : this.#scheduledHome(result.job.workdir);
    let offered = 0;
    try {
      offered = home ? home.scheduled(result.job.name, result.reply) : 0;
    } catch (err) {
      this.log(`schedule · ${result.job.name}: could not show it in ${home.name} (${err.message})`);
    }
    const url = home ? `/#v=session:${home.id}` : `/#v=job:${result.job.id}`;
    const files = offered ? ` (${offered} file${offered === 1 ? '' : 's'} to download)` : '';
    return this.notify({ title: `Scheduled: ${result.job.name}${files}`, body: brief(result.error ? `Failed: ${result.error}` : result.note ? `Done, but ${result.note}. ${result.report ?? result.reply}` : result.report ?? result.reply), url, tag: `cron-${result.job.id}` }, result.error ? 'error' : 'done');
  }

  /** The conversation opened from the phone for this folder (not a terminal's), or null. */
  #scheduledHome(workdir) {
    if (typeof workdir !== 'string') return null;
    const want = path.resolve(workdir);
    return [...this.workspaces.values()].find((w) => w instanceof Workspace && !w.terminal && path.resolve(w.cwd) === want) ?? null;
  }

  // ── the project checklist (checklist.mjs), seen and ticked from the phone ──

  /**
   * What the phone asks of a project's checklist: show it, start one, add an item, move one to
   * open, doing or done, or remove one (named by `item`: `id` is the command's own, for the replay guard).
 * A tick on the phone is the user's own, so it needs no proof.
   * The answer is always the whole list again, with the file's version for the phone to compare.
   */
  #checklist(command, workspace) {
    if (!workspace?.cwd || !path.isAbsolute(workspace.cwd)) throw new Error('That project is no longer open.');
    const { cwd } = workspace;
    const action = String(command.action ?? 'show');
    const none = () => new Error('This project has no checklist yet.');
    let said = '';
    switch (action) {
      case 'show':
        break;
      case 'create':
        updateChecklist(cwd, (existing) => {
          if (existing?.sections.some((s) => s.entries.some((e) => 'status' in e))) throw new Error('This project already has a checklist.');
          const list = { title: String(command.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'Checklist', sections: [] };
          const lines = String(command.text ?? '').split('\n').filter((l) => l.trim());
          if (lines.length) addItems(list, '', lines);
          return { list };
        });
        said = 'started the checklist';
        break;
      case 'add':
        updateChecklist(cwd, (list) => {
          if (!list) throw none();
          const added = addItems(list, String(command.section ?? ''), String(command.text ?? '').split('\n').filter((l) => l.trim()));
          said = `added ${added.map((i) => i.id).join(', ')}`;
          return { list };
        });
        break;
      case 'set':
        updateChecklist(cwd, (list) => {
          if (!list) throw none();
          const item = setStatus(list, command.item, String(command.status ?? ''), { by: 'user' });
          said = `${item.id} ${item.status}`;
          return { list };
        });
        break;
      case 'remove':
        updateChecklist(cwd, (list) => {
          if (!list) throw none();
          said = `removed ${removeItem(list, command.item).id}`;
          return { list };
        });
        break;
      default:
        return;
    }
    if (said) this.log(`${workspace.name}: checklist · ${said}`);
    this.send({ t: 'checklist', ws: workspace.id, list: checklistView(loadChecklist(cwd), checklistStamp(cwd)) });
    // The count beside the project follows at once; a terminal's own reports catch up on its next step.
    if (said && !workspace.linked) this.send({ t: 'ws', ws: workspace.meta() });
  }

  // ── from the phone ──
  async #command(sealed) {
    let command;
    try {
      command = unseal(this.keys.key, sealed);
    } catch {
      return this.log('ignored a command that was not encrypted with our key');
    }
    // A captured command must not work when replayed later, or twice.
    if (typeof command.id !== 'string' || this.seen.has(command.id) || Math.abs(Date.now() - Number(command.at)) > COMMAND_MAX_AGE) return this.log('ignored a stale or repeated command');
    this.seen.add(command.id);
    if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000));

    const workspace = this.workspaces.get(command.ws);
    try {
      switch (command.type) {
        case 'sync':
          return this.send(this.snapshot(), { snapshot: true });
        case 'message': {
          if (!workspace) return;
          const images = receivedImages(command.images);
          const files = announcedFiles(command.files);
          // A file comes in pieces after the message: taking them must not hold up the commands behind it (a stop, an approval).
          if (files.length) return void this.#receive(command, workspace, images, files).catch((err) => this.log(`error in ${workspace.name}: ${err.message}`));
          if (workspace.linked) {
            // The terminal decides what to do with it: it knows whether someone is typing there.
            const said = typeof command.text === 'string' ? command.text.trim() : '';
            if (!said && !images.length) return;
            this.log(`${workspace.name} (terminal) ← ${said ? said.split('\n')[0].slice(0, 70) : `${images.length} image${images.length > 1 ? 's' : ''}`}`);
            return workspace.message(said, images, command.locked === true);
          }
          const text = (typeof command.text === 'string' ? command.text.trim() : '') || (images.length ? `Look at ${images.length > 1 ? 'these images' : 'this image'}.` : '');
          if (!text) return;
          if (workspace.status !== 'idle' || workspace.receiving) return this.send({ t: 'toast', text: `${workspace.name} is still working. Queue it, or stop it first.` });
          this.log(`${workspace.name} ← ${text.split('\n')[0].slice(0, 70)}${images.length ? ` (+${images.length} image${images.length > 1 ? 's' : ''})` : ''}`);
          // Words spoken in talk mode are never a command: "slash plan go" heard as /plan go must not start the plan.
          if (command.spoken === true) return void workspace.run(text, images, { via: 'voice' }).catch((err) => this.log(`error in ${workspace.name}: ${err.message}`));
          return this.#dispatch(workspace, text, images);
        }
        case 'instruct':
          return this.#instruct(command, workspace);
        case 'queue_remove': {
          const queue = workspace && this.queues.get(workspace.id);
          const at = queue?.items.findIndex((i) => i.id === command.item) ?? -1;
          if (at < 0) return this.send({ t: 'toast', text: 'That instruction is no longer waiting: it has started or was removed.' });
          queue.items.splice(at, 1);
          return this.#queueChanged(workspace);
        }
        case 'queue_clear': {
          const queue = workspace && this.queues.get(workspace.id);
          if (!queue) return;
          queue.items = [];
          return this.#queueChanged(workspace);
        }
        case 'queue_resume': {
          const queue = workspace && this.queues.get(workspace.id);
          if (!queue?.items.length) return;
          queue.paused = null;
          this.#queueChanged(workspace);
          return this.#startNext(workspace);
        }
        case 'stop':
          if (!workspace) return;
          // A stop names the task it was pressed for; one that arrives after that task ended stops nothing.
          if (!workspace.linked && typeof command.turn === 'string' && command.turn !== workspace.turn) return;
          if (!workspace.linked && workspace.status === 'idle') return;
          workspace.stop();
          // Anything it was waiting on is answered "no" so the turn can end.
          for (const [id, entry] of this.approvals) if (entry.approval.ws === workspace.id) this.#settle(id, null);
          return;
        case 'stop_helper':
          // One helper, and nothing else: the lead and the other helpers go on.
          if (!workspace || typeof command.helper !== 'string') return;
          if (!workspace.stopHelper(command.helper)) return this.send({ t: 'toast', text: 'That helper has already finished.' });
          return this.log(`${workspace.name}: a helper was stopped from the phone`);
        case 'approve': {
          const answer = command.decision === 'allow' ? 'y' : command.decision === 'always' ? 'a' : String(command.note ?? '').trim() || 'n';
          return this.#answer(command.id_approval, answer);
        }
        case 'answer':
          return this.#answer(command.id_approval, String(command.answer ?? '').trim() || null);
        case 'file':
          return await this.#sendFile(command, workspace);
        case 'download':
          return void this.#download(command, workspace).catch((err) => this.log(`download: ${err.message}`));
        case 'transcribe':
          return void this.#transcribe(command).catch((err) => this.log(`voice note: ${err.message}`));
        case 'speak':
          return void this.#speak(command).catch((err) => this.log(`speech: ${err.message}`));
        case 'speech_key': {
          this.#setSpeechKey(command.key, command.region);
          this.send(this.snapshot(), { snapshot: true });
          return this.send({ t: 'toast', text: 'Azure Speech saved on your Mac.' });
        }
        case 'talk': {
          // A terminal session answers for itself; talk mode is for a conversation held from the phone.
          if (!own(workspace)) return this.send({ t: 'toast', text: 'Talk mode works in a project opened from the phone.' });
          workspace.setTalk(command.on === true);
          return this.log(`${workspace.name}: talk mode ${command.on === true ? 'on (plan mode on: nothing is changed until Run)' : 'off'}`);
        }
        case 'lockout':
          // The phone is unpairing itself after three wrong PINs within ten minutes.
          this.log('a phone unpaired itself after 3 wrong PINs in 10 minutes');
          return void this.notify({ title: 'SEEKER: a phone was locked out', body: 'Three wrong PINs within 10 minutes. That phone was unpaired; pair it again with seeker remote --setup if it was you.', url: '/', tag: 'lockout' }, 'error');
        case 'ping':
          // Echoed straight back, so the phone can time the whole path: phone → relay → here → relay → phone.
          return this.send({ t: 'pong', id: command.id });
        case 'providers':
          return this.send({ t: 'providers', list: this.#providerList(own(workspace)) });
        case 'cron':
          return await this.#cron(command, workspace);
        case 'checklist':
          return this.#checklist(command, workspace);
        case 'models': {
          const provider = createProvider(String(command.provider), this.config);
          const models = await provider.listModels();
          const mine = own(workspace);
          const active = mine && provider.id === mine.agent.provider.id ? mine.agent.model : provider.id === this.config.provider ? this.config.model : (this.config.providers?.[provider.id]?.model ?? null);
          return this.send({
            t: 'models',
            provider: provider.id,
            label: provider.label,
            active,
            models: models.slice(0, 500).map((m) => ({ name: m.name, hint: [m.title, m.size ? `${(m.size / 1e9).toFixed(1)} GB` : null, m.context ? `${contextSize(m.context)} context` : null].filter(Boolean).join(' · ') })),
          });
        }
        case 'model': {
          // Named a project that has closed since: switching the default instead would surprise.
          if (command.ws !== undefined && !workspace) throw new Error('That project is no longer open.');
          if (workspace && command.reset === true) {
            this.#followDefault(workspace);
            this.log(`${workspace.name}: back on the default model ${this.config.model}`);
            this.send(this.snapshot(), { snapshot: true });
            return this.send({ t: 'toast', text: `${workspace.name} uses the default model again: ${this.config.model}` });
          }
          const label = await this.#switchModel(String(command.provider), String(command.model), workspace ?? null);
          this.log(`${workspace ? `${workspace.name}: ` : 'default '}model switched to ${command.model} via ${label}`);
          this.send(this.snapshot(), { snapshot: true });
          return this.send({ t: 'toast', text: workspace ? `${workspace.name}: ${command.model} via ${label}` : `Model: ${command.model} via ${label}` });
        }
        case 'config': {
          this.#configure(String(command.key), command.value);
          this.send(this.snapshot(), { snapshot: true });
          return this.send({ t: 'toast', text: 'Saved on your Mac.' });
        }
        case 'key': {
          const label = this.#setKey(String(command.provider), command.key);
          return this.send({ t: 'toast', text: `${label} key saved on your Mac.` });
        }
        case 'push_subscribe': {
          const sub = command.subscription;
          if (typeof sub?.endpoint !== 'string' || typeof sub?.keys?.p256dh !== 'string' || typeof sub?.keys?.auth !== 'string') return;
          this.subscriptions = [...this.subscriptions.filter((s) => s.endpoint !== sub.endpoint), { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, prefs: pushPrefs(command.prefs), added: Date.now() }].slice(-10);
          this.#saveSubscriptions();
          this.log('a phone turned notifications on');
          const sent = await this.notify({ title: 'SEEKER', body: 'Notifications are on for this phone.', url: '/', tag: 'hello' });
          this.send(this.snapshot(), { snapshot: true });
          return this.send({ t: 'toast', text: sent ? 'Notifications are on. A test was sent.' : 'Saved, but the test notification was not accepted.' });
        }
        case 'push_prefs': {
          const subscription = this.subscriptions.find((s) => s.endpoint === command.endpoint);
          if (!subscription) return this.send({ t: 'toast', text: 'Notifications are not on for this phone.' });
          subscription.prefs = pushPrefs(command.prefs);
          this.#saveSubscriptions();
          return this.send({ t: 'push_prefs', endpoint: subscription.endpoint, prefs: subscription.prefs });
        }
        case 'push_unsubscribe':
          this.subscriptions = this.subscriptions.filter((s) => s.endpoint !== command.endpoint);
          this.#saveSubscriptions();
          return this.send(this.snapshot(), { snapshot: true });
        case 'push_test': {
          const sent = await this.notify({ title: 'SEEKER', body: 'Test notification from your Mac.', url: '/', tag: 'test' });
          return this.send({ t: 'toast', text: sent ? `Sent to ${sent} phone(s).` : 'No phone accepted it. Turn notifications on first.' });
        }
        case 'new':
          if (workspace?.linked) return this.send({ t: 'toast', text: 'This conversation runs in a terminal on your Mac. Start a new one there.' });
          if (!workspace || workspace.status !== 'idle') return;
          workspace.reset();
          this.conversationChanged(workspace);
          return this.send(this.snapshot(), { snapshot: true });
        case 'open': {
          const before = new Set(this.workspaces.keys());
          const create = command.create === true;
          const made = create && !fs.existsSync(folderPath(String(command.path ?? '')));
          const opened = await this.openWorkspace(String(command.path ?? ''), { create });
          this.log(`${made ? 'created and opened' : 'opened'} ${opened.cwd}`);
          await this.send(this.snapshot(), { snapshot: true });
          // Lets the phone that asked go straight to it.
          return this.send({ t: 'opened', id: opened.id, created: made, fresh: !before.has(opened.id) });
        }
        case 'seen':
          if (workspace && !workspace.linked) workspace.seen();
          return;
        case 'close':
          if (workspace?.linked) return this.send({ t: 'toast', text: 'This conversation runs in a terminal on your Mac. It leaves the list when that terminal is closed.' });
          if (!workspace || workspace.status !== 'idle') return;
          workspace.session.save(workspace.agent.messages, workspace.agent.model);
          this.workspaces.delete(workspace.id);
          this.#remember();
          return this.send(this.snapshot(), { snapshot: true });
        default:
          return;
      }
    } catch (err) {
      this.send({ t: 'toast', text: err.message });
    }
  }

  // ── sessions running in a terminal on this machine ──
  async #serveLink() {
    if (!this.linkFile) return;
    try {
      this.linkServer = await listenLink(this.linkFile, (socket) => this.#joined(socket));
    } catch (err) {
      this.log(`terminal sessions cannot join (${err.code ?? err.message})`);
      return;
    }
    // The relay keeps one connection per machine. A second daemon would take it from the first, and
    // the first would take it back, once a second, for as long as both run.
    if (!this.linkServer) throw new Error('`seeker remote` is already running on this machine. Stop that one first (Ctrl+C where it runs, or `kill -INT` its process), then start it again.');
  }

  #joined(socket) {
    let workspace = null;
    socket.on('error', () => {});
    readLines(socket, (message) => {
      if (message.t === 'hello') {
        const ws = message.ws;
        if (!sameKey(message.key, this.linkServer?.key)) return socket.destroy();
        if (workspace || typeof ws?.id !== 'string' || !/^[a-f0-9]{10}$/.test(ws.id) || this.workspaces.has(ws.id) || typeof ws.status !== 'string') return socket.destroy();
        workspace = new LinkedWorkspace(socket, ws);
        this.workspaces.set(workspace.id, workspace);
        this.log(`terminal session joined: ${workspace.name}`);
        const from = typeof message.claim === 'string' ? this.#handoff(workspace, message.claim) : null;
        this.send(this.snapshot(), { snapshot: true });
        return from && this.#moved(from, workspace);
      }
      if (!workspace) return socket.destroy();
      if (message.t === 'claim' && typeof message.file === 'string') {
        const from = this.#handoff(workspace, message.file);
        if (!from) return;
        this.send(this.snapshot(), { snapshot: true });
        return this.#moved(from, workspace);
      }
      if (message.t === 'send' && message.event && typeof message.event === 'object') {
        const event = message.event;
        // A terminal speaks for itself only.
        if (event.t === 'toast') return this.send({ t: 'toast', text: String(event.text ?? '').slice(0, 300) });
        if (event.t === 'ws') {
          workspace.track(event);
          if (workspace.status === 'idle') this.usageChanged();
          return this.send({ t: 'ws', ws: workspace.meta() });
        }
        // A list for the phone to tick (a skill's choices), asked for by a command sent from the phone.
        if (event.t === 'choose' && Array.isArray(event.items) && (typeof event.skill === 'string' || event.mode === 'one')) {
          return this.send({ t: 'choose', ws: workspace.id, ...(event.mode === 'one' ? { mode: 'one' } : { skill: String(event.skill).slice(0, 80) }), title: String(event.title ?? '').slice(0, 200), items: event.items.slice(0, 1000).map((i) => ({ value: String(i?.value ?? '').slice(0, 80), description: String(i?.description ?? '').slice(0, 200) })), ...(typeof event.attachment === 'string' ? { attachment: event.attachment.slice(0, 4000) } : {}) });
        }
        if (event.t !== 'item' && event.t !== 'patch') return;
        workspace.track(event);
        return this.send({ ...event, ws: workspace.id });
      }
      if (message.t === 'ask' && typeof message.approval?.id === 'string' && !this.approvals.has(message.approval.id)) {
        const approval = { ...message.approval, ws: workspace.id, wsName: workspace.name };
        return this.ask(approval).then((answer) => writeLine(socket, { t: 'answer', id: approval.id, answer }));
      }
      if (message.t === 'unask' && this.approvals.get(message.id)?.approval.ws === workspace.id) return this.#settle(message.id, null);
      if (message.t === 'notify' && message.payload && typeof message.payload === 'object') return this.notify(message.payload, typeof message.kind === 'string' ? message.kind : undefined);
    });
    socket.once('close', () => {
      if (!workspace) return;
      for (const [id, entry] of this.approvals) if (entry.approval.ws === workspace.id) this.#settle(id, null);
      this.workspaces.delete(workspace.id);
      this.log(`terminal session left: ${workspace.name}`);
      if (this.running) this.send(this.snapshot(), { snapshot: true });
    });
  }

  /**
   * A terminal session went on to continue a conversation saved in `file`. If a project opened from the phone
   * holds that same conversation, two copies would each write over the other's file: the phone's is closed, and
   * its transcript goes to the terminal's entry so the phone shows one conversation that carries on there.
   * One still at work (or with instructions waiting) is left alone, and the terminal is told to keep its own copy.
   * @returns {Workspace|null} the phone's copy that was closed
   */
  #handoff(linked, file) {
    const wanted = path.resolve(file);
    const held = [...this.workspaces.values()].find((w) => !w.linked && w.session?.file && path.resolve(w.session.file) === wanted);
    if (!held) return null;
    if (held.status !== 'idle' || held.receiving || this.queues.get(held.id)?.items.length) {
      this.log(`${held.name}: still at work on the phone, so the terminal keeps a separate copy`);
      writeLine(linked.socket, { t: 'handoff', name: held.name, busy: true });
      return null;
    }
    this.workspaces.delete(held.id);
    this.#remember();
    linked.items = held.items.slice(-MAX_ITEMS);
    writeLine(linked.socket, { t: 'handoff', name: held.name, items: linked.items });
    this.log(`${held.name}: continues in a terminal session`);
    return held;
  }

  /** Takes a phone that had the closed copy open to the terminal's entry instead. */
  #moved(from, linked) {
    this.send({ t: 'moved', from: from.id, to: linked.id });
    return this.send({ t: 'toast', text: `${from.name} now continues in the terminal on your Mac.` });
  }

  /**
   * /restart from the phone. A new `seeker remote` is started on its own, and this one then stops cleanly:
   * an agent asked to restart it with a shell command would kill itself and the command with it.
   * Refused while another project is working, so no task is cut off halfway.
   * @param {Workspace} from  the project the command was sent in
   */
  async restart(from) {
    if (this.restarting) throw new Error('SEEKER remote is restarting already.');
    const busy = [...this.workspaces.values()].find((w) => !w.linked && w !== from && (w.status !== 'idle' || w.receiving));
    if (busy) throw new Error(`${busy.name} is still working. Let it finish or stop it, then send /restart again.`);
    const pid = this.respawn();
    this.restarting = true;
    this.log(`restarting: seeker remote ${pid} takes over once this one has stopped`);
    // A moment for the answer to reach the phone before the connection goes.
    setTimeout(() => (this.quit ? this.quit() : this.stop()), 1500).unref?.();
    return pid;
  }

  /** Runs until stop(): keeps the command stream to the relay open, reconnecting when it drops. */
  async start() {
    this.running = true;
    await this.#serveLink();
    for (const folder of this.folders) {
      await this.openWorkspace(folder).catch((err) => this.log(`skipped ${folder}: ${err.message}`));
    }
    let wait = 1000;
    while (this.running) {
      this.stream = new AbortController();
      try {
        const res = await fetch(`${this.url}/agent/stream`, { headers: this.#headers(), signal: this.stream.signal });
        if (res.status === 401) throw Object.assign(new Error('The relay rejected this machine. Check that SEEKER_REMOTE_AUTH on the relay is the value from `seeker remote --setup`.'), { fatal: true });
        // Wrong attempts from this address (a phone on the same Wi-Fi with an old link, say) lock the
        // Mac out too. That passes after 15 minutes, so it waits instead of stopping for good.
        if (res.status === 429) throw Object.assign(new Error('the relay has locked this address out after wrong attempts; it lets it in again within 15 minutes'), { wait: this.lockedWait });
        if (!res.ok) throw new Error(`relay answered HTTP ${res.status}`);
        this.log('connected to the relay');
        wait = 1000;
        this.send(this.snapshot(), { snapshot: true });
        let buffer = '';
        const decoder = new TextDecoder();
        for await (const chunk of res.body) {
          buffer += decoder.decode(chunk, { stream: true });
          let end;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (/^event: command$/m.test(block) && data) await this.#command(JSON.parse(data).c);
          }
        }
        throw new Error('the connection closed');
      } catch (err) {
        if (!this.running) break;
        if (err.fatal) throw err;
        const pause = err.wait ?? wait;
        this.log(`relay: ${err.cause?.code ?? err.message} — reconnecting in ${Math.round(pause / 1000)}s`);
        await new Promise((resolve) => setTimeout(resolve, pause));
        if (!err.wait) wait = Math.min(wait * 2, 30_000);
      }
    }
  }

  async stop() {
    if (!this.running) return;
    for (const workspace of this.workspaces.values()) {
      if (workspace.linked) {
        workspace.socket.destroy(); // the terminal carries on by itself
        continue;
      }
      workspace.stop();
      workspace.session.save(workspace.agent.messages, workspace.agent.model);
    }
    this.linkServer?.close();
    if (this.linkServer && this.linkFile) for (const file of [this.linkFile, `${this.linkFile}.key`]) fs.rmSync(file, { force: true });
    for (const id of [...this.approvals.keys()]) this.#settle(id, null);
    this.running = false;
    this.stream?.abort();
  }
}

/** Keeps the Mac from idle-sleeping for as long as this process lives. */
export function stayAwake() {
  if (process.platform !== 'darwin') return;
  const child = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

/** Creates the shared secret if there is none yet, and returns what the relay and the phone each need. */
export function remoteCredentials(config) {
  if (!config.remote?.secret) {
    config.remote = { ...(config.remote ?? {}), secret: crypto.randomBytes(32).toString('base64url') };
    saveConfig({ remote: config.remote });
  }
  const { authHash } = deriveKeys(config.remote.secret);
  const url = config.remote.url ? String(config.remote.url).replace(/\/+$/, '') : null;
  return { authHash, url, phoneLink: url ? `${url}/#k=${config.remote.secret}` : null };
}
