// An offline benchmark of a dive's speed: how long SEEKER takes per step around the model, and how much it sends
// the model per step. Nothing real is touched: the model is a scripted local server in Ollama's shape, and the
// Mac is a fake Desktop whose screenshot, picture shrinking and Accessibility reading sleep for the times measured
// on a real Mac (override with the flags below). The model's own thinking time is not in these numbers — on a
// real model it grows with what is sent, which is why the size of each request is reported.
//
//   node bench/dive-speed.mjs [--steps 6] [--shot 270] [--sips 180] [--ax 5500] [--model-ms 0] [--json|--csv]
//
// With --json or --csv it prints each setup's stages (P50, P95, count, errors; src/dive/telemetry.mjs) marked as
// simulated, instead of the table. Real numbers come from bench/dive-real.mjs.
//
// Each setup runs one dive message of `steps` screen actions and prints: time per step, SEEKER's own share of it
// (the time minus the simulated waits), and the request's size in characters and an estimate in tokens.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flag, printRecords, runRecord } from './report.mjs';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A scripted model server: `steps` screen_act calls, then a closing sentence. Records every request it got. */
async function fakeModel({ steps, modelMs }) {
  const requests = [];
  let served = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', async () => {
      if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'vision'] }));
      requests.push(body);
      await sleep(modelMs);
      const n = served++ % (steps + 1);
      const message = n < steps ? { content: '', tool_calls: [{ function: { name: 'screen_act', arguments: { action: 'press', keys: 'cmd+t' } } }] } : { content: 'Done.' };
      res.writeHead(200, { 'content-type': 'application/x-ndjson' }).end(JSON.stringify({ message, done: true, prompt_eval_count: 10, eval_count: 5 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { host: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
}

/**
 * A fake Mac with the given latencies. `clock.waited()` is how long at least one simulated wait was running (waits
 * that overlap, as the screenshot and the controls reading do, count once), so SEEKER's own time can be told apart.
 */
function fakeMac(Desktop, { shot, sips, ax }) {
  const spans = [];
  const clock = {
    waited: () => {
      let total = 0;
      let end = -Infinity;
      for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
        if (b > end) total += b - Math.max(a, end);
        end = Math.max(end, b);
      }
      return total;
    },
  };
  const wait = async (ms) => {
    const start = Date.now();
    await sleep(ms);
    spans.push([start, Date.now()]);
  };
  const elements = Array.from({ length: 18 }, (_, i) => ({ role: 'AXButton', name: `Button ${i + 1}`, x: 100 + i * 40, y: 100, w: 30, h: 20 }));
  const osa = async (script, arg) => {
    if (arg.kind) return JSON.stringify({ mouse: { x: 10, y: 10 } });
    if (arg.elements) await wait(ax);
    return JSON.stringify({ screen: { w: 1440, h: 900 }, mouse: { x: 10, y: 10 }, app: 'Safari', ...(arg.focus && { focus: { role: 'AXTextField' } }), ...(arg.elements && { window: { name: 'Start', x: 0, y: 0, w: 1440, h: 900 }, elements }) });
  };
  const exec = async (file, args) => {
    if (file.endsWith('screencapture')) {
      await wait(shot);
      fs.writeFileSync(args.at(-1), 'png');
    }
    if (file.endsWith('sips')) {
      await wait(sips);
      fs.writeFileSync(args[args.indexOf('--out') + 1], JPEG);
    }
    return '';
  };
  return { desktop: new Desktop({ osa, exec, platform: 'darwin' }), clock };
}

/**
 * Runs the benchmark. @returns {Promise<Array<{ setup, steps, msPerStep, ownMsPerStep, settleMsPerStep, chars, tokens }>>}
 * `settle` is the pause after each action (the real one is 400 ms); the setups differ in diveLean and look_elements.
 */
export async function runBench({ steps = 6, shot = 270, sips = 180, ax = 5500, modelMs = 0, settle = 400 } = {}) {
  process.env.SEEKER_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-bench-home-'));
  const { Desktop, setDesktop } = await import('../src/desktop.mjs');
  const { Agent } = await import('../src/agent.mjs');
  const { Permissions } = await import('../src/permissions.mjs');
  const { DEFAULTS } = await import('../src/config.mjs');
  const { createProvider } = await import('../src/providers.mjs');
  const { newDive } = await import('../src/dive.mjs');
  const { startTelemetry, finishTelemetry } = await import('../src/dive/telemetry.mjs');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-bench-')));
  const ui = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? new Proxy({}, { get: () => (x) => String(x) }) : key === 'screen' ? undefined : () => {}) });
  const setups = [
    { setup: 'full prompt', config: { diveLean: false } },
    { setup: 'lean (diveLean)', config: { diveLean: true } },
  ];
  const rows = [];
  for (const { setup, config: extra } of setups) {
    const model = await fakeModel({ steps, modelMs });
    const { desktop, clock } = fakeMac(Desktop, { shot, sips, ax });
    desktop.settle = settle;
    setDesktop(desktop);
    try {
      const config = { ...DEFAULTS, host: model.host, model: 'bench-model', review: false, checkpoints: false, desktop: false, diveMaxSteps: steps + 1, ...extra };
      const permissions = new Permissions({ mode: 'auto', cwd, ask: null });
      permissions.dive = newDive('drive', steps + 1);
      const agent = new Agent({ config, ui, permissions, provider: createProvider('ollama', config), info: { tools: true, thinking: false, vision: true, context: null }, cwd });
      // A conversation that has been going a while, as a dive's later messages are.
      for (let i = 1; i <= 8; i++) agent.messages.push({ role: 'user', content: `earlier request ${i} `.repeat(40) }, { role: 'assistant', content: `earlier answer ${i} `.repeat(80) });
      startTelemetry({});
      const started = Date.now();
      await agent.runTurn('Dive task: open a few tabs');
      const total = Date.now() - started;
      const timed = finishTelemetry({ save: false });
      const chars = Math.round(model.requests.reduce((n, r) => n + r.length, 0) / model.requests.length);
      const per = (ms) => Math.round(ms / steps);
      rows.push({ record: runRecord({ name: setup, summary: timed, conditions: { simulated: true, provider: 'fake', model: 'bench-model', state: 'warm', network: 'loopback', shotMs: shot, sipsMs: sips, axMs: ax, modelMs } }), setup, steps, msPerStep: per(total), ownMsPerStep: per(total - clock.waited() - settle * steps - modelMs * model.requests.length), settleMsPerStep: settle, chars, tokens: Math.round(chars / 3.5) });
    } finally {
      model.close();
      setDesktop(null);
    }
  }
  return rows;
}

const main = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (main) {
  const opts = { steps: flag('steps', 6), shot: flag('shot', 270), sips: flag('sips', 180), ax: flag('ax', 5500), modelMs: flag('model-ms', 0) };
  if (process.argv.includes('--json') || process.argv.includes('--csv')) {
    printRecords((await runBench(opts)).map((r) => r.record));
    process.exit(0);
  }
  console.log(`Dive speed, offline: ${opts.steps} steps; screenshot ${opts.shot} ms, shrink ${opts.sips} ms, controls ${opts.ax} ms, model ${opts.modelMs} ms (simulated)\n`);
  const rows = await runBench(opts);
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`${pad('setup', 18)}${pad('ms/step', 10)}${pad('SEEKER ms/step', 16)}${pad('request chars', 15)}~tokens`);
  for (const r of rows) console.log(`${pad(r.setup, 18)}${pad(r.msPerStep, 10)}${pad(r.ownMsPerStep, 16)}${pad(r.chars, 15)}${r.tokens}`);
  console.log('\nms/step includes the simulated screenshot, shrink, controls reading and the 400 ms pause after each action.');
  console.log('Pictures are counted as sent (a few bytes here); a real screenshot adds the same to every setup.');
}
