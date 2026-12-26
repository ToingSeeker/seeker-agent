// A dive's timings (PRD V1-04): how long each stage of each step takes, measured with a monotonic clock, so the
// time of a dive can be put down to its parts — the screenshot, shrinking it, reading the window's controls, the
// checks before an action, sending it, the pause after it, the model, the user's approval and the look that
// verifies it — instead of guessed.
//
//   const t = startTelemetry({ mode, engine });   // when a dive starts (/dive)
//   const end = telemetry()?.start('capture');    // anywhere a stage begins…
//   end?.();                                      // …and ends; end({ error: true }) when it failed
//   finishTelemetry({ outcome: 'stopped' });      // when it ends (/dive off): the summary is saved
//
// What is kept is text only and holds no content (V1-08): stage names, counts and milliseconds, the provider and
// model names, the screen's size and the machine. Never the task, what the model wrote, a screenshot or audio.
// It goes to ~/.seeker/dive/metrics.jsonl, one line per dive, unless diveMetrics is off.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The stages a step is made of, in the order they happen. Others may be recorded too. */
export const SPANS = ['capture', 'resize', 'ax', 'preflight', 'approval', 'dispatch', 'wait', 'verify', 'model', 'firstAction'];

/** The value below which `p` percent of `values` fall (nearest rank); null for none. */
export function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

const round = (n) => (n === null ? null : Math.round(n * 10) / 10);

/** The figures of one stage: how many times it ran, its P50, P95 and longest time, and how many failed. */
export function stats(samples) {
  const ms = samples.map((s) => s.ms);
  return { count: samples.length, p50: round(percentile(ms, 50)), p95: round(percentile(ms, 95)), max: round(ms.length ? Math.max(...ms) : null), errors: samples.filter((s) => s.error).length };
}

/**
 * One dive's timings. Emits 'span' ({ name, ms, error, at }) as each stage ends and 'event' ({ kind, text, at })
 * for the activity timeline (the native inspector shows both).
 */
export class DiveTelemetry extends EventEmitter {
  constructor({ now = () => performance.now(), meta = {} } = {}) {
    super();
    this.now = now;
    this.meta = { ...meta };
    this.startedAt = now();
    this.samples = new Map(); // name → [{ ms, error }]
    this.counts = {};
  }

  /** Starts timing `name`; returns the function that ends it (once). */
  start(name) {
    const began = this.now();
    let ended = false;
    return ({ error = false } = {}) => {
      if (ended) return 0;
      ended = true;
      return this.record(name, this.now() - began, { error });
    };
  }

  /** Times `fn` (sync or async) as `name`; a throw counts as an error and is passed on. */
  async span(name, fn) {
    const end = this.start(name);
    try {
      const value = await fn();
      end();
      return value;
    } catch (err) {
      end({ error: true });
      throw err;
    }
  }

  /** A stage measured elsewhere. Returns its milliseconds. */
  record(name, ms, { error = false } = {}) {
    const value = Math.max(0, Number(ms) || 0);
    if (!this.samples.has(name)) this.samples.set(name, []);
    this.samples.get(name).push({ ms: value, error: Boolean(error) });
    this.emit('span', { name, ms: value, error: Boolean(error), at: this.now() });
    return value;
  }

  /** Adds to a counter: screenshots, bytes sent, actions, stale refusals… */
  count(name, n = 1) {
    this.counts[name] = (this.counts[name] ?? 0) + n;
  }

  /** A message to the model begins: the next action dispatched is timed from here as 'firstAction'. */
  markTurn() {
    this.turnStart = this.now();
  }

  /** An action was dispatched: the first since markTurn() records how long the model took to get there. */
  firstAction() {
    if (this.turnStart == null) return;
    this.record('firstAction', this.now() - this.turnStart);
    this.turnStart = null;
  }

  /** A line for the activity timeline. `text` is shown on this Mac only and never saved. */
  event(kind, text) {
    this.emit('event', { kind, text: String(text ?? '').slice(0, 160), at: this.now() });
  }

  /** The stages' figures so far. */
  summary() {
    const spans = {};
    for (const [name, samples] of this.samples) spans[name] = stats(samples);
    return { durationMs: round(this.now() - this.startedAt), spans, counts: { ...this.counts } };
  }
}

/** The machine and screen a dive ran on, for comparing runs (no names, no serials). */
export function environment({ screen = null } = {}) {
  const cpu = os.cpus()[0]?.model ?? 'unknown';
  return { platform: process.platform, release: os.release(), arch: process.arch, cpu, memoryGb: Math.round(os.totalmem() / 2 ** 30), node: process.versions.node, ...(screen && { screen: `${Math.round(screen.w)}x${Math.round(screen.h)}` }) };
}

let current = null;

/** The running dive's telemetry, or null when no dive is on. */
export const telemetry = () => current;

/** Starts a dive's telemetry (replacing any other). */
export function startTelemetry(meta = {}, opts = {}) {
  current = new DiveTelemetry({ ...opts, meta: { ...meta, startedAt: new Date().toISOString() } });
  return current;
}

/**
 * Ends the running dive's telemetry and returns its record; saved to `file` (one JSON line) unless `save` is false.
 * `outcome`: completed, stopped or error — a stopped dive is never written as completed.
 */
export function finishTelemetry({ outcome = 'completed', save = true, file = null, extra = {} } = {}) {
  const t = current;
  current = null;
  if (!t) return null;
  const record = { ...t.meta, ...extra, outcome, env: environment({ screen: t.meta.screen ?? null }), ...t.summary() };
  delete record.screen;
  if (save && file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {}
  }
  return record;
}

/** A one-line account of the stages for /dive status: "capture 42 ms · ax 900 ms · model 1.8 s …" (P50s). */
export function describeTimings(summary) {
  const fmt = (ms) => (ms === null ? '—' : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
  const names = [...SPANS.filter((n) => summary.spans[n]), ...Object.keys(summary.spans).filter((n) => !SPANS.includes(n))];
  return names.map((n) => `${n} ${fmt(summary.spans[n].p50)}${summary.spans[n].count > 1 ? ` (p95 ${fmt(summary.spans[n].p95)}, ×${summary.spans[n].count})` : ''}`).join(' · ') || 'nothing measured yet';
}
