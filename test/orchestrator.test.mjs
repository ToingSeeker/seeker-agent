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
import { orchPlanPrompt, parsePlan, parseTiers, tierAt, tierModels } from '../src/orchestrator.mjs';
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
  assert.deepEqual(planned, { prompt: orchPlanPrompt('fix the login rate limit'), label: '/orch fix the login rate limit' });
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

  assert.equal((await runPhoneCommand('/orch tidy the docs', ctx)).prompt, orchPlanPrompt('tidy the docs'), 'the phone can start one');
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
