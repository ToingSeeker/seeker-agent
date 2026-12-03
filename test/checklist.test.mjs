// The project checklist: the markdown file, the tool both engines call, /checklist and the status row.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CHECKLISTS_DIR, checklistCount, checklistFile, loadChecklist, parseChecklist, progressOf, runChecklist, serializeChecklist, setStatus } from '../src/checklist.mjs';
import { claudeCodeProvider, seekerToolServer } from '../src/claude-code.mjs';
import { runCommand } from '../src/commands.mjs';
import { DEFAULTS, HOME_DIR } from '../src/config.mjs';
import { buildSystemPrompt } from '../src/prompt.mjs';
import { TOOL_BY_NAME, ToolError } from '../src/tools.mjs';

const project = () => fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-checklist-'));
const plan = { action: 'create', title: 'v1.2 — JSON output', sections: [{ title: 'Foundation', items: ['Audit the CLI', 'Add the --json flag'] }, { title: 'Phase 1', items: ['Typed output schema', 'Release 1.2'] }] };

test('checklist: the file lives under ~/.seeker, outside the project, one per folder', () => {
  const cwd = project();
  assert.ok(checklistFile(cwd).startsWith(path.join(HOME_DIR, 'checklists') + path.sep));
  assert.equal(CHECKLISTS_DIR, path.join(HOME_DIR, 'checklists'));
  assert.notEqual(checklistFile(cwd), checklistFile(project()));
  runChecklist(plan, cwd);
  assert.deepEqual(fs.readdirSync(cwd), [], 'nothing is written into the project');
  assert.deepEqual(fs.readdirSync(CHECKLISTS_DIR).filter((f) => f.endsWith('.tmp')), [], 'no temporary file is left behind');
});

test('checklist: markdown written by hand is read, gets ids, and keeps its notes', () => {
  const list = parseChecklist('# Launch\n\n## Foundation\nSome note about the phase.\n- [x] Schema <!-- {"id":"4","proof":"migrated"} -->\n- [ ] Auth\n* [~] Flags\n\n## Phase 1\n- [X] Dashboard\n- [ ] Canvas <!-- not json -->\n');
  assert.equal(list.title, 'Launch');
  assert.deepEqual(list.sections.map((s) => s.title), ['Foundation', 'Phase 1']);
  const items = list.sections.flatMap((s) => s.entries.filter((e) => 'status' in e));
  assert.deepEqual(items.map((i) => [i.id, i.status]), [['4', 'done'], ['5', 'open'], ['6', 'doing'], ['7', 'done'], ['8', 'open']]);
  assert.equal(items[0].proof, 'migrated');
  assert.equal(items[4].text, 'Canvas <!-- not json -->', 'a comment that is not ours stays part of the text');
  assert.deepEqual(progressOf(list), { done: 2, total: 5, percent: 40, doing: [items[2]] });

  const again = parseChecklist(serializeChecklist(list));
  assert.deepEqual(again, list, 'written and read back, nothing changes');
  assert.match(serializeChecklist(list), /## Foundation\nSome note about the phase\.\n- \[x\] Schema <!-- \{"id":"4","proof":"migrated"\} -->/);
});

test('checklist: an item cannot close the comment that holds its id', () => {
  const cwd = project();
  runChecklist(plan, cwd);
  runChecklist({ action: 'add', section: 'Phase 1', items: ['sneaky --> <!-- {"id":"1"} -->'] }, cwd);
  const list = loadChecklist(cwd);
  assert.equal(new Set(list.sections.flatMap((s) => s.entries.map((e) => e.id))).size, 5, 'every id stays unique');
});

test('checklist tool: create, add, start, done with proof, reopen', () => {
  const cwd = project();
  assert.match(runChecklist({ action: 'show' }, cwd).output, /no checklist yet/);
  const made = runChecklist(plan, cwd);
  assert.match(made.output, /^v1\.2 — JSON output — 0\/4 done \(0%\)/);
  assert.throws(() => runChecklist(plan, cwd), /already has a checklist/, 'an existing list is never replaced');

  runChecklist({ action: 'add', section: 'Phase 2', items: ['Billing', 'Credits'] }, cwd);
  assert.equal(runChecklist({ action: 'start', id: '3' }, cwd).output, '◐ 3 Typed output schema — 0/6 done.');
  assert.throws(() => runChecklist({ action: 'done', id: '3' }, cwd), /needs "proof"/);
  assert.throws(() => runChecklist({ action: 'done', id: '3', proof: '   ' }, cwd), /needs "proof"/);
  assert.equal(loadChecklist(cwd).sections[1].entries[0].status, 'doing', 'a refused "done" changes nothing');
  assert.equal(runChecklist({ action: 'done', id: '3', proof: 'npm test 42/42' }, cwd).output, '☑ 3 Typed output schema — 1/6 done.');
  const item = loadChecklist(cwd).sections[1].entries[0];
  assert.deepEqual([item.by, item.proof, typeof item.at], ['seeker', 'npm test 42/42', 'string']);
  assert.match(runChecklist({ action: 'show' }, cwd).output, /Phase 1  1\/2\n☑   3  Typed output schema — npm test 42\/42\n☐   4  Release 1\.2\n\nPhase 2  0\/2/);
  runChecklist({ action: 'reopen', id: '3' }, cwd);
  assert.deepEqual(Object.keys(loadChecklist(cwd).sections[1].entries[0]).sort(), ['id', 'status', 'text']);
  assert.throws(() => runChecklist({ action: 'done', id: '99', proof: 'x' }, cwd), /No item "99"/);
  assert.throws(() => runChecklist({ action: 'rename' }, cwd), /"action" is show, create/);
});

test('checklist tool: SEEKER\'s tool reports a wrong call as a tool error, and asks for nothing', async () => {
  const tool = TOOL_BY_NAME.get('checklist');
  assert.equal(tool.risk, 'read');
  const cwd = project();
  await assert.rejects(tool.run({ action: 'add', items: ['x'] }, { cwd }), (err) => err instanceof ToolError && /no checklist yet/.test(err.message));
  const sections = JSON.stringify(plan.sections);
  const result = await tool.run({ action: 'create', sections }, { cwd });
  assert.equal(result.note, '4 items', 'sections sent as a JSON string are read too');
  assert.match(result.display, /Foundation/);
});

test('checklist: the user ticks without proof; SEEKER cannot', () => {
  const list = parseChecklist('- [ ] Ship it');
  assert.throws(() => setStatus(list, '1', 'done', { by: 'seeker' }), /needs "proof"/);
  assert.equal(setStatus(list, '#1', 'done').by, 'user');
});

test('claude code engine: the checklist is served as an allowed in-process tool', async () => {
  let options = null;
  const query = ({ prompt, options: given }) =>
    (async function* () {
      options = given;
      await prompt[Symbol.asyncIterator]().next();
      yield { type: 'result', subtype: 'success', is_error: false, session_id: 's', usage: {} };
    })();
  const provider = claudeCodeProvider({ id: 'claude-code', kind: 'claude-code', ownTools: true }, { ...DEFAULTS, providers: {} }, { query });
  const cwd = project();
  const asked = [];
  const hooks = { permission: async (request) => (asked.push(request.name), { ok: false, reason: 'no' }) };
  for await (const _ of provider.chat({ model: 'default', system: 'S', messages: [{ role: 'user', content: 'hi' }], cwd, hooks }));
  assert.equal(options.allowedTools, undefined, 'no bare allow rule: the SDK would warn over the screen');
  assert.deepEqual(await options.canUseTool('mcp__seeker__checklist', { action: 'show' }, { toolUseID: 't1' }), { behavior: 'allow', updatedInput: { action: 'show' } });
  assert.equal((await options.canUseTool('mcp__other__checklist', {}, { toolUseID: 't2' })).behavior, 'deny', 'a same-named tool of another server is still asked about');
  assert.deepEqual(asked, ['mcp__other__checklist']);
  assert.equal(options.mcpServers.seeker.type, 'sdk');

  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([options.mcpServers.seeker.instance.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ['checklist']);
  assert.deepEqual(tools[0].inputSchema.required, ['action']);
  const created = await client.callTool({ name: 'checklist', arguments: plan });
  assert.equal(created.isError, undefined);
  assert.match(created.content[0].text, /0\/4 done/);
  const refused = await client.callTool({ name: 'checklist', arguments: { action: 'done', id: '1' } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /needs "proof"/);
  await client.callTool({ name: 'checklist', arguments: { action: 'done', id: '1', proof: 'commit 4a1c2e9' } });
  assert.equal(loadChecklist(cwd).sections[0].entries[0].proof, 'commit 4a1c2e9', 'the engine writes the same file');
  await client.close();
});

test('claude code engine: each server is its own, for its own folder', async () => {
  const [one, two] = [project(), project()];
  runChecklist(plan, one);
  const server = await seekerToolServer(two);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.instance.connect(a), client.connect(b)]);
  assert.match((await client.callTool({ name: 'checklist', arguments: { action: 'show' } })).content[0].text, /no checklist yet/);
  await client.close();
});

test('/checklist: new, add into sections, tick, undo, remove, and the status count', async () => {
  const cwd = project();
  const out = [];
  const ui = { c: new Proxy({}, { get: () => (s) => s }), line: (s) => out.push(s), notice: (s) => out.push(s), warn: (s) => out.push(`!${s}`) };
  const run = async (input) => (out.length = 0, await runCommand(input, { agent: { cwd }, ui }), out.join('\n'));

  assert.match(await run('/checklist'), /no checklist yet/);
  assert.equal(checklistCount(cwd, 1), null);
  assert.match(await run('/checklist new Flow Studio'), /Started "Flow Studio"/);
  assert.match(await run('/checklist new Again'), /^! {2}This project already has a checklist/);
  assert.match(await run('/checklist add Foundation | Repository discovery'), /Added 1: Repository discovery/);
  assert.match(await run('/checklist add Database schema'), /Added 2/);
  assert.match(await run('/checklist add Phase 1 — MVP | My Flows dashboard'), /Added 3/);
  assert.match(await run('/checklist done 1'), /☑ 1 Repository discovery — 1\/3 \(33%\)/);
  assert.match(await run('/checklist start 3'), /◐ 3 My Flows dashboard/);
  assert.match(await run('/checklist undo 1'), /☐ 1 Repository discovery — 0\/3/);
  assert.match(await run('/checklist rm 2'), /Removed 2: Database schema/);
  assert.match(await run('/checklist done 7'), /^! {2}No item "7"/);
  assert.match(await run('/checklist'), /Flow Studio — 0\/2 done \(0%\)\n {2}\n {2}Foundation {2}0\/1\n {2}☐ {3}1 {2}Repository discovery\n {2}\n {2}Phase 1 — MVP {2}0\/1\n {2}◐ {3}3 {2}My Flows dashboard/);
  assert.match(await run('/checklist path'), /checklists\/.+\.md/);
  assert.match(await run('/checklist frobnicate'), /\/checklist · new <title>/);

  await run('/checklist done 3');
  assert.deepEqual(checklistCount(cwd, 10_000), { done: 1, total: 2, stamp: fs.statSync(checklistFile(cwd)).mtimeMs });
  assert.match(fs.readFileSync(checklistFile(cwd), 'utf8'), /^# Flow Studio\n\n## Foundation\n- \[ \] Repository discovery <!-- \{"id":"1"\} -->\n\n## Phase 1 — MVP\n- \[x\] My Flows dashboard <!-- \{"id":"3","at":"[^"]+","by":"user"\} -->\n$/);
});

test('the prompt tells both engines about the checklist, and where this project\'s stands', () => {
  const cwd = project();
  const own = buildSystemPrompt({ cwd, model: 'm' }).prompt;
  assert.match(own, /The checklist tool keeps this project's deliverables across sessions/);
  assert.doesNotMatch(own, /This project has one/);
  runChecklist(plan, cwd);
  runChecklist({ action: 'done', id: '1', proof: 'ok' }, cwd);
  const engine = buildSystemPrompt({ cwd, model: 'default', provider: { label: 'Claude Code', ownTools: true } }).prompt;
  assert.match(engine, /This project has one: 1 of 4 items done/);
});
