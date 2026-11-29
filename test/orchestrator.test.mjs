// Orchestrator mode: the plan as JSON, workers on models by tier, checks run by code, retries that
// move up a tier, and a lead that may only look while it reports.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Agent } from '../src/agent.mjs';
import { runCommand, runPhoneCommand } from '../src/commands.mjs';
import { DEFAULTS, SETTINGS } from '../src/config.mjs';
import { parsePlan, parseTiers, tierAt, tierModels } from '../src/orchestrator.mjs';
import { ORCH_LOOKING, Permissions } from '../src/permissions.mjs';
import { createProvider } from '../src/providers.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-orch-'));
const plain = new Proxy({}, { get: () => (x) => String(x) });
const quietUi = () => new Proxy({}, { get: (_, key) => (key === 'answerStream' ? () => ({ push() {}, flush() {} }) : key === 'c' ? plain : () => {}) });
const planBlock = (plan) => `Here is the plan.\n\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``;

test('tiers: the setting, the defaults per provider, and the climb after two failed tries', () => {
  assert.equal(parseTiers('hard=opus, easy = haiku'), 'easy=haiku,hard=opus');
  assert.equal(parseTiers('default'), '');
  assert.equal(parseTiers('easy=haiku,medium=x'), undefined);
  assert.equal(SETTINGS.orchTiers.parse('normal=ollama:qwen3'), 'normal=ollama:qwen3');
  assert.equal(SETTINGS.orchAttempts.parse('9'), undefined);

  assert.deepEqual(tierModels({ orchTiers: '' }, 'claude-code'), { easy: 'haiku', normal: 'sonnet', hard: 'opus' });
  assert.deepEqual(tierModels({ orchTiers: 'easy=ollama:qwen3' }, 'claude-code'), { easy: 'ollama:qwen3', normal: 'sonnet', hard: 'opus' });
  assert.deepEqual(tierModels({ orchTiers: '' }, 'ollama'), { easy: '', normal: '', hard: '' }, 'elsewhere: where helpers run');

  assert.deepEqual([0, 1, 2, 3, 4].map((n) => tierAt('easy', n)), ['easy', 'easy', 'normal', 'normal', 'hard']);
  assert.deepEqual([0, 1, 2].map((n) => tierAt('hard', n)), ['hard', 'hard', 'hard']);
});

test('parsePlan reads the last json block and says what is wrong with a bad one', () => {
  const plan = parsePlan(`${planBlock({ tasks: [{ id: 'x' }] })}\n\nRevised:\n${planBlock({ workers: 2, tasks: [{ id: 't1', title: 'a', tier: 'Easy', check: 'npm test' }, { id: 't2', title: 'b', depends_on: ['t1'] }] })}`);
  assert.equal(plan.workers, 2);
  assert.deepEqual(plan.tasks.map((t) => [t.id, t.tier, t.check, t.depends_on]), [['t1', 'easy', 'npm test', []], ['t2', 'normal', '', ['t1']]]);
  assert.throws(() => parsePlan('no plan here'), /no ```json block/);
  assert.throws(() => parsePlan('```json\n{nope}\n```'), /does not parse/);
  assert.throws(() => parsePlan(planBlock({ tasks: [] })), /no "tasks"/);
  assert.throws(() => parsePlan(planBlock({ tasks: [{ title: 'a', tier: 'medium' }] })), /easy, normal or hard/);
  assert.throws(() => parsePlan(planBlock({ tasks: [{ title: 'a', check: 'a\nb' }] })), /one line/);
});

function commandContext() {
  const said = [];
  const ui = new Proxy({}, { get: (_, key) => (key === 'notice' || key === 'warn' ? (text) => said.push(text) : key === 'c' ? plain : key === 'screen' ? undefined : () => {}) });
  const permissions = new Permissions({ mode: 'ask', cwd: tmp(), ask: null });
  const agent = { swarm: null, orch: null, messages: [] };
  return { said, permissions, agent, ctx: { agent, ui, term: null, config: { ...DEFAULTS }, permissions, session: null, hub: null } };
}

test('/orch plans in plan mode; /orch go runs only a plan that parses; /orch off and /plan off cancel', async () => {
  const { said, permissions, agent, ctx } = commandContext();
  assert.equal((await runCommand('/orch go', ctx))?.prompt, undefined);
  assert.match(said.at(-1), /No orchestration plan to approve/);

  const planned = await runCommand('/orch fix the login rate limit', ctx);
  assert.equal(planned.label, '/orch fix the login rate limit');
  assert.match(planned.prompt, /^You are the orchestrator for this goal: fix the login rate limit\n\nYou plan and judge/, 'one project: none are listed');
  assert.equal(permissions.planning, true);
  assert.deepEqual(agent.orch, { goal: 'fix the login rate limit', state: 'planning' });

  // The answer has no plan the code can run: it is asked for again, and nothing starts.
  agent.messages.push({ role: 'assistant', content: 'I would change the limiter.' });
  const again = await runCommand('/orch go', ctx);
  assert.match(again.prompt, /The plan cannot be run: .*no ```json block/);
  assert.equal(permissions.planning, true, 'still planning');
  assert.equal(agent.orch.state, 'planning');

  agent.messages.push({ role: 'assistant', content: planBlock({ workers: 1, tasks: [{ id: 't1', title: 'key the limiter by first hop', tier: 'hard', check: 'npm test' }] }) });
  const go = await runCommand('/plan go', ctx);
  assert.deepEqual(go, { prompt: 'Run the approved orchestration for: fix the login rate limit', label: '/orch go' });
  assert.equal(permissions.planning, false);
  assert.equal(agent.orch.state, 'approved');
  assert.equal(agent.orch.plan.tasks[0].check, 'npm test');
  assert.match(said.at(-1), /t1 \[hard\] key the limiter by first hop\n\s+check: npm test/, 'the user sees every check before it runs');

  await runCommand('/orch tidy', ctx);
  await runCommand('/orch off', ctx);
  assert.deepEqual([agent.orch, permissions.planning], [null, false]);
  await runCommand('/orch tidy', ctx);
  await runCommand('/plan off', ctx);
  assert.deepEqual([agent.orch, permissions.planning], [null, false]);
  await runCommand('/orch tidy', ctx);
  await runCommand('/swarm something else', ctx);
  assert.equal(agent.orch, null, 'a swarm replaces an orchestration being planned');

  assert.match((await runPhoneCommand('/orch tidy the docs', ctx)).prompt, /^You are the orchestrator for this goal: tidy the docs/, 'the phone can start one');
});

/** A model server that answers each chat from a script and records which model was asked. */
async function scriptedServer(replies) {
  const chats = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
      const sent = JSON.parse(body);
      chats.push(sent);
      const next = replies.shift() ?? [{ message: { content: '(script ran out)' }, done: true }];
      res.writeHead(200, { 'content-type': 'application/x-ndjson' }).end(next.map((c) => JSON.stringify(c)).join('\n'));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, chats, host: `http://127.0.0.1:${server.address().port}` };
}
const call = (name, args) => [{ message: { content: '', tool_calls: [{ function: { name, arguments: args } }] } }, { done: true }];
const say = (content) => [{ message: { content }, done: true, prompt_eval_count: 10, eval_count: 5 }];

function orchAgent(host, cwd, extra = {}) {
  const config = { ...DEFAULTS, host, model: 'lead', orchTiers: 'easy=m-easy,normal=m-normal,hard=m-hard', review: false, checkpoints: false, bundledSkills: false, ...extra };
  const permissions = new Permissions({ mode: 'auto', cwd, ask: null });
  const agent = new Agent({ config, ui: quietUi(), permissions, provider: createProvider('ollama', config), info: { tools: true, thinking: false, context: null }, cwd });
  return { agent, permissions };
}

test('an approved orchestration: workers on their tier, the check decides, a failing task climbs a tier, the lead only looks', async () => {
  const cwd = tmp();
  const { server, chats, host } = await scriptedServer([
    say('Wrote it.'), // t1 attempt 1, easy: did nothing, the check fails
    say('Fixed it now.'), // t1 attempt 2, easy: still nothing
    call('write_file', { path: 'done.txt', content: 'ok\n' }), // t1 attempt 3, a tier up
    say('Created done.txt.'),
    say('t2 is done.'), // t2: no check, its report stands
    call('write_file', { path: 'lead.txt', content: 'sneaky\n' }), // the lead, reporting: refused
    say('Report: t1 passed its check on the third try, t2 has no check.'),
  ]);
  const { agent, permissions } = orchAgent(host, cwd);
  agent.orch = { goal: 'make done.txt', state: 'approved', plan: parsePlan(planBlock({ workers: 1, tasks: [{ id: 't1', title: 'create done.txt', tier: 'easy', check: 'test -f done.txt' }, { id: 't2', title: 'say hello', tier: 'normal', depends_on: ['t1'] }] })) };
  try {
    await agent.runTurn('Run the approved orchestration for: make done.txt');
  } finally {
    server.close();
  }
  assert.deepEqual(chats.map((c) => c.model), ['m-easy', 'm-easy', 'm-normal', 'm-normal', 'm-normal', 'lead', 'lead']);
  assert.equal(fs.readFileSync(path.join(cwd, 'done.txt'), 'utf8'), 'ok\n');
  assert.match(chats[1].messages.at(-1).content, /did not pass[\s\S]*`test -f done.txt` failed[\s\S]*exit code 1/, 'a retry is told why');
  const [t1, t2] = agent.board.tasks;
  assert.deepEqual([t1.status, t2.status], ['done', 'done']);
  assert.deepEqual(t1.attempts.map((a) => [a.tier, a.model, a.check.ok]), [['easy', 'm-easy', false], ['easy', 'm-easy', false], ['normal', 'm-normal', true]]);
  assert.match(t1.result, /Check passed: `test -f done.txt` \(attempt 3, m-normal\)/);
  assert.match(t2.result, /No check was set/);

  const lead = chats[5].messages.find((m) => m.role === 'user' && /orchestration/.test(m.content)).content;
  assert.match(lead, /### t1 create done.txt — done/);
  assert.match(lead, /You may only look in this turn/);
  assert.equal(chats[6].messages.at(-1).content, ORCH_LOOKING, 'the lead cannot write');
  assert.equal(fs.existsSync(path.join(cwd, 'lead.txt')), false);
  assert.equal(permissions.lookOnly, null, 'the next message may change things again');
  assert.equal(agent.orch.state, 'done');
});

test('a task that never passes fails after orchAttempts, and what waits for it never starts', async () => {
  const cwd = tmp();
  const { server, chats, host } = await scriptedServer([say('Tried.'), say('Tried again.'), say('Report.')]);
  const { agent } = orchAgent(host, cwd, { orchAttempts: 2 });
  agent.orch = { goal: 'g', state: 'approved', plan: parsePlan(planBlock({ workers: 2, tasks: [{ id: 't1', title: 'impossible', tier: 'hard', check: 'false' }, { id: 't2', title: 'after', depends_on: ['t1'] }] })) };
  try {
    await agent.runTurn('Run the approved orchestration for: g');
  } finally {
    server.close();
  }
  assert.deepEqual(chats.map((c) => c.model), ['m-hard', 'm-hard', 'lead'], 'hard stays hard; t2 never ran');
  assert.deepEqual(agent.board.tasks.map((t) => agent.board.statusOf(t)), ['failed', 'blocked']);
  assert.match(agent.board.tasks[0].result, /Failed after 2 attempt/);
  assert.match(chats[2].messages.at(-1).content, /t2 after — blocked/);
});

test('a check the user does not allow is not run, and the task fails saying so', async () => {
  const cwd = tmp();
  const { server, host } = await scriptedServer([say('Done.'), say('Report.')]);
  const { agent, permissions } = orchAgent(host, cwd);
  permissions.mode = 'ask'; // nobody is there to answer: the check is refused
  agent.orch = { goal: 'g', state: 'approved', plan: parsePlan(planBlock({ tasks: [{ id: 't1', title: 'x', tier: 'easy', check: 'touch ran.txt' }] })) };
  try {
    await agent.runTurn('Run the approved orchestration for: g');
  } finally {
    server.close();
  }
  assert.equal(fs.existsSync(path.join(cwd, 'ran.txt')), false);
  assert.equal(agent.board.tasks[0].status, 'failed');
  assert.match(agent.board.tasks[0].result, /was not run/);
});

test('projects: the current folder first, then orchProjects that exist; a task is bound to one by name or path', async () => {
  const { bindProjects, orchProjects } = await import('../src/orchestrator.mjs');
  const root = fs.realpathSync(tmp());
  for (const dir of ['here', 'api', 'web', 'other/api']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const cwd = path.join(root, 'here');
  const projects = orchProjects({ orchProjects: '../api, ../web, ../missing, ../api, ../other/api' }, cwd);
  assert.deepEqual(projects.map((p) => p.name), ['here', 'api', 'web', path.relative(os.homedir(), path.join(root, 'other/api'))]);
  assert.deepEqual(SETTINGS.orchProjects.parse('~/a, ~/b'), ['~/a', '~/b']);
  assert.deepEqual(SETTINGS.orchProjects.parse('none'), []);

  const plan = bindProjects(parsePlan(planBlock({ tasks: [{ id: 't1', title: 'a' }, { id: 't2', title: 'b', project: 'web' }, { id: 't3', title: 'c', project: path.join(root, 'api') }] })), projects);
  assert.deepEqual(plan.tasks.map((t) => [t.project, t.cwd]), [['here', cwd], ['web', path.join(root, 'web')], ['api', path.join(root, 'api')]]);
  assert.throws(() => bindProjects(parsePlan(planBlock({ tasks: [{ title: 'x', project: 'secret' }] })), projects), /"secret" is not one SEEKER may work in\. The projects are: here, api, web/);
});

test('/orch names the projects to the lead, and /orch go sends back a plan that names another', async () => {
  const root = fs.realpathSync(tmp());
  fs.mkdirSync(path.join(root, 'here'));
  fs.mkdirSync(path.join(root, 'api'));
  const { said, agent, ctx } = commandContext();
  agent.cwd = path.join(root, 'here');
  ctx.config.orchProjects = ['../api'];
  const planned = await runCommand('/orch rename the field everywhere', ctx);
  assert.match(planned.prompt, /- here: .*\n- api: /);
  assert.match(said.at(-1), /Projects it may work in: here, api/);
  agent.messages.push({ role: 'assistant', content: planBlock({ tasks: [{ title: 'x', project: 'payments' }] }) });
  const back = await runCommand('/orch go', ctx);
  assert.match(back.prompt, /"payments" is not one SEEKER may work in/);
  assert.equal(agent.orch.state, 'planning');
  agent.messages.push({ role: 'assistant', content: planBlock({ tasks: [{ id: 't1', title: 'x', project: 'api' }] }) });
  await runCommand('/orch go', ctx);
  assert.deepEqual([agent.orch.plan.tasks[0].project, agent.orch.plan.tasks[0].cwd], ['api', path.join(root, 'api')]);
});

test('a worker in another project gets its instructions, runs its check there, and cannot change a file outside it, even with full access', async () => {
  const { bindProjects, orchProjects } = await import('../src/orchestrator.mjs');
  const { outsideProject } = await import('../src/permissions.mjs');
  const root = fs.realpathSync(tmp());
  const home = path.join(root, 'home');
  const api = path.join(root, 'api');
  fs.mkdirSync(home);
  fs.mkdirSync(api);
  fs.writeFileSync(path.join(api, 'SEEKER.md'), '# api\nPROJECT-API-RULES: run the api tests.\n');
  fs.symlinkSync(home, path.join(api, 'door')); // a link inside the project that leads out of it
  const { server, chats, host } = await scriptedServer([
    call('write_file', { path: path.join(home, 'escape.txt'), content: 'x\n' }), // outside: refused
    call('write_file', { path: 'door/through.txt', content: 'x\n' }), // through the link: refused
    call('bash', { command: 'echo hi > ok.txt' }), // runs in the api folder
    say('Wrote ok.txt.'),
    say('Report.'),
  ]);
  const { agent, permissions } = orchAgent(host, home, { orchProjects: [api] });
  permissions.mode = 'full';
  const plan = bindProjects(parsePlan(planBlock({ tasks: [{ id: 't1', title: 'make ok.txt', project: 'api', tier: 'easy', check: 'test -f ok.txt' }] })), orchProjects(agent.config, home));
  agent.orch = { goal: 'g', state: 'approved', plan };
  try {
    await agent.runTurn('Run the approved orchestration for: g');
  } finally {
    server.close();
  }
  const worker = chats[0];
  assert.ok(worker.messages.some((m) => m.role === 'system' && /PROJECT-API-RULES/.test(m.content) && m.content.includes(`Working directory: ${api}`)), "the worker has the api project's instructions");
  assert.ok(!chats.at(-1).messages.some((m) => m.role === 'system' && /PROJECT-API-RULES/.test(m.content)), 'the lead keeps its own');
  assert.equal(chats[1].messages.at(-1).content, outsideProject(api));
  assert.equal(chats[2].messages.at(-1).content, outsideProject(api));
  assert.equal(fs.existsSync(path.join(home, 'escape.txt')), false);
  assert.equal(fs.existsSync(path.join(home, 'through.txt')), false);
  assert.equal(fs.readFileSync(path.join(api, 'ok.txt'), 'utf8'), 'hi\n');
  assert.equal(agent.board.tasks[0].status, 'done', 'the check ran in the api folder');
  assert.match(chats.at(-1).messages.at(-1).content, /### t1 \[api\] make ok.txt — done/);
});
