// V4 of Dive (PRD §8): reviewed reusable recipes, app hints, preferences saved only on request, the audit and the
// circuit breaker for a failing diveModel, a dive's phone scope, and a display that is not the main one.
// Nothing touches the real screen or a phone: the Mac and the companion are faked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-adaptive-home-'));
const R = await import('../src/dive/recipes.mjs');
const { appHint } = await import('../src/dive/apps.mjs');
const { addPref, forgetPref, loadPrefs, prefsNote } = await import('../src/dive/memory.mjs');
const { auditLines, circuitOpen, exportDiagnostics, modelHealth, readRecords } = await import('../src/dive/audit.mjs');
const { phoneMayApprove, phoneSeesScreen, newDive } = await import('../src/dive.mjs');
const { Desktop } = await import('../src/desktop.mjs');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-v4-'));

/** A fake Mac with a Bold button; `screen` may sit anywhere in the global space. */
function fakeMac({ elements = [{ role: 'AXButton', name: 'Bold', x: 100, y: 100, w: 40, h: 20 }], screen = { w: 1440, h: 900 }, app = 'TextEdit' } = {}) {
  const acts = [];
  const osa = async (script, arg) => {
    if (arg.kind) {
      acts.push(arg);
      return JSON.stringify({ mouse: { x: arg.x ?? 0, y: arg.y ?? 0 } });
    }
    return JSON.stringify({ screen, mouse: { x: 0, y: 0 }, app, ...(arg.focus && { focus: { role: 'AXTextArea' } }), ...(arg.elements && { window: { name: 'Doc', x: screen.x ?? 0, y: screen.y ?? 0, w: 800, h: 600 }, elements }) });
  };
  const exec = async (file, args) => {
    if (file.endsWith('screencapture')) fs.writeFileSync(args.at(-1), 'png');
    if (file.endsWith('sips')) fs.writeFileSync(args[args.indexOf('--out') + 1], JPEG);
    return '';
  };
  return { desktop: new Desktop({ osa, exec, settle: 0, platform: 'darwin' }), acts };
}

test('recipe: a draft from the done steps keeps labels not positions, turns typed text into parameters, and says what it left out', async () => {
  const { desktop } = fakeMac();
  await desktop.look();
  await desktop.act({ action: 'press', keys: 'cmd+n' }, { look: false });
  await desktop.look();
  await desktop.act({ action: 'type', text: 'A weekend in Seoul' });
  await desktop.act({ action: 'click', element: 1 });
  await desktop.act({ action: 'click', x: 1000, y: 800 }); // nothing there: no label
  const { recipe, skipped } = R.draftRecipe(desktop.history, { name: 'bold-title', app: 'TextEdit' });
  assert.deepEqual(recipe.steps.slice(0, 3), [{ action: 'press', keys: 'cmd+n' }, { action: 'type', text: '{{text1}}' }, { action: 'click', label: 'Bold' }]);
  assert.deepEqual(recipe.steps.at(-1), { checkpoint: true, app: 'TextEdit' });
  assert.deepEqual(recipe.params, [{ name: 'text1', description: 'text typed at step 2' }]);
  assert.ok(!JSON.stringify(recipe).includes('Seoul'), 'typed text is not stored by default');
  assert.match(skipped[0], /a click at a position with no label/);
  assert.equal(R.recipeProblem(recipe), null);
  assert.equal(R.draftRecipe(desktop.history, { keepText: true }).recipe.steps[1].text, 'A weekend in Seoul');
  assert.match(R.describeRecipe(recipe), /^1\. press cmd\+n\n2\. type "\{\{text1\}\}"\n3\. click "Bold"/);
});

test('recipe: validation refuses positions, unknown steps and undeclared parameters; saved 0600 and listed', () => {
  const home = scratch();
  const base = { schema: R.RECIPE_SCHEMA, version: 1, name: 'ok-one', params: [], steps: [{ action: 'press', keys: 'cmd+s' }] };
  assert.equal(R.recipeProblem(base), null);
  assert.match(R.recipeProblem({ ...base, steps: [{ action: 'click', x: 1, y: 2, label: 'Send' }] }), /not replayable/);
  assert.match(R.recipeProblem({ ...base, steps: [{ action: 'shell', command: 'rm -rf /' }] }), /cannot be in a recipe/);
  assert.match(R.recipeProblem({ ...base, steps: [{ action: 'type', text: '{{secret}}' }] }), /not a declared parameter/);
  assert.match(R.recipeProblem({ ...base, name: '../etc' }), /lower-case/);
  assert.match(R.recipeProblem({ ...base, version: 9 }), /not supported/);
  const file = R.saveRecipe(home, base);
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  assert.deepEqual(R.listRecipes(home), ['ok-one']);
  assert.equal(R.loadRecipe(home, 'ok-one').name, 'ok-one');
  assert.throws(() => R.loadRecipe(home, 'nope'), /no recipe/);
  assert.throws(() => R.loadRecipe(home, '../../x'), /lower-case/);
  assert.equal(R.deleteRecipe(home, 'ok-one'), true);
  assert.deepEqual(R.parseParams(['title=Hello', 'x="a b"', 'junk']), { title: 'Hello', x: 'a b' });
  assert.throws(() => R.fillRecipe({ params: [{ name: 'title' }], steps: [] }, {}), /needs title=/);
});

test('recipe: a run checks every step, finds a click\'s control again by label, and stops at the first refusal or doubt', async () => {
  const recipe = { schema: R.RECIPE_SCHEMA, version: 1, name: 'bold', params: [{ name: 'title' }], preconditions: { app: 'TextEdit' }, steps: [{ action: 'type', text: '{{title}}' }, { action: 'click', label: 'Bold' }, { checkpoint: true, app: 'TextEdit' }] };
  const { desktop, acts } = fakeMac();
  const checked = [];
  const ok = await R.runRecipe(recipe, { title: 'Hi' }, { desktop, check: async (args) => (checked.push(args), { ok: true }) });
  assert.equal(ok.ok, true);
  assert.deepEqual(checked, [{ action: 'type', text: 'Hi' }, { action: 'click', element: 1 }]);
  assert.deepEqual(acts.map((a) => a.kind), ['type', 'click']);

  const refused = await R.runRecipe(recipe, { title: 'Hi' }, { desktop: fakeMac().desktop, check: async (args) => (args.action === 'click' ? { ok: false, reason: 'The user declined this action.' } : { ok: true }) });
  assert.equal(refused.ok, false);
  assert.match(refused.stopped, /^step 2: The user declined/);
  assert.deepEqual(refused.done, ['step 1']);

  const twice = fakeMac({ elements: [{ role: 'AXButton', name: 'Bold', x: 100, y: 100, w: 40, h: 20 }, { role: 'AXButton', name: 'bold', x: 300, y: 100, w: 40, h: 20 }] });
  const doubt = await R.runRecipe(recipe, { title: 'Hi' }, { desktop: twice.desktop, check: async () => ({ ok: true }) });
  assert.match(doubt.stopped, /2 controls are labelled "Bold"/);

  const elsewhere = await R.runRecipe(recipe, { title: 'Hi' }, { desktop: fakeMac({ app: 'Safari' }).desktop, check: async () => ({ ok: true }) });
  assert.match(elsewhere.stopped, /front app is Safari, not TextEdit/);
});

test('apps: documented shortcuts for known apps, and a terminal is handed back to the coding side', () => {
  assert.match(appHint('Safari'), /cmd\+L/);
  assert.match(appHint('TextEdit'), /cmd\+B/);
  assert.match(appHint('Mail'), /always asked about/);
  assert.match(appHint('Ghostty'), /do not type commands/);
  assert.equal(appHint('Some Game'), null);
});

test('preferences: saved only when asked, never a secret, listed and deleted', () => {
  const home = scratch();
  assert.equal(prefsNote(home), '');
  addPref(home, 'use Safari, not Chrome');
  assert.throws(() => addPref(home, 'my password: hunter2'), /never hold secrets/);
  assert.throws(() => addPref(home, 'card 4111 1111 1111 1111'), /never hold secrets/);
  assert.throws(() => addPref(home, `key ${'sk-ant-api03-' + 'x'.repeat(40)}`), /never hold secrets/);
  assert.throws(() => addPref(home, ''), /dive prefer/);
  assert.equal(loadPrefs(home).length, 1);
  assert.match(prefsNote(home), /use Safari, not Chrome/);
  assert.equal(forgetPref(home, 5), 0);
  assert.equal(forgetPref(home, 1), 1);
  assert.equal(loadPrefs(home).length, 0);
});

test('audit: the last dives in a line each; a diveModel whose last three dives failed is skipped; export holds no content', () => {
  const home = scratch();
  const file = path.join(home, 'metrics.jsonl');
  const rec = (outcome, model = 'fast-vl') => JSON.stringify({ startedAt: '2026-12-26T10:00:00.000Z', mode: 'drive', engine: 'native', model, outcome, actions: 3, durationMs: 4200, spans: { firstAction: { p50: 900 }, approval: { count: 1 } } });
  fs.writeFileSync(file, `${[rec('completed'), rec('error'), rec('error'), 'not json', rec('error')].join('\n')}\n`);
  const records = readRecords(file);
  assert.equal(records.length, 4);
  assert.equal(modelHealth(records, 'fast-vl').consecutiveErrors, 3);
  assert.equal(circuitOpen(records, 'fast-vl'), true);
  assert.equal(circuitOpen(records, 'other'), false);
  assert.match(auditLines(records)[0], /^2026-12-26 10:00 {2}drive · native · fast-vl · error · 3 actions · first action 900 ms · 1 approval · 4\.2 s$/);
  assert.deepEqual(auditLines([]), ['No dives recorded yet (diveMetrics saves them).']);
  const out = exportDiagnostics(records, home);
  assert.match(fs.readFileSync(out, 'utf8'), /seeker-dive-diagnostics/);
  assert.equal((fs.statSync(out).mode & 0o777).toString(8), '600');
});

test('remote: by default a phone sees no screenshots and approves no screen action; approve never covers a sensitive one', () => {
  const dive = newDive('drive', 5);
  const act = { tool: { risk: 'control' } };
  assert.equal(phoneSeesScreen(dive), false);
  assert.equal(phoneMayApprove(dive, act), false);
  assert.equal(phoneMayApprove(dive, { tool: { risk: 'write' } }), true, 'other questions as before');
  dive.remote = 'monitor';
  assert.equal(phoneSeesScreen(dive), true);
  assert.equal(phoneMayApprove(dive, act), false);
  dive.remote = 'approve';
  assert.equal(phoneMayApprove(dive, act), true);
  assert.equal(phoneMayApprove(dive, { ...act, warning: 'This clicks "Send" in Mail, which may send a message.' }), false);
  assert.equal(phoneMayApprove(null, act), true, 'no dive: unchanged');
});

test('display: a dive on a display left of the main one maps picture pixels to the right global points', async () => {
  const screen = { x: -1920, y: 0, w: 1920, h: 1080 };
  const { desktop, acts } = fakeMac({ screen, elements: [{ role: 'AXButton', name: 'Bold', x: -1800, y: 100, w: 40, h: 20 }] });
  const look = await desktop.look();
  // 1920 points into 1440 pixels: 0.75; the button's middle (-1780, 110) is 140 points from the display's left edge.
  assert.match(look.output, /\[1\] button "Bold" at 105,83/);
  await desktop.act({ action: 'click', x: 105, y: 83 });
  assert.equal(Math.round(acts[0].x), -1780);
  assert.equal(Math.round(acts[0].y), 111);
  assert.equal(desktop.target({ x: 105, y: 83 }).name, 'Bold');
});
