// The Schedule screen on the phone: the Mac's scheduled jobs listed, paused, run and read from there,
// a job that may change files created only once the phone has confirmed it, and nothing but the jobs'
// own saved replies readable through it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRelay } from '../remote-server/server.mjs';
import { Agent } from '../src/agent.mjs';
import { DEFAULTS } from '../src/config.mjs';
import { Permissions } from '../src/permissions.mjs';
import { createProvider } from '../src/providers.mjs';
import { CRON_DIR, parseSchedule, readJobs, recordRun } from '../src/cron.mjs';
import { DAYS, leftBehind, readRhythm, rhythmLabel, runResult, writeRhythm } from '../remote-server/public/schedule.js';
import { RemoteDaemon, deriveKeys, seal, unseal } from '../src/remote.mjs';
import { unsealChunk } from '../src/transfer.mjs';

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

test('remote: the phone lists, creates, pauses, runs and reads scheduled jobs', async (t) => {
  fs.rmSync(CRON_DIR, { recursive: true, force: true });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-schedule-'));
  const secret = 'a-long-secret-for-the-schedule-screen-test';
  const relay = createRelay({ authHash: deriveKeys(secret).authHash });
  const url = await listen(relay);
  const config = { ...DEFAULTS, host: 'http://127.0.0.1:9', remote: { url, secret } };
  const build = async (cwd, ui, asker) => ({
    agent: new Agent({ config, ui, permissions: new Permissions({ mode: 'ask', cwd, ask: asker }), provider: createProvider('ollama', config), info: { tools: true, thinking: false, context: null }, cwd }),
    session: { save() {}, startNew() {} },
  });
  // "Run now" without a model: the run is recorded the way a real one is, and held until released.
  let release;
  const ran = [];
  const cronRun = async (id) => {
    ran.push(id);
    await new Promise((r) => (release = r));
    const job = readJobs().find((j) => j.id === id);
    const file = recordRun(job, { reply: 'Two pull requests are open.' });
    return { job, reply: 'Two pull requests are open.', error: null, silent: false, file };
  };
  const daemon = new RemoteDaemon({ config, folders: [folder], build, remember: false, link: null, cronRun });
  const notified = [];
  daemon.notify = async (payload, kind) => (notified.push({ payload, kind }), 1);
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
  const send = (fields) => fetch(`${url}/api/command`, { method: 'POST', headers, body: JSON.stringify({ c: seal(key, { id: `s${++n}`, at: Date.now(), type: 'cron', ...fields }) }) });
  const snapshot = await until(() => events.findLast((e) => e.t === 'snapshot' && e.workspaces.length === 1));
  const ws = snapshot.workspaces[0].id;
  const after = (from, pick) => until(() => events.slice(from).find(pick));
  const toastAfter = (from) => after(from, (e) => e.t === 'toast');

  // Nothing yet.
  let from = events.length;
  await send({ action: 'list' });
  assert.deepEqual((await after(from, (e) => e.t === 'cron')).jobs, []);

  // A job that may change files is refused until the phone says its user confirmed it.
  from = events.length;
  await send({ action: 'create', ws, prompt: 'tidy the repo', schedule: 'every day at 9am', changes: true, key: 'k1' });
  assert.match((await toastAfter(from)).text, /confirmed on the phone/);
  assert.equal(readJobs().length, 0);

  // A schedule the Mac cannot read comes back as a toast, and makes nothing.
  from = events.length;
  await send({ action: 'create', ws, prompt: 'report', schedule: 'whenever', key: 'k2' });
  assert.match((await toastAfter(from)).text, /not understood/);
  // So does a project that is not open.
  from = events.length;
  await send({ action: 'create', ws: 'nope', prompt: 'report', schedule: 'every 1h', key: 'k3' });
  assert.match((await toastAfter(from)).text, /open project/);
  assert.equal(readJobs().length, 0);

  // Read-only, and then a confirmed one that may change files: both are made, in the project's folder.
  from = events.length;
  await send({ action: 'create', ws, name: 'PRs', prompt: 'summarise the open pull requests', schedule: 'weekdays at 09:00', key: 'k4' });
  const made = await after(from, (e) => e.t === 'cron_created');
  assert.equal(made.key, 'k4');
  from = events.length;
  await send({ action: 'create', ws, prompt: 'tidy the repo', schedule: 'every 2h', changes: true, confirmed: true, key: 'k5' });
  await after(from, (e) => e.t === 'cron_created');
  const jobs = readJobs();
  assert.deepEqual(jobs.map((j) => [j.name, j.workdir, j.allow_changes, j.schedule.kind]), [['PRs', folder, false, 'cron'], ['tidy the repo', folder, true, 'interval']]);
  const listed = events.findLast((e) => e.t === 'cron').jobs;
  assert.equal(listed.length, 2);
  assert.equal(listed[0].id, made.job);
  assert.equal(listed[0].schedule, 'weekdays at 09:00');
  assert.equal(listed[1].changes, true);

  // Letting an existing job change files has to be confirmed on the phone; making it read-only does not.
  from = events.length;
  await send({ action: 'changes', job: made.job, on: true });
  assert.match((await toastAfter(from)).text, /confirmed on the phone/);
  assert.equal(readJobs()[0].allow_changes, false);
  from = events.length;
  await send({ action: 'changes', job: made.job, on: true, confirmed: true });
  assert.equal((await after(from, (e) => e.t === 'cron' && e.jobs[0].changes)).jobs[0].changes, true);
  assert.equal(readJobs()[0].allow_changes, true);
  from = events.length;
  await send({ action: 'changes', job: made.job, on: false });
  assert.equal((await after(from, (e) => e.t === 'cron' && !e.jobs[0].changes)).jobs[0].changes, false);
  assert.equal(readJobs()[0].allow_changes, false);
  from = events.length;
  await send({ action: 'changes', job: 'aaaaaaaaaaaa', on: false });
  assert.match((await toastAfter(from)).text, /no longer on the Mac/);

  // Pause and resume.
  from = events.length;
  await send({ action: 'pause', job: made.job });
  assert.equal((await after(from, (e) => e.t === 'cron')).jobs[0].enabled, false);
  from = events.length;
  await send({ action: 'resume', job: made.job });
  assert.equal((await after(from, (e) => e.t === 'cron')).jobs[0].enabled, true);

  // Run now: shown as running, not started twice, and when done its reply is listed and can be read.
  from = events.length;
  await send({ action: 'run', job: made.job });
  assert.equal((await after(from, (e) => e.t === 'cron' && e.jobs[0].running)).jobs[0].running, true);
  await until(() => ran.length === 1);
  from = events.length;
  await send({ action: 'run', job: made.job });
  assert.match((await toastAfter(from)).text, /already running/);
  assert.equal(ran.length, 1);
  from = events.length;
  release();
  const done = await after(from, (e) => e.t === 'cron_done');
  assert.equal(done.job, made.job);
  assert.equal(done.error, null);
  assert.equal((await after(from, (e) => e.t === 'cron' && !e.jobs[0].running)).jobs[0].running, false);
  // Its folder's conversation is open from the phone, so the reply is shown there too and the notification opens it.
  assert.deepEqual(notified.at(-1), { payload: { title: 'Scheduled: PRs', body: 'Two pull requests are open.', url: `/#v=session:${ws}`, tag: `cron-${made.job}` }, kind: 'done' });
  assert.match((await after(from, (e) => e.t === 'item' && e.ws === ws && e.item.kind === 'assistant')).item.text, /^\*\*Scheduled · PRs\*\*\n\nTwo pull requests are open\.$/);

  from = events.length;
  await send({ action: 'runs', job: made.job });
  const runs = (await after(from, (e) => e.t === 'cron_runs')).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].file, done.file);
  from = events.length;
  await send({ action: 'read', job: made.job, file: done.file });
  assert.match((await after(from, (e) => e.t === 'cron_read')).text, /Two pull requests are open\./);

  // Only saved replies can be read: no path, no other file of the cron folder, no file elsewhere.
  for (const [job, file] of [[made.job, '../../jobs.json'], ['..', 'jobs.json'], [made.job, '/etc/hosts'], [`${made.job}/../..`, 'config.json']]) {
    from = events.length;
    await send({ action: 'read', job, file });
    assert.match((await toastAfter(from)).text, /no longer on the Mac/, `${job} ${file}`);
  }
  assert.equal(events.filter((e) => e.t === 'cron_read').length, 1);

  // A reply that names files (a video made by the job, its subtitles) shows them as cards, and the phone
  // can download one by naming the run and its place in the list, never a path.
  const job = readJobs().find((j) => j.id === made.job);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-schedule-out-'));
  const subs = path.join(outside, 'ep12.srt');
  fs.writeFileSync(subs, '1\n00:00:00,000 --> 00:00:01,000\nHalo\n');
  fs.writeFileSync(path.join(job.workdir, 'ep12.zip'), 'zip');
  const named = recordRun(job, { reply: `Done.\n\n${subs}\n\`ep12.zip\` (in the folder)\n/etc/hosts\n${path.join(outside, 'gone.mp4')}`, now: new Date(Date.now() + 1000) });
  from = events.length;
  await send({ action: 'read', job: made.job, file: path.basename(named) });
  const read = await after(from, (e) => e.t === 'cron_read' && e.file === path.basename(named));
  assert.deepEqual(read.files.map((f) => [f.name, f.mime, f.file]), [['ep12.zip', 'application/zip', path.join(job.workdir, 'ep12.zip')], ['ep12.srt', 'text/plain', subs]]);
  from = events.length;
  await send({ action: 'download', job: made.job, file: path.basename(named), index: 1, req: 'run-file-1', path: '/etc/hosts' });
  const offer = await after(from, (e) => e.t === 'download' && e.req === 'run-file-1');
  assert.deepEqual([offer.error, offer.name, offer.bytes, offer.chunks], [undefined, 'ep12.srt', fs.statSync(subs).size, 1], 'a path sent along is ignored');
  let piece;
  while (!piece) {
    const res = await fetch(`${url}/api/chunk?id=run-file-1&n=0`, { headers });
    if (res.status === 200) piece = unsealChunk(key, 'run-file-1', 0, (await res.json()).c);
  }
  assert.equal(piece.toString(), fs.readFileSync(subs, 'utf8'), 'the phone gets the file itself');
  // A place past the list, a run that is not saved, a file gone since: nothing is sent.
  for (const [file, index, req] of [[path.basename(named), 5, 'run-file-2'], ['2020-01-01T00-00-00-000Z.md', 0, 'run-file-3'], [done.file, 0, 'run-file-4']]) {
    from = events.length;
    await send({ action: 'download', job: made.job, file, index, req });
    assert.match((await after(from, (e) => e.t === 'download' && e.req === req)).error, /no longer be downloaded/, req);
  }
  fs.rmSync(subs);
  from = events.length;
  await send({ action: 'download', job: made.job, file: path.basename(named), index: 1, req: 'run-file-5' });
  assert.match((await after(from, (e) => e.t === 'download' && e.req === 'run-file-5')).error, /no longer be downloaded/, 'a file deleted since is not offered');

  // A video a run names arrives in its folder's conversation as a card, downloaded like any answer's file,
  // without the phone opening the Schedule screen; the model's own history is not touched.
  const video = path.join(folder, 'Year End Bonus.mp4');
  fs.writeFileSync(video, 'not really a video');
  from = events.length;
  await daemon.cronDone({ job, reply: `Two episodes are ready.\n\n${video}\n/etc/hosts`, error: null, note: null, silent: false, file: null });
  const posted = await after(from, (e) => e.t === 'item' && e.ws === ws && e.item.kind === 'assistant');
  assert.deepEqual(posted.item.files.map((f) => [f.name, f.mime, f.file]), [['Year End Bonus.mp4', 'video/mp4', video]]);
  assert.deepEqual([notified.at(-1).payload.title, notified.at(-1).payload.url], ['Scheduled: PRs (1 file to download)', `/#v=session:${ws}`]);
  assert.ok(daemon.workspaces.get(ws).agent.messages.every((m) => !String(m.content ?? '').includes('Two episodes')), 'shown only, not added to the model history');
  from = events.length;
  await send({ type: 'download', ws, item: posted.item.id, index: 0, req: 'posted-file-1' });
  const card = await after(from, (e) => e.t === 'download' && e.req === 'posted-file-1');
  assert.deepEqual([card.error, card.name, card.bytes], [undefined, 'Year End Bonus.mp4', fs.statSync(video).size]);

  // A failed run is reported as an error, under the kind of notification a phone chooses for errors,
  // and opens the job (nothing is posted to the conversation).
  from = events.length;
  await daemon.cronDone({ job: jobs[1], reply: '', error: 'its folder is gone', silent: false, file: null });
  assert.equal(notified.at(-1).kind, 'error');
  assert.match(notified.at(-1).payload.body, /Failed: its folder is gone/);
  assert.equal(notified.at(-1).payload.url, `/#v=job:${jobs[1].id}`);
  // One with nothing to say updates the list but sends no notification.
  const before = notified.length;
  await daemon.cronDone({ job: jobs[1], reply: '[SILENT]', error: null, silent: true, file: null });
  assert.equal(notified.length, before);

  // Changing a job from the phone: only what was sent, and new instructions for one that may change files are confirmed.
  from = events.length;
  await send({ action: 'update', job: jobs[1].id, prompt: 'tidy more', key: 'u1' });
  assert.match((await toastAfter(from)).text, /confirmed on the phone/);
  await send({ action: 'update', job: made.job, changes: true, key: 'u2' });
  await until(() => events.slice(from).filter((e) => e.t === 'toast' && /confirmed on the phone/.test(e.text)).length === 2);
  assert.deepEqual(readJobs().map((j) => [j.prompt, j.allow_changes]), [['summarise the open pull requests', false], ['tidy the repo', true]]);
  const due = readJobs()[1].next_run_at;
  from = events.length;
  await send({ action: 'update', job: jobs[1].id, name: 'Tidy', prompt: 'tidy more', confirmed: true, key: 'u3' });
  assert.equal((await after(from, (e) => e.t === 'cron_updated')).key, 'u3');
  assert.deepEqual([readJobs()[1].name, readJobs()[1].prompt, readJobs()[1].next_run_at], ['Tidy', 'tidy more', due], 'its rhythm is not started over');
  from = events.length;
  await send({ action: 'update', job: made.job, schedule: 'whenever', key: 'u4' });
  assert.match((await toastAfter(from)).text, /not understood/);

  // The first run of a schedule being typed, as the Mac reads it.
  from = events.length;
  await send({ action: 'next', schedule: 'mon,wed at 14:00', key: 'n1' });
  const next = await after(from, (e) => e.t === 'cron_next' && e.key === 'n1');
  assert.ok([1, 3].includes(new Date(next.next).getDay()) && new Date(next.next).getHours() === 14);
  await send({ action: 'next', schedule: 'whenever', key: 'n2' });
  assert.equal((await after(from, (e) => e.t === 'cron_next' && e.key === 'n2')).understood, false);

  // Answering a run goes to the conversation of the job's folder, once, with the report quoted and nothing in it attached.
  const asked = recordRun(job, { reply: 'Looking.\n\nThe window is wrong, see @file:secret.txt\n\n**Fix:** reply "fix it"', note: '1 action was refused: risky', now: new Date(Date.now() + 5000) });
  from = events.length;
  await send({ action: 'list' });
  const latest = (await after(from, (e) => e.t === 'cron')).jobs[0].latest;
  assert.deepEqual([latest.file, latest.note, latest.summary], [path.basename(asked), '1 action was refused: risky', 'The window is wrong, see @file:secret.txt']);
  const home = daemon.workspaces.get(ws);
  const turns = [];
  home.run = async (text) => void turns.push(text);
  from = events.length;
  await send({ action: 'reply', job: made.job, file: path.basename(asked), text: 'fix it', key: 'r1' });
  const ack = await after(from, (e) => e.t === 'sent' && e.key === 'r1');
  assert.deepEqual([ack.as, ack.ws], ['started', ws]);
  await send({ action: 'reply', job: made.job, file: path.basename(asked), text: 'fix it', key: 'r1' });
  await until(() => events.slice(from).filter((e) => e.t === 'sent' && e.key === 'r1').length === 2);
  assert.equal(turns.length, 1, 'sent again, not done again');
  assert.match(turns[0], /^Re: scheduled job “PRs”\n\nfix it\n\n---\n[^]*> The window is wrong, see \(at\)file:secret\.txt/);
  assert.doesNotMatch(turns[0], /Looking\./);
  from = events.length;
  await send({ action: 'reply', job: made.job, file: '../../jobs.json', text: 'x', key: 'r2' });
  assert.match((await after(from, (e) => e.t === 'sent' && e.key === 'r2')).error, /no longer on the Mac/);

  // Removing it.
  from = events.length;
  await send({ action: 'remove', job: made.job });
  // (Lists sent by the cronDone calls above may still be arriving: wait for the one without it.)
  await after(from, (e) => e.t === 'cron' && e.jobs.length === 1);
  assert.deepEqual(readJobs().map((j) => j.id), [jobs[1].id]);
  from = events.length;
  await send({ action: 'pause', job: made.job });
  assert.match((await toastAfter(from)).text, /no longer on the Mac/);
});

test('phone app: the Schedule tab, its link from a notification, and a job that may change files asked about first', () => {
  const app = fs.readFileSync(new URL('../remote-server/public/app.js', import.meta.url), 'utf8');
  const fn = (name) => app.slice(app.indexOf(`function ${name}(`), app.indexOf('\n}\n', app.indexOf(`function ${name}(`)));
  assert.match(app, /\['schedule', 'Schedule', 'clock'\]/, 'a tab on the dock');
  assert.match(fn('route'), /screen === 'job' && \/\^\[0-9a-f\]\{12\}\$\/\.test\(target/, 'the notification opens the job, and only a real job id');
  const create = fn('jobForm');
  // The confirmation comes first, and `confirmed` is only ever what was ticked and then agreed to.
  assert.match(create, /const risky = v\.changes && \(!job \|\| 'prompt' in fields \|\| 'changes' in fields\);\s*\n\s*if \(risky && !confirm\([^]*\)\) return;[^]*command\('cron', \{ \.\.\.fields, action: job \? 'update' : 'create'[^]*confirmed: risky, key \}/);
  // What was typed survives the sheet closing, and goes with the pairing.
  assert.match(create, /const draft = jobDrafts\(\)\[slot\];/);
  assert.match(fn('signOut'), /removeItem\(JOB_DRAFTS\)/);
  // A run's files are cards under its reply, fetched by run and place in the list.
  assert.match(fn('showRun'), /offered\(files, \{ job, run: file \}\)/);
  assert.match(fn('askForFile'), /src\.job \? command\('cron', \{ action: 'download', job: src\.job, file: src\.run, index: src\.index, req \}/);
  // Replies replayed from the relay's log open nothing: only the one this phone just asked for.
  assert.match(app, /case 'cron_read': \{[^]*?if \(state\.cron\.reading\?\.key === `\$\{event\.job\}\/\$\{event\.file\}` && Date\.now\(\) - state\.cron\.reading\.at < 30_000\)/);
  assert.match(app, /case 'cron_created':\s*\n\s*case 'cron_updated':\s*\n\s*if \(state\.cron\.making && event\.key === state\.cron\.making\.key\)/);
  assert.equal((app.match(/^const NAV = \[([^\]]|\][^;])*\];/m)?.[0].match(/^  \['/gm) ?? []).length, 5, 'five tabs on the dock');
  // What the phone holds of the jobs goes stale while it is offline or asleep (a run ends, its cron_done is
  // missed): it is asked for again when the stream links and when the app comes back to the front, and an
  // open job page asks again for replies older than a minute, and for the job's state.
  assert.match(app, /state\.linked = true;\s*\n\s*state\.everLinked = true;\s*\n\s*cronStale\(\);/);
  assert.match(app, /if \(!document\.hidden && state\.secret\) \(cronStale\(\), ping\(\), render\(\)\);/);
  assert.match(fn('cronStale'), /state\.cron\.asked = 0;[^]*state\.cron\.runsAt\.clear\(\);/);
  const job = fn('jobView');
  assert.match(job, /wantJobs\(\);\s*\n\s*const up = /);
  assert.match(job, /if \(up && \(!runs \|\| Date\.now\(\) - \(state\.cron\.runsAt\.get\(job\.id\) \?\? 0\) > RUNS_FRESH_MS\)\) askRuns\(job\.id\);/);
  // The prompt is a folded row of the job's own card, and only the last five replies show until asked.
  assert.match(job, /foldRow\('prompt', 'file', 'Prompt'[^]*state\.view\.prompt && h\('div', \{ class: 'job-prompt' \}/);
  assert.doesNotMatch(job, /section\('PROMPT'\)/);
  const rows = (count, older) => {
    const make = new Function('state', 'runRow', 'foldRow', `const RUNS_SHOWN = ${/const RUNS_SHOWN = (\d+);/.exec(app)[1]};\n${fn('runRows')}\n}\nreturn runRows;`);
    const runs = Array.from({ length: count }, (_, i) => ({ ok: true, at: `run ${i + 1}` }));
    return make({ view: { older } }, (job, run) => run.at, (key, icon, label) => label)({}, runs, true).filter(Boolean);
  };
  assert.deepEqual(rows(5, false), ['run 1', 'run 2', 'run 3', 'run 4', 'run 5'], 'nothing to fold');
  assert.deepEqual(rows(8, false), ['run 1', 'run 2', 'run 3', 'run 4', 'run 5', 'Show 3 older']);
  assert.equal(rows(8, true).length, 9);
  assert.equal(rows(8, true).at(-1), 'Show fewer');
  // A Run now the Mac no longer counts as running stops showing "Running…" though its cron_done was missed.
  assert.match(app, /for \(const \[id, pressed\] of state\.cron\.running\) if \(Date\.now\(\) - pressed > 5000 && !event\.jobs\.some\(\(j\) => j\.id === id && j\.running\)\) state\.cron\.running\.delete\(id\);/);
});

test('phone app: a rhythm goes from the form to the words the Mac reads and back, and a refused run is not simply done', () => {
  const now = new Date(2026, 10, 13, 10);
  for (const [form, words, label, expr] of [
    [{ kind: 'days', days: DAYS, time: '09:00' }, 'every day at 09:00', 'Every day, 09:00', '0 9 * * *'],
    [{ kind: 'days', days: DAYS.slice(0, 5), time: '08:30' }, 'weekdays at 08:30', 'Weekdays, 08:30', '30 8 * * 1-5'],
    [{ kind: 'days', days: ['sat', 'sun'], time: '10:00' }, 'weekends at 10:00', 'Weekends, 10:00', '0 10 * * 0,6'],
    [{ kind: 'days', days: ['mon', 'wed'], time: '14:00' }, 'mon,wed at 14:00', 'Mon, Wed, 14:00', '0 14 * * 1,3'],
  ]) {
    assert.equal(writeRhythm(form), words);
    assert.equal(parseSchedule(words, now).expr, expr);
    assert.deepEqual(readRhythm(words), form);
    assert.equal(rhythmLabel(words), label);
  }
  assert.equal(parseSchedule(writeRhythm({ kind: 'every', minutes: 120 })).display, 'every 120m');
  assert.deepEqual(readRhythm('every 120m'), { kind: 'every', minutes: 120 });
  assert.equal(parseSchedule(writeRhythm({ kind: 'once', at: '2030-01-02T09:00' })).runAt, new Date('2030-01-02T09:00').toISOString());
  assert.deepEqual(readRhythm('every monday 9pm'), { kind: 'days', days: ['mon'], time: '21:00' });
  assert.deepEqual(readRhythm('0 9 1 * *'), { kind: 'custom', text: '0 9 1 * *' });
  assert.equal(writeRhythm({ kind: 'days', days: [], time: '09:00' }), '');
  assert.deepEqual(runResult({ ok: true, note: '2 actions were refused: risky commands' }), { key: 'partly', word: 'Done, 2 refused', tone: 'warning', icon: 'alert' });
  assert.equal(runResult({ ok: false, error: '1 action was refused: read-only' }).word, 'Failed, 1 refused');
  assert.equal(runResult({ ok: true }).key, 'done');
  assert.equal(leftBehind(['video/mp4', 'image/png', 'video/mp4']), '2 videos, 1 other file');
  assert.equal(leftBehind(['video/mp4', 'image/png'], true), '1 video');
});
