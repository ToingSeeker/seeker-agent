// API keys of the cloud providers, set through /config.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCommand, runPhoneCommand } from '../src/commands.mjs';
import { SETTINGS, loadConfig, saveConfig } from '../src/config.mjs';
import { PROVIDERS, apiKey, keyedProviders } from '../src/providers.mjs';

const KEY = 'gsk_made-up-key-for-this-test';
const plain = new Proxy({}, { get: () => (text) => text });
for (const { env } of PROVIDERS) if (env) delete process.env[env];

function session(answers = [], keys = []) {
  const said = [];
  const asked = [];
  const screen = { width: 200, footer: {}, setFooter() {}, setLive: (rows) => said.push(...rows) };
  const ui = { c: plain, screen, notice: (t) => said.push(t), warn: (t) => said.push(t), line: (t) => said.push(t) };
  const term = {
    ask: async (cue, opts) => (asked.push({ cue, ...opts }), answers.shift() ?? null),
    captureKeys: async (onKey) => { while (keys.length) if (await onKey({ name: keys.shift() })) return; },
  };
  const provider = { id: 'ollama', kind: 'ollama', listModels: async () => [] };
  return { said, asked, ctx: { agent: { provider, caps: {}, cwd: '/tmp' }, ui, term, config: loadConfig(), permissions: {}, session: {}, hub: null } };
}

test('the apiKeys row opens the provider list, takes the key hidden and returns to the menu', async () => {
  saveConfig({ providers: { groq: { model: 'kept' } } });
  const toRow = Array(Object.keys(SETTINGS).indexOf('apiKeys')).fill('down');
  const toGroq = Array(keyedProviders({}).findIndex((d) => d.id === 'groq')).fill('down');
  const { said, asked, ctx } = session([KEY], [...toRow, 'return', ...toGroq, 'return', 'escape']);
  await runCommand('/config', ctx);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].mask, true);
  assert.match(asked[0].cue, /Groq/);
  assert.deepEqual(loadConfig().providers.groq, { model: 'kept', apiKey: KEY });
  assert.equal(apiKey(PROVIDERS.find((p) => p.id === 'groq'), ctx.config), KEY, 'in force without a restart');
  assert.ok(said.some((row) => /apiKeys\s+none set/.test(row)));
  assert.ok(said.some((row) => /apiKeys\s+1 set/.test(row)), 'the menu comes back with the new count');
  assert.ok(!said.join('\n').includes(KEY));
});

test('/config apiKeys <provider> asks for that key; "none" removes it and keeps the rest', async () => {
  saveConfig({ providers: { groq: { model: 'kept', apiKey: KEY } } });
  const { asked, ctx } = session(['none']);
  await runCommand('/config apiKeys groq', ctx);
  assert.equal(asked[0].mask, true);
  assert.deepEqual(loadConfig().providers.groq, { model: 'kept' });
});

test('a key typed on the command line is neither saved nor repeated', async () => {
  saveConfig({ providers: {} });
  const { said, asked, ctx } = session([]);
  for (const line of [`/config apiKeys ${KEY}`, `/config apiKeys groq ${KEY}`]) await runCommand(line, ctx);
  assert.equal(asked.length, 0);
  assert.ok(!said.join('\n').includes(KEY));
  assert.deepEqual(loadConfig().providers, {});
});

test('the phone is not offered apiKeys in /config', async () => {
  const { ctx } = session();
  let items;
  await runPhoneCommand('/config', { ...ctx, term: null, configure() {}, settings: (list) => (items = list) });
  assert.ok(items.length && !items.some((i) => i.key === 'apiKeys'));
});
