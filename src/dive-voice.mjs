// Voice for /dive (src/dive.mjs), on this Mac: SEEKER reads each dive reply aloud, then listens on the Mac's
// microphone for what to do next, so a dive can be run hands-free. The reply is read as it is written, a
// sentence at a time (Narrator), so what SEEKER is about to do is heard while it works, not after the turn.
//
//   speaking   macOS `say` (offline), in the voice named by diveSayVoice; an Azure voice name there
//              (id-ID-ArdiNeural) is spoken by Azure AI Speech (src/speech.mjs) and played with `afplay`.
//   listening  ffmpeg records the default microphone (avfoundation) and stops once the user pauses
//              (its silencedetect filter, read live); the recording is turned into text by voiceEngine
//              (src/transcribe.mjs) and deleted.
// What is heard goes to the model as words, never as a /command. "stop" (or "berhenti", "selesai") said by
// itself ends the dive. Typing anything in the message box stops the voice and the listening at once.
// The voice is switched on per dive with /dive voice, or for every dive with diveVoice in /config.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAzureVoice, synthesize } from './speech.mjs';
import { chooseEngine, findProgram, transcribe } from './transcribe.mjs';

export const MAX_SPOKEN_CHARS = 1200;
const QUIET_DB = -35; // below this the room is quiet; a voice close to a Mac's microphone is well above
const PAUSE_S = 1.0; // a pause this long ends what was said
const WAIT_MS = 60_000; // how long to wait for someone to start speaking
const MAX_S = 45; // the longest one thing said may be

/**
 * A reply as it should be said: no code blocks, links read by their text, no markdown marks, cut at a
 * sentence end within `max` characters. '' when nothing is left to say.
 */
export function spokenText(markdown, max = MAX_SPOKEN_CHARS) {
  let text = String(markdown ?? '')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\|/g, ' ')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(...['. ', '! ', '? ', '.\n', '!\n', '?\n', '\n'].map((mark) => cut.lastIndexOf(mark)));
  text = end > max / 3 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '');
  return text.trim();
}

// Said by itself, each of these ends the dive.
const STOP = /^(?:(?:ok(?:e|ay)?|oke|sudah|udah)\s+)?(?:stop|berhenti|selesai|cukup|stop dive|dive off|end dive|that'?s all)(?:\s+(?:dulu|aja|saja|ya|please|now))?$/;

/** Whether `text`, as heard, is the user saying to end the dive. */
export const isStopCommand = (text) => STOP.test(String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim());

// Short commands said by themselves in a drive dive that need no model: each is one screen_act, done at once
// (instantAction). English and Indonesian. Anything longer or different goes to the model as usual.
const INSTANT = [
  [/^(?:scroll|gulir|geser)(?: ke)? (?:down|bawah)$|^(?:ke bawah|turun)$/, { action: 'scroll', dy: 5 }],
  [/^(?:scroll|gulir|geser)(?: ke)? (?:up|atas)$|^(?:ke atas|naik)$/, { action: 'scroll', dy: -5 }],
  [/^(?:(?:open )?(?:a )?new tab|(?:buka )?tab baru)$/, { action: 'press', keys: 'cmd+t' }],
  [/^(?:go back|back|kembali|balik|mundur)$/, { action: 'press', keys: 'cmd+[' }],
  [/^(?:go forward|forward|maju)$/, { action: 'press', keys: 'cmd+]' }],
  [/^(?:undo|batalkan|urungkan)$/, { action: 'press', keys: 'cmd+z' }],
];
const POLITE = /^(?:(?:tolong|coba|please|ok(?:e|ay)?)\s+)?(.*?)(?:\s+(?:dong|ya|aja|saja|please))?$/;
const OPEN = /^(?:open|buka|launch|jalankan) (.+)$/;
const DOMAIN = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?$/;

/**
 * The screen_act a short voice command stands for, or null: "scroll down", "tab baru", "kembali", "undo",
 * "open Safari", "buka google.com". It is done without the model (agent.runInstant), so it takes a
 * fraction of a second; it still goes through the permission check like any screen action.
 */
export function instantAction(text) {
  const said = String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}' ./-]+/gu, ' ').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  const words = POLITE.exec(said)?.[1] ?? said;
  for (const [pattern, args] of INSTANT) if (pattern.test(words)) return { ...args };
  const open = OPEN.exec(words)?.[1];
  if (!open) return null;
  if (DOMAIN.test(open)) return { action: 'open', url: `https://${open}` };
  // An app by its name: one or two words, as `open -a` takes it (any letter case).
  return /^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)?$/u.test(open) ? { action: 'open', app: open } : null;
}

/** What one line of ffmpeg's silencedetect output says: { kind: 'start'|'end', at: seconds } or null. */
export function silenceEvent(line) {
  const m = /silence_(start|end):\s*(-?[\d.]+)/.exec(line);
  return m ? { kind: m[1], at: Number(m[2]) } : null;
}

const childDone = (child) =>
  new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, sig) => resolve({ code, sig }));
  });

/**
 * Reads `text` aloud on this Mac and resolves when it has been said, or at once when `signal` aborts
 * (the voice stops mid-word). Throws with a sentence fit to show when it cannot.
 */
export async function speak(text, config = {}, { signal, spawnImpl = spawn, env = process.env, fetchImpl = fetch } = {}) {
  const said = String(text ?? '').trim();
  if (!said || signal?.aborted) return;
  const voice = String(config.diveSayVoice ?? '').trim();
  let child;
  let tmp = null;
  try {
    if (isAzureVoice(voice)) {
      const { data } = await synthesize(said, voice, config, { env, fetchImpl });
      if (signal?.aborted) return;
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-say-'));
      fs.writeFileSync(path.join(tmp, 'reply.mp3'), data);
      child = spawnImpl('afplay', [path.join(tmp, 'reply.mp3')], { stdio: 'ignore' });
    } else {
      // The text goes in on stdin, so nothing in it can be read as an option of `say`.
      child = spawnImpl('say', voice ? ['-v', voice] : [], { stdio: ['pipe', 'ignore', 'pipe'] });
      child.stdin.on('error', () => {});
      child.stdin.end(said);
    }
    let stderr = '';
    child.stderr?.on('data', (d) => (stderr += d));
    const stop = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', stop, { once: true });
    const { code } = await childDone(child).finally(() => signal?.removeEventListener('abort', stop));
    if (code && !signal?.aborted) throw new Error(stderr.trim().split('\n').at(-1) || `${isAzureVoice(voice) ? 'afplay' : 'say'} failed (exit ${code})`);
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Where a piece of a reply being written can be said: after a sentence's last mark (not a list number
// such as "1.") followed by a space, or at the end of a line.
const SAY_UP_TO = /(?<!\d)[.!?…](?=\s)|\n/g;

/**
 * A dive's voice while it works: the reply read aloud as it is written, a sentence at a time, instead of
 * once the turn is over, so the user hears what SEEKER is doing between its steps. push() takes the text
 * as it streams in and says each sentence once it ends; pause() says what is left of one (a tool is about
 * to run). stop() goes quiet at once and drops what was waiting. Code blocks are never said.
 * If speaking fails, the narrator goes quiet for good and `onError` is told once.
 */
export class Narrator {
  constructor({ config = {}, speakImpl = speak, onError = () => {}, max = MAX_SPOKEN_CHARS } = {}) {
    Object.assign(this, { config, speakImpl, onError, max });
    this.pending = '';
    this.inCode = false; // inside a ``` block that began in text already taken
    this.queue = Promise.resolve();
    this.controller = new AbortController();
    this.spoke = false; // something of this turn's reply was (or is being) said
    this.broken = false;
  }

  /** A new turn: nothing of it said yet. */
  reset() {
    this.pending = '';
    this.inCode = false;
    this.spoke = false;
  }

  /** Text of the reply as it arrives. */
  push(text) {
    this.pending += String(text ?? '');
    let end = -1;
    for (const m of this.pending.matchAll(SAY_UP_TO)) end = m.index + m[0].length;
    if (end > 0) this.#take(end);
  }

  /** The reply stops for a while (a tool runs, or the turn is over): say what is left of it. */
  pause() {
    if (this.pending) this.#take(this.pending.length);
  }

  /** Quiet at once: the sentence being said is cut off, and what was waiting is dropped. */
  stop() {
    this.pending = '';
    this.controller.abort();
    this.controller = new AbortController();
  }

  /** Resolves once everything queued so far has been said (or stopped). */
  get idle() {
    return this.queue;
  }

  #take(end) {
    let piece = this.pending.slice(0, end);
    this.pending = this.pending.slice(end);
    if (this.inCode) {
      const close = piece.indexOf('```');
      if (close < 0) return;
      piece = piece.slice(close + 3);
      this.inCode = false;
    }
    // An odd number of fences left: one opened here and closes in text still to come.
    if ((piece.match(/```/g) ?? []).length % 2) this.inCode = true;
    const said = spokenText(piece, this.max);
    if (!said || this.broken) return;
    this.spoke = true;
    const { signal } = this.controller;
    this.queue = this.queue.then(async () => {
      if (signal.aborted || this.broken) return;
      try {
        await this.speakImpl(said, this.config, { signal });
      } catch (err) {
        if (signal.aborted || this.broken) return;
        this.broken = true;
        this.onError(err);
      }
    });
  }
}

/**
 * Records the default microphone into `file` until the user has said something and paused.
 * @returns {Promise<boolean>} whether anything was said (false: nobody spoke within `waitMs`, or aborted)
 */
export async function record(file, { signal, ffmpeg = 'ffmpeg', spawnImpl = spawn, waitMs = WAIT_MS, maxSeconds = MAX_S, quietDb = QUIET_DB, pauseS = PAUSE_S } = {}) {
  if (signal?.aborted) return false;
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'info', '-f', 'avfoundation', '-i', ':default', '-af', `silencedetect=noise=${quietDb}dB:d=${pauseS}`, '-ac', '1', '-ar', '16000', '-t', String(maxSeconds), '-y', file];
  const child = spawnImpl(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let heard = false; // speech began after a quiet start
  let quietStart = false; // the recording began quiet
  let spoke = false; // something was said and has ended
  let tail = '';
  let buffered = '';
  let stopped = false; // ended by us, not by ffmpeg itself (it exits 255 after SIGINT)
  // SIGINT lets ffmpeg finish the file properly.
  const finish = () => {
    stopped = true;
    child.kill('SIGINT');
  };
  child.stderr.on('data', (chunk) => {
    buffered += chunk;
    const lines = buffered.split(/[\r\n]/);
    buffered = lines.pop();
    for (const line of lines) {
      if (line.trim()) tail = `${tail}\n${line}`.split('\n').slice(-4).join('\n');
      const event = silenceEvent(line);
      if (!event) continue;
      if (event.kind === 'end') heard = true;
      else if (heard || event.at > 0.5) {
        spoke = true;
        finish();
      } else quietStart = true;
    }
  });
  const waited = setTimeout(() => quietStart && !heard && finish(), waitMs);
  signal?.addEventListener('abort', finish, { once: true });
  const { code } = await childDone(child).finally(() => {
    clearTimeout(waited);
    signal?.removeEventListener('abort', finish);
  });
  if (signal?.aborted) return false;
  // Ended by itself with an error: the microphone could not be opened. (Running for maxSeconds exits 0.)
  if (code && !stopped) {
    throw new Error(`The microphone could not be recorded (${tail.trim().split('\n').at(-1) || `ffmpeg exit ${code}`}). Allow your terminal app in System Settings → Privacy & Security → Microphone.`);
  }
  return spoke || heard || (!quietStart && fs.existsSync(file));
}

/**
 * Listens once on the Mac's microphone and returns what was said as text, or '' when nothing was.
 * Throws with a sentence fit to show when it cannot listen (no ffmpeg, no voice engine, no microphone).
 */
export async function hear(config = {}, { signal, env = process.env, spawnImpl = spawn, transcribeImpl = transcribe, waitMs, onHeard } = {}) {
  const setup = chooseEngine(config, { env });
  if (!setup.engine) throw new Error(setup.reason);
  const ffmpeg = findProgram('ffmpeg', env.PATH);
  if (!ffmpeg) throw new Error('Listening needs ffmpeg on the Mac: brew install ffmpeg.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-hear-'));
  try {
    const file = path.join(dir, 'said.wav');
    const said = await record(file, { signal, ffmpeg, spawnImpl, waitMs });
    if (!said || signal?.aborted || !fs.existsSync(file)) return '';
    onHeard?.();
    try {
      return (await transcribeImpl(file, config, { env })).text;
    } catch (err) {
      if (/Nothing was heard/.test(err.message)) return '';
      throw err;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One round of a dive's voice while the message box waits: `reply` read aloud (unless it was the last one
 * read), then the microphone listened to, and what is heard handed to `term.inject({ voice })` (or typed into
 * the box when it cannot be). Typing anything aborts the round. A part that fails is switched off for the
 * dive, with a warning. When `narrator` already said this turn's reply while it was written, the round waits
 * for it to finish instead of reading the reply again. Returns { controller, done, spoken }: abort the controller when the box is closed;
 * `spoken` is the reply now read aloud, for the next round.
 */
export function voiceRound({ dive, reply, spoken = null, narrator = null, config = {}, term, ui, isCurrent = () => true, speakImpl = speak, hearImpl = hear, pollMs = 200 }) {
  const controller = new AbortController();
  const { signal } = controller;
  const result = { controller, spoken, done: Promise.resolve() };
  if (!dive?.voice?.speak && !dive?.voice?.listen) return result;
  const typing = setInterval(() => term.reading?.text() && controller.abort(), pollMs);
  typing.unref?.();
  result.done = (async () => {
    if (narrator?.spoke) {
      // The reply was read aloud as it was written (Narrator): let it finish, then listen.
      result.spoken = reply;
      const stop = () => narrator.stop();
      signal.addEventListener('abort', stop, { once: true });
      await narrator.idle;
      signal.removeEventListener('abort', stop);
    } else if (dive.voice.speak && reply && reply !== spoken) {
      result.spoken = reply;
      try {
        await speakImpl(spokenText(reply), config, { signal });
      } catch (err) {
        dive.voice.speak = false;
        ui.warn(`  Reading aloud is off for this dive: ${err.message}`);
      }
    }
    if (!dive.voice.listen || signal.aborted || !isCurrent()) return;
    ui.notice('  Listening… speak, then pause. Type anything to stop; say "stop" to end the dive.');
    let text;
    try {
      text = await hearImpl(config, { signal, onHeard: () => !signal.aborted && ui.notice('  Turning it into text…') });
    } catch (err) {
      dive.voice.listen = false;
      return ui.warn(`  Listening is off for this dive: ${err.message}`);
    }
    if (signal.aborted) return;
    if (!text) return ui.notice('  Nothing heard. Press Enter on an empty line to listen again.');
    if (!term.inject({ voice: text })) term.typeIn(text);
  })()
    .catch((err) => ui.warn(`  Dive voice: ${err.message}`))
    .finally(() => clearInterval(typing));
  return result;
}
