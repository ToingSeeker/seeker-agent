// Shared output of the dive benchmarks: a run's per-stage figures as a table, JSON or CSV (PRD V1-04): count, P50,
// P95, longest and errors per stage, with the conditions the numbers were taken under (provider, model, screen,
// machine, cold or warm, network). Numbers from a fake Mac are labelled as simulated.
import { environment } from '../src/dive/telemetry.mjs';

/** A run's record: `summary` is DiveTelemetry.summary(); `conditions` what it ran under. */
export const runRecord = ({ name, summary, conditions = {}, screen = null }) => ({ name, at: new Date().toISOString(), conditions, env: environment({ screen }), ...summary });

/** The records as CSV: one row per stage of each run. */
export function toCsv(records) {
  const head = ['run', 'stage', 'count', 'p50_ms', 'p95_ms', 'max_ms', 'errors', 'simulated', 'provider', 'model', 'screen', 'cpu', 'state', 'network'];
  const esc = (v) => (v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const rows = [head.join(',')];
  for (const r of records) {
    for (const [stage, s] of Object.entries(r.spans)) {
      rows.push([r.name, stage, s.count, s.p50, s.p95, s.max, s.errors, r.conditions.simulated ?? false, r.conditions.provider, r.conditions.model, r.env.screen, r.env.cpu, r.conditions.state, r.conditions.network].map(esc).join(','));
    }
  }
  return `${rows.join('\n')}\n`;
}

/** The records as a plain table for the terminal. */
export function toTable(records) {
  const pad = (s, n) => String(s ?? '—').padEnd(n);
  const lines = [];
  for (const r of records) {
    lines.push(`${r.name}${r.conditions.simulated ? ' (simulated)' : ''}`);
    lines.push(`  ${pad('stage', 14)}${pad('count', 7)}${pad('p50 ms', 9)}${pad('p95 ms', 9)}${pad('max ms', 9)}errors`);
    for (const [stage, s] of Object.entries(r.spans)) lines.push(`  ${pad(stage, 14)}${pad(s.count, 7)}${pad(s.p50, 9)}${pad(s.p95, 9)}${pad(s.max, 9)}${s.errors}`);
  }
  return lines.join('\n');
}

/** Prints `records` the way the flags ask: --json, --csv or a table. */
export function printRecords(records, argv = process.argv) {
  if (argv.includes('--json')) console.log(JSON.stringify(records, null, 2));
  else if (argv.includes('--csv')) process.stdout.write(toCsv(records));
  else console.log(toTable(records));
}

/** A number flag: --name 12. */
export const flag = (name, fallback, argv = process.argv) => {
  const i = argv.indexOf(`--${name}`);
  return i > 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? Number(argv[i + 1]) : fallback;
};

/** A text flag: --name value. */
export const textFlag = (name, fallback, argv = process.argv) => {
  const i = argv.indexOf(`--${name}`);
  return i > 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
