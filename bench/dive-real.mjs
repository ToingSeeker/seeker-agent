// A dive's stages measured on this Mac for real (PRD V1-09): the screenshot, shrinking it and reading the front
// window's controls, through the same code a dive uses, repeated `--reps` times. It only looks — the mouse and
// keyboard are never touched — so it is safe to run with anything open; put a test app in front (the Seeker Dive
// companion's fixture window: `"native/build/Seeker Dive.app/Contents/MacOS/SeekerDive" --fixture`) for numbers
// that can be compared between runs.
//
//   node bench/dive-real.mjs [--reps 30] [--engine legacy|native] [--json|--csv]
//
// The terminal running it needs Screen Recording and Accessibility, as a dive does. The first look is reported
// apart as the cold one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flag, printRecords, runRecord, textFlag } from './report.mjs';

export async function runReal({ reps = 30, engine = 'legacy', elements = true } = {}) {
  process.env.SEEKER_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-bench-home-'));
  const { startTelemetry, finishTelemetry } = await import('../src/dive/telemetry.mjs');
  const { desktopFor } = await import('../src/dive/engine.mjs');
  const desktop = await desktopFor({ diveEngine: engine }, { mode: 'dry-run' });
  const records = [];
  const cold = startTelemetry({});
  const t0 = performance.now();
  await desktop.look({ elements });
  cold.record('look', performance.now() - t0);
  records.push(runRecord({ name: `${engine} look (cold)`, summary: finishTelemetry({ save: false }), conditions: { engine, state: 'cold', simulated: false }, screen: desktop.last?.screen }));
  const warm = startTelemetry({});
  for (let i = 0; i < reps; i++) {
    // Each look as the first of a message: the native engine sends a picture even when nothing changed, so both
    // engines do the same work.
    desktop.newTurn?.();
    const t = performance.now();
    await desktop.look({ elements });
    warm.record('look', performance.now() - t);
  }
  const summary = warm.summary();
  finishTelemetry({ save: false });
  records.push(runRecord({ name: `${engine} look (warm, ${reps} reps)`, summary, conditions: { engine, state: 'warm', simulated: false, app: desktop.last?.app ? 'front app' : null }, screen: desktop.last?.screen }));
  await desktop.close?.();
  return records;
}

const main = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (main) {
  const records = await runReal({ reps: flag('reps', 30), engine: textFlag('engine', 'legacy'), elements: !process.argv.includes('--no-elements') });
  printRecords(records);
}
