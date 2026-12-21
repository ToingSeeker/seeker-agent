// The Telegram bot's token and allow list, set through /config.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { runCommand, runPhoneCommand } from '../src/commands.mjs';
import { DEFAULTS, SETTINGS, configPath, loadConfig, saveConfig } from '../src/config.mjs';
import { configuredPlatforms } from '../src/gateway.mjs';
import { configMenu } from '../src/menu.mjs';

const TOKEN = `123456789:${'Ab-_'.repeat(9)}`;
const plain = new Proxy({}, { get: () => (text) => text });

function session(answers = [], keys = []) {
  const said = [];
  const asked = [];
  const screen = { width: 200, footer: {}, setFooter() {}, setLive: (rows) => said.push(...rows) };
  const ui = { c: plain, screen, notice: (t) => said.push(t), warn: (t) => said.push(t), line: (t) => said.push(t) };
  const term = {
    ask: async (cue, opts) => (asked.push({ cue, ...opts }), answers.shift() ?? null),
    captureKeys: async (onKey) => { while (keys.length) if (await onKey({ name: keys.shift() })) return; },
  };
  const config = loadConfig();
  const agent = { provider: { id: 'ollama', kind: 'ollama' }, caps: {}, cwd: '/tmp' };
  return { said, asked, ctx: { agent, ui, term, config, permissions: {}, session: {}, hub: null } };
}

test('the token and the ids are checked before they are saved', () => {
  assert.equal(SETTINGS.telegramToken.parse(` ${TOKEN} `), TOKEN);
  assert.equal(SETTINGS.telegramToken.parse('hello'), undefined);
  assert.equal(SETTINGS.telegramToken.parse('none'), '');
  assert.deepEqual(SETTINGS.telegramAllow.parse('42, 43 42'), ['42', '43']);
  assert.equal(SETTINGS.telegramAllow.parse('@someone'), undefined);
  assert.deepEqual(SETTINGS.telegramAllow.parse('none'), []);
});

test('/config saves them where the gateway reads them, never shows the token, and keeps the other platforms', async () => {
  saveConfig({ gateway: { discord: { token: 'd', allow: ['1'] } } });
  const { said, asked, ctx } = session([TOKEN]);
  await runCommand('/config telegramToken', ctx);
  await runCommand('/config telegramAllow 42', ctx);
  assert.equal(asked[0].mask, true);
  assert.ok(!said.join('\n').includes(TOKEN));
  const saved = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  assert.deepEqual(saved.gateway, { discord: { token: 'd', allow: ['1'] }, telegram: { token: TOKEN, allow: ['42'] } });
  const telegram = configuredPlatforms(loadConfig(), {}).find((p) => p.name === 'telegram');
  assert.equal(telegram.settings.token, TOKEN);
  assert.deepEqual([...telegram.allow], ['42']);
});

test('a token written on the command line is not used; it is asked for hidden', async () => {
  saveConfig({ gateway: {} });
  const { said, asked, ctx } = session([]);
  await runCommand(`/config telegramToken ${TOKEN}`, ctx);
  assert.equal(asked.length, 1);
  assert.ok(!said.join('\n').includes(TOKEN));
  assert.equal(loadConfig().gateway.telegram, undefined);
});

test('in the menu the token is typed hidden and shown only as set', async () => {
  saveConfig({ gateway: {} });
  const down = Object.keys(SETTINGS).indexOf('telegramToken');
  const { said, asked, ctx } = session([TOKEN], [...Array(down).fill('down'), 'return', 'escape']);
  const { applySetting } = await import('../src/commands.mjs');
  await configMenu({ ...ctx, modelNames: [], apply: (key, value) => applySetting(key, value, ctx) });
  assert.equal(asked[0].mask, true);
  assert.equal(loadConfig().gateway.telegram.token, TOKEN);
  assert.ok(said.some((row) => row.includes('telegramToken = set')));
  assert.ok(!said.join('\n').includes(TOKEN));
});

test('the phone is not offered these settings', async () => {
  const { ctx } = session();
  let items;
  await runPhoneCommand('/config', { ...ctx, term: null, configure() {}, settings: (list) => (items = list) });
  assert.ok(items.some((i) => i.key === 'maxSteps'));
  assert.ok(!items.some((i) => i.key.startsWith('telegram')));
  assert.equal(DEFAULTS.gateway, undefined);
});
