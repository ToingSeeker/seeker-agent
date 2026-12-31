// The native dive engine's Node side (PRD V2): the local channel to the Seeker Dive companion
// (src/dive/native-client.mjs), the Desktop over it (src/dive/native-desktop.mjs), the engine choice
// (src/dive/engine.mjs) and the bridge to the running SEEKER (src/dive/native-bridge.mjs). The companion is faked
// by a small server on a scratch Unix socket that speaks protocol/dive-ipc-v1.md; nothing touches the real screen.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-native-home-'));
const { NativeClient, NativeError, findCompanion } = await import('../src/dive/native-client.mjs');
const { NativeDesktop, REVISED, STOPPED, toProtocolStep } = await import('../src/dive/native-desktop.mjs');
const { desktopFor } = await import('../src/dive/engine.mjs');
const { attachNativeBridge, approvalCard } = await import('../src/dive/native-bridge.mjs');
const { PASSWORD_FIELD, PAUSED } = await import('../src/desktop.mjs');

const TOKEN = 'a'.repeat(64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A fake companion: answers hello (checking the token), keeps a frame counter, and lets each test change any
 * answer (`handlers[type] = (payload) => result | { error }`). `sent` holds every request it got; `emit` sends events.
 */
async function fakeCompanion(handlers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-sock-'));
  const socketPath = path.join(dir, 'native.sock');
  const tokenPath = path.join(dir, 'native.token');
  fs.writeFileSync(tokenPath, TOKEN, { mode: 0o600 });
  const state = { frameId: 7, revision: 0, sent: [], sockets: [] };
  const base = {
    hello: (p) => (p.token === TOKEN ? { companionVersion: '0.1.0', protocolVersion: 1, pid: 1, capabilities: { capture: 'sck', ax: true, input: true }, permissions: { screen: true, accessibility: true } } : { error: { code: 'unauthorized' }, close: true }),
    'session.start': () => ({ display: { id: 1, x: 0, y: 0, w: 1440, h: 900, scale: 2 } }),
    'session.stop': () => ({ stopped: true }),
    'session.intent': (p) => ((state.revision = p.intentRevision), { intentRevision: p.intentRevision }),
    'session.resume': () => ({ paused: false }),
    'state.get': () => ({ mouse: { x: 10, y: 10 }, app: 'TextEdit', screen: { w: 1440, h: 900 }, displays: [{ id: 1, x: 0, y: 0, w: 1440, h: 900, scale: 2, main: true }], paused: false }),
    'ax.snapshot': (p) => ({ version: 3, app: 'TextEdit', focus: { role: 'AXTextArea' }, ...(p.elements && { window: { name: 'Doc', x: 0, y: 0, w: 1440, h: 900 }, elements: [{ role: 'AXButton', name: 'Bold', x: 100, y: 100, w: 40, h: 20 }] }), partial: false, cached: false }),
    'capture.frame': (p) => (p.ifChangedSince === state.frameId ? { frameId: state.frameId, changed: false, width: 1440, height: 900, scale: 1, ageMs: 4 } : { frameId: state.frameId, changed: true, width: 1440, height: 900, scale: 1, ageMs: 4, jpeg: Buffer.from('jpegdata').toString('base64') }),
    'input.act': () => ({ mouse: { x: 120, y: 110 }, postMs: 1 }),
    'wait.until': () => ({ met: true, waitedMs: 20 }),
  };
  const server = net.createServer((socket) => {
    state.sockets.push(socket);
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        state.sent.push(msg);
        const handler = handlers[msg.type] ?? base[msg.type] ?? (() => ({}));
        const out = handler(msg.payload ?? {}, state);
        if (out?.error) socket.write(`${JSON.stringify({ v: 1, re: msg.id, ok: false, error: out.error })}\n`);
        else socket.write(`${JSON.stringify({ v: 1, re: msg.id, ok: true, result: out ?? {} })}\n`);
        if (out?.close) socket.end();
      }
    });
  });
  await new Promise((r) => server.listen(socketPath, r));
  const emit = (event, payload = {}) => state.sockets.at(-1)?.write(`${JSON.stringify({ v: 1, event, at: 1, payload })}\n`);
  const connect = (opts = {}) => NativeClient.connect({ socketPath, tokenPath, launch: false, ...opts });
  return { socketPath, tokenPath, state, emit, connect, close: () => new Promise((r) => server.close(r)), types: () => state.sent.map((m) => m.type) };
}

test('native client: hello with the token first, then requests and events; a bad token or a lost companion is an error', async () => {
  const fake = await fakeCompanion();
  const client = await fake.connect();
  assert.equal(client.hello.protocolVersion, 1);
  assert.deepEqual(fake.state.sent[0].payload.protocolVersion, 1);
  assert.equal(fake.state.sent[0].type, 'hello');
  const state = await client.request('state.get');
  assert.equal(state.app, 'TextEdit');
  const ids = fake.state.sent.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, 'every request id is unique');
  const heard = new Promise((r) => client.once('user.stop', r));
  fake.emit('user.stop', { source: 'panel' });
  assert.deepEqual(await heard, { source: 'panel' });
  const closed = new Promise((r) => client.once('close', r));
  const pending = client.request('wait.until', { predicate: { kind: 'stable' }, timeoutMs: 100 });
  fake.state.sockets.at(-1).destroy();
  await closed;
  await assert.rejects(pending, (err) => err instanceof NativeError);
  await assert.rejects(client.request('state.get'), (err) => err.code === 'closed');
  await fake.close();

  const wrong = await fakeCompanion();
  fs.writeFileSync(wrong.tokenPath, 'b'.repeat(64));
  await assert.rejects(wrong.connect(), (err) => err.code === 'unauthorized');
  await wrong.close();
  await assert.rejects(NativeClient.connect({ socketPath: '/nonexistent/x.sock', launch: false }), (err) => err.code === 'unavailable');
  assert.equal(findCompanion({}, () => false), null);
});

test('native client: a request the companion never answers times out', async () => {
  const fake = await fakeCompanion({ 'state.get': () => new Promise(() => {}) });
  // A handler that never answers: the fake writes nothing for a pending promise result, so send a type it ignores.
  const client = await fake.connect({ timeoutMs: 80 });
  fake.state.sockets.at(-1).removeAllListeners('data');
  await assert.rejects(client.request('state.get'), (err) => err.code === 'timeout');
  client.close();
  await fake.close();
});

test('native desktop: a look uses the newest frame and the cached controls; an unchanged screen sends no new picture until the next message', async () => {
  const fake = await fakeCompanion();
  const desktop = await NativeDesktop.open({ connect: fake.connect, mode: 'drive', platform: 'darwin' });
  assert.equal(desktop.engine, 'native');
  assert.ok(fake.types().includes('session.start'));
  const first = await desktop.look();
  assert.equal(first.images.length, 1);
  assert.equal(first.images[0].data, Buffer.from('jpegdata').toString('base64'));
  assert.match(first.output, /\[1\] button "Bold" at 120,110/);
  const again = await desktop.look();
  assert.equal(again.images.length, 0, 'nothing new on screen: no picture');
  assert.match(again.output, /Nothing on screen has changed since the last picture/);
  desktop.newTurn();
  assert.equal((await desktop.look()).images.length, 1, 'a new message gets a picture again');
  fake.state.frameId++;
  assert.equal((await desktop.look()).images.length, 1, 'a changed screen gets a picture');
  await desktop.close();
  assert.ok(fake.types().includes('session.stop'));
  await fake.close();
});

test('native desktop: steps go as typed input.act with a revision; the companion\'s refusals become clear messages; the pause after is a wait.until', async () => {
  const replies = { next: null };
  const fake = await fakeCompanion({ 'input.act': () => replies.next ?? { mouse: { x: 120, y: 110 } } });
  const desktop = await NativeDesktop.open({ connect: fake.connect, platform: 'darwin' });
  await desktop.look();
  const done = await desktop.act({ action: 'click', element: 1 });
  assert.match(done.output, /^Done: click/);
  const act = fake.state.sent.find((m) => m.type === 'input.act');
  assert.equal(act.payload.step.kind, 'click');
  assert.equal(act.payload.step.x, 120);
  assert.equal(act.payload.intentRevision, 0);
  assert.match(act.payload.actionId, /^a-\d+$/);
  assert.ok(fake.state.sent.some((m) => m.type === 'ui.highlight'), 'the target is shown on screen');
  assert.ok(fake.state.sent.some((m) => m.type === 'wait.until' && m.payload.predicate.kind === 'stable'), 'waits for the screen to settle');
  assert.deepEqual(toProtocolStep({ kind: 'press', key: 's', modifiers: ['command down', 'shift down'] }).modifiers, ['cmd', 'shift']);
  for (const [code, message] of [['takeover', PAUSED], ['paused', STOPPED], ['stale_revision', REVISED], ['secure_field', PASSWORD_FIELD]]) {
    replies.next = { error: { code } };
    await desktop.look();
    await assert.rejects(desktop.act({ action: 'click', element: 1 }), (err) => err.message === message, code);
  }
  await desktop.close();
  await fake.close();
});

test('native desktop: controls that time out still leave the picture, and clicks from it are asked about', async () => {
  const fake = await fakeCompanion({ 'ax.snapshot': (p) => (p.elements ? { error: { code: 'timeout', message: 'slow' } } : { app: 'Slow', focus: null }) });
  const desktop = await NativeDesktop.open({ connect: fake.connect, platform: 'darwin' });
  const result = await desktop.look();
  assert.equal(result.images.length, 1);
  assert.match(result.output, /could not be read/);
  assert.match(await desktop.warning({ action: 'click', x: 10, y: 10 }), /could not be read/);
  await desktop.close();
  await fake.close();
});

test('engine: legacy by default; auto falls back with a reason; native refuses to start without the app', async () => {
  assert.equal((await desktopFor({})).engine, 'legacy');
  const failing = async () => {
    throw new NativeError('not_installed', 'the Seeker Dive app is not installed');
  };
  const auto = await desktopFor({ diveEngine: 'auto' }, { connect: failing });
  assert.equal(auto.engine, 'legacy');
  assert.match(auto.fallback, /not installed/);
  await assert.rejects(desktopFor({ diveEngine: 'native' }, { connect: failing }), /not installed/);
  const fake = await fakeCompanion();
  const native = await desktopFor({ diveEngine: 'auto' }, { connect: fake.connect });
  assert.equal(native.engine, 'native');
  await native.close();
  await fake.close();
});

test('bridge: Stop and takeover stop the step; a steer raises the revision first; the app\'s Resume is explicit; a lost app ends the dive', async () => {
  const fake = await fakeCompanion();
  const desktop = await NativeDesktop.open({ connect: fake.connect, platform: 'darwin' });
  const permissions = { dive: { mode: 'drive', actions: 0, maxSteps: 10 } };
  const calls = [];
  const agent = { busy: true, provider: { id: 'ollama' } };
  const bridge = attachNativeBridge({ desktop, permissions, agent, hooks: { stop: (m) => calls.push(['stop', m]), steer: (t) => (calls.push(['steer', t]), true), next: (t) => calls.push(['next', t]), ended: (r) => calls.push(['ended', r]) } });
  fake.emit('user.stop', { source: 'panel' });
  fake.emit('takeover', { source: 'mouse' });
  await sleep(30);
  assert.equal(bridge.paused, true);
  assert.deepEqual(calls.map((c) => c[0]), ['stop', 'stop']);
  assert.match(calls[1][1], /took over the mouse/);
  fake.emit('user.steer', { text: 'actually amber' });
  await sleep(30);
  assert.equal(fake.state.revision, 1, 'the companion hears of the new revision before the model does');
  assert.deepEqual(calls.at(-1), ['steer', 'actually amber']);
  assert.equal(desktop.backend.revision, 1, 'later actions carry the new revision');
  fake.emit('user.resume');
  await sleep(30);
  assert.equal(bridge.paused, false);
  assert.ok(fake.types().includes('session.resume'));
  fake.emit('user.mode', { mode: 'guide' });
  await sleep(20);
  assert.equal(permissions.dive.mode, 'guide');
  fake.emit('user.mode', { mode: 'root' });
  await sleep(20);
  assert.equal(permissions.dive.mode, 'guide', 'only the three modes');
  bridge.show('Applying heading style');
  await sleep(20);
  const status = fake.state.sent.findLast((m) => m.type === 'ui.status');
  assert.equal(status.payload.text, 'Applying heading style');
  fake.state.sockets.at(-1).destroy();
  await sleep(30);
  assert.equal(calls.at(-1)[0], 'ended');
  bridge.detach();
  await fake.close();
});

test('bridge: a question is asked on the approval card and in the terminal; the first answer decides and the other is withdrawn', async () => {
  const fake = await fakeCompanion();
  const desktop = await NativeDesktop.open({ connect: fake.connect, platform: 'darwin' });
  await desktop.look();
  const bridge = attachNativeBridge({ desktop, permissions: { dive: { mode: 'drive', actions: 0, maxSteps: 5 } }, summarize: () => 'click element 1' });
  const request = { tool: { name: 'screen_act' }, args: { action: 'click', element: 1 }, warning: 'This clicks "Send" in Mail, which may send a message.' };

  // Answered in the app.
  let withdrawn = false;
  const never = new Promise(() => {});
  const asked = bridge.ask(request, () => never, () => (withdrawn = true));
  await sleep(30);
  const card = fake.state.sent.findLast((m) => m.type === 'ui.approval');
  assert.equal(card.payload.title, 'Approval required');
  assert.deepEqual(card.payload.rows[0], { label: 'Action', value: 'click element 1' });
  assert.equal(card.payload.rows[1].value, 'TextEdit');
  fake.emit('approval.decision', { approvalId: card.payload.approvalId, approved: true });
  assert.equal(await asked, 'y');
  assert.equal(withdrawn, true);

  // Answered in the terminal: the card is withdrawn, and a late click on it changes nothing.
  const answer = await bridge.ask(request, async () => 'n');
  assert.equal(answer, 'n');
  await sleep(20);
  const cancel = fake.state.sent.findLast((m) => m.type === 'ui.approval.cancel');
  assert.ok(cancel, 'the card is withdrawn');
  assert.deepEqual(approvalCard({ tool: { name: 'screen_act' }, args: {} }).title, 'Allow this action?');
  bridge.detach();
  await desktop.close();
  await fake.close();
});

test('dive-host: a dive with no terminal takes its task and later instructions from the app, and ends with its session', async () => {
  const { runHost, parseHostArgs } = await import('../src/dive/host.mjs');
  const { DEFAULTS } = await import('../src/config.mjs');
  assert.deepEqual(parseHostArgs(['--task', 'open TextEdit', '--mode', 'guide']), { task: 'open TextEdit', mode: 'guide', model: '' });
  assert.equal(parseHostArgs(['--model', 'ollama:qwen3:8b']).model, 'ollama:qwen3:8b');
  assert.throws(() => parseHostArgs(['--mode', 'root']), /dry-run, guide or drive/);
  assert.throws(() => parseHostArgs(['--yolo']), /unknown argument/);
  const fake = await fakeCompanion();
  const turns = [];
  let permissionsSeen = null;
  const makeAgent = ({ permissions }) => {
    permissionsSeen = permissions;
    return { model: 'm', provider: { id: 'ollama', label: 'Ollama' }, controller: null, busy: false, steer() {}, runTurn: async (text) => turns.push(text) };
  };
  const done = runHost(['--task', 'open TextEdit', '--mode', 'guide'], { connect: fake.connect, config: { ...DEFAULTS, provider: 'ollama', host: 'http://127.0.0.1:9' }, makeAgent });
  await sleep(150);
  assert.deepEqual(turns, ['Dive task: open TextEdit']);
  assert.equal(fake.state.sent.find((m) => m.type === 'session.start').payload.mode, 'guide');
  assert.equal(permissionsSeen.dive.mode, 'guide');
  assert.equal(typeof permissionsSeen.ask, 'function', 'questions go to the app');
  fake.emit('user.intent', { text: 'now make the heading bold' });
  await sleep(80);
  assert.deepEqual(turns, ['Dive task: open TextEdit', 'now make the heading bold']);
  // The app's speech reaches a dive with no terminal too (it was dropped before).
  fake.emit('speech.final', { text: 'make it amber' });
  await sleep(80);
  assert.deepEqual(turns.at(-1), 'make it amber');
  fake.emit('session.ended', { reason: 'stopped in the app' });
  const result = await done;
  assert.equal(result.ended, 'stopped in the app');
  assert.equal(permissionsSeen.dive, null, 'the dive is over');
  assert.ok(fake.types().includes('session.stop'));
  await fake.close();
});

test('dive-host --model: the app\'s Model pick runs that one dive, and an unknown pick is said in the app', async () => {
  const { runHost } = await import('../src/dive/host.mjs');
  const { DEFAULTS } = await import('../src/config.mjs');
  const fake = await fakeCompanion();
  let seen = null;
  const makeAgent = ({ config }) => {
    seen = config;
    return { model: config.model, provider: { id: config.provider, label: config.provider }, controller: null, busy: false, steer() {}, runTurn: async () => {} };
  };
  const settings = { ...DEFAULTS, provider: 'ollama', model: 'llava', diveModel: 'ollama:small', host: 'http://127.0.0.1:9' };
  const done = runHost(['--task', 'x', '--model', 'llamacpp:qwen3:8b'], { connect: fake.connect, config: settings, makeAgent });
  await sleep(150);
  assert.equal(seen.provider, 'llamacpp');
  assert.equal(seen.model, 'qwen3:8b', 'only the provider prefix is split off');
  assert.equal(seen.diveModel, '', 'the pick runs the whole dive');
  assert.equal(settings.model, 'llava', 'the settings are not changed');
  fake.emit('session.ended', { reason: 'done' });
  await done;
  await fake.close();

  const fake2 = await fakeCompanion();
  const turns = [];
  const blindAgent = ({ config }) => ({ model: config.model, provider: { id: 'ollama' }, controller: null, busy: false, steer() {}, runTurn: async (t) => turns.push(t) });
  const host = runHost(['--task', 'x', '--model', 'nope:thing'], { connect: fake2.connect, config: settings, makeAgent: blindAgent });
  await sleep(150);
  const said = fake2.state.sent.filter((m) => m.type === 'ui.status').map((m) => m.payload.text).join('\n');
  assert.match(said, /"nope:thing" is not a model SEEKER knows/);
  fake2.emit('session.ended', { reason: 'done' });
  await host;
  await fake2.close();
});

test('dive-models: every provider that answers, each cut off on its own; parseModelRef keeps Ollama\'s colons', async () => {
  const { listDiveModels, parseModelRef } = await import('../src/dive/models.mjs');
  const { DEFAULTS } = await import('../src/config.mjs');
  const config = { ...DEFAULTS, provider: 'ollama', model: 'qwen3:8b' };
  assert.deepEqual(parseModelRef('ollama:qwen3:8b', config), { provider: 'ollama', model: 'qwen3:8b' });
  assert.equal(parseModelRef('qwen3:8b', config), null, 'a bare Ollama name is not a provider pick');
  assert.equal(parseModelRef('ollama:', config), null);
  const create = (id) => ({
    listModels: id === 'ollama' ? async () => [{ name: 'qwen3:8b' }, { name: 'qwen3:8b' }, { name: 'llava' }] : id === 'lmstudio' ? () => new Promise(() => {}) : async () => { throw new Error('down'); },
  });
  const out = await listDiveModels(config, { timeoutMs: 50, create });
  assert.equal(out.current, 'ollama:qwen3:8b');
  assert.deepEqual(out.providers, [{ id: 'ollama', label: 'Ollama', local: true, models: ['qwen3:8b', 'llava'] }]);
});
