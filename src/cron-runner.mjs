// Runs scheduled jobs (see cron.mjs): each in a fresh session of its own, with
// nobody to ask, so it may read freely but changes files only if the job allows
// it, and never runs a risky command. A read-only run that had something refused
// is recorded as failed, saying where the job's setting is changed; a run that
// may change files and still answered is recorded as done, with a note of what
// was refused (its work is in its folder; a refused extra does not undo it).
import fs from 'node:fs';
import { Agent } from './agent.mjs';
import { isSilent, jobPrompt, readJobs, recordRun, reportStart, takeDueJobs } from './cron.mjs';
import { Permissions } from './permissions.mjs';
import { createProvider } from './providers.mjs';
import { loadSkills } from './skills.mjs';

// What a job's session never gets: it must not schedule more jobs, wait for an answer, or
// write to memory and skills with nobody there to see it.
const WITHHELD = ['cronjob_manage', 'ask_user', 'memory', 'skill_manage'];

// Where the user turns on changes for a job: said to the model when an action is refused, and in the
// run's error, so the reply points at the setting instead of at --yolo (which a job cannot use).
const ALLOW_HOW = (job) => `on the phone: Schedule → ${job.name} → May change files; in the terminal: /cron changes ${job.id} on`;

/** What the model is told when an action of this job is refused, since nobody can approve it. */
export function refusalReason(job) {
  return job.allow_changes
    ? 'Refused: this scheduled run has nobody to approve it, and this action needs approval (a risky command, or a file outside the job\'s folder). Do not try another way; finish what you can and say in your reply what was refused.'
    : `Refused: this scheduled job is read-only, so it cannot write files or run commands that change anything. Do not try another way; finish what you can, and say in your reply that the user can let this job change files (${ALLOW_HOW(job)}).`;
}

/** What is said about a run's refused actions: its error when read-only, its note when it may change files. */
export function refusalError(job, count) {
  const what = `${count} action${count === 1 ? ' was' : 's were'} refused`;
  return job.allow_changes ? `${what}: risky commands and files outside ${job.workdir} need someone to approve them` : `${what}: the job is read-only. Let it change files ${ALLOW_HOW(job)}`;
}

/**
 * Where the report starts in a run's reply, when the engine sent its whole run as one text (Claude Code
 * does): past what it said between its steps. Null when that is not known, or what follows the last step
 * is only a word or two, the report having come before it; the reply's own shape is then read instead.
 */
export function knownReport(reply, answer) {
  if (!answer || answer.content.trim() !== reply) return null;
  const at = Math.max(0, answer.reportAt - (answer.content.length - answer.content.trimStart().length));
  return at > 0 && reply.slice(at).trim().length < 80 ? null : at;
}

/**
 * Runs one job to completion. `report` is the reply without what was said between its steps.
 * @returns {Promise<{ job: object, reply: string, report: string, error: string|null, note: string|null, silent: boolean, file: string }>}
 */
export async function runJob(job, { config, info, now = new Date() }) {
  const errors = [];
  const quiet = new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'error' ? (text) => errors.push(String(text).trim()) : key === 'c' ? new Proxy({}, { get: () => (t) => t }) : () => {}) });
  let reply = '';
  let error = null;
  let note = null;
  let reportAt = null;
  try {
    if (!fs.existsSync(job.workdir)) throw new Error(`its folder ${job.workdir} no longer exists`);
    // 'auto' still asks about risky commands, and with nobody to ask, those are refused.
    const permissions = new Permissions({ mode: job.allow_changes ? 'auto' : 'ask', cwd: job.workdir, ask: null, unattended: refusalReason(job) });
    const provider = createProvider(config.provider, config);
    const agent = new Agent({ config: { ...config, review: false }, ui: quiet, permissions, provider, info: info ?? (await provider.describe(config.model)), cwd: job.workdir });
    agent.allowReview = false;
    agent.withheld = new Set(WITHHELD);
    const skills = loadSkills(job.workdir, config.skillDirs, { bundled: config.bundledSkills !== false });
    await agent.runTurn(jobPrompt(job, now, (name) => skills.find((s) => s.name === name)?.body ?? null));
    reply = ([...agent.messages].reverse().find((m) => m.role === 'assistant' && m.content?.trim())?.content ?? '').trim();
    reportAt = knownReport(reply, agent.lastAnswer);
    if (errors.length) error = errors.join('; ').replace(/^Error:\s*/, '');
    else if (!reply) error = 'the model returned nothing';
    else if (permissions.refusals && job.allow_changes) note = refusalError(job, permissions.refusals);
    else if (permissions.refusals) error = refusalError(job, permissions.refusals);
  } catch (err) {
    error = err.message;
  }
  if (error) note = null;
  const file = recordRun(job, { reply, reportAt, error, note, now });
  // A failed run is always reported; a quiet success is not, unless something was refused.
  return { job, reply, report: reply.slice(reportAt ?? reportStart(reply)), error, note, silent: !error && !note && isSilent(reply), file };
}

/**
 * Runs every job that is due, one after another, handing each result to `deliver`.
 * @param {{ config: object, info?: object, deliver?: (result: object) => void, now?: Date }} opts
 * @returns {Promise<object[]>} the results
 */
export async function tick({ config, info, deliver = () => {}, now = new Date() }) {
  const results = [];
  for (const job of takeDueJobs(now)) {
    const result = await runJob(job, { config, info, now });
    results.push(result);
    try {
      deliver(result);
    } catch {}
  }
  return results;
}

/** Runs one job now, outside its schedule. */
export async function runNow(jobId, opts) {
  const job = readJobs().find((j) => j.id === jobId);
  if (!job) return null;
  return runJob(job, opts);
}
