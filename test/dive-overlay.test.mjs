// A dive's global hotkey and overlay (src/dive-overlay.mjs): hotkeys read from settings, the helper started,
// told what to show, heard from and ended. Nothing here opens a window or watches keys: osascript is faked.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-dive-overlay-home-'));
const { DEFAULT_HOTKEY, DiveOverlay, OVERLAY_SCRIPT, parseHotkey, parseHotkeySetting } = await import('../src/dive-overlay.mjs');
const { DEFAULTS, SETTINGS } = await import('../src/config.mjs');

/** A spawn that runs nothing: each child keeps what was written to it, and can be made to print or exit. */
function fakeSpawn() {
  const spawned = [];
  const spawnImpl = (file, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const seen = { file, args, child, input: '', ended: false, killed: null };
    child.stdin.on('data', (d) => (seen.input += d));
    child.stdin.on('finish', () => {
      seen.ended = true;
      setImmediate(() => child.emit('close', 0)); // the helper quits when its stdin closes
    });
    child.kill = (sig) => (seen.killed = sig);
    spawned.push(seen);
    return child;
  };
  return { spawnImpl, spawned };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const lines = (seen) => seen.input.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('parseHotkey: modifiers and a key, with a label; plain typing keys are refused', () => {
  assert.deepEqual(parseHotkey('ctrl+option+d'), { code: 2, mods: 0x40000 | 0x80000, label: '⌃⌥D' });
  assert.deepEqual(parseHotkey(' Cmd + Shift + F12 '), { code: 111, mods: 0x100000 | 0x20000, label: '⇧⌘F12' });
  assert.equal(parseHotkey('f19').label, 'F19'); // a function key may stand alone
  assert.equal(parseHotkey('ctrl+space').label, '⌃Space');
  assert.equal(parseHotkey('d'), null); // would fire while typing
  assert.equal(parseHotkey('shift+d'), null); // so would this
  assert.equal(parseHotkey('hyper+d'), null);
  assert.equal(parseHotkey('ctrl+option+pizza'), null);
  assert.equal(parseHotkey(''), null);
  assert.ok(parseHotkey(DEFAULT_HOTKEY));
});

test('diveHotkey and diveOverlay settings', () => {
  assert.equal(DEFAULTS.diveHotkey, 'ctrl+option+d');
  assert.equal(DEFAULTS.diveOverlay, true);
  assert.equal(SETTINGS.diveHotkey.parse('Ctrl + Option + K'), 'ctrl+option+k');
  assert.equal(SETTINGS.diveHotkey.parse('off'), 'off');
  assert.equal(SETTINGS.diveHotkey.parse('none'), 'off');
  assert.equal(SETTINGS.diveHotkey.parse('k'), undefined);
  assert.equal(parseHotkeySetting('cmd+banana'), undefined);
  assert.equal(SETTINGS.diveOverlay.parse('false'), false);
  assert.ok(SETTINGS.diveHotkey.terminalOnly && SETTINGS.diveOverlay.terminalOnly);
});

test('the helper starts with the hotkey and overlay settings, shows text once, and ends when stopped', async () => {
  const { spawnImpl, spawned } = fakeSpawn();
  const overlay = new DiveOverlay({ spawnImpl });
  overlay.start({ hotkey: 'ctrl+option+d', overlay: true });
  assert.equal(spawned.length, 1);
  const [{ file, args }] = spawned;
  assert.equal(file, 'osascript');
  assert.deepEqual(args.slice(0, 3), ['-l', 'JavaScript', '-e']);
  assert.deepEqual(JSON.parse(args[4]), { hotkey: { code: 2, mods: 0x40000 | 0x80000 }, overlay: true });

  overlay.show('Dive · drive 1/30 · Using the screen · click element 5', 'work');
  overlay.show('Dive · drive 1/30 · Using the screen · click element 5', 'work'); // the same again: not sent
  overlay.show('Waiting for your OK in the terminal', 'ask');
  overlay.show('x'.repeat(500), 'idle');
  await tick();
  const shown = lines(spawned[0]);
  assert.equal(shown.length, 3);
  assert.deepEqual(shown[0], { text: 'Dive · drive 1/30 · Using the screen · click element 5', tone: 'work', hint: '⌃⌥D stop · back to SEEKER' });
  assert.equal(shown[1].tone, 'ask');
  assert.ok(shown[2].text.length <= 140 && shown[2].text.endsWith('…'));

  // The same settings again: the helper already running is kept.
  overlay.start({ hotkey: 'ctrl+option+d', overlay: true });
  assert.equal(spawned.length, 1);
  overlay.stop();
  assert.equal(overlay.running, false);
  await tick();
  assert.ok(spawned[0].ended, 'its stdin is closed, which ends it');
  overlay.show('after the end'); // nothing to write to, and no error
});

test('changed settings restart the helper; both off runs nothing', async () => {
  const { spawnImpl, spawned } = fakeSpawn();
  const overlay = new DiveOverlay({ spawnImpl });
  overlay.start({ hotkey: 'ctrl+option+d', overlay: true });
  overlay.start({ hotkey: 'f19', overlay: false });
  await tick();
  assert.equal(spawned.length, 2);
  assert.ok(spawned[0].ended);
  assert.deepEqual(JSON.parse(spawned[1].args[4]), { hotkey: { code: 80, mods: 0 }, overlay: false });
  overlay.show('hotkey only');
  await tick();
  assert.equal(lines(spawned[1])[0].hint, 'F19 stop · back to SEEKER');

  overlay.start({ hotkey: 'off', overlay: true });
  await tick();
  assert.deepEqual(JSON.parse(spawned[2].args[4]), { hotkey: null, overlay: true });
  overlay.show('overlay only');
  await tick();
  assert.equal(lines(spawned[2])[0].hint, '');

  overlay.start({ hotkey: 'off', overlay: false });
  await tick();
  assert.equal(spawned.length, 3);
  assert.equal(overlay.running, false);
});

test('a hotkey press reaches onHotkey; an untrusted terminal and a crash are reported', async () => {
  const { spawnImpl, spawned } = fakeSpawn();
  let pressed = 0;
  const problems = [];
  const overlay = new DiveOverlay({ spawnImpl, onHotkey: () => pressed++, onProblem: (m) => problems.push(m) });
  overlay.start();
  const { child } = spawned[0];
  child.stdout.write('{"ready":true,"trusted":false}\n{"hot');
  child.stdout.write('key":true}\nnot json\n{"hotkey":true}\n');
  await tick();
  assert.equal(pressed, 2);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /⌃⌥D hotkey cannot be heard.*Accessibility/);

  child.stderr.write('execution error: something broke\n');
  child.emit('close', 1);
  assert.equal(overlay.running, false);
  assert.match(problems[1], /stopped: execution error: something broke/);
});

test('a helper that cannot be launched is reported, not thrown', () => {
  const problems = [];
  const overlay = new DiveOverlay({
    spawnImpl: () => {
      throw new Error('spawn osascript ENOENT');
    },
    onProblem: (m) => problems.push(m),
  });
  overlay.start();
  assert.equal(overlay.running, false);
  assert.match(problems[0], /could not start: spawn osascript ENOENT/);
});

test('the helper script parses, stays out of screenshots, lets clicks through, and reports only the hotkey', () => {
  assert.doesNotThrow(() => new Function(`${OVERLAY_SCRIPT}; return run;`));
  assert.match(OVERLAY_SCRIPT, /setSharingType\(0\)/);
  assert.match(OVERLAY_SCRIPT, /setIgnoresMouseEvents\(true\)/);
  // The key monitor's only output is { hotkey: true }, and only on a match.
  const monitor = OVERLAY_SCRIPT.slice(OVERLAY_SCRIPT.indexOf('addGlobalMonitorForEventsMatchingMaskHandler'), OVERLAY_SCRIPT.indexOf('var stdin'));
  assert.deepEqual(monitor.match(/emit\([^)]*\)/g), ['emit({ hotkey: true })']);
  assert.match(monitor, /if \(e\.keyCode === o\.hotkey\.code && \(e\.modifierFlags & MASK\) === o\.hotkey\.mods/);
});
