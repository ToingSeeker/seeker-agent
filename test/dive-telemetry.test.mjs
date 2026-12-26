// A dive's timings and the V1 hardening of the screen tools (PRD V1-04…V1-08): stages timed with a monotonic
// clock, a record saved as text without content, controls that timed out leave a usable picture but make clicks
// from it asked about, out-of-date controls are refused, and a stopped batch is never reported as done.
// Nothing touches the real screen: osascript and the picture programs are faked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-telemetry-home-'));
const { DiveTelemetry, describeTimings, finishTelemetry, percentile, startTelemetry, stats, telemetry } = await import('../src/dive/telemetry.mjs');
const { Desktop, FRAME_ONLY, STALE_CONTROLS } = await import('../src/desktop.mjs');
const { beginDive, endDive, metricsFile, newDive } = await import('../src/dive.mjs');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const BUTTON = { role: 'AXButton', name: 'Bold', x: 100, y: 100, w: 40, h: 20 };

/** A fake Mac whose controls reading can hang (`axHangs`) the way a busy app's does. */
function fakeMac({ axHangs = false, elements = [BUTTON] } = {}) {
  const state = { acts: [], infos: [], timeouts: [] };
  const osa = async (script, arg, opts) => {
    if (arg.kind) {
      state.acts.push(arg);
      return JSON.stringify({ mouse: { x: arg.x ?? 10, y: arg.y ?? 10 } });
    }
    state.infos.push(arg);
    state.timeouts.push(opts?.timeout ?? null);
    if (arg.elements && axHangs) throw new Error('osascript took longer than 3s');
    return JSON.stringify({ screen: { w: 1440, h: 900 }, mouse: { x: 10, y: 10 }, app: 'TextEdit', ...(arg.focus && { focus: { role: 'AXTextArea' } }), ...(arg.elements && { window: { name: 'Doc', x: 0, y: 0, w: 1440, h: 900 }, elements }) });
  };
  const exec = async (file, args) => {
    if (file.endsWith('screencapture')) fs.writeFileSync(args.at(-1), 'png');
    if (file.endsWith('sips')) fs.writeFileSync(args[args.indexOf('--out') + 1], JPEG);
    return '';
  };
  return { desktop: new Desktop({ osa, exec, settle: 0, platform: 'darwin', axMs: 1000 }), state };
}

test('telemetry: P50/P95 by nearest rank, errors counted, monotonic spans', async () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
  assert.deepEqual(stats([{ ms: 10 }, { ms: 30, error: true }]), { count: 2, p50: 10, p95: 30, max: 30, errors: 1 });

  let clock = 0;
  const t = new DiveTelemetry({ now: () => clock });
  const seen = [];
  t.on('span', (s) => seen.push(s.name));
  const end = t.start('capture');
  clock += 42;
  end();
  end(); // a second end does not count twice
  await assert.rejects(t.span('ax', async () => {
    clock += 900;
    throw new Error('hung');
  }));
  t.markTurn();
  clock += 1200;
  t.firstAction();
  t.firstAction(); // only the first action after the message counts
  const s = t.summary();
  assert.deepEqual(seen, ['capture', 'ax', 'firstAction']);
  assert.equal(s.spans.capture.p50, 42);
  assert.equal(s.spans.ax.errors, 1);
  assert.equal(s.spans.firstAction.count, 1);
  assert.equal(s.spans.firstAction.p50, 1200);
  assert.match(describeTimings(s), /capture 42 ms · ax 900 ms · firstAction 1\.2 s/);
});

test('telemetry: a dive record is text only — no task, no picture — and a stopped dive is not "completed"', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-metrics-'));
  const permissions = { dive: newDive('drive', 5) };
  beginDive(permissions.dive, { config: { diveEngine: 'legacy' }, agent: { model: 'qwen-vl', provider: { id: 'ollama' } } });
  const { desktop } = fakeMac();
  await desktop.look();
  telemetry().lastTurn = 'cancelled';
  const record = endDive(permissions, {}, { home });
  assert.equal(permissions.dive, null);
  assert.equal(telemetry(), null);
  assert.equal(record.outcome, 'stopped');
  const saved = fs.readFileSync(metricsFile(home), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].model, 'qwen-vl');
  assert.equal(saved[0].engine, 'legacy');
  for (const stage of ['capture', 'resize', 'ax']) assert.ok(saved[0].spans[stage]?.count >= 1, `${stage} timed`);
  assert.ok(saved[0].env.cpu && saved[0].env.memoryGb > 0, 'the machine is described');
  const text = JSON.stringify(saved[0]);
  assert.ok(!text.includes('Bold') && !text.includes('/9j/') && !text.includes('Doc'), 'no control names, window titles or image data');
  assert.equal((fs.statSync(metricsFile(home)).mode & 0o777).toString(8), '600');

  // diveMetrics off: nothing written.
  startTelemetry({});
  finishTelemetry({ save: false, file: metricsFile(home) });
  const p = { dive: newDive('guide', 5) };
  beginDive(p.dive);
  endDive(p, { diveMetrics: false }, { home });
  assert.equal(fs.readFileSync(metricsFile(home), 'utf8').trim().split('\n').length, 1);
});

test('desktop: reading the controls is bounded; when it times out the look still has its picture, and clicks aimed from it are asked about', async () => {
  const { desktop, state } = fakeMac({ axHangs: true });
  const result = await desktop.look();
  assert.equal(result.images.length, 1, 'the picture is still there');
  assert.match(result.output, /could not be read .*asked about first/s);
  const withControls = state.infos.findIndex((a) => a.elements);
  assert.equal(state.timeouts[withControls], 2500, 'osascript is stopped soon after the walk budget');
  assert.equal(state.infos[withControls].budget, 400);
  assert.equal(await desktop.warning({ action: 'click', x: 50, y: 50 }), FRAME_ONLY);
  assert.match(await desktop.warning({ steps: [{ action: 'click', x: 50, y: 50 }, { action: 'type', text: 'hi' }] }), /^Step 1 of 2: The window's controls could not be read/);
  assert.equal(await desktop.warning({ action: 'scroll', dy: 3 }), null, 'scrolling hits nothing that sends');
  assert.equal(await desktop.warning({ action: 'press', keys: 'cmd+b' }), null);

  // Controls read normally: an ordinary click goes ahead unasked (by this check).
  const ok = fakeMac();
  await ok.desktop.look();
  assert.equal(await ok.desktop.warning({ action: 'click', element: 1 }), null);
});

test('desktop: after an action with no look, the old controls and positions are refused until the next look', async () => {
  const { desktop } = fakeMac();
  startTelemetry({});
  await desktop.look();
  await desktop.act({ action: 'press', keys: 'cmd+t' }, { look: false });
  await assert.rejects(desktop.act({ action: 'click', element: 1 }), (err) => err.message === STALE_CONTROLS);
  await assert.rejects(desktop.act({ action: 'click', x: 50, y: 50 }), (err) => err.message === STALE_CONTROLS);
  assert.equal(telemetry().summary().counts.staleRefused, 2);
  await desktop.look();
  const done = await desktop.act({ action: 'click', element: 1 });
  assert.match(done.output, /^Done: click/);
  finishTelemetry({ save: false });
});

test('desktop: a batch stopped between steps says what was done and is never reported as done', async () => {
  const { desktop, state } = fakeMac();
  await desktop.look();
  const controller = new AbortController();
  const realOsa = desktop.osa;
  desktop.osa = async (script, arg, opts) => {
    const out = await realOsa(script, arg, opts);
    if (arg.kind === 'press') controller.abort(); // Esc pressed while the first key was going in
    return out;
  };
  await assert.rejects(
    desktop.act({ steps: [{ action: 'press', keys: 'cmd+t' }, { action: 'type', text: 'example.com' }, { action: 'press', keys: 'return' }] }, { signal: controller.signal }),
    (err) => /^Stopped by the user after 1 of 3 steps \(pressed cmd\+t\)\. The rest was not done\.$/.test(err.message),
  );
  assert.equal(state.acts.length, 1, 'nothing after the stop was sent');
});

test('desktop: an action is timed as preflight, dispatch, wait and verify, and the first one after a message as firstAction', async () => {
  const { desktop } = fakeMac();
  desktop.settle = 5;
  const t = startTelemetry({});
  await desktop.look();
  t.markTurn();
  await desktop.warning({ action: 'click', element: 1 });
  await desktop.act({ action: 'click', element: 1 });
  const s = t.summary();
  for (const stage of ['preflight', 'dispatch', 'wait', 'verify', 'firstAction', 'capture', 'resize', 'ax']) assert.ok(s.spans[stage]?.count >= 1, `${stage} timed`);
  assert.equal(s.counts.actions, 1);
  assert.equal(s.counts.screenshots, 2);
  finishTelemetry({ save: false });
});
