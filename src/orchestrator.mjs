// Orchestrator mode (/orch <goal>): the lead plans and judges, workers do the work, and code, not a
// model's word, decides when a task is done.
//
//   1. Plan.     /orch <goal> turns plan mode on. The lead looks around and answers with a plan for the
//                user, and at its end the same plan as a ```json block: each task with a tier (easy,
//                normal, hard), the command that checks it, and the tasks it waits for.
//   2. Approve.  /orch go (or /plan go) reads that block. A plan that does not parse is not run: the lead
//                is asked to write it again.
//   3. Work.     runOrchestration, not the model, carries the plan out. Each ready task goes to a worker on
//                the model of its tier (orchTiers). When the worker is done, its check runs through the usual
//                approval for commands. A failed check is tried again with the error; the next try after
//                that goes one tier up. After orchAttempts tries the task fails and what waits for it is blocked.
//   4. Report.   The lead is given the results and reports in a turn that may only look (ORCH_LOOKING): the
//                orchestrator never changes a file itself.
//
// Across projects: a task may name a project, one of the current folder and the folders in
// orchProjects. Its worker works there, with that project's instructions and memory, its check runs
// there, and a change it would make to a file outside that folder is refused (Agent.runWorker).
//
// Imports nothing of SEEKER's own: config.mjs reads its settings with parseTiers and parseProjects.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TIERS = ['easy', 'normal', 'hard'];
export const ORCH_ATTEMPTS = 3;
const MAX_CHECK = 400; // characters of a check command
const CHECK_TAIL = 3000; // characters of a failed check's output passed on

// The model of each tier when orchTiers leaves it out, by the provider the conversation is on. Elsewhere
// every tier runs where helpers run (subagentModel, else the conversation's model).
const DEFAULT_TIERS = {
  'claude-code': { easy: 'haiku', normal: 'sonnet', hard: 'opus' },
  anthropic: { easy: 'claude-haiku-5-5', normal: 'claude-sonnet-5-5', hard: 'claude-opus-5-5' },
};

/** The orchTiers setting as typed ("easy=haiku, hard=opus"), normalised; undefined when it is not valid. */
export function parseTiers(value) {
  const text = String(value ?? '').trim();
  if (['', 'default', 'none', 'off', '-'].includes(text.toLowerCase())) return '';
  const set = {};
  for (const part of text.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(easy|normal|hard)\s*=\s*(\S+)$/i.exec(part);
    if (!m) return undefined;
    set[m[1].toLowerCase()] = m[2];
  }
  return TIERS.filter((t) => set[t]).map((t) => `${t}=${set[t]}`).join(',');
}

const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);

/** The orchProjects setting as typed: folders, comma separated ("none" to clear). */
export function parseProjects(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  const text = String(value ?? '').trim();
  if (['', 'none', 'off', '-'].includes(text.toLowerCase())) return [];
  return [...new Set(text.split(',').map((p) => p.trim()).filter(Boolean))];
}

/**
 * The projects an orchestration may work in, by name: the current folder first, then every folder in
 * orchProjects that exists. A name is the folder's own; two with the same name are told apart by their
 * path under the home folder.
 * @returns {{ name: string, path: string }[]}
 */
export function orchProjects(config, cwd) {
  const found = [];
  const seen = new Set();
  for (const raw of [cwd, ...parseProjects(config?.orchProjects)]) {
    let dir;
    try {
      dir = fs.realpathSync(path.resolve(cwd, expandHome(raw)));
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (seen.has(dir)) continue;
    seen.add(dir);
    const base = path.basename(dir);
    const name = found.some((p) => p.name === base) ? path.relative(os.homedir(), dir) || base : base;
    found.push({ name, path: dir });
  }
  return found;
}

/**
 * Gives every task of a plan its project's folder (`cwd`), the current folder when it names none.
 * Throws when a task names a project SEEKER may not work in.
 */
export function bindProjects(plan, projects) {
  for (const task of plan.tasks) {
    const asked = task.project;
    let project = projects[0];
    if (asked) {
      const full = path.resolve(expandHome(asked));
      project = projects.find((p) => p.name === asked || p.path === full || p.path === safeReal(full));
      if (!project) throw new Error(`Task ${task.id}: the project "${asked}" is not one SEEKER may work in. The projects are: ${projects.map((p) => p.name).join(', ')}. Others are added with the orchProjects setting.`);
    }
    task.project = project.name;
    task.cwd = project.path;
  }
  return plan;
}

function safeReal(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** The model for each tier: "model", "provider:model", or '' for where helpers run. */
export function tierModels(config, providerId) {
  const set = Object.fromEntries(String(parseTiers(config?.orchTiers) ?? '').split(',').filter(Boolean).map((p) => p.split('=')));
  const base = DEFAULT_TIERS[providerId] ?? {};
  return Object.fromEntries(TIERS.map((t) => [t, set[t] ?? base[t] ?? '']));
}

/** The tier a task's attempt runs on (0-based): two tries on its own tier, then one tier up for every two more. */
export function tierAt(tier, attempt) {
  const start = Math.max(0, TIERS.indexOf(tier));
  return TIERS[Math.min(TIERS.length - 1, start + Math.floor(attempt / 2))];
}

/** What the lead is asked first: look, and propose the plan, for the user and as JSON for the code that runs it. */
export function orchPlanPrompt(goal, projects = []) {
  const where =
    projects.length > 1
      ? `\n\nThe work may span these projects. Give each task a "project": one of these names (leave it out for the first, the current folder). Look into each with the read-only tools before planning; every project has its own instructions file and conventions, which its workers follow.\n${projects.map((p) => `- ${p.name}: ${p.path}`).join('\n')}`
      : '';
  return `You are the orchestrator for this goal: ${goal}${where}

You plan and judge; workers do the work, and you never change a file yourself. Look at what you need first, with the read-only tools. Then answer with the plan for the user, and stop:
- The tasks in order. Each is a piece one worker can finish and check. A worker knows nothing of this conversation, so its "detail" names the files, the approach and what not to touch.
- A tier for each task, which picks the worker's model: "easy" (small, mechanical), "normal" (ordinary work), "hard" (subtle or risky). A task whose check keeps failing is moved up a tier by itself.
- A "check" for each task where one exists: a shell command that exits 0 only when the task is done right (a test file, a build, a grep). It runs after the worker is done, in the project folder; the task counts as done only if it passes. Leave it out only when nothing can be checked by a command.
- "depends_on": the ids of earlier tasks that must be done first.
- How many workers run side by side ("workers", 1 to 3 usually): no more than the tasks that can run at the same time. Workers in one project share its folder, so tasks that change the same files must wait for each other. A worker can change files only in its task's project.

End your answer with the plan as one \`\`\`json block, exactly in this shape:
\`\`\`json
{"workers": 2, "tasks": [{"id": "t1", "title": "…", "detail": "…", "project": "${projects[0]?.name ?? 'name'}", "tier": "easy", "check": "npm test -- test/x.test.mjs", "depends_on": []}]}
\`\`\`
Do not start any work: the user approves the plan first.`;
}

/**
 * The plan in the lead's answer: the last ```json block holding { workers, tasks }. Throws with what is
 * wrong, in words the lead can act on.
 * @returns {{ workers: number, tasks: { id: string, title: string, detail: string, tier: string, check: string, depends_on: string[] }[] }}
 */
export function parsePlan(text) {
  const blocks = [...String(text ?? '').matchAll(/```json\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  if (!blocks.length) throw new Error('The answer has no ```json block with the plan.');
  let plan;
  try {
    plan = JSON.parse(blocks.at(-1));
  } catch (err) {
    throw new Error(`The plan's JSON does not parse: ${err.message}`);
  }
  const list = plan?.tasks;
  if (!Array.isArray(list) || !list.length) throw new Error('The plan has no "tasks".');
  const tasks = list.map((t, i) => {
    const id = String(t?.id ?? `t${i + 1}`).trim();
    const tier = String(t?.tier ?? 'normal').trim().toLowerCase();
    if (!TIERS.includes(tier)) throw new Error(`Task ${id}: "tier" must be easy, normal or hard, not ${JSON.stringify(t?.tier)}.`);
    const check = String(t?.check ?? '').trim();
    if (check.length > MAX_CHECK) throw new Error(`Task ${id}: the check is longer than ${MAX_CHECK} characters.`);
    if (/[\r\n]/.test(check)) throw new Error(`Task ${id}: the check must be one line.`);
    const deps = t?.depends_on ?? [];
    return { id, title: String(t?.title ?? '').trim(), detail: String(t?.detail ?? '').trim(), project: String(t?.project ?? '').trim(), tier, check, depends_on: Array.isArray(deps) ? deps.map(String) : String(deps).split(',') };
  });
  const workers = Math.floor(Number(plan.workers ?? 1));
  return { workers: workers >= 1 ? workers : 1, tasks };
}

/** The plan as the user sees it once approved: every task with its tier and the command that checks it. */
export function describePlan(plan) {
  const many = new Set(plan.tasks.map((t) => t.project)).size > 1;
  return plan.tasks.map((t) => `  ${t.id} [${t.tier}] ${many ? `${t.project}: ` : ''}${t.title}${t.depends_on.length ? ` (after ${t.depends_on.join(', ')})` : ''}\n      check: ${t.check || 'none'}`).join('\n');
}

/** What a worker is told: its one task, and what went wrong the last time if it is a retry. */
function workerPrompt(task, board, { cwd, feedback }) {
  const lines = [`You are a worker for an orchestrator, in ${cwd}. Do this one task and nothing else.`, '', board.brief(task)];
  if (task.check) lines.push('', `When you are done, the orchestrator runs \`${task.check}\` in ${cwd}; the task counts as done only if it exits 0. Run it yourself before you finish.`);
  if (feedback) lines.push('', `An earlier attempt at this task did not pass. The files are as it left them; find what is wrong and fix it.\n${feedback}`);
  lines.push('', 'Finish with a short report: what you did, which files you changed, what you checked.');
  return lines.join('\n');
}

/** The end of a check's output, where the error usually is. */
function tail(text) {
  const all = String(text ?? '').trim();
  return all.length <= CHECK_TAIL ? all : `… ${all.slice(-CHECK_TAIL)}`;
}

/**
 * Carries an approved plan out. `agent` supplies the board, the workers (runWorker) and the checks
 * (runCheck); `ui` gets a line for every step. Resolves when no task is left that could run, the user
 * stops it, or the helpers' budget runs out.
 */
export async function runOrchestration({ agent, plan, signal, ui }) {
  const board = agent.board;
  const attempts = Math.max(1, Math.floor(Number(agent.config.orchAttempts)) || ORCH_ATTEMPTS);
  const models = tierModels(agent.config, agent.provider?.id);
  const line = (text) => ui.toolLine?.(text);
  // What the user is told even when they are not watching (a push on the phone): a task that failed for good,
  // and a project whose tasks are all done.
  const emit = (event) => {
    try {
      agent.onOrch?.(event);
    } catch {}
  };
  const finish = (task, lane, ok, result) => {
    board.finish(task.id, lane, ok, result);
    if (!ok && !stopped()) emit({ kind: 'failed', task });
    const mine = board.tasks.filter((t) => t.project === task.project);
    if (ok && mine.every((t) => t.status === 'done')) emit({ kind: 'project-done', project: task.project ?? '', done: mine.length });
    return task;
  };
  const stopped = () => signal?.aborted || Boolean(agent.budgetStop);

  async function runTask(task, lane) {
    const cwd = task.cwd ?? agent.cwd;
    task.attempts = [];
    let feedback = '';
    for (let n = 0; n < attempts; n++) {
      if (stopped()) return finish(task, lane, false, agent.budgetStop ?? 'Stopped by the user.');
      const tier = tierAt(task.tier, n);
      const worker = await agent.runWorker({ prompt: workerPrompt(task, board, { cwd, feedback }), label: `${task.id} ${task.title}`, model: models[tier], name: lane, cwd });
      const record = { tier, model: worker.model, status: worker.status, spent: worker.spent, check: null };
      task.attempts.push(record);
      task.model = worker.model;
      agent.orchChanged?.();
      if (worker.status !== 'completed') {
        // Stopped by the user or the budget: not a reason to try again.
        if (stopped() || /stopped/.test(worker.status)) return finish(task, lane, false, `${lane} was ${worker.status} on ${worker.model}.`);
        feedback = `Attempt ${n + 1} (${worker.model}) ended without finishing: ${worker.status}.`;
        line(`${task.id}: attempt ${n + 1} on ${worker.model} ${worker.status}`);
        continue;
      }
      if (!task.check) {
        line(`${task.id} done on ${worker.model} (no check)`);
        return finish(task, lane, true, `${worker.report}\n\n(No check was set for this task; the result is the worker's own report.)`);
      }
      const check = await agent.runCheck(task.check, { cwd, signal });
      record.check = { ok: check.ok, output: tail(check.output) };
      agent.orchChanged?.();
      if (check.ok) {
        line(`${task.id} done on ${worker.model}: \`${task.check}\` passed`);
        return finish(task, lane, true, `${worker.report}\n\nCheck passed: \`${task.check}\` (attempt ${n + 1}, ${worker.model}).`);
      }
      if (check.refused) return finish(task, lane, false, `The check \`${task.check}\` was not run: ${check.output}`);
      line(`${task.id}: \`${task.check}\` failed after attempt ${n + 1} on ${worker.model}`);
      feedback = `Attempt ${n + 1} (${worker.model}) reported:\n${worker.report}\n\nThen \`${task.check}\` failed:\n${tail(check.output)}`;
    }
    return finish(task, lane, false, `Failed after ${attempts} attempt(s).\n${feedback}`);
  }

  async function lane(index) {
    const name = `worker ${index + 1}`;
    for (;;) {
      if (stopped()) return;
      const task = await board.next(name, signal);
      if (!task) return;
      try {
        await runTask(task, name);
      } catch (err) {
        if (task.status === 'active') finish(task, name, false, `The orchestrator hit an error: ${err.message}`);
      }
      agent.orchChanged?.();
    }
  }

  const count = Math.max(1, Math.min(plan.workers, plan.tasks.length, Math.floor(Number(agent.config.maxHelpers)) || plan.workers));
  await Promise.all(Array.from({ length: count }, (_, i) => lane(i)));
  for (const task of board.tasks) if (task.status === 'active') board.release(task.owner, 'Stopped before it finished.');
  return board.counts();
}

/** The results as the lead is given them for its report. */
export function orchReport(goal, board, { budgetStop = null, interrupted = false } = {}) {
  const rows = board.tasks.map((t) => {
    const tries = (t.attempts ?? []).map((a, i) => `attempt ${i + 1}: ${a.model} (${a.tier}) ${a.status}${a.check ? `, check ${a.check.ok ? 'passed' : 'failed'}` : ''}`).join('; ');
    return `### ${t.id} ${t.project ? `[${t.project}] ` : ''}${t.title} — ${board.statusOf(t)}\n${tries ? `${tries}\n` : ''}${t.result || '(no result)'}`;
  });
  const why = budgetStop ? `\n\n${budgetStop}` : interrupted ? '\n\nThe user stopped the orchestration before it finished.' : '';
  return `The orchestration for "${goal}" has run. Results, task by task (a worker's report is its own word; "check passed" was run by SEEKER):\n\n${rows.join('\n\n')}${why}

Now report to the user. You may only look in this turn: read files and diffs to confirm what matters, but change nothing. Say for each task what came of it (done, failed, blocked) and on which model, what was checked and how, what failed and why, and what nobody checked. Suggest what the user should decide about any failed task.`;
}

/** Shown with /orch on its own. */
export const ORCH_HELP = '  /orch <goal> plans the work for workers on models by difficulty, each task with a check; nothing is changed.\n  /orch go runs the approved plan: code runs every check, retries and moves a failing task up a tier. /orch off cancels.\n  /orch retry <task> [note] tries a failed task again, with your note; what waited for it follows.';
