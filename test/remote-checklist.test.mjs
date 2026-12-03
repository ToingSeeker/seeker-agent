// The Checklist tab on the phone: a project's checklist shown, started, added to, ticked and pruned
// from there, through the real relay; the project's meta carrying the file's version so the phone
// knows when to ask again; and the user's own tick needing no proof while SEEKER's still does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRelay } from '../remote-server/server.mjs';
import { Agent } from '../src/agent.mjs';
import { checklistFile, loadChecklist, runChecklist } from '../src/checklist.mjs';
import { DEFAULTS } from '../src/config.mjs';
import { Permissions } from '../src/permissions.mjs';
import { createProvider } from '../src/providers.mjs';
import { RemoteDaemon, deriveKeys, seal, unseal } from '../src/remote.mjs';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting');
};

test('remote: the phone shows, starts, adds to, ticks and prunes a project checklist', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-checklist-phone-'));
  t.after(() => fs.rmSync(checklistFile(folder), { force: true }));
  const secret = 'a-long-secret-for-the-checklist-tab-test';
  const relay = createRelay({ authHash: deriveKeys(secret).authHash });
  const url = await listen(relay);
  const config = { ...DEFAULTS, host: 'http://127.0.0.1:9', remote: { url, secret } };
  const build = async (cwd, ui, asker) => ({
    agent: new Agent({ config, ui, permissions: new Permissions({ mode: 'ask', cwd, ask: asker }), provider: createProvider('ollama', config), info: { tools: true, thinking: false, context: null }, cwd }),
    session: { save() {}, startNew() {} },
  });
  const daemon = new RemoteDaemon({ config, folders: [folder], build, remember: false, link: null });
  const running = daemon.start();
  t.after(async () => {
    await daemon.stop();
    await running;
    relay.close();
    relay.closeAllConnections();
  });

  const { token, key } = deriveKeys(secret);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const events = [];
  const abort = new AbortController();
  t.after(() => abort.abort());
  const res = await fetch(`${url}/api/stream?since=0`, { headers, signal: abort.signal });
  (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (/^event: entry$/m.test(block) && data) events.push(unseal(key, JSON.parse(data).c));
        }
      }
    } catch {}
  })();
  let n = 0;
  const snapshot = await until(() => events.findLast((e) => e.t === 'snapshot' && e.workspaces.length === 1));
  const ws = snapshot.workspaces[0].id;
  assert.equal(snapshot.workspaces[0].checklist, null, 'no checklist, no count');
  const send = (fields) => fetch(`${url}/api/command`, { method: 'POST', headers, body: JSON.stringify({ c: seal(key, { id: `c${++n}`, at: Date.now(), type: 'checklist', ws, ...fields }) }) });
  const after = (from, pick) => until(() => events.slice(from).find(pick));
  const answer = async (fields) => {
    const from = events.length;
    await send(fields);
    return (await after(from, (e) => e.t === 'checklist' || e.t === 'toast'));
  };
  const items = (list) => list.sections.flatMap((s) => s.items.map((i) => `${s.title}/${i.id} ${i.status} ${i.text}`));

  // None yet.
  let got = await answer({ action: 'show' });
  assert.equal(got.t, 'checklist');
  assert.equal(got.ws, ws);
  assert.equal(got.list, null);

  // Started from the phone, with its first items.
  got = await answer({ action: 'create', title: 'v1.2 release', text: 'Add the flag\n\n  Write the docs  ' });
  assert.equal(got.list.title, 'v1.2 release');
  assert.deepEqual(items(got.list), ['/1 open Add the flag', '/2 open Write the docs']);
  assert.equal(typeof got.list.stamp, 'number');
  assert.match((await answer({ action: 'create', title: 'Again' })).text, /already has a checklist/);

  // Items added to a section that is made for them.
  got = await answer({ action: 'add', section: 'Ship', text: 'Tag it\nPublish' });
  assert.deepEqual(items(got.list), ['/1 open Add the flag', '/2 open Write the docs', 'Ship/3 open Tag it', 'Ship/4 open Publish']);

  // The user's own tick needs no proof, and says who ticked it.
  let from = events.length;
  got = await answer({ action: 'set', item: '1', status: 'done' });
  const one = got.list.sections[0].items[0];
  assert.deepEqual([one.status, one.by, one.proof], ['done', 'user', undefined]);
  assert.ok(Date.parse(one.at));
  assert.deepEqual([got.list.done, got.list.total, got.list.percent], [1, 4, 25]);
  // The project's count follows at once, carrying the version the phone compares.
  const meta = (await after(from, (e) => e.t === 'ws' && e.ws.id === ws)).ws;
  assert.deepEqual(meta.checklist, { done: 1, total: 4, stamp: got.list.stamp });

  got = await answer({ action: 'set', item: '3', status: 'doing' });
  assert.equal(got.list.sections[1].items[0].status, 'doing');
  got = await answer({ action: 'set', item: '1', status: 'open' });
  assert.deepEqual([got.list.sections[0].items[0].status, got.list.sections[0].items[0].by], ['open', undefined]);
  got = await answer({ action: 'remove', item: '2' });
  assert.deepEqual(items(got.list), ['/1 open Add the flag', 'Ship/3 doing Tag it', 'Ship/4 open Publish']);

  // Wrong asks come back as a toast and change nothing.
  const before = fs.readFileSync(checklistFile(folder), 'utf8');
  assert.match((await answer({ action: 'set', item: '9', status: 'done' })).text, /No item "9"/);
  assert.match((await answer({ action: 'set', item: '1', status: 'finished' })).text, /open, doing or done/);
  assert.match((await answer({ action: 'add', text: '   ' })).text, /at least one item/);
  from = events.length;
  await fetch(`${url}/api/command`, { method: 'POST', headers, body: JSON.stringify({ c: seal(key, { id: `c${++n}`, at: Date.now(), type: 'checklist', ws: 'nope', action: 'add', text: 'x' }) }) });
  assert.match((await after(from, (e) => e.t === 'toast')).text, /no longer open/);
  assert.equal(fs.readFileSync(checklistFile(folder), 'utf8'), before);

  // SEEKER's own tick still needs proof; once it lands, the project's meta names a new version.
  assert.throws(() => runChecklist({ action: 'done', id: '3' }, folder), /needs "proof"/);
  const stamp = daemon.snapshot().workspaces[0].checklist.stamp;
  await new Promise((r) => setTimeout(r, 15)); // a new modification time, even on a coarse clock
  runChecklist({ action: 'done', id: '3', proof: 'v1.2.0 tagged' }, folder);
  const now = daemon.snapshot().workspaces[0].checklist;
  assert.deepEqual([now.done, now.total], [1, 3]);
  assert.notEqual(now.stamp, stamp);
  got = await answer({ action: 'show' });
  assert.deepEqual(got.list.sections[1].items[0], { ...got.list.sections[1].items[0], status: 'done', by: 'seeker', proof: 'v1.2.0 tagged' });
  assert.equal(got.list.stamp, now.stamp);
  assert.equal(loadChecklist(folder).title, 'v1.2 release');
});

test('phone app: the Checklist tab reads from the top, asks again when the version moves, and ticks without proof', () => {
  const app = fs.readFileSync(new URL('../remote-server/public/app.js', import.meta.url), 'utf8');
  const fn = (name) => app.slice(app.indexOf(`function ${name}(`), app.indexOf('\n}\n', app.indexOf(`function ${name}(`)));
  assert.match(app, /const SESSION_TABS = \['activity', 'tools', 'metrics', 'checklist'\];/);
  assert.match(fn('session'), /tabButton\('checklist', 'Checklist'\)/);
  assert.match(fn('session'), /tab === 'checklist'\s*\n\s*\? checklistBody\(ws\)/);
  // It is a list read from the top, not a conversation that follows its newest line.
  assert.match(app, /const READS_DOWN = new Set\(\['metrics', 'checklist'\]\);/);
  assert.doesNotMatch(fn('draw'), /sessionTab !== 'metrics'/);
  // Asked for again only when the project's meta names another version than the one on screen.
  assert.match(fn('wantChecklist'), /if \(kept && \(kept\.seen === stamp \|\| kept\.list\?\.stamp === stamp\)\) return;/);
  assert.match(app, /case 'checklist':\s*\n\s*if \(typeof event\.ws === 'string'\) state\.checklists\.set\(event\.ws, \{ list: event\.list \?\? null, seen: state\.workspaces\.get\(event\.ws\)\?\.meta\?\.checklist\?\.stamp \?\? null/);
  // The phone never sends proof: its tick is the user's own. And an item is never named `id`, which is
  // the command's own: the same item ticked twice would be dropped as a replayed command.
  assert.doesNotMatch(app, /action: 'set'[^\n]*proof/);
  assert.doesNotMatch(app, /checklistDo\([^\n]*\bid: /);
});
