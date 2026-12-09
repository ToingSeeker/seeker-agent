// `seeker remote` must not end without a trace. It once stopped 183 ms after a routine reconnect, its
// only log in a terminal that was gone, and stayed down for five hours. These hold the three fixes:
// a log file, a guard for stray errors, and a relay lockout that is waited out instead of fatal.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRelay } from '../remote-server/server.mjs';
import { DEFAULTS } from '../src/config.mjs';
import { RemoteDaemon, deriveKeys, guardCrashes, remoteLogger } from '../src/remote.mjs';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting');
};

test('remote log: dated lines in the file, keys hidden, rotated when large, and a broken terminal is no crash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-remotelog-'));
  const file = path.join(dir, 'remote.log');
  const written = [];
  const stderr = Object.assign(new EventEmitter(), { write: (text) => written.push(text) });
  const log = remoteLogger({ file, max: 200, stderr, now: () => new Date(2026, 11, 9, 18, 12, 58) });
  log('connected to the relay');
  log('key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 in a line');
  assert.equal(written[0], '18:12:58  connected to the relay\n');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^2026-12-09 18:12:58  connected to the relay\n/);
  assert.doesNotMatch(text, /abcdefghijklmnopqrstuvwxyz0123456789/, 'a key is never written to the file');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // Past the limit the file moves aside and a new one starts.
  for (let i = 0; i < 10; i++) log(`line ${i}`);
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(fs.statSync(file).size <= 200 + 40);

  // The terminal it was started in has gone: writing to it fails, and the error event has a listener.
  assert.ok(stderr.listenerCount('error') > 0);
  const gone = Object.assign(new EventEmitter(), { write: () => { throw Object.assign(new Error('write EIO'), { code: 'EIO' }); } });
  const quiet = remoteLogger({ file, stderr: gone });
  assert.doesNotThrow(() => quiet('still logged to the file'));
  assert.match(fs.readFileSync(file, 'utf8'), /still logged to the file/);
  assert.doesNotThrow(() => gone.emit('error', new Error('write EIO')));
  // And a file that cannot be written is skipped, not thrown.
  assert.doesNotThrow(() => remoteLogger({ file: path.join(dir, 'missing', 'x.log'), stderr })('nowhere to go'));
});

test('crash guard: a stray rejection is logged and survived; an uncaught error is logged, restarted, and stops after repeated crashes', () => {
  const proc = new EventEmitter();
  const logs = [];
  const exits = [];
  const respawns = [];
  let clock = 1_000_000_000;
  const env = { SEEKER_CRASHES: '' };
  guardCrashes({ log: (l) => logs.push(l), proc, env, now: () => clock, exit: (code) => exits.push(code), respawn: ({ env: e }) => (respawns.push(e.SEEKER_CRASHES), 4321) });

  proc.emit('unhandledRejection', new Error('socket hang up'));
  assert.match(logs.at(-1), /kept running[\s\S]*socket hang up/);
  assert.deepEqual(exits, []);

  proc.emit('uncaughtException', new TypeError("Cannot read properties of undefined (reading 'items')"));
  assert.ok(logs.some((l) => /^crashed: TypeError: Cannot read properties[\s\S]*\n\s+at /.test(l)), 'the stack is in the log');
  assert.match(logs.at(-1), /seeker remote 4321 takes over/);
  assert.deepEqual(exits, [1]);
  assert.deepEqual(respawns, [String(clock)], 'the crash time goes to the replacement');

  // The replacement crashes as well, twice more within ten minutes: then it is left down.
  env.SEEKER_CRASHES = [clock - 60_000, clock - 30_000, clock - 1000].join(',');
  proc.emit('uncaughtException', new Error('again'));
  assert.equal(respawns.length, 1);
  assert.match(logs.at(-1), /crashed 4 times in 10 minutes, so it is not restarted/);
  assert.deepEqual(exits, [1, 1]);

  // Crashes older than the window do not count.
  env.SEEKER_CRASHES = [clock - 3_600_000, clock - 3_000_000, clock - 2_000_000].join(',');
  proc.emit('uncaughtException', new Error('much later'));
  assert.equal(respawns.length, 2);
  assert.equal(respawns[1], String(clock));

  // A replacement that cannot start is said, and this one still ends.
  const failing = new EventEmitter();
  const said = [];
  let ended = 0;
  guardCrashes({ log: (l) => said.push(l), proc: failing, env: {}, exit: () => ended++, respawn: () => { throw new Error('The new version does not start'); } });
  failing.emit('uncaughtException', new Error('boom'));
  assert.match(said.at(-1), /could not restart after the crash: The new version does not start/);
  assert.equal(ended, 1);
});

test('remote: a relay that has locked this address out is waited out, not a reason to stop', async (t) => {
  const secret = 'a-long-secret-for-the-lockout-that-is-waited-out';
  const relay = createRelay({ authHash: deriveKeys(secret).authHash });
  const url = await listen(relay);
  t.after(() => {
    relay.close();
    relay.closeAllConnections();
  });
  // Wrong attempts from this address (here, everyone is 127.0.0.1) until the relay locks it out.
  for (let i = 0; i < 10; i++) await fetch(`${url}/api/stream`, { headers: { authorization: 'Bearer wrong' } }).then((r) => r.body?.cancel());
  assert.equal((await fetch(`${url}/api/stream`, { headers: { authorization: 'Bearer wrong' } })).status, 429);

  const logs = [];
  const config = { ...DEFAULTS, host: 'http://127.0.0.1:9', remote: { url, secret } };
  const daemon = new RemoteDaemon({ config, folders: [], build: async () => ({}), remember: false, link: null, log: (l) => logs.push(l), lockedWait: 50 });
  let failed = null;
  const running = daemon.start().catch((err) => (failed = err));
  await until(() => logs.filter((l) => /locked this address out/.test(l)).length >= 2);
  assert.equal(failed, null);
  assert.equal(daemon.running, true, 'still running, trying again');
  assert.match(logs.find((l) => /locked/.test(l)), /reconnecting in 0s/);
  await daemon.stop();
  await running;
  assert.equal(failed, null);
});
