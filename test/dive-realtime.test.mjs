// V3 of Dive (PRD §7, §9): the task state model and intent revisions, the router, the provider capability
// registry and its truthful labels, the profiles and the spend cap, and the app's on-device speech (barge-in,
// acting early only on reversible words, steering). Nothing reaches a real model, microphone or screen.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-realtime-home-'));
const { DiveSession, canMove, stateLabel } = await import('../src/dive/session.mjs');
const { routeInstruction, earlyAction } = await import('../src/dive/router.mjs');
const { capabilitiesOf, interactionLabel, profileRefusal } = await import('../src/dive/capabilities.mjs');
const { attachNativeBridge } = await import('../src/dive/native-bridge.mjs');
const { beginDive, diveRefusal, newDive } = await import('../src/dive.mjs');
const { SETTINGS, DEFAULTS } = await import('../src/config.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('session: only the moves of the state model; stop and errors from any active state; leaving Paused needs a new revision or resume', () => {
  const s = new DiveSession();
  assert.equal(s.move('Executing'), false, 'Idle cannot jump to Executing');
  for (const to of ['Preparing', 'Listening', 'Planning', 'Executing', 'Verifying', 'Planning', 'AwaitingApproval', 'Planning', 'Executing']) assert.equal(s.move(to), true, to);
  assert.equal(s.current(0), true);
  assert.equal(s.move('Paused', 'takeover'), true);
  assert.equal(s.reason, 'takeover');
  assert.equal(s.move('Executing'), false, 'a paused dive does not go back to acting by itself');
  assert.equal(s.current(0), false);
  const rev = s.revise();
  assert.equal(rev, 1);
  assert.equal(s.state, 'Planning');
  assert.equal(s.current(0), false, 'an action planned for the old instruction may not run');
  assert.equal(s.current(1), true);
  s.move('Executing');
  s.revise();
  assert.equal(s.state, 'Planning', 'a steer while acting pauses, then plans again');
  for (const from of ['Listening', 'Planning', 'Executing', 'Verifying', 'AwaitingApproval', 'Paused']) {
    assert.equal(canMove(from, 'Stopping'), true, `${from} → Stopping`);
    assert.equal(canMove(from, 'Error'), true, `${from} → Error`);
  }
  assert.equal(canMove('Stopping', 'Planning'), false);
  assert.equal(stateLabel('AwaitingApproval'), 'Needs your OK');
});

test('router: stop, local commands only in drive, explicit coding hand-off, long tasks to the planner, the rest to the fast model', () => {
  assert.deepEqual(routeInstruction('stop'), { route: 'stop' });
  assert.deepEqual(routeInstruction('scroll down'), { route: 'local', action: { action: 'scroll', dy: 5 } });
  assert.equal(routeInstruction('scroll down', { mode: 'guide' }).route, 'vision', 'guide never acts by itself');
  assert.deepEqual(routeInstruction('code: fix the failing test in src/app.js'), { route: 'coding', task: 'fix the failing test in src/app.js' });
  assert.equal(routeInstruction('open TextEdit, write a title, then make it bold and save it to the desktop').route, 'planner');
  assert.equal(routeInstruction('buka safari lalu cari harga tiket ke bali minggu depan').route, 'planner');
  assert.equal(routeInstruction('make the heading bold').route, 'vision');
  assert.equal(routeInstruction('   ').route, 'none');
  assert.deepEqual(earlyAction('scroll down'), { action: 'scroll', dy: 5 });
  assert.equal(earlyAction('open Safari'), null, 'opening an app waits for the end of the sentence');
  assert.equal(earlyAction('undo'), null);
  assert.equal(earlyAction('scroll down', { mode: 'dry-run' }), null);
});

test('capabilities: data, not promises — "Live" only with a running full-duplex adapter; the local profile refuses cloud', () => {
  assert.equal(capabilitiesOf('google').frameRate, 1);
  assert.equal(capabilitiesOf('nope').label, 'Unknown provider');
  assert.deepEqual(interactionLabel('openai').label, 'Turn-based');
  assert.match(interactionLabel('openai').why, /turn by turn/);
  assert.equal(interactionLabel('anthropic', { adapterRunning: true }).live, false, 'no adapter, no live label');
  assert.equal(profileRefusal('balanced', { provider: { id: 'anthropic', local: false } }), null);
  assert.match(profileRefusal('local', { provider: { id: 'anthropic', label: 'Anthropic', local: false } }), /cloud provider/);
  assert.equal(profileRefusal('local', { provider: { id: 'ollama', local: true } }), null);
  assert.match(profileRefusal('local', { provider: { id: 'ollama', local: true }, diveProvider: { id: 'openai', label: 'OpenAI', local: false } }), /OpenAI/);
  assert.equal(DEFAULTS.diveProfile, 'balanced');
  assert.equal(SETTINGS.diveProfile.parse('LOCAL'), 'local');
  assert.equal(SETTINGS.diveProfile.parse('turbo'), undefined);
  assert.equal(SETTINGS.diveSpendCap.parse('$1'), '$1.00');
});

test('spend cap: counted from the dive start; once passed, every screen action is refused by the permission check', () => {
  const dive = newDive('drive', 10);
  beginDive(dive, { config: { diveSpendCap: '$0.50' }, agent: { spent: { tokens: 1000, usd: 2 }, model: 'm', provider: { id: 'anthropic' } } });
  assert.deepEqual(dive.cap, { usd: 0.5 });
  assert.deepEqual(dive.spentAtStart, { tokens: 1000, usd: 2 });
  assert.equal(diveRefusal(dive, { action: 'press', keys: 'cmd+t' }), null);
  dive.capped = true;
  assert.match(diveRefusal(dive, { action: 'press', keys: 'cmd+t' }), /spend cap/);
  const free = newDive('drive', 10);
  beginDive(free, { config: {} });
  assert.equal(free.cap, undefined);
});

/** A bridge over a fake client that records what is sent and lets the test emit the app's events. */
function bridgeOver({ mode = 'drive' } = {}) {
  const client = new EventEmitter();
  client.sent = [];
  client.closed = false;
  client.notify = (type, payload) => client.sent.push({ type, payload });
  client.request = async (type, payload) => (client.sent.push({ type, payload }), type === 'audio.listen' ? { listening: payload.on } : {});
  const backend = { revision: 0, setRevision: async (r) => (backend.revision = r) };
  const calls = [];
  const permissions = { dive: { mode, actions: 0, maxSteps: 5 } };
  const bridge = attachNativeBridge({ desktop: { client, backend, last: { app: 'Notes' } }, permissions, agent: { provider: { id: 'ollama', label: 'Ollama', local: true }, model: 'qwen-vl' }, hooks: { bargeIn: () => calls.push(['bargeIn']), early: (a) => calls.push(['early', a]), heard: (t) => calls.push(['heard', t]) } });
  return { client, backend, calls, bridge, permissions };
}

test('speech: partial words show and cut SEEKER\'s voice; a reversible command starts early and is not repeated; final words raise the revision', async () => {
  const { client, backend, calls, bridge } = bridgeOver();
  assert.equal(await bridge.listen(true), true);
  assert.ok(client.sent.some((m) => m.type === 'audio.listen' && m.payload.on === true));
  client.emit('speech.partial', { text: 'scroll' });
  client.emit('speech.partial', { text: 'scroll down' });
  client.emit('speech.final', { text: 'scroll down' });
  await sleep(10);
  assert.deepEqual(calls.filter((c) => c[0] === 'early'), [['early', { action: 'scroll', dy: 5 }]]);
  assert.equal(calls.filter((c) => c[0] === 'heard').length, 0, 'not done twice');
  assert.ok(calls.some((c) => c[0] === 'bargeIn'));
  assert.deepEqual(client.sent.filter((m) => m.type === 'ui.transcript').map((m) => m.payload), [{ partial: 'scroll' }, { partial: 'scroll down' }, { final: 'scroll down' }]);
  client.emit('speech.partial', { text: 'actually make it' });
  client.emit('speech.final', { text: 'actually make it amber' });
  await sleep(10);
  assert.deepEqual(calls.at(-1), ['heard', 'actually make it amber']);
  assert.equal(backend.revision, 1, 'the revision went up before the words reached the model');
  bridge.show('Applying heading style');
  const status = client.sent.findLast((m) => m.type === 'ui.status').payload;
  assert.equal(status.interaction, 'Turn-based', 'never labelled live without a live adapter');
  assert.equal(status.state, 'Thinking');
  client.emit('takeover', { source: 'keyboard' });
  bridge.show('anything');
  assert.equal(client.sent.findLast((m) => m.type === 'ui.status').payload.state, 'Paused');
  bridge.detach();
});

test('speech: in guide mode nothing is done early, even scrolling', async () => {
  const { client, calls, bridge } = bridgeOver({ mode: 'guide' });
  client.emit('speech.partial', { text: 'scroll down' });
  client.emit('speech.final', { text: 'scroll down' });
  await sleep(10);
  assert.equal(calls.filter((c) => c[0] === 'early').length, 0);
  assert.deepEqual(calls.at(-1), ['heard', 'scroll down']);
  bridge.detach();
});
