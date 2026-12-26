// With the Claude Code provider, an instruction sent while it works (a steer: from the phone, the Seeker Dive app
// or its speech) goes into the running query's input stream at priority 'next', and Claude Code folds it into the
// turn between its tool rounds. Nothing here starts the real `claude`: the SDK's query is faked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Agent } from '../src/agent.mjs';
import { claudeCodeProvider } from '../src/claude-code.mjs';
import { DEFAULTS } from '../src/config.mjs';
import { Permissions } from '../src/permissions.mjs';

const project = () => fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-cc-steer-'));
const silentUi = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : () => {}) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (t) => ({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
const result = (extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, session_id: 's', usage: {}, ...extra });

/** A fake SDK query: `script(it, read)` drives it, reading the input stream as Claude Code would. */
const fakeQuery = (script) => ({ prompt }) => {
  const it = prompt[Symbol.asyncIterator]();
  return script(it);
};

test('claude-code steer: an instruction sent mid-reply goes into the input stream at priority next; after the reply none is taken', async () => {
  const read = [];
  let send = null;
  const query = fakeQuery(async function* (it) {
    read.push((await it.next()).value);
    yield text('working');
    assert.equal(send('use the blue one'), true);
    read.push((await it.next()).value); // folded in between tool rounds
    yield text(' done');
    yield result({ queued_turn_count: 0 });
    read.push(await it.next()); // the input is closed once the reply is over
  });
  const provider = claudeCodeProvider({ id: 'claude-code', kind: 'claude-code', ownTools: true }, { ...DEFAULTS, providers: {} }, { query });
  assert.equal(provider.steerable, true);
  const hooks = { steerWith: (fn) => (send = fn) };
  let reply = '';
  for await (const chunk of provider.chat({ model: 'default', system: 'S', messages: [{ role: 'user', content: 'hi' }], cwd: project(), hooks })) reply += chunk.message?.content ?? '';
  assert.equal(reply, 'working done');
  assert.equal(read[0].message.content, 'hi');
  assert.deepEqual({ content: read[1].message.content, priority: read[1].priority, role: read[1].message.role }, { content: 'use the blue one', priority: 'next', role: 'user' });
  assert.equal(read[2].done, true);
  assert.equal(send, null, 'the way to steer is taken back when the reply ends');
});

test('claude-code steer: one that came too late to be folded in is waited for as its own turn (queued_turn_count)', async () => {
  let send = null;
  const query = fakeQuery(async function* (it) {
    await it.next();
    yield text('a');
    send('and save it');
    const late = (await it.next()).value;
    yield result({ queued_turn_count: 1 }); // Claude Code queued it as a turn of its own
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start' } };
    yield text(`saved (${late.message.content})`);
    yield result({ queued_turn_count: 0 });
  });
  const provider = claudeCodeProvider({ id: 'claude-code', kind: 'claude-code', ownTools: true }, { ...DEFAULTS, providers: {} }, { query });
  let reply = '';
  for await (const chunk of provider.chat({ model: 'default', system: 'S', messages: [{ role: 'user', content: 'hi' }], cwd: project(), hooks: { steerWith: (fn) => (send = fn) } })) reply += chunk.message?.content ?? '';
  assert.equal(reply, 'a\n\nsaved (and save it)');
});

test('agent: with Claude Code a steer is handed over while the reply runs and kept in the turn\'s message; none when nothing runs', async () => {
  const sent = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const provider = {
    id: 'claude-code',
    kind: 'claude-code',
    label: 'Claude Code',
    ownTools: true,
    steerable: true,
    async *chat({ hooks }) {
      hooks.steerWith((t) => (sent.push(t), true));
      yield { message: { content: 'on it' } };
      await gate;
      hooks.steerWith(null);
      yield { message: {}, done: true, prompt_eval_count: 10, eval_count: 2 };
    },
  };
  const cwd = project();
  const permissions = new Permissions({ mode: 'auto', cwd, ask: async () => 'y' });
  const agent = new Agent({ config: { ...DEFAULTS, bundledSkills: false }, ui: silentUi, permissions, provider, info: { tools: true, thinking: false, context: 200000 }, cwd });
  assert.equal(agent.canSteer, true);
  assert.equal(agent.steer('too early'), false, 'nothing is running');
  const running = agent.runTurn('paint it');
  await sleep(20);
  let delivered = false;
  assert.equal(agent.steer('use amber', () => (delivered = true)), true);
  assert.equal(delivered, true);
  assert.match(sent[0], /while you were working[\s\S]*\nuse amber$/);
  assert.equal(agent.takeSteers().length, 0, 'nothing is left held: Claude Code has it');
  release();
  await running;
  assert.match(agent.messages.find((m) => m.role === 'user').content, /use amber/, 'the history says it was sent');
  assert.equal(agent.steer('after'), false);
  // A provider with its own tools that cannot be steered still says so.
  const plain = new Agent({ config: { ...DEFAULTS, bundledSkills: false }, ui: silentUi, permissions, provider: { ...provider, steerable: false }, info: { tools: true }, cwd });
  assert.equal(plain.canSteer, false);
});
