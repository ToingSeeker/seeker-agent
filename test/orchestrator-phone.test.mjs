// Orchestrator mode on the phone: what the dashboard card is sent, retrying a failed task, and the pushes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Agent } from '../src/agent.mjs';
import { runCommand } from '../src/commands.mjs';
import { DEFAULTS } from '../src/config.mjs';
import { orchMeta } from '../src/crew.mjs';
import { bindProjects, orchProjects, parsePlan } from '../src/orchestrator.mjs';
import { Permissions } from '../src/permissions.mjs';
import { createProvider } from '../src/providers.mjs';
import { Workspace } from '../src/remote.mjs';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-orch-phone-')));
const plain = new Proxy({}, { get: () => (x) => String(x) });
const quietUi = () => new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? plain : () => {}) });
const planBlock = (plan) => `Plan.\n\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``;
const say = (content) => [{ message: { content }, done: true, prompt_eval_count: 10, eval_count: 5 }];

async function scriptedServer(replies) {
  const chats = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
      chats.push(JSON.parse(body));
      const next = replies.shift() ?? say('(script ran out)');
      res.writeHead(200, { 'content-type': 'application/x-ndjson' }).end(next.map((c) => JSON.stringify(c)).join('\n'));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, chats, host: `http://127.0.0.1:${server.address().port}` };
}

function makeAgent(host, cwd, extra = {}) {
  const config = { ...DEFAULTS, host, model: 'lead', orchTiers: 'easy=m-easy,normal=m-normal,hard=m-hard', orchAttempts: 1, review: false, checkpoints: false, bundledSkills: false, ...extra };
  const permissions = new Permissions({ mode: 'auto', cwd, ask: null });
  return new Agent({ config, ui: quietUi(), permissions, provider: createProvider('ollama', config), info: { tools: true, thinking: false, context: null }, cwd });
}

test('orchMeta: nothing without an orchestration; the plan to approve while planning; tasks, attempts and cost after', async () => {
  const cwd = tmp();
  assert.equal(orchMeta({ orch: null }), null);
  const planning = { orch: { goal: 'g', state: 'planning' }, busy: false, cwd, config: { ...DEFAULTS }, messages: [{ role: 'assistant', content: 'Thinking it over.' }] };
  assert.deepEqual(orchMeta(planning), { goal: 'g', state: 'planning', startedAt: null, endedAt: null, plan: null, planError: 'The answer has no ```json block with the plan.' });
  planning.messages.push({ role: 'assistant', content: planBlock({ workers: 2, tasks: [{ id: 't1', title: 'a', tier: 'easy', check: 'npm test' }, { id: 't2', title: 'b', depends_on: ['t1'] }] }) });
  const shown = orchMeta(planning);
  assert.equal(shown.workers, 2);
  assert.deepEqual(shown.plan, [
    { id: 't1', title: 'a', project: path.basename(cwd), tier: 'easy', check: 'npm test', deps: [] },
    { id: 't2', title: 'b', project: path.basename(cwd), tier: 'normal', check: '', deps: ['t1'] },
  ]);
  assert.equal(orchMeta({ ...planning, busy: true }).plan, null, 'not read while the lead is still writing');

  const { server, host } = await scriptedServer([say('Did t1.'), say('Did t2.'), say('Report.')]);
  const agent = makeAgent(host, cwd);
  agent.orch = { goal: 'g', state: 'approved', plan: parsePlan(planBlock({ tasks: [{ id: 't1', title: 'one', tier: 'easy', check: 'false' }, { id: 't2', title: 'two', tier: 'hard' }] })) };
  try {
    await agent.runTurn('Run the approved orchestration for: g');
  } finally {
    server.close();
  }
  const meta = orchMeta(agent);
  assert.equal(meta.state, 'done');
  assert.ok(meta.startedAt <= meta.endedAt);
  assert.deepEqual(meta.counts, { pending: 0, active: 0, done: 1, failed: 1, blocked: 0 });
  const [one, two] = meta.tasks;
  assert.deepEqual([one.status, one.model, one.tier, one.check, one.worker], ['failed', 'm-easy', 'easy', 'false', null]);
  assert.deepEqual(one.attempts.map((a) => [a.model, a.status, a.check.ok]), [['m-easy', 'completed', false]]);
  assert.match(one.attempts[0].check.output, /exit code 1/);
  assert.deepEqual([two.status, two.model], ['done', 'm-hard']);
  assert.match(meta.spent, /tokens/);
  assert.equal(meta.projects.length, 1);
});

test('/orch retry: a failed task goes back with the note, the done ones stay done, and what waited for it runs', async () => {
  const cwd = tmp();
  const { server, chats, host } = await scriptedServer([say('Did nothing.'), say('Report one.'), say('Now it is there.'), say('t2 done.'), say('Report two.')]);
  const agent = makeAgent(host, cwd);
  const pushes = [];
  agent.onOrch = (event) => pushes.push(event.kind === 'failed' ? `failed ${event.task.id}` : `${event.kind} ${event.project}`);
  agent.orch = { goal: 'g', state: 'approved', plan: bindProjects(parsePlan(planBlock({ tasks: [{ id: 't1', title: 'make ok', tier: 'easy', check: 'test -f ok' }, { id: 't2', title: 'after', depends_on: ['t1'] }] })), orchProjects(agent.config, cwd)) };
  try {
    await agent.runTurn('Run the approved orchestration for: g');
    assert.deepEqual(agent.board.tasks.map((t) => agent.board.statusOf(t)), ['failed', 'blocked']);
    assert.deepEqual(pushes, ['failed t1'], 'the user hears of the failure');

    const said = [];
    const ui = new Proxy({}, { get: (_, key) => (key === 'notice' || key === 'warn' ? (text) => said.push(text) : key === 'c' ? plain : key === 'screen' ? undefined : () => {}) });
    const ctx = { agent, ui, term: null, config: agent.config, permissions: agent.permissions, session: null, hub: null };
    assert.equal((await runCommand('/orch retry t9', ctx))?.prompt, undefined);
    assert.match(said.at(-1), /No task "t9"/);
    const next = await runCommand('/orch retry t1 the file is called ok, no extension', ctx);
    assert.deepEqual(next, { prompt: 'Run the approved orchestration again for: g (t1 is retried)', label: '/orch retry t1' });
    assert.match(agent.board.tasks[0].detail, /Note from the user for this try: the file is called ok, no extension/);
    fs.writeFileSync(path.join(cwd, 'ok'), ''); // what the worker would do this time
    await agent.runTurn(next.prompt);
  } finally {
    server.close();
  }
  assert.deepEqual(agent.board.tasks.map((t) => t.status), ['done', 'done']);
  assert.match(chats[2].messages.at(-1).content, /Note from the user for this try/, 'the worker is given the note');
  assert.deepEqual(pushes, ['failed t1', `project-done ${path.basename(cwd)}`]);
  assert.equal(agent.orch.state, 'done');

  // Before any run is finished, "retry" is just the start of a goal.
  agent.orch = null;
  const ui = new Proxy({}, { get: (_, key) => (key === 'c' ? plain : key === 'screen' ? undefined : () => {}) });
  const ctx = { agent, ui, term: null, config: agent.config, permissions: agent.permissions, session: null, hub: null };
  assert.match((await runCommand('/orch retry the failed uploads', ctx)).prompt, /goal: retry the failed uploads/);
});

test('the pushes: a failed task asks for the user, a finished project says so', () => {
  const sent = [];
  const ws = { id: 'w1', name: 'shop', daemon: { notify: (payload, kind) => sent.push({ ...payload, kind }) } };
  Workspace.prototype.orchEvent.call(ws, { kind: 'failed', task: { id: 't5', title: 'key the limiter', project: 'api', attempts: [{ model: 'sonnet' }, { model: 'opus' }] } });
  Workspace.prototype.orchEvent.call(ws, { kind: 'project-done', project: 'web', done: 3 });
  assert.deepEqual(
    sent.map((p) => [p.title, p.kind, p.url]),
    [
      ['shop: api t5 needs you', 'error', '/#v=session:w1'],
      ['shop: web done ✓', 'done', '/#v=session:w1'],
    ],
  );
  assert.match(sent[0].body, /failed after 2 attempt\(s\) \(last on opus\)/);
});

test('the phone app: /orch in the / menu, and the dashboard card with approve, stop and retry', () => {
  const app = fs.readFileSync(new URL('../remote-server/public/app.js', import.meta.url), 'utf8');
  assert.match(app, /name: '\/orch', about: [^\n]*run: fill\('\/orch'\)/);
  assert.match(app, /name: '\/orch go', about: [^\n]*run: run\('\/orch go'\)/);
  assert.match(app, /orchEntry\(meta\), queuedEntry/, 'the card is in the timeline');
  for (const piece of [/say\('\/orch go'\)\ }, 'Approve & run'\)/, /say\('\/orch off'\) }, 'Cancel'\)/, /command\('stop_helper', \{ ws: meta.id, helper: t.worker.id \}\)/, /say\(`\/orch retry \$\{t.id\}`\) }, 'Retry'\)/]) assert.match(app, piece);
  const css = fs.readFileSync(new URL('../remote-server/public/style.css', import.meta.url), 'utf8');
  for (const rule of ['.ev.orch', '.orch-bar', '.orch-task', '.orch-pill.tier-hard']) assert.ok(css.includes(rule), `${rule} is styled`);
});
