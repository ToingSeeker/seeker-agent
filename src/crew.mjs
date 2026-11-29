// The helpers at work for the message SEEKER is answering, as the user sees them: a panel above the
// input box in the terminal, and a card in the phone's timeline with a stop button for each.
//
// Both are drawn from the lead agent's `crew` (src/agent.mjs): who each helper is, what it is on (a
// worker's task on the board), how it ended, and what it has spent (src/budget.mjs).
import { spawnSync } from 'node:child_process';
import { describeBudget, describeSpent, parseBudget } from './budget.mjs';
import { bindProjects, orchProjects, parsePlan } from './orchestrator.mjs';
import { truncate } from './text.mjs';

const MAX_ROWS = 6;
const MARK = { running: '◐', completed: '✓' };

const seconds = (entry, now) => Math.max(0, Math.round(((entry.endedAt ?? now) - entry.startedAt) / 1000));
const duration = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);

/** What a helper is on: a worker's task on the board, else the job it was given. */
function doing(entry, board) {
  const task = board?.tasks.find((t) => t.status === 'active' && t.owner === entry.name);
  return task ? `${task.id} ${task.title}` : entry.description;
}

/** Whether there is anything to show: helpers have run during the message being answered. */
export const crewShown = (agent) => Boolean(agent?.crew?.length) && (Boolean(agent.controller) || agent.crew.some((e) => e.status === 'running'));

/** The panel rows for the terminal; none when no helper has run in this message. */
export function crewRows(agent, width, c, now = Date.now()) {
  if (!crewShown(agent)) return [];
  const crew = agent.crew;
  const running = crew.filter((e) => e.status === 'running').length;
  const budget = parseBudget(agent.config?.swarmBudget);
  const head = [`helpers: ${running} running, ${crew.length - running} finished`, describeSpent(agent.helperSpent)];
  if (budget) head.push(`budget ${describeBudget(budget)}`);
  const rows = [`  ${c.dim(truncate(head.join(' · '), width - 2))}`];
  // Running helpers first, then the most recent of the finished ones.
  const shown = [...crew.filter((e) => e.status === 'running'), ...crew.filter((e) => e.status !== 'running').reverse()].slice(0, MAX_ROWS);
  for (const entry of shown) {
    const mark = entry.status === 'running' ? c.accent(MARK.running) : entry.status === 'completed' ? c.green(MARK.completed) : c.yellow('!');
    const state = entry.status === 'running' ? '' : ` ${entry.status}`;
    const tail = ` · ${describeSpent(entry.spent)} · ${duration(seconds(entry, now))}${state}`;
    const name = `${entry.name} `;
    const room = Math.max(8, width - 6 - name.length - tail.length);
    rows.push(`  ${mark} ${c.bold(name)}${truncate(doing(entry, agent.board), room)}${c.dim(tail)}`);
  }
  if (crew.length > shown.length) rows.push(`  ${c.dim(`… ${crew.length - shown.length} more`)}`);
  return rows;
}

/** The crew as the phone gets it, in the workspace summary; null when there is nothing to show. */
export function crewMeta(agent, now = Date.now()) {
  if (!crewShown(agent)) return null;
  const budget = parseBudget(agent.config?.swarmBudget);
  return {
    spent: describeSpent(agent.helperSpent),
    budget: budget ? describeBudget(budget) : null,
    stopped: agent.budgetStop ?? null,
    helpers: agent.crew.map((e) => ({ id: e.id, name: e.name, doing: doing(e, agent.board), status: e.status, spent: describeSpent(e.spent), seconds: seconds(e, now) })),
  };
}

// ── The orchestrator, as the phone shows it (src/orchestrator.mjs) ──────────────────────────────────
//
// While it is planned: the tasks of the plan the lead has proposed, once it parses, for the user to approve
// or cancel. While it runs and after: every task with its project, tier, model, check, the attempts made and
// how each ended, the running worker's crew id (to stop it), and what it all cost.

const BRANCH_TTL = 30_000;
const SHORT = 600;
const short = (text, max = SHORT) => {
  const all = String(text ?? '').trim();
  return all.length <= max ? all : `${all.slice(0, max)}…`;
};

/** The git branch a project folder is on, looked up at most every 30 seconds. */
function branchOf(cache, dir, now) {
  const hit = cache.get(dir);
  if (hit && now - hit.at < BRANCH_TTL) return hit.branch;
  const run = spawnSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 2000 });
  const branch = run.status === 0 ? run.stdout.trim() : null;
  cache.set(dir, { branch, at: now });
  return branch;
}

/** The orchestration for the phone's dashboard card; null when there is none. */
export function orchMeta(agent, now = Date.now()) {
  const orch = agent?.orch;
  if (!orch) return null;
  const budget = parseBudget(agent.config?.swarmBudget);
  const base = { goal: orch.goal, state: orch.state, startedAt: orch.startedAt ?? null, endedAt: orch.endedAt ?? null };
  if (orch.state === 'planning') {
    // The plan to approve: read from the lead's answer once it has one, and only while it is not still writing.
    if (agent.busy) return { ...base, plan: null };
    const answer = [...(agent.messages ?? [])].reverse().find((m) => m.role === 'assistant' && m.content?.trim())?.content ?? '';
    try {
      const plan = bindProjects(parsePlan(answer), orchProjects(agent.config, agent.cwd));
      return { ...base, workers: plan.workers, plan: plan.tasks.map((t) => ({ id: t.id, title: t.title, project: t.project, tier: t.tier, check: t.check, deps: t.depends_on })) };
    } catch (err) {
      return { ...base, plan: null, planError: answer ? err.message : null };
    }
  }
  const board = agent.board;
  const crew = agent.crew ?? [];
  agent.orchBranches ??= new Map();
  const dirs = new Map(board.tasks.map((t) => [t.project ?? '', t.cwd ?? agent.cwd]));
  const projects = [...dirs].map(([name, dir]) => ({ name, branch: dir ? branchOf(agent.orchBranches, dir, now) : null }));
  const tasks = board.tasks.map((t) => {
    const status = board.statusOf(t);
    const worker = status === 'active' ? crew.find((e) => e.status === 'running' && e.name === t.owner) : null;
    return {
      id: t.id,
      title: t.title,
      project: t.project ?? '',
      tier: t.tier ?? 'normal',
      model: t.model ?? null,
      status,
      check: t.check ?? '',
      deps: t.deps,
      worker: worker ? { id: worker.id, name: worker.name, seconds: seconds(worker, now) } : null,
      attempts: (t.attempts ?? []).map((a) => ({ tier: a.tier, model: a.model, status: a.status, spent: describeSpent(a.spent), check: a.check ? { ok: a.check.ok, output: short(a.check.output) } : null })),
      result: short(t.result),
    };
  });
  return { ...base, projects, tasks, counts: board.counts(), spent: describeSpent(orch.state === 'done' && orch.spent ? orch.spent : agent.helperSpent), budget: budget ? describeBudget(budget) : null, stopped: agent.budgetStop ?? null, running: crew.filter((e) => e.status === 'running').length };
}
