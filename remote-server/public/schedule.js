// The Schedule screen's own logic, without the page: a job's rhythm as form choices and back to the
// words the Mac reads (src/cron.mjs parseSchedule), and how a saved run went in a few words.
export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const SHORT = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
const WEEK = DAYS.slice(0, 5);
const WEEKEND = DAYS.slice(5);
/** The intervals the form offers, in minutes. */
export const EVERY = [30, 60, 120, 180, 240, 360, 720];

const same = (a, b) => a.length === b.length && a.every((d) => b.includes(d));
const two = (n) => String(n).padStart(2, '0');

/** "9am", "9:30 pm", "14:00", "7" → "HH:MM" for a time field; null when it is not a time. */
function clock(text) {
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/.exec(text.trim().toLowerCase());
  if (!m) return null;
  const hour = (Number(m[1]) % (m[3] ? 12 : 24)) + (m[3] === 'pm' ? 12 : 0);
  const minute = Number(m[2] ?? 0);
  return Number(m[1]) <= 23 && minute <= 59 ? `${two(hour)}:${two(minute)}` : null;
}

/**
 * A schedule as the Mac shows it, as the form's choices: { kind: 'days', days, time }, { kind: 'every',
 * minutes }, { kind: 'once' } or { kind: 'custom', text } for one written in a way the form has no field for.
 */
export function readRhythm(display) {
  const text = String(display ?? '').trim();
  const lower = text.toLowerCase();
  if (/^once\b/.test(lower)) return { kind: 'once' };
  const every = /^every (\d+)m$/.exec(lower);
  if (every && EVERY.includes(Number(every[1]))) return { kind: 'every', minutes: Number(every[1]) };
  const m = /^(?:every\s+)?(day|daily|weekdays?|weekends?|(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\s*(?:,|and|&)?\s*)+)\s+(?:at\s+)?(.+)$/.exec(lower);
  const time = m && clock(m[2]);
  if (!time) return { kind: 'custom', text };
  const days = /^da/.test(m[1]) ? DAYS : /^weekday/.test(m[1]) ? WEEK : /^weekend/.test(m[1]) ? WEEKEND : DAYS.filter((d) => m[1].match(/mon|tue|wed|thu|fri|sat|sun/g).includes(d));
  return { kind: 'days', days: [...days], time };
}

/** The form's choices in the words the Mac reads; '' while something is still to be chosen. */
export function writeRhythm({ kind, days = [], time, minutes, at, text }) {
  if (kind === 'every') return `every ${minutes}m`;
  if (kind === 'once') {
    const when = new Date(at || NaN);
    return Number.isNaN(when.getTime()) ? '' : when.toISOString(); // the exact moment, whatever zone the Mac is in
  }
  if (kind === 'custom') return String(text ?? '').trim();
  if (!days.length || !time) return '';
  const which = same(days, DAYS) ? 'every day' : same(days, WEEK) ? 'weekdays' : same(days, WEEKEND) ? 'weekends' : DAYS.filter((d) => days.includes(d)).join(',');
  return `${which} at ${time}`;
}

const span = (minutes) => (minutes < 60 ? `${minutes} minutes` : minutes === 60 ? 'hour' : `${minutes / 60} hours`);
export const everyLabel = (minutes) => `Every ${span(minutes)}`;

/** A job's schedule as people say it: "Every day, 09:00", "Mon, Wed, 14:00", "Every 2 hours", "Once". */
export function rhythmLabel(display) {
  const r = readRhythm(display);
  if (r.kind === 'once') return 'Once';
  if (r.kind === 'every') return everyLabel(r.minutes);
  if (r.kind === 'custom') return r.text;
  const which = same(r.days, DAYS) ? 'Every day' : same(r.days, WEEK) ? 'Weekdays' : same(r.days, WEEKEND) ? 'Weekends' : r.days.map((d) => SHORT[d]).join(', ');
  return `${which}, ${r.time}`;
}

/**
 * How a run went: { key, word, tone, icon }. A run that answered but had actions refused is not simply
 * done: it is said in amber, with how many.
 */
export function runResult(run) {
  const refused = /^(\d+) actions? (?:was|were) refused/.exec(run?.error ?? run?.note ?? '')?.[1];
  const count = refused && `${refused} refused`;
  if (!run.ok) return { key: 'failed', word: count ? `Failed, ${count}` : 'Failed', tone: 'danger', icon: 'cross' };
  if (run.note) return { key: 'partly', word: count ? `Done, ${count}` : 'Done, with a note', tone: 'warning', icon: 'alert' };
  if (run.silent) return { key: 'quiet', word: 'Nothing to report', tone: '', icon: 'check' };
  return { key: 'done', word: 'Done', tone: 'success', icon: 'check' };
}

/** What a run left, from its files' kinds: "2 videos, 4 other files", or `brief`, its videos alone when it made any. '' for none. */
export function leftBehind(mimes, brief = false) {
  if (!Array.isArray(mimes) || !mimes.length) return '';
  const videos = mimes.filter((m) => /^video\//.test(m)).length;
  const others = mimes.length - videos;
  const some = (n, one) => n > 0 && `${n} ${one}${n === 1 ? '' : 's'}`;
  return [some(videos, 'video'), !(brief && videos) && some(others, videos ? 'other file' : 'file')].filter(Boolean).join(', ');
}
