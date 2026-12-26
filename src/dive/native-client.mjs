// SEEKER's side of the local channel to the Seeker Dive companion app (protocol/dive-ipc-v1.md): one connection to
// ~/.seeker/dive/native.sock, a request/response pair per call and the companion's events, emitted by name.
//
//   const client = await NativeClient.connect();          // launches the companion if it is not running
//   const frame = await client.request('capture.frame', { maxSide: 1440 });
//   client.on('user.stop', () => …);
//
// The companion only talks to processes of the same user (it checks), and the first message proves we read its
// token, which it rewrites at each start (0600). Requests time out; a lost connection rejects whatever is waiting
// and emits 'close', which ends the dive (src/dive/native-desktop.mjs): nothing carries on with another engine.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME_DIR, VERSION } from '../config.mjs';

export const PROTOCOL_VERSION = 1;
export const DIVE_DIR = () => path.join(HOME_DIR, 'dive');
export const SOCKET_PATH = () => path.join(DIVE_DIR(), 'native.sock');
export const TOKEN_PATH = () => path.join(DIVE_DIR(), 'native.token');
export const COMPANION_FILE = () => path.join(DIVE_DIR(), 'companion.json');
const MAX_LINE = 16 * 1024 * 1024; // the companion's longest line (a frame)
const MAX_OUT = 256 * 1024; // ours

/** An error the companion answered with: `code` is one of the protocol's error codes. */
export class NativeError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/** Where the companion app may be, newest-first: the diveNativeApp setting, ~/Applications, this checkout's build. */
export function companionCandidates(config = {}) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const inApp = (app) => path.join(app, 'Contents', 'MacOS', 'SeekerDive');
  return [config.diveNativeApp && (config.diveNativeApp.endsWith('.app') ? inApp(config.diveNativeApp) : config.diveNativeApp), inApp(path.join(os.homedir(), 'Applications', 'Seeker Dive.app')), inApp('/Applications/Seeker Dive.app'), inApp(path.join(repo, 'native', 'build', 'Seeker Dive.app'))].filter(Boolean);
}

/** The companion's program, or null when it is not installed. */
export const findCompanion = (config = {}, exists = fs.existsSync) => companionCandidates(config).find((p) => exists(p)) ?? null;

/**
 * Tells the companion how to start SEEKER without a terminal (its menu bar's Start Dive runs `dive-host`):
 * this Node and this SEEKER. Written each time SEEKER attaches.
 */
export function writeCompanionFile(file = COMPANION_FILE()) {
  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'seeker.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify({ command: [process.execPath, bin], version: VERSION })}\n`, { mode: 0o600 });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One connection to the companion. */
export class NativeClient extends EventEmitter {
  constructor(socket, { timeoutMs = 8000 } = {}) {
    super();
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.pending = new Map(); // id → { resolve, reject, timer }
    this.seq = 0;
    this.closed = false;
    this.hello = null;
    this.child = null; // the companion, when we launched it
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffered += chunk;
      if (buffered.length > MAX_LINE) return this.#fail(new NativeError('bad_request', 'the companion sent a line that is too long'));
      let nl;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.trim()) this.#receive(line);
      }
    });
    socket.on('error', (err) => this.#fail(err));
    socket.on('close', () => this.#fail(new NativeError('closed', 'the Seeker Dive app closed the connection')));
  }

  /**
   * Connects to the running companion, launching it first when `launch` and it is not running. Resolves after the
   * `hello` handshake; throws a NativeError with a sentence fit to show otherwise.
   */
  static async connect({ socketPath = SOCKET_PATH(), tokenPath = TOKEN_PATH(), config = {}, launch = true, waitMs = 8000, spawnImpl = spawn, connectImpl = net.createConnection, timeoutMs } = {}) {
    let child = null;
    let socket = await tryConnect(socketPath, connectImpl);
    if (!socket && launch) {
      const program = findCompanion(config);
      if (!program) throw new NativeError('not_installed', 'the Seeker Dive app is not installed (build it with native/SeekerDive/build.sh --install)');
      // Started from here, macOS counts it as part of this terminal for Screen Recording and Accessibility.
      // It uses the same SEEKER home as this process (its socket, token and companion file live there).
      child = spawnImpl(program, [], { stdio: 'ignore', detached: false, env: { ...process.env, SEEKER_HOME: HOME_DIR } });
      child.on?.('error', () => {});
      const until = Date.now() + waitMs;
      while (!socket && Date.now() < until) {
        await sleep(100);
        socket = await tryConnect(socketPath, connectImpl);
      }
    }
    if (!socket) {
      child?.kill?.('SIGTERM');
      throw new NativeError('unavailable', launch ? 'the Seeker Dive app did not start' : 'the Seeker Dive app is not running');
    }
    const client = new NativeClient(socket, { timeoutMs });
    client.child = child;
    let token;
    try {
      token = fs.readFileSync(tokenPath, 'utf8').trim();
    } catch {
      client.close();
      throw new NativeError('unauthorized', 'the Seeker Dive app left no token to connect with');
    }
    try {
      client.hello = await client.request('hello', { token, client: 'seeker', clientVersion: VERSION, protocolVersion: PROTOCOL_VERSION });
    } catch (err) {
      client.close();
      throw err;
    }
    if (client.hello?.protocolVersion !== PROTOCOL_VERSION) {
      client.close();
      throw new NativeError('bad_request', `the Seeker Dive app speaks protocol ${client.hello?.protocolVersion}, SEEKER ${PROTOCOL_VERSION}: update one of them`);
    }
    return client;
  }

  /** Sends a request; resolves with its result or rejects with a NativeError. */
  request(type, payload = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (this.closed) return Promise.reject(new NativeError('closed', 'the Seeker Dive app is not connected'));
    const id = `n-${++this.seq}`;
    const line = JSON.stringify({ v: PROTOCOL_VERSION, id, type, payload });
    if (line.length > MAX_OUT) return Promise.reject(new NativeError('bad_request', `${type} is too large to send`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new NativeError('timeout', `the Seeker Dive app did not answer ${type} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(`${line}\n`);
    });
  }

  /** Sends a request whose answer does not matter (UI updates); failures are ignored. */
  notify(type, payload = {}) {
    if (!this.closed) this.request(type, payload).catch(() => {});
  }

  #receive(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.re !== undefined) {
      const waiting = this.pending.get(msg.re);
      if (!waiting) return;
      this.pending.delete(msg.re);
      clearTimeout(waiting.timer);
      if (msg.ok) waiting.resolve(msg.result ?? {});
      else waiting.reject(new NativeError(msg.error?.code ?? 'internal', msg.error?.message));
    } else if (typeof msg?.event === 'string') {
      this.emit(msg.event, msg.payload ?? {}, msg.at);
      this.emit('event', msg.event, msg.payload ?? {});
    }
  }

  #fail(err) {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err instanceof NativeError ? err : new NativeError('closed', err.message));
    }
    this.pending.clear();
    this.emit('close', err);
  }

  /** Closes the connection (the companion then stops the session) and the companion, if we launched it. */
  close() {
    this.#fail(new NativeError('closed', 'closed by SEEKER'));
    this.socket.destroy();
    this.child?.kill?.('SIGTERM');
    this.child = null;
  }
}

function tryConnect(socketPath, connectImpl) {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) return resolve(null);
    const socket = connectImpl(socketPath);
    socket.once('connect', () => resolve(socket));
    socket.once('error', () => resolve(null));
  });
}
