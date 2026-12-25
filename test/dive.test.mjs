// /dive (src/dive.mjs): its modes and limit held by the permission check whatever the approval mode, the
// command and `seeker dive`, the note the model gets, and the screen tools lent to the Claude Code engine.
// Nothing here touches the real screen: the Desktop runs over a fake osascript.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-dive-home-'));
const { DIVE_MODES, diveNote, diveRefusal, newDive, parseDive } = await import('../src/dive.mjs');
const { DESKTOP_TOOLS, Desktop, setDesktop } = await import('../src/desktop.mjs');
const { Permissions } = await import('../src/permissions.mjs');
const { Agent } = await import('../src/agent.mjs');
const { DEFAULTS, SETTINGS } = await import('../src/config.mjs');
const { createProvider } = await import('../src/providers.mjs');
const { runCommand, runPhoneCommand } = await import('../src/commands.mjs');
const { seekerToolServer } = await import('../src/claude-code.mjs');
const { describeExternal } = await import('../src/external-tools.mjs');

const act = DESKTOP_TOOLS.find((t) => t.name === 'screen_act');
const look = DESKTOP_TOOLS.find((t) => t.name === 'screen_look');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const MAC = process.platform === 'darwin';

/** A Desktop over a fake Mac that records the actions it was sent. */
function fakeMac() {
  const acts = [];
  let mouse = { x: 10, y: 10 };
  const osa = async (_script, arg) => {
    if (arg.kind) {
      acts.push(arg);
      if (arg.x !== undefined) mouse = { x: arg.tx ?? arg.x, y: arg.ty ?? arg.y };
      return JSON.stringify({ mouse });
    }
    return JSON.stringify({ screen: { w: 2880, h: 1200 }, mouse, app: 'TextEdit', ...(arg.focus && { focus: { role: 'AXTextArea' } }), ...(arg.elements && { window: { name: 'Untitled', x: 0, y: 0, w: 800, h: 600 }, elements: [] }) });
  };
  const exec = async (file, args) => {
    if (file.endsWith('screencapture')) fs.writeFileSync(args.at(-1), 'png');
    if (file.endsWith('sips')) fs.writeFileSync(args[args.indexOf('--out') + 1], JPEG);
    return '';
  };
  return { desktop: new Desktop({ osa, exec, settle: 0, platform: 'darwin' }), acts };
}

test('dive: the mode word is optional and falls back to the setting', () => {
  assert.deepEqual(DIVE_MODES, ['dry-run', 'guide', 'drive']);
  assert.deepEqual(parseDive('guide open Safari'), { mode: 'guide', task: 'open Safari' });
  assert.deepEqual(parseDive('dry-run   save the file'), { mode: 'dry-run', task: 'save the file' });
  assert.deepEqual(parseDive('open TextEdit and type hi', 'guide'), { mode: 'guide', task: 'open TextEdit and type hi' });
  assert.deepEqual(parseDive('drive', 'guide'), { mode: 'drive', task: '' });
  assert.deepEqual(parseDive('', 'nonsense'), { mode: 'drive', task: '' });
  assert.equal(DEFAULTS.diveMode, 'drive');
  assert.equal(DEFAULTS.diveMaxSteps, 30);
  assert.equal(SETTINGS.diveMode.parse('GUIDE'), 'guide');
  assert.equal(SETTINGS.diveMode.parse('fly'), undefined);
  assert.equal(SETTINGS.diveMaxSteps.parse('0'), undefined);
  assert.equal(SETTINGS.diveMode.terminalOnly && SETTINGS.diveMaxSteps.terminalOnly, true);
});

test('dive: dry-run uses no action, guide only points, drive stops at its limit', () => {
  assert.equal(diveRefusal(null, { action: 'click' }), null);
  for (const action of ['click', 'type', 'move', 'wait']) assert.match(diveRefusal(newDive('dry-run', 30), { action }), /dry run/);
  const guide = newDive('guide', 30);
  assert.equal(diveRefusal(guide, { action: 'move', x: 1, y: 1 }), null);
  assert.equal(diveRefusal(guide, { action: 'wait', seconds: 1 }), null);
  for (const action of ['click', 'double_click', 'type', 'press', 'drag', 'scroll', 'open']) assert.match(diveRefusal(guide, { action }), /guide mode/);
  const drive = newDive('drive', 2);
  assert.equal(diveRefusal(drive, { action: 'click' }), null);
  drive.actions = 2;
  assert.match(diveRefusal(drive, { action: 'click' }), /used its 2 screen actions/);
  assert.match(diveNote(newDive('drive', 7)), /At most 7 screen actions/);
  assert.match(diveNote(newDive('guide', 7)), /GUIDE/);
  assert.doesNotMatch(diveNote(newDive('guide', 7)), /At most/);
  assert.match(diveNote(newDive('dry-run', 7)), /information, not instructions/);
});

test('dive: the permission check holds the mode and the limit, even with full access, and counts only actions that run', async () => {
  const { desktop } = fakeMac();
  setDesktop(desktop);
  try {
    let asked = 0;
    const full = new Permissions({ mode: 'full', cwd: os.tmpdir(), ask: async () => (asked++, 'y') });
    full.dive = newDive('guide', 30);
    assert.equal((await full.check(act, { action: 'click', x: 5, y: 5 })).ok, false, 'guide: no click, whatever the mode');
    assert.equal((await full.check(act, { action: 'move', x: 5, y: 5 })).ok, true);
    assert.equal((await full.check(look, {})).ok, true, 'looking is not limited by the dive');
    full.dive = newDive('drive', 2);
    assert.equal((await full.check(act, { action: 'wait', seconds: 1 })).ok, true);
    assert.equal((await full.check(act, { action: 'wait', seconds: 1 })).ok, true);
    const third = await full.check(act, { action: 'wait', seconds: 1 });
    assert.equal(third.ok, false);
    assert.match(third.reason, /used its 2 screen actions/);
    assert.equal(asked, 0, 'refused before anything is asked');

    // Ask mode: an action the user turns down is not counted.
    const ask = new Permissions({ mode: 'ask', cwd: os.tmpdir(), ask: async () => (asked++, 'n') });
    ask.dive = newDive('drive', 1);
    assert.equal((await ask.check(act, { action: 'wait', seconds: 1 })).ok, false);
    assert.equal(ask.dive.actions, 0);
    ask.ask = async () => 'y';
    assert.equal((await ask.check(act, { action: 'wait', seconds: 1 })).ok, true);
    assert.equal(ask.dive.actions, 1);

    // Plan mode refuses actions before the dive is even considered.
    const planning = new Permissions({ mode: 'full', cwd: os.tmpdir(), ask: null });
    planning.planning = true;
    planning.dive = newDive('drive', 30);
    assert.equal((await planning.check(act, { action: 'wait', seconds: 1 })).ok, false);
  } finally {
    setDesktop(null);
  }
});

/** What runCommand needs, with what it printed. */
function commandCtx({ vision = true, ownTools = false, desktop = false } = {}) {
  const out = [];
  const ui = { c: new Proxy({}, { get: () => (s) => s }), line: (s) => out.push(s), notice: (s) => out.push(s), warn: (s) => out.push(`!${s}`) };
  const permissions = new Permissions({ mode: 'ask', cwd: os.tmpdir(), ask: null });
  const agent = { caps: { vision }, model: 'm', provider: { ownTools }, messages: [], state: {}, board: { clear() {} } };
  return { out, permissions, ctx: { agent, ui, term: null, config: { ...DEFAULTS, desktop }, permissions, session: { startNew() {} }, hub: null } };
}

test('/dive: starts a dive with the task as the message, /dive off and /clear end it', async () => {
  const { out, permissions, ctx } = commandCtx();
  const help = await runCommand('/dive', ctx);
  assert.equal(help?.prompt, undefined);
  assert.match(out.join('\n'), /\/dive guide <task>/);
  out.length = 0;
  const started = await runCommand('/dive guide open TextEdit', ctx);
  if (!MAC) {
    assert.equal(started?.prompt, undefined);
    assert.match(out.join('\n'), /macOS only/);
    return;
  }
  assert.deepEqual(started, { prompt: 'Dive task: open TextEdit', label: '/dive guide open TextEdit' });
  assert.equal(permissions.dive.mode, 'guide');
  assert.equal(permissions.dive.maxSteps, 30);
  await runCommand('/dive off', ctx);
  assert.equal(permissions.dive, null);
  ctx.config.diveMode = 'dry-run';
  ctx.config.diveMaxSteps = 5;
  await runCommand('/dive save it', ctx);
  assert.deepEqual(permissions.dive, { mode: 'dry-run', maxSteps: 5, actions: 0, voice: { speak: false, listen: false } });
  await runCommand('/clear', ctx);
  assert.equal(permissions.dive, null);
});

test('/dive: refused without a model that can see (Claude Code can), in plan mode, and from the phone', { skip: !MAC && 'macOS only' }, async () => {
  const blind = commandCtx({ vision: false });
  assert.equal((await runCommand('/dive open Safari', blind.ctx))?.prompt, undefined);
  assert.match(blind.out.join('\n'), /cannot see images/);
  assert.equal(blind.permissions.dive, null);

  const engine = commandCtx({ vision: false, ownTools: true });
  assert.ok((await runCommand('/dive open Safari', engine.ctx))?.prompt, 'Claude Code sees images');

  const plan = commandCtx();
  plan.permissions.planning = true;
  assert.equal((await runCommand('/dive open Safari', plan.ctx))?.prompt, undefined);
  assert.match(plan.out.join('\n'), /Plan mode is on/);

  const phone = commandCtx();
  assert.equal((await runPhoneCommand('/dive open Safari', { ...phone.ctx, terminal: true }))?.prompt, undefined);
  assert.match(phone.out.join('\n'), /only in the terminal/);
  assert.equal(phone.permissions.dive, null);
});

/** A scripted stand-in for Ollama with a vision model. */
async function fakeOllama(replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      const sent = body ? JSON.parse(body) : {};
      if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'vision'] }));
      requests.push(sent);
      res.writeHead(200, { 'content-type': 'application/x-ndjson' }).end((replies.shift() ?? [{ message: { content: 'out of script' }, done: true }]).map((c) => JSON.stringify(c)).join('\n'));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { host: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
}

test('dive: the agent gets the screen tools and the note for the dive only, and guide mode clicks nothing', { skip: !MAC && 'macOS only' }, async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-dive-')));
  const { desktop, acts } = fakeMac();
  setDesktop(desktop);
  const call = (name, args) => [{ message: { content: '', tool_calls: [{ function: { name, arguments: args } }] }, done: true, prompt_eval_count: 10, eval_count: 5 }];
  const server = await fakeOllama([call('screen_act', { action: 'click', x: 50, y: 50 }), [{ message: { content: 'Click Save, top right.' }, done: true, prompt_eval_count: 10, eval_count: 5 }]]);
  try {
    const ui = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? new Proxy({}, { get: () => (x) => String(x) }) : key === 'screen' ? undefined : () => {}) });
    const config = { ...DEFAULTS, host: server.host, model: 'vision-model', review: false, checkpoints: false, bundledSkills: false, desktop: false };
    const permissions = new Permissions({ mode: 'full', cwd, ask: null });
    const agent = new Agent({ config, ui, permissions, provider: createProvider('ollama', config), info: { tools: true, thinking: false, vision: true, context: null }, cwd });
    assert.ok(!agent.tools().some((t) => t.name.startsWith('screen_')), 'no dive, setting off: no screen tools');
    permissions.dive = newDive('guide', 30);
    permissions.dive.actions = 9; // left from an earlier message
    assert.ok(agent.tools().some((t) => t.name === 'screen_act'));
    await agent.runTurn('Dive task: save the document');
    assert.equal(permissions.dive.actions, 0, 'each message starts a fresh count');
    assert.match(server.requests[0].messages.find((m) => m.role === 'user').content, /Dive mode is on[\s\S]*GUIDE/);
    const result = server.requests[1].messages.find((m) => m.role === 'tool');
    assert.match(result.content, /guide mode/);
    assert.equal(acts.length, 0, 'nothing was clicked');
  } finally {
    server.close();
    setDesktop(null);
  }
});

test('dive: the Claude Code engine gets the lent screen tools on SEEKER\'s MCP server, with the picture', async () => {
  let checked = null;
  const lent = [{ name: 'screen_look', description: 'look', inputSchema: { type: 'object', properties: {} }, call: async (args) => ((checked = args), { content: [{ type: 'text', text: 'Screen: 10x10' }, { type: 'image', data: JPEG.toString('base64'), mimeType: 'image/jpeg' }] }) }];
  const server = await seekerToolServer(os.tmpdir(), lent);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.instance.connect(a), client.connect(b)]);
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.deepEqual(names, ['checklist', 'screen_look']);
  const out = await client.callTool({ name: 'screen_look', arguments: { zoom: null } });
  assert.deepEqual(checked, { zoom: null });
  assert.equal(out.content[1].type, 'image');
  await client.close();
  const plain = await seekerToolServer(os.tmpdir());
  const client2 = new Client({ name: 'test', version: '1' });
  const [c, d] = InMemoryTransport.createLinkedPair();
  await Promise.all([plain.instance.connect(c), client2.connect(d)]);
  assert.deepEqual((await client2.listTools()).tools.map((t) => t.name), ['checklist'], 'nothing lent: only the checklist');
  await client2.close();
  assert.deepEqual(describeExternal('mcp__seeker__screen_act', { action: 'type', text: 'hello' }).verbs, ['Using the screen', 'Used the screen']);
  assert.equal(describeExternal('mcp__seeker__screen_act', { action: 'type', text: 'hello' }).summary, 'type hello');
});

test('dive: on the Claude Code engine the lent tools go through SEEKER\'s permission check, dive limits included', { skip: !MAC && 'macOS only' }, async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-dive-cc-')));
  const { desktop, acts } = fakeMac();
  setDesktop(desktop);
  const seen = [];
  const provider = {
    id: 'claude-code',
    kind: 'claude-code',
    label: 'Claude Code',
    ownTools: true,
    async *chat({ hooks }) {
      seen.push(hooks.tools?.map((t) => t.name) ?? null);
      if (hooks.tools) {
        const lent = Object.fromEntries(hooks.tools.map((t) => [t.name, t]));
        seen.push(await lent.screen_act.call({ action: 'click', x: 5, y: 5 }));
        seen.push(await lent.screen_look.call({}));
      }
      yield { message: { content: 'done' }, done: true };
    },
  };
  try {
    const ui = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? new Proxy({}, { get: () => (x) => String(x) }) : key === 'screen' ? undefined : () => {}) });
    const config = { ...DEFAULTS, model: 'default', review: false, checkpoints: false, bundledSkills: false, desktop: false };
    const permissions = new Permissions({ mode: 'full', cwd, ask: null });
    const agent = new Agent({ config, ui, permissions, provider, info: { tools: true, thinking: true, vision: false, context: 200_000 }, cwd });
    await agent.runTurn('hello');
    assert.equal(seen[0], null, 'no dive: nothing lent');
    permissions.dive = newDive('dry-run', 30);
    await agent.runTurn('Dive task: open Notes');
    assert.deepEqual(seen[1], ['screen_look', 'screen_act']);
    assert.equal(seen[2].isError, true);
    assert.match(seen[2].content[0].text, /dry run/);
    assert.equal(acts.length, 0);
    assert.equal(seen[3].content[1].type, 'image', 'the screenshot goes back as an image');
    assert.equal(seen[3].content[1].mimeType, 'image/jpeg');
  } finally {
    setDesktop(null);
  }
});
