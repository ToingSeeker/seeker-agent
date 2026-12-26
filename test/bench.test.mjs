// The offline dive benchmark (bench/dive-speed.mjs) keeps running, and shows what diveLean saves.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-bench-home-'));
const { runBench } = await import('../bench/dive-speed.mjs');

test('bench: the dive benchmark runs offline and a lean request is much smaller', async () => {
  if (process.platform !== 'darwin') return; // the screen tools are macOS only
  const rows = await runBench({ steps: 2, shot: 5, sips: 5, ax: 10, settle: 5 });
  assert.deepEqual(rows.map((r) => r.setup), ['full prompt', 'lean (diveLean)']);
  for (const r of rows) assert.ok(r.msPerStep > 0 && Number.isFinite(r.ownMsPerStep) && r.chars > 0, JSON.stringify(r));
  const [full, lean] = rows;
  assert.ok(lean.chars * 2 < full.chars, `lean ${lean.chars} vs full ${full.chars} characters per request`);
});

test('bench: each setup reports its stages with P50/P95 and the conditions, as CSV too, marked simulated', async () => {
  if (process.platform !== 'darwin') return;
  const { toCsv } = await import('../bench/report.mjs');
  const rows = await runBench({ steps: 2, shot: 5, sips: 5, ax: 10, settle: 5 });
  const record = rows[0].record;
  for (const stage of ['capture', 'resize', 'ax', 'model', 'dispatch', 'firstAction']) assert.ok(record.spans[stage]?.p95 !== undefined, `${stage} has a P95`);
  assert.equal(record.conditions.simulated, true);
  assert.ok(record.env.cpu && record.env.memoryGb > 0);
  const csv = toCsv(rows.map((r) => r.record)).trim().split('\n');
  assert.match(csv[0], /^run,stage,count,p50_ms,p95_ms,max_ms,errors,simulated,provider,model,screen,cpu,state,network$/);
  assert.ok(csv.some((line) => line.startsWith('lean (diveLean),model,')));
});
