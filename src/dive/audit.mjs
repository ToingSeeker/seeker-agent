// What past dives did, from their saved records (src/dive/telemetry.mjs, ~/.seeker/dive/metrics.jsonl), for the
// user and for routing (PRD V4-03, V4-08):
//   /dive audit       the last dives: when, mode, engine, model, outcome, actions, time to first action, approvals
//   /dive export      a diagnostic file of those records, on request only (they hold no content to redact)
//   modelHealth()     how a model's dives went; circuitOpen() is true after its last three ended in an error, and
//                     the dive then runs on the conversation's model instead of diveModel, and says so
import fs from 'node:fs';
import path from 'node:path';

/** The last `limit` dive records (newest last); unreadable lines are skipped. */
export function readRecords(file, limit = 200) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.trim().split('\n').slice(-limit)) {
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

/** How dives on `model` went: { runs, errors, stopped, consecutiveErrors, firstActionP50 }. */
export function modelHealth(records, model) {
  const mine = records.filter((r) => r.model === model);
  let consecutiveErrors = 0;
  for (let i = mine.length - 1; i >= 0 && mine[i].outcome === 'error'; i--) consecutiveErrors++;
  const first = mine.map((r) => r.spans?.firstAction?.p50).filter(Number.isFinite).sort((a, b) => a - b);
  return { runs: mine.length, errors: mine.filter((r) => r.outcome === 'error').length, stopped: mine.filter((r) => r.outcome === 'stopped').length, consecutiveErrors, firstActionP50: first.length ? first[Math.floor((first.length - 1) / 2)] : null };
}

/** Whether `model` should be skipped for now: its last three dives ended in an error. */
export const circuitOpen = (records, model, after = 3) => Boolean(model) && modelHealth(records, model).consecutiveErrors >= after;

const ms = (n) => (Number.isFinite(n) ? (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`) : '—');

/** The audit lines for the last `n` dives. */
export function auditLines(records, n = 10) {
  if (!records.length) return ['No dives recorded yet (diveMetrics saves them).'];
  return records.slice(-n).reverse().map((r) => {
    const when = String(r.startedAt ?? '').replace('T', ' ').slice(0, 16);
    const approvals = r.spans?.approval?.count ?? 0;
    return `${when}  ${r.mode ?? '?'} · ${r.engine ?? 'legacy'} · ${r.model ?? '?'} · ${r.outcome} · ${r.actions ?? r.counts?.actions ?? 0} actions · first action ${ms(r.spans?.firstAction?.p50)} · ${approvals} approval${approvals === 1 ? '' : 's'} · ${ms(r.durationMs)}`;
  });
}

/** Writes the diagnostic file (records and machine only) and returns its path. */
export function exportDiagnostics(records, dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `dive-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ kind: 'seeker-dive-diagnostics', note: 'Stage timings, counts and outcomes only: no tasks, screenshots, audio or typed text.', records }, null, 2)}\n`, { mode: 0o600 });
  return file;
}
