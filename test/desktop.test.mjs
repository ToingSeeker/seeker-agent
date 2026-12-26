// The screen tools (src/desktop.mjs): what they send to osascript, how pixels become points, and
// which actions are asked about. Nothing here touches the real screen: osascript and the programs
// that take and shrink the picture are faked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-desktop-home-'));
const { DESKTOP_TOOLS, Desktop, MAX_BATCH, PASSWORD_FIELD, PAUSED, UNTRUSTED_NOTE, desktopEnabled, elementAt, parseKeys, sensitiveAction, setDesktop } = await import('../src/desktop.mjs');
const { Permissions } = await import('../src/permissions.mjs');
const { Agent } = await import('../src/agent.mjs');
const { DEFAULTS, SETTINGS } = await import('../src/config.mjs');
const { createProvider } = await import('../src/providers.mjs');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const look = DESKTOP_TOOLS.find((t) => t.name === 'screen_look');
const act = DESKTOP_TOOLS.find((t) => t.name === 'screen_act');

/**
 * A Desktop over a fake Mac: a 2880x1200-point main display, a front app with the given controls,
 * and a mouse that stays where the last action put it unless `moveMouse` is called.
 */
function fakeMac({ app = 'TextEdit', elements = [], focus = { role: 'AXTextArea', subrole: null }, window = { name: 'Untitled', x: 100, y: 100, w: 800, h: 600 } } = {}) {
  const state = { mouse: { x: 10, y: 10 }, acts: [], execs: [], infos: [], app };
  const osa = async (script, arg) => {
    if (arg.kind) {
      if (arg.expect && (Math.abs(arg.expect.x - state.mouse.x) > 4 || Math.abs(arg.expect.y - state.mouse.y) > 4)) return JSON.stringify({ moved: true, mouse: state.mouse });
      state.acts.push(arg);
      if (arg.x !== undefined) state.mouse = { x: arg.tx ?? arg.x, y: arg.ty ?? arg.y };
      return JSON.stringify({ mouse: state.mouse });
    }
    state.infos.push(arg);
    return JSON.stringify({ screen: { w: 2880, h: 1200 }, mouse: state.mouse, app: state.app, ...(arg.focus && { focus }), ...(arg.elements && { window, elements }) });
  };
  const exec = async (file, args) => {
    state.execs.push([file, ...args]);
    if (file.endsWith('screencapture')) fs.writeFileSync(args.at(-1), 'png');
    if (file.endsWith('sips')) fs.writeFileSync(args[args.indexOf('--out') + 1], JPEG);
    if (file === '/usr/bin/open' && args[0] === '-a') state.app = args[1]; // the app opened comes to the front
    return '';
  };
  const desktop = new Desktop({ osa, exec, settle: 0, platform: 'darwin' });
  return { desktop, state, moveMouse: (x, y) => (state.mouse = { x, y }) };
}

const SEND = { role: 'AXButton', name: 'Send', x: 1440, y: 600, w: 120, h: 48 };
const FIELD = { role: 'AXTextField', name: 'To', value: 'ana@example.com', x: 200, y: 200, w: 600, h: 40 };
const SECRET = { role: 'AXTextField', secure: true, name: '', value: null, x: 200, y: 300, w: 600, h: 40 };

test('desktop: off unless the setting is on, on a Mac, and never from the phone', () => {
  assert.equal(DEFAULTS.desktop, false);
  assert.equal(desktopEnabled({ desktop: true }, 'darwin'), true);
  assert.equal(desktopEnabled({ desktop: true }, 'linux'), false);
  assert.equal(desktopEnabled({ desktop: 'true' }, 'darwin'), false);
  assert.equal(desktopEnabled({}, 'darwin'), false);
  assert.equal(SETTINGS.desktop.terminalOnly, true, 'control of the mouse is switched on at the Mac');
  assert.equal(SETTINGS.desktop.parse('on'), true);
});

test('desktop: a look fits the display into the picture, lists the controls in its pixels and marks the screen as untrusted', async () => {
  const { desktop, state } = fakeMac({ elements: [SEND, FIELD, SECRET, { ...SEND, name: 'Elsewhere', x: -900 }] });
  const result = await desktop.look();
  // 2880 points wide into 1440 pixels: half size.
  assert.equal(desktop.last.scale, 0.5);
  const sips = state.execs.find(([file]) => file.endsWith('sips'));
  assert.deepEqual(sips.slice(sips.indexOf('-z'), sips.indexOf('-z') + 3), ['-z', '600', '1440']);
  assert.ok(state.execs.find(([file]) => file.endsWith('screencapture')).includes('-x'), 'no shutter sound');
  assert.equal(result.images[0].mime, 'image/jpeg');
  assert.equal(Buffer.from(result.images[0].data, 'base64').length, JPEG.length);
  assert.match(result.output, /Screen: 1440x600 pixels/);
  assert.match(result.output, /\[1\] button "Send" at 750,312 \(60x24\)/, 'the middle of the button, in pixels');
  assert.match(result.output, /\[2\] text field "To" value "ana@example.com" at 250,110/);
  assert.match(result.output, /\[3\] text field \(password field\)/);
  assert.doesNotMatch(result.output, /Elsewhere/, 'a control on another display cannot be aimed at');
  assert.ok(result.output.includes(UNTRUSTED_NOTE));
  // The temporary pictures are gone.
  assert.ok(!fs.existsSync(path.dirname(state.execs[0].at(-1))));
});

test('desktop: actions are aimed in picture pixels and done in screen points, by position or by control', async () => {
  const { desktop, state } = fakeMac({ elements: [SEND] });
  await assert.rejects(desktop.act({ action: 'click', x: 1, y: 1 }), /Look at the screen first/);
  await desktop.look();
  const done = await desktop.act({ action: 'click', x: 100, y: 50 });
  // The first action has no earlier one to compare the mouse with; the next ones do.
  assert.deepEqual(state.acts.at(-1), { kind: 'click', x: 200, y: 100, clicks: 1, button: 'left', expect: null });
  assert.match(done.output, /^Done: click at 100,50\. The screen now:\nScreen:/, 'each action ends with a fresh look');
  assert.equal(done.images.length, 1);
  await desktop.act({ action: 'double_click', element: 1 });
  assert.deepEqual([state.acts.at(-1).x, state.acts.at(-1).y, state.acts.at(-1).clicks], [1500, 624, 2]);
  await desktop.act({ action: 'right_click', element: 1 });
  assert.equal(state.acts.at(-1).button, 'right');
  await assert.rejects(desktop.act({ action: 'click', element: 9 }), /no control 9/);
  await desktop.act({ action: 'drag', x: 10, y: 10, to_x: 20, to_y: 30 });
  assert.deepEqual(state.acts.at(-1), { kind: 'drag', x: 20, y: 20, tx: 40, ty: 60, expect: state.acts.at(-1).expect });
  await desktop.act({ action: 'scroll', dy: 3 });
  assert.deepEqual([state.acts.at(-1).x, state.acts.at(-1).y, state.acts.at(-1).dy], [1440, 600, 3], 'without a place, the middle of the screen');
  await assert.rejects(desktop.act({ action: 'scroll' }), /"dy"/);
  await desktop.act({ action: 'press', keys: 'cmd+shift+s' });
  assert.deepEqual(state.acts.at(-1), { kind: 'press', key: 's', modifiers: ['command down', 'shift down'], expect: state.mouse });
  await desktop.act({ action: 'type', text: 'halo\ndunia' });
  assert.equal(state.acts.at(-1).text, 'halo\ndunia');
  await assert.rejects(desktop.act({ action: 'jump' }), /Unknown action "jump"/);
});

test('desktop: open takes an app name or a web address, nothing that could be a command', async () => {
  const { desktop, state } = fakeMac();
  await desktop.look();
  await desktop.act({ action: 'open', app: 'TextEdit' });
  assert.deepEqual(state.execs.find(([file]) => file === '/usr/bin/open'), ['/usr/bin/open', '-a', 'TextEdit']);
  await desktop.act({ action: 'open', url: 'https://example.com/a?b=c' });
  assert.ok(state.execs.some((e) => e[0] === '/usr/bin/open' && e[1] === 'https://example.com/a?b=c'));
  for (const bad of [{ url: 'file:///etc/passwd' }, { url: 'javascript:alert(1)' }, { app: 'TextEdit; rm -rf ~' }, { app: '/Applications/X.app/../../bin/sh' }, {}]) {
    await assert.rejects(desktop.act({ action: 'open', ...bad }), /"(url|app)"/, JSON.stringify(bad));
  }
});

test('desktop: when the user moves the mouse the action is not done, and the model is told to stop', async () => {
  const { desktop, state, moveMouse } = fakeMac();
  await desktop.look();
  await desktop.act({ action: 'click', x: 100, y: 100 });
  const count = state.acts.length;
  moveMouse(900, 700);
  await assert.rejects(desktop.act({ action: 'click', x: 120, y: 100 }), (err) => err.message === PAUSED);
  assert.equal(state.acts.length, count, 'the click did not happen');
  // Once the model has been told, the user may say go on: the next action goes ahead from where the mouse is.
  await desktop.act({ action: 'click', x: 120, y: 100 });
  assert.equal(state.acts.length, count + 1);
});

test('desktop: nothing is typed into a password field', async () => {
  const { desktop, state } = fakeMac({ focus: { role: 'AXTextField', subrole: 'AXSecureTextField' } });
  await desktop.look();
  await assert.rejects(desktop.act({ action: 'type', text: 'hunter2' }), (err) => err.message === PASSWORD_FIELD);
  await assert.rejects(desktop.act({ action: 'press', keys: 'a' }), (err) => err.message === PASSWORD_FIELD);
  assert.equal(state.acts.length, 0);
  await desktop.act({ action: 'press', keys: 'tab' });
  assert.equal(state.acts.at(-1).kind, 'press', 'named keys still move on from the field');
});

test('desktop: keys are read as a combination, and a mistake is explained', () => {
  assert.deepEqual(parseKeys('Cmd + S'), { key: 's', modifiers: ['command down'] });
  assert.deepEqual(parseKeys('return'), { key: 'return', code: 36, modifiers: [] });
  assert.deepEqual(parseKeys('ctrl+opt+delete'), { key: 'delete', code: 51, modifiers: ['control down', 'option down'] });
  assert.deepEqual(parseKeys('cmd++'), { key: '+', modifiers: ['command down'] });
  assert.deepEqual(parseKeys('+'), { key: '+', modifiers: [] });
  assert.throws(() => parseKeys('hyper+s'), /"hyper" is not a modifier/);
  assert.throws(() => parseKeys('cmd+banana'), /"banana" is not a key/);
  assert.throws(() => parseKeys(''), /required/);
});

test('desktop: actions that send, delete, pay or publish are named', () => {
  const send = { ...SEND, id: 1 };
  assert.match(sensitiveAction({ action: 'click', element: 1 }, { app: 'Mail', element: send }), /clicks "Send" in Mail/);
  assert.match(sensitiveAction({ action: 'click' }, { app: 'Safari', element: { name: 'Bayar sekarang' } }), /pay/);
  assert.match(sensitiveAction({ action: 'press', keys: 'cmd+delete' }, { app: 'Finder' }), /Bin/);
  assert.match(sensitiveAction({ action: 'press', keys: 'return' }, { app: 'WhatsApp' }), /send a message/);
  assert.match(sensitiveAction({ action: 'type', text: 'see you\n' }, { app: 'Messages' }), /send a message/);
  assert.match(sensitiveAction({ action: 'type', text: '4111 1111 1111 1111' }, { app: 'Safari' }), /card/);
  assert.equal(sensitiveAction({ action: 'press', keys: 'return' }, { app: 'TextEdit' }), null);
  assert.equal(sensitiveAction({ action: 'click' }, { app: 'Mail', element: { name: 'Inbox' } }), null);
  assert.equal(sensitiveAction({ action: 'type', text: 'line one\nline two' }, { app: 'TextEdit' }), null);
  assert.equal(elementAt([{ x: 0, y: 0, w: 100, h: 100, name: 'big' }, { x: 10, y: 10, w: 20, h: 20, name: 'small' }], { x: 15, y: 15 }).name, 'small');
});

test('desktop: looking is asked once a session, acting is asked, and sensitive actions are asked even in auto mode', async () => {
  const { desktop } = fakeMac({ app: 'Mail', elements: [SEND] });
  setDesktop(desktop);
  await desktop.look();
  const asked = [];
  const ask = async (q) => (asked.push(q), q.always ? 'a' : 'y');
  const p = new Permissions({ mode: 'ask', cwd: os.tmpdir(), ask });
  assert.equal((await p.check(look, {})).ok, true);
  assert.match(asked[0].always, /looking at the screen/);
  assert.equal((await p.check(look, {})).ok, true);
  assert.equal(asked.length, 1, 'answered "always" for the session');
  assert.equal((await p.check(act, { action: 'click', x: 10, y: 10 })).ok, true);
  assert.match(asked[1].always, /mouse and keyboard/);
  assert.equal((await p.check(act, { action: 'press', keys: 'cmd+s' })).ok, true);
  assert.equal(asked.length, 2);
  // Clicking Send is asked about again, with the reason and no "always".
  assert.equal((await p.check(act, { action: 'click', element: 1 })).ok, true);
  assert.equal(asked.length, 3);
  assert.match(asked[2].warning, /clicks "Send" in Mail/);
  assert.equal(asked[2].always, null);

  const auto = [];
  const yolo = new Permissions({ mode: 'auto', cwd: os.tmpdir(), ask: async (q) => (auto.push(q), 'n') });
  assert.equal((await yolo.check(look, {})).ok, true);
  assert.equal((await yolo.check(act, { action: 'click', x: 10, y: 10 })).ok, true);
  const declined = await yolo.check(act, { action: 'click', element: 1 });
  assert.equal(declined.ok, false);
  assert.equal(auto.length, 1, 'only the sensitive one was asked');

  // Nobody to ask: refused. Plan mode: looking is asked, acting waits for the plan.
  assert.equal((await new Permissions({ mode: 'ask', cwd: os.tmpdir(), ask: null }).check(act, { action: 'click', x: 1, y: 1 })).ok, false);
  const plan = new Permissions({ mode: 'ask', cwd: os.tmpdir(), ask: async () => 'y' });
  plan.planning = true;
  assert.equal((await plan.check(look, {})).ok, true);
  const refused = await plan.check(act, { action: 'click', x: 1, y: 1 });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /plan mode/);
  assert.equal((await new Permissions({ mode: 'full', cwd: os.tmpdir(), ask: null }).check(act, { action: 'click', element: 1 })).ok, true, 'full access asks about nothing');
  setDesktop(null);
});

test('desktop: a batch does its steps one after another and looks once, at the end', async () => {
  const { desktop, state } = fakeMac({ elements: [FIELD] });
  await desktop.look();
  const shots = () => state.execs.filter(([file]) => file.endsWith('screencapture')).length;
  const before = shots();
  const done = await desktop.act({ steps: [{ action: 'click', element: 1 }, { action: 'press', keys: 'cmd+a' }, { action: 'type', text: 'halo' }, { action: 'press', keys: 'return' }] });
  assert.deepEqual(state.acts.map((a) => a.kind), ['click', 'press', 'type', 'press']);
  assert.equal(shots() - before, 1, 'one picture for the whole batch');
  assert.match(done.output, /^Done: click at .*, pressed cmd\+a, typed 4 characters, pressed return\. The screen now:\nScreen:/);
  assert.equal(done.note, '4/4 steps');
  assert.match(act.summary({ steps: [{ action: 'press', keys: 'cmd+t' }, { action: 'type', text: 'x.com' }] }), /^2 steps: press cmd\+t → type "x\.com"$/);
});

test('desktop: a batch clicks only first, holds at most MAX_BATCH steps, and stops at a step that fails', async () => {
  const { desktop, state } = fakeMac({ elements: [FIELD] });
  await desktop.look();
  await assert.rejects(desktop.act({ steps: [{ action: 'press', keys: 'tab' }, { action: 'click', x: 5, y: 5 }] }), /Step 2: click can only be the first step/);
  await assert.rejects(desktop.act({ steps: [{ action: 'press', keys: 'tab' }, { action: 'drag', x: 1, y: 1, to_x: 2, to_y: 2 }] }), /Step 2: drag can only be the first/);
  await assert.rejects(desktop.act({ steps: Array.from({ length: MAX_BATCH + 1 }, () => ({ action: 'wait', seconds: 0.1 })) }), /At most 10 steps/);
  await assert.rejects(desktop.act({ steps: [{ action: 'wait', steps: [] }] }), /cannot hold steps/);
  await assert.rejects(desktop.act({ steps: [{ action: 'jump' }] }), /Step 1: unknown action "jump"/);
  assert.equal(state.acts.length, 0, 'a batch with a bad step does nothing at all');

  // The field turns out to be a password field after the first step: the steps before stay done, the rest is not.
  const pw = fakeMac({ focus: { role: 'AXTextField', subrole: 'AXSecureTextField' } });
  await pw.desktop.look();
  const done = await pw.desktop.act({ steps: [{ action: 'press', keys: 'tab' }, { action: 'type', text: 'hunter2' }, { action: 'press', keys: 'return' }] });
  assert.deepEqual(pw.state.acts.map((a) => a.kind), ['press']);
  assert.ok(done.output.includes(`Step 2 not done: ${PASSWORD_FIELD}`));
  assert.equal(done.note, '1/3 steps (stopped)');
  // A first step that fails fails the call, as a single action does.
  await assert.rejects(pw.desktop.act({ steps: [{ action: 'type', text: 'x' }] }), (err) => err.message === PASSWORD_FIELD);
});

test('desktop: a key that sends in an app a batch brought forward is not pressed unless it was asked about', async () => {
  // Judged with Terminal in front, a typed line ending in Return looks harmless; Messages is opened by step 1.
  const { desktop, state } = fakeMac({ app: 'Terminal' });
  await desktop.look();
  const batch = { steps: [{ action: 'open', app: 'Messages' }, { action: 'type', text: 'see you\n' }] };
  assert.equal(await desktop.warning(batch), null);
  const done = await desktop.act(batch);
  assert.deepEqual(state.acts.map((a) => a.kind), [], 'nothing was typed into Messages');
  assert.match(done.output, /Step 2 not done: This types text ending a line in Messages, which may send a message\. It was not asked about/);

  // Judged with Messages already in front, the same step is named before the batch, so asked about, and then done.
  const asked = fakeMac({ app: 'Messages' });
  await asked.desktop.look();
  const steps = { steps: [{ action: 'press', keys: 'cmd+n' }, { action: 'type', text: 'see you\n' }] };
  assert.match(await asked.desktop.warning(steps), /^Step 2 of 2: This types text ending a line in Messages/);
  await asked.desktop.act(steps);
  assert.deepEqual(asked.state.acts.map((a) => a.kind), ['press', 'type']);
});

test('desktop: a batch is asked about for its sensitive steps in every mode, and counts each step toward a dive', async () => {
  const { desktop } = fakeMac({ app: 'Mail', elements: [SEND] });
  setDesktop(desktop);
  await desktop.look();
  const asked = [];
  const auto = new Permissions({ mode: 'auto', cwd: os.tmpdir(), ask: async (q) => (asked.push(q), 'n') });
  assert.equal((await auto.check(act, { steps: [{ action: 'press', keys: 'cmd+n' }, { action: 'type', text: 'hi' }] })).ok, true);
  assert.equal(asked.length, 0, 'nothing sensitive: not asked in auto mode');
  const declined = await auto.check(act, { steps: [{ action: 'click', element: 1 }, { action: 'wait', seconds: 1 }] });
  assert.equal(declined.ok, false);
  assert.match(asked[0].warning, /^Step 1 of 2: This clicks "Send" in Mail/);

  const { newDive } = await import('../src/dive.mjs');
  const p = new Permissions({ mode: 'auto', cwd: os.tmpdir(), ask: null });
  p.dive = newDive('drive', 5);
  const three = { steps: [{ action: 'press', keys: 'cmd+n' }, { action: 'type', text: 'a' }, { action: 'press', keys: 'tab' }] };
  assert.equal((await p.check(act, three)).ok, true);
  assert.equal(p.dive.actions, 3, 'each step counts');
  const over = await p.check(act, three);
  assert.equal(over.ok, false);
  assert.match(over.reason, /would go past this message's 5 screen actions \(diveMaxSteps\); 2 are left/);
  assert.equal(p.dive.actions, 3);
  p.dive = newDive('guide', 5);
  assert.equal((await p.check(act, { steps: [{ action: 'move', x: 1, y: 1 }, { action: 'wait', seconds: 1 }] })).ok, true);
  assert.match((await p.check(act, { steps: [{ action: 'move', x: 1, y: 1 }, { action: 'type', text: 'x' }] })).reason, /guide mode/);
  setDesktop(null);
});

test('desktop: the tools need a model that can see', async () => {
  await assert.rejects(look.run({}, { vision: false }), /cannot see images/);
  await assert.rejects(act.run({ action: 'wait' }, { vision: false }), /cannot see images/);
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

test('desktop: the agent offers the tools only when switched on, and the picture reaches the model', async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-desktop-')));
  const { desktop } = fakeMac({ elements: [SEND] });
  setDesktop(desktop);
  const call = (name, args) => [{ message: { content: '', tool_calls: [{ function: { name, arguments: args } }] }, done: true, prompt_eval_count: 10, eval_count: 5 }];
  const server = await fakeOllama([call('screen_look', {}), [{ message: { content: 'I see TextEdit.' }, done: true, prompt_eval_count: 10, eval_count: 5 }]]);
  try {
    const ui = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? new Proxy({}, { get: () => (x) => String(x) }) : key === 'screen' ? undefined : () => {}) });
    const make = (desktopOn) => {
      const config = { ...DEFAULTS, host: server.host, model: 'vision-model', review: false, checkpoints: false, bundledSkills: false, desktop: desktopOn };
      return new Agent({ config, ui, permissions: new Permissions({ mode: 'auto', cwd, ask: null }), provider: createProvider('ollama', config), info: { tools: true, thinking: false, vision: true, context: null }, cwd });
    };
    assert.ok(!make(false).tools().some((t) => t.name.startsWith('screen_')));
    const agent = make(process.platform === 'darwin');
    if (process.platform !== 'darwin') return; // the tools are macOS only
    assert.ok(agent.tools().some((t) => t.name === 'screen_act'));
    const helper = make(true);
    helper.parent = agent;
    assert.ok(!helper.tools().some((t) => t.name.startsWith('screen_')), 'helpers never get the mouse');
    await agent.runTurn('what is on my screen?');
    const second = server.requests[1];
    const toolMessage = second.messages.find((m) => m.role === 'tool');
    assert.match(toolMessage.content, /Screen: 1440x600 pixels/);
    // Ollama takes pictures only on user messages: the screenshot follows the tool result as one.
    const picture = second.messages.slice(second.messages.indexOf(toolMessage)).find((m) => m.images?.length);
    assert.deepEqual(picture?.images, [JPEG.toString('base64')], 'the screenshot is attached for the model');
  } finally {
    server.close();
    setDesktop(null);
  }
});

test('desktop: a look reads the controls while the screenshot is taken, and a failed screenshot is still reported', async () => {
  // Reading the controls holds until the screenshot has started: one after the other, this look would never end.
  let shotStarted;
  const started = new Promise((resolve) => (shotStarted = resolve));
  const { desktop, state } = fakeMac({ elements: [SEND] });
  const fakeOsa = desktop.osa;
  desktop.osa = async (script, arg) => (arg.elements ? (await started, fakeOsa(script, arg)) : fakeOsa(script, arg));
  const fakeExec = desktop.exec;
  desktop.exec = async (file, args) => (file.endsWith('screencapture') && shotStarted(), fakeExec(file, args));
  const result = await Promise.race([desktop.look(), new Promise((_, reject) => setTimeout(() => reject(new Error('the look waited for the controls before taking the screenshot')), 2000))]);
  assert.match(result.output, /\[1\] button "Send"/);
  assert.equal(desktop.last.scale, 0.5, 'the picture is still fitted to the display size the controls reading gave');
  assert.ok(state.execs.findIndex(([f]) => f.endsWith('sips')) > state.execs.findIndex(([f]) => f.endsWith('screencapture')));

  const broken = fakeMac();
  broken.desktop.exec = async (file) => {
    if (file.endsWith('screencapture')) throw new Error('not allowed');
  };
  await assert.rejects(broken.desktop.look(), /Could not take a screenshot: not allowed.*Screen Recording/);
  const blind = fakeMac();
  blind.desktop.osa = async () => {
    throw new Error('no access');
  };
  await assert.rejects(blind.desktop.look({ elements: false }), /Could not read the screen: no access.*Accessibility/);
});

test('desktop: a dive message comes with the screen already looked at, through the usual permission check', async () => {
  if (process.platform !== 'darwin') return; // the screen tools are macOS only
  const { newDive } = await import('../src/dive.mjs');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-desktop-')));
  const { desktop, state } = fakeMac({ elements: [SEND] });
  setDesktop(desktop);
  const done = (content) => [{ message: { content }, done: true, prompt_eval_count: 10, eval_count: 5 }];
  const server = await fakeOllama([done('I see TextEdit.'), done('Not looking.'), done('Plain answer.')]);
  try {
    const ui = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? new Proxy({}, { get: () => (x) => String(x) }) : key === 'screen' ? undefined : () => {}) });
    const make = (permissions, vision = true) => {
      const config = { ...DEFAULTS, host: server.host, model: 'vision-model', review: false, checkpoints: false, bundledSkills: false, desktop: false };
      return new Agent({ config, ui, permissions, provider: createProvider('ollama', config), info: { tools: true, thinking: false, vision, context: null }, cwd });
    };
    const allowed = new Permissions({ mode: 'auto', cwd, ask: null });
    allowed.dive = newDive('drive', 5);
    await make(allowed).runTurn('Dive task: write a haiku');
    // The model's very first request already holds the picture and the controls.
    const first = server.requests[0].messages.filter((m) => m.role === 'user').at(-1);
    assert.match(first.content, /Dive task: write a haiku/);
    assert.match(first.content, /The screen as this message was sent[\s\S]*Screen: 1440x600 pixels[\s\S]*\[1\] button "Send"/);
    assert.deepEqual(first.images, [JPEG.toString('base64')]);
    assert.equal(state.execs.filter(([f]) => f.endsWith('screencapture')).length, 1);
    assert.equal(allowed.dive.actions, 0, 'a look is not an action');

    // Declined: no picture leaves the Mac, and the model is told why there is none.
    const declined = new Permissions({ mode: 'ask', cwd, ask: async () => 'n' });
    declined.dive = newDive('drive', 5);
    await make(declined).runTurn('Dive task: write a haiku');
    const second = server.requests[1].messages.filter((m) => m.role === 'user').at(-1);
    assert.match(second.content, /SEEKER tried to look at the screen for you before this message: /);
    assert.ok(!second.images?.length, 'nothing is attached when the look was declined');
    assert.equal(state.execs.filter(([f]) => f.endsWith('screencapture')).length, 1, 'no screenshot was taken');

    // A model that cannot see gets no look; neither does a message outside a dive.
    const blind = new Permissions({ mode: 'auto', cwd, ask: null });
    blind.dive = newDive('drive', 5);
    await make(blind, false).runTurn('Dive task: write a haiku');
    assert.ok(!server.requests[2].messages.at(-1).content.includes('The screen as this message was sent'));
    assert.equal(state.execs.filter(([f]) => f.endsWith('screencapture')).length, 1);
  } finally {
    server.close();
    setDesktop(null);
  }
});

test('desktop: a dive request is lean (short prompt, screen tools, last 3 messages) and runs on diveModel', async () => {
  if (process.platform !== 'darwin') return; // the screen tools are macOS only
  const { newDive, DIVE_TURNS } = await import('../src/dive.mjs');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-desktop-')));
  setDesktop(fakeMac({ elements: [SEND] }).desktop);
  const done = (content) => [{ message: { content }, done: true, prompt_eval_count: 10, eval_count: 5 }];
  const server = await fakeOllama([done('lean'), done('full'), done('small'), done('back')]);
  try {
    const ui = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? new Proxy({}, { get: () => (x) => String(x) }) : key === 'screen' ? undefined : () => {}) });
    const make = (extra = {}) => {
      const config = { ...DEFAULTS, host: server.host, model: 'big-model', review: false, checkpoints: false, bundledSkills: false, desktop: false, ...extra };
      const permissions = new Permissions({ mode: 'auto', cwd, ask: null });
      permissions.dive = newDive('drive', 5);
      const agent = new Agent({ config, ui, permissions, provider: createProvider('ollama', config), info: { tools: true, thinking: false, vision: true, context: null }, cwd });
      for (let i = 1; i <= 5; i++) agent.messages.push({ role: 'user', content: `earlier ${i}` }, { role: 'assistant', content: `reply ${i}` });
      return agent;
    };
    const users = (req) => req.messages.filter((m) => m.role === 'user').map((m) => m.content.split('\n')[0]);
    const tools = (req) => (req.tools ?? []).map((t) => t.function.name).sort();

    await make().runTurn('Dive task: open Notes');
    const lean = server.requests[0];
    assert.match(lean.messages[0].content, /^You are SEEKER, working on the user's Mac screen/);
    assert.ok(!lean.messages[0].content.includes('# How you work'), 'the coding rules are left out');
    assert.deepEqual(tools(lean), ['screen_act', 'screen_look']);
    assert.equal(users(lean).length, DIVE_TURNS);
    assert.deepEqual(users(lean), ['earlier 4', 'earlier 5', 'Dive task: open Notes']);

    await make({ diveLean: false }).runTurn('Dive task: open Notes');
    const full = server.requests[1];
    assert.match(full.messages[0].content, /# How you work/);
    assert.ok(tools(full).includes('read_file') && tools(full).includes('screen_act'));
    assert.equal(users(full).length, 6);

    // diveModel: the dive's message runs on it, and the conversation's own model comes back after.
    const agent = make({ diveModel: 'small-vision' });
    await agent.runTurn('Dive task: open Notes');
    assert.equal(server.requests[2].model, 'small-vision');
    assert.equal(agent.model, 'big-model');
    agent.permissions.dive = null;
    await agent.runTurn('thanks');
    assert.equal(server.requests[3].model, 'big-model', 'outside a dive the own model is used');
    assert.match(server.requests[3].messages[0].content, /# How you work/, 'and the full prompt');
  } finally {
    server.close();
    setDesktop(null);
  }
});

test('desktop: no settling pause after moving the mouse or waiting, the usual one after other actions', async () => {
  const { desktop } = fakeMac({ elements: [SEND] });
  desktop.settle = 300;
  await desktop.look();
  const timed = async (args) => {
    const t = Date.now();
    await desktop.act(args);
    return Date.now() - t;
  };
  assert.ok((await timed({ action: 'move', x: 100, y: 100 })) < 250, 'a move is looked at right away');
  assert.ok((await timed({ steps: [{ action: 'press', keys: 'cmd+t' }, { action: 'wait', seconds: 0.1 }] })) < 250 + 150 + 100, 'a batch ending in a wait has no pause on top');
  assert.ok((await timed({ action: 'press', keys: 'cmd+t' })) >= 300, 'a key press still waits for the screen');
});

test('desktop: an instant voice command acts without the model or a new look, and the model hears of it', async () => {
  if (process.platform !== 'darwin') return; // the screen tools are macOS only
  const { newDive } = await import('../src/dive.mjs');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-desktop-')));
  const { desktop, state } = fakeMac({ elements: [SEND] });
  setDesktop(desktop);
  const server = await fakeOllama([[{ message: { content: 'ok' }, done: true, prompt_eval_count: 10, eval_count: 5 }]]);
  try {
    const ui = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? new Proxy({}, { get: () => (x) => String(x) }) : key === 'screen' ? undefined : () => {}) });
    const config = { ...DEFAULTS, host: server.host, model: 'vision-model', review: false, checkpoints: false, bundledSkills: false, desktop: false, diveLean: false };
    const permissions = new Permissions({ mode: 'auto', cwd, ask: null });
    permissions.dive = newDive('drive', 5);
    const agent = new Agent({ config, ui, permissions, provider: createProvider('ollama', config), info: { tools: true, thinking: false, vision: true, context: null }, cwd });
    await desktop.look();
    const shots = state.execs.filter(([f]) => f.endsWith('screencapture')).length;
    assert.equal(await agent.runInstant({ action: 'scroll', dy: 5 }), true);
    assert.equal(state.acts.at(-1).kind, 'scroll');
    assert.equal(state.execs.filter(([f]) => f.endsWith('screencapture')).length, shots, 'no look after an instant command');
    assert.deepEqual(desktop.last.elements, [], 'the old control ids cannot be aimed at any more');
    assert.equal(server.requests.length, 0, 'the model was not asked');
    // The next message tells the model.
    await agent.runTurn('what now?');
    assert.match(server.requests[0].messages.at(-1).content, /said a short command by voice and SEEKER did it at once, without you: scrolled 5 lines down\. The screen has changed/);

    // Refused (guide mode: the user clicks): not done, so the words go to the model.
    permissions.dive = newDive('guide', 5);
    const before = state.acts.length;
    assert.equal(await agent.runInstant({ action: 'press', keys: 'cmd+t' }), false);
    assert.equal(state.acts.length, before);
    assert.equal(agent.pendingNotes.length, 0);
    permissions.dive = null;
    assert.equal(await agent.runInstant({ action: 'press', keys: 'cmd+t' }), false, 'only in a dive');
  } finally {
    server.close();
    setDesktop(null);
  }
});
