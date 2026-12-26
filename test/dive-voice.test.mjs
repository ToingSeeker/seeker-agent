// A dive's voice (src/dive-voice.mjs): replies read aloud with `say` or an Azure voice, the microphone
// recorded until the user pauses, "stop" heard as the end of the dive, and the /dive voice command.
// Nothing here speaks or records: `say`, `afplay`, ffmpeg and Azure are faked.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
process.env.SEEKER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-dive-voice-home-'));
const { Narrator, hear, instantAction, isStopCommand, record, silenceEvent, speak, spokenText, voiceRound } = await import('../src/dive-voice.mjs');
const { describeDive, diveNote, newDive, parseVoice, voiceOf } = await import('../src/dive.mjs');
const { DEFAULTS, SETTINGS } = await import('../src/config.mjs');
const { Permissions } = await import('../src/permissions.mjs');
const { runCommand } = await import('../src/commands.mjs');

/** A spawn that runs no program: each child is handed to `script` to act out, and kept in `spawned`. */
function fakeSpawn(script = () => {}) {
  const spawned = [];
  const spawnImpl = (file, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stderr = new PassThrough();
    const seen = { file, args, child, input: '', killed: null };
    child.stdin.on('data', (d) => (seen.input += d));
    child.kill = (sig) => {
      seen.killed = sig;
      // ffmpeg finishes its file on SIGINT and exits 255; `say` and `afplay` just end.
      setImmediate(() => child.emit('close', sig === 'SIGINT' ? 255 : null, sig === 'SIGINT' ? null : sig));
    };
    spawned.push(seen);
    script(child, file, args);
    return child;
  };
  return { spawnImpl, spawned };
}

const later = (ms, fn) => setTimeout(fn, ms);

test('dive voice: a reply is said without code, links or markdown, and cut at a sentence', () => {
  const said = spokenText('## Langkah 1\n\nKlik **Simpan** di [menu File](https://x.y/z).\n\n```js\nconsole.log(1)\n```\n- Lalu tekan `Cmd+S`.\n| a | b |');
  assert.equal(said, 'Langkah 1\nKlik Simpan di menu File.\nLalu tekan Cmd+S.\na b');
  const long = `${'Satu kalimat pendek. '.repeat(10)}Ini sisa yang terlalu panjang untuk dibaca semuanya`;
  const cut = spokenText(long, 100);
  assert.ok(cut.length <= 100);
  assert.match(cut, /pendek\.$/);
  assert.equal(spokenText('```\nonly code\n```'), '');
});

test('dive voice: "stop" said by itself ends the dive; a sentence with stop in it does not', () => {
  for (const said of ['Stop.', 'stop!', 'berhenti', 'Berhenti dulu.', 'oke selesai', 'udah cukup', 'dive off', "That's all"]) assert.equal(isStopCommand(said), true, said);
  for (const said of ['stop the music app', 'jangan berhenti', 'lanjut', 'klik stop', '']) assert.equal(isStopCommand(said), false, said);
});

test('dive voice: say reads on stdin in the chosen voice, stops when aborted, and reports a failure', async () => {
  const ok = fakeSpawn((child) => child.stdin.on('finish', () => setImmediate(() => child.emit('close', 0, null))));
  await speak('-v trick Klik Simpan.', { diveSayVoice: 'Damayanti' }, { spawnImpl: ok.spawnImpl });
  assert.equal(ok.spawned[0].file, 'say');
  assert.deepEqual(ok.spawned[0].args, ['-v', 'Damayanti']);
  assert.equal(ok.spawned[0].input, '-v trick Klik Simpan.', 'the text is never an argument');

  const slow = fakeSpawn();
  const controller = new AbortController();
  const speaking = speak('panjang sekali', {}, { spawnImpl: slow.spawnImpl, signal: controller.signal });
  later(10, () => controller.abort());
  await speaking;
  assert.equal(slow.spawned[0].killed, 'SIGTERM');
  assert.deepEqual(slow.spawned[0].args, [], 'no voice set: the system voice');

  const broken = fakeSpawn((child) => setImmediate(() => (child.stderr.write('Voice `Nobody` not found.\n'), setImmediate(() => child.emit('close', 1, null)))));
  await assert.rejects(speak('halo', { diveSayVoice: 'Nobody' }, { spawnImpl: broken.spawnImpl }), /Nobody/);
  const none = fakeSpawn();
  await speak('   ', {}, { spawnImpl: none.spawnImpl });
  assert.equal(none.spawned.length, 0, 'nothing to say runs nothing');
});

test('dive voice: an Azure voice is spoken by Azure and played with afplay, the sound file removed after', async () => {
  let asked;
  const fetchImpl = async (url, init) => {
    asked = { url, init };
    return new Response(Buffer.from('ID3fake'), { status: 200 });
  };
  let played;
  const player = fakeSpawn((child, file, args) => {
    played = { file, args, existed: fs.existsSync(args[0]), bytes: fs.readFileSync(args[0], 'utf8') };
    setImmediate(() => child.emit('close', 0, null));
  });
  const config = { diveSayVoice: 'id-ID-ArdiNeural', azureSpeechKey: 'k', azureSpeechRegion: 'southeastasia' };
  await speak('Klik Simpan.', config, { spawnImpl: player.spawnImpl, fetchImpl, env: {} });
  assert.match(asked.url, /southeastasia\.tts\.speech\.microsoft\.com/);
  assert.match(String(asked.init.body), /id-ID-ArdiNeural.*Klik Simpan\./);
  assert.equal(played.file, 'afplay');
  assert.equal(played.existed, true);
  assert.equal(played.bytes, 'ID3fake');
  assert.equal(fs.existsSync(played.args[0]), false, 'the sound is deleted once played');
  await assert.rejects(speak('halo', { diveSayVoice: 'id-ID-ArdiNeural' }, { spawnImpl: player.spawnImpl, fetchImpl, env: {} }), /No Azure Speech key/);
});

test('dive voice: the microphone is recorded until the user has spoken and paused', async () => {
  assert.deepEqual(silenceEvent('[silencedetect @ 0x1] silence_start: 2.5'), { kind: 'start', at: 2.5 });
  assert.deepEqual(silenceEvent('[silencedetect @ 0x1] silence_end: 3.1 | silence_duration: 0.6'), { kind: 'end', at: 3.1 });
  assert.equal(silenceEvent('size=  10kB time=00:00:01'), null);

  // Quiet, then speech, then a pause: stopped with SIGINT so the file is finished.
  const talk = fakeSpawn((child) => {
    later(5, () => child.stderr.write('[silencedetect @ 0x1] silence_start: 0\n'));
    later(10, () => child.stderr.write('[silencedetect @ 0x1] silence_end: 1.8 | silence_duration: 1.8\n'));
    later(15, () => child.stderr.write('[silencedetect @ 0x1] silence_start: 4.2\n'));
  });
  assert.equal(await record('/tmp/x.wav', { spawnImpl: talk.spawnImpl, waitMs: 5000 }), true);
  assert.equal(talk.spawned[0].killed, 'SIGINT');
  const args = talk.spawned[0].args;
  assert.deepEqual(args.slice(args.indexOf('-f'), args.indexOf('-f') + 4), ['-f', 'avfoundation', '-i', ':default']);
  assert.equal(args.at(-1), '/tmp/x.wav');

  // Speaking from the first moment: the first pause is the end.
  const straight = fakeSpawn((child) => later(5, () => child.stderr.write('silence_start: 2.9\n')));
  assert.equal(await record('/tmp/x.wav', { spawnImpl: straight.spawnImpl, waitMs: 5000 }), true);

  // Nobody speaks: given up after waitMs, nothing to turn into text.
  const quiet = fakeSpawn((child) => later(5, () => child.stderr.write('silence_start: 0\n')));
  assert.equal(await record('/tmp/x.wav', { spawnImpl: quiet.spawnImpl, waitMs: 40 }), false);
  assert.equal(quiet.spawned[0].killed, 'SIGINT');

  // Typing in the box aborts it.
  const typed = fakeSpawn();
  const controller = new AbortController();
  later(10, () => controller.abort());
  assert.equal(await record('/tmp/x.wav', { spawnImpl: typed.spawnImpl, signal: controller.signal }), false);

  // No microphone access: ffmpeg ends by itself with an error, said with where to allow it.
  const denied = fakeSpawn((child) => later(5, () => (child.stderr.write('[avfoundation] Error opening input: Input/output error\n'), later(5, () => child.emit('close', 1, null)))));
  await assert.rejects(record('/tmp/x.wav', { spawnImpl: denied.spawnImpl }), /Input\/output error.*Privacy & Security → Microphone/s);
});

test('dive voice: hear turns what was said into text, deletes the recording, and gives "" for silence', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'seeker-hear-bin-'));
  for (const name of ['ffmpeg', 'whisper-cli']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
  const model = path.join(bin, 'ggml-base.bin');
  fs.writeFileSync(model, 'x');
  const config = { voiceEngine: 'whisper-cpp', voiceWhisperModel: model };
  const env = { PATH: bin };
  let file;
  const mic = fakeSpawn((child, _f, args) => {
    file = args.at(-1);
    fs.writeFileSync(file, 'RIFF');
    later(5, () => child.stderr.write('silence_start: 2.0\n'));
  });
  let heardAt = 0;
  const text = await hear(config, { env, spawnImpl: mic.spawnImpl, transcribeImpl: async (f) => ({ text: `heard ${fs.readFileSync(f, 'utf8')}` }), onHeard: () => heardAt++ });
  assert.equal(text, 'heard RIFF');
  assert.equal(heardAt, 1);
  assert.equal(fs.existsSync(file), false, 'the recording is deleted');

  const silent = await hear(config, { env, spawnImpl: mic.spawnImpl, transcribeImpl: async () => { throw new Error('Nothing was heard in that voice note.'); } });
  assert.equal(silent, '');
  await assert.rejects(hear({ voiceEngine: 'off' }, { env, spawnImpl: mic.spawnImpl }), /off/);
  await assert.rejects(hear({ voiceEngine: 'groq' }, { env: { PATH: bin }, spawnImpl: mic.spawnImpl }), /Groq|ffmpeg/);
});

test('dive voice: settings, the note to the model, and /dive voice', async () => {
  assert.equal(DEFAULTS.diveVoice, 'off');
  assert.equal(DEFAULTS.diveSayVoice, '');
  assert.equal(SETTINGS.diveVoice.parse('ON'), 'on');
  assert.equal(SETTINGS.diveVoice.parse('loud'), undefined);
  assert.equal(SETTINGS.diveSayVoice.parse('Damayanti'), 'Damayanti');
  assert.equal(SETTINGS.diveSayVoice.parse('default'), '');
  assert.equal(SETTINGS.diveSayVoice.parse('x; rm -rf ~'), undefined);
  assert.equal(SETTINGS.diveVoice.terminalOnly && SETTINGS.diveSayVoice.terminalOnly, true);
  assert.deepEqual(voiceOf('on'), { speak: true, listen: true });
  assert.deepEqual(voiceOf('baca'), { speak: true, listen: false });
  assert.deepEqual(voiceOf('nonsense'), { speak: false, listen: false });
  assert.equal(parseVoice('dengar'), 'listen');

  const plain = newDive('guide', 30);
  assert.doesNotMatch(diveNote(plain), /read aloud|by voice/);
  const loud = newDive('guide', 30, voiceOf('on'));
  assert.match(diveNote(loud), /read aloud/);
  assert.match(diveNote(loud), /before each screen action write one short sentence/);
  assert.match(diveNote(loud), /by voice/);
  assert.match(describeDive(loud), /voice: replies read aloud, then it listens/);

  const out = [];
  const ui = { c: new Proxy({}, { get: () => (s) => s }), line: (s) => out.push(s), notice: (s) => out.push(s), warn: (s) => out.push(`!${s}`), screen: null };
  const permissions = new Permissions({ mode: 'ask', cwd: os.tmpdir(), ask: null });
  const ctx = { agent: { caps: { vision: true }, model: 'm', provider: {}, messages: [], state: {}, board: { clear() {} } }, ui, term: null, config: { ...DEFAULTS }, permissions, session: { startNew() {} }, hub: null };
  await runCommand('/dive voice on', ctx);
  assert.match(out.join('\n'), /No dive is on/);
  if (process.platform !== 'darwin') return;
  ctx.config.diveVoice = 'speak';
  const started = await runCommand('/dive guide open TextEdit', ctx);
  assert.equal(started.prompt, 'Dive task: open TextEdit');
  assert.deepEqual(permissions.dive.voice, { speak: true, listen: false }, 'diveVoice gives the dive its voice');
  assert.equal((await runCommand('/dive voice', ctx))?.prompt, undefined, '/dive voice is not a task');
  assert.deepEqual(permissions.dive.voice, { speak: true, listen: true });
  await runCommand('/dive voice off', ctx);
  assert.deepEqual(permissions.dive.voice, { speak: false, listen: false });
  out.length = 0;
  await runCommand('/dive voice loud', ctx);
  assert.match(out.join('\n'), /!.*\/dive voice on\|speak\|listen\|off/);
  assert.equal(permissions.dive.mode, 'guide', 'a bad /dive voice word starts no new dive');
});

/** A message box that records what was handed in or typed, with `text` as what is being typed now. */
function fakeTerm({ open = true } = {}) {
  const term = { injected: [], typed: [], text: '', reading: { text: () => term.text } };
  term.inject = (v) => (open ? (term.injected.push(v), true) : false);
  term.typeIn = (t) => term.typed.push(t);
  return term;
}
const fakeUi = () => {
  const out = [];
  return { out, notice: (s) => out.push(s), warn: (s) => out.push(`!${s}`) };
};

test('dive voice: a round reads the reply, then listens and hands in what was heard; a reply is read once', async () => {
  const steps = [];
  const speakImpl = async (text) => steps.push(`say ${text}`);
  const hearImpl = async () => (steps.push('listen'), 'klik tombol biru');
  const dive = newDive('guide', 30, voiceOf('on'));
  const term = fakeTerm();
  const ui = fakeUi();
  const round = voiceRound({ dive, reply: '**Klik** Simpan.', term, ui, speakImpl, hearImpl, pollMs: 5 });
  await round.done;
  assert.deepEqual(steps, ['say Klik Simpan.', 'listen']);
  assert.deepEqual(term.injected, [{ voice: 'klik tombol biru' }]);
  assert.equal(round.spoken, '**Klik** Simpan.');

  steps.length = 0;
  await voiceRound({ dive, reply: '**Klik** Simpan.', spoken: round.spoken, term, ui, speakImpl, hearImpl }).done;
  assert.deepEqual(steps, ['listen'], 'the same reply is not read again');

  // The box closed meanwhile: what was heard is put in it instead of lost.
  const closed = fakeTerm({ open: false });
  await voiceRound({ dive, reply: '', term: closed, ui, speakImpl, hearImpl }).done;
  assert.deepEqual(closed.typed, ['klik tombol biru']);

  // A dive without a voice does nothing.
  steps.length = 0;
  await voiceRound({ dive: newDive('guide', 30), reply: 'x', term, ui, speakImpl, hearImpl }).done;
  assert.deepEqual(steps, []);
});

test('dive voice: typing stops the round, a dive ended meanwhile is not listened for, and a failing part is switched off', async () => {
  const dive = newDive('drive', 30, voiceOf('on'));
  const term = fakeTerm();
  const ui = fakeUi();
  let aborted = false;
  const speakImpl = (_t, _c, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => ((aborted = true), resolve())));
  let listened = false;
  const hearImpl = async () => ((listened = true), 'x');
  const round = voiceRound({ dive, reply: 'Selesai.', term, ui, speakImpl, hearImpl, pollMs: 5 });
  setTimeout(() => (term.text = 'a'), 15);
  // The poll timer is unref'd (the TUI keeps the process alive); keep the loop alive here until it fires.
  const keepAlive = setInterval(() => {}, 1000);
  await round.done;
  clearInterval(keepAlive);
  assert.equal(aborted, true, 'typing cut the voice short');
  assert.equal(listened, false, 'and nothing was listened for');
  assert.deepEqual(term.injected, []);

  term.text = '';
  await voiceRound({ dive, reply: 'Lagi.', term, ui, speakImpl: async () => {}, hearImpl, isCurrent: () => false }).done;
  assert.equal(listened, false, 'the dive was ended while speaking');

  await voiceRound({ dive, reply: 'Baru.', term, ui, speakImpl: async () => { throw new Error('say failed'); }, hearImpl: async () => { throw new Error('no mic'); } }).done;
  assert.deepEqual(dive.voice, { speak: false, listen: false });
  assert.match(ui.out.join('\n'), /Reading aloud is off for this dive: say failed/);
  assert.match(ui.out.join('\n'), /Listening is off for this dive: no mic/);

  const quietDive = newDive('guide', 30, voiceOf('listen'));
  const quiet = fakeUi();
  await voiceRound({ dive: quietDive, reply: 'x', term, ui: quiet, hearImpl: async () => '' }).done;
  assert.match(quiet.out.join('\n'), /Nothing heard\. Press Enter/);
  assert.equal(quietDive.voice.listen, true, 'silence does not switch listening off');
});

test('dive voice: the narrator says each sentence as it is written, never code, and once a tool starts says the rest', async () => {
  const said = [];
  const narrator = new Narrator({ speakImpl: async (text) => said.push(text) });
  narrator.push('Aku buka ');
  narrator.push('Safari dulu. Lalu');
  await narrator.idle;
  assert.deepEqual(said, ['Aku buka Safari dulu.'], 'a sentence is said as soon as it ends');
  narrator.push(' klik tab baru');
  narrator.pause(); // a tool is about to run
  await narrator.idle;
  assert.deepEqual(said, ['Aku buka Safari dulu.', 'Lalu klik tab baru']);
  narrator.push('Langkahnya:\n1. Klik **Simpan**.\n```js\nconsole.log(');
  narrator.push('1)\n```\nSelesai. ');
  narrator.pause();
  await narrator.idle;
  assert.deepEqual(said.slice(2), ['Langkahnya:\nKlik Simpan.', 'Selesai.'], 'list numbers stay with their line; code split across pieces is never said');
  assert.equal(narrator.spoke, true);
  narrator.reset();
  assert.equal(narrator.spoke, false, 'a new turn has said nothing yet');
});

test('dive voice: stopping the narrator cuts it off and drops what waits; a failure quiets it for good', async () => {
  const said = [];
  let cut = 0;
  const speakImpl = (text, _c, { signal }) =>
    new Promise((resolve) => {
      said.push(text);
      signal.addEventListener('abort', () => ((cut += 1), resolve()), { once: true });
    });
  const narrator = new Narrator({ speakImpl });
  for (const piece of ['Satu. ', 'Dua. ', 'Tiga. ']) narrator.push(piece);
  await new Promise((r) => setImmediate(r));
  narrator.stop();
  await narrator.idle;
  assert.deepEqual(said, ['Satu.'], 'what was waiting is not said');
  assert.equal(cut, 1, 'the sentence being said was cut off');

  const errors = [];
  const broken = new Narrator({ speakImpl: async () => { throw new Error('say failed'); }, onError: (err) => errors.push(err.message) });
  broken.push('Satu. Dua. ');
  await broken.idle;
  broken.push('Tiga. ');
  await broken.idle;
  assert.deepEqual(errors, ['say failed'], 'told once, then quiet');
});

test('dive voice: a reply already narrated is not read again; the round waits for it, then listens, and typing silences it', async () => {
  const steps = [];
  let release;
  const narrator = new Narrator({
    speakImpl: (text, _c, { signal }) =>
      new Promise((resolve) => {
        let over = false;
        const end = () => ((over = true), resolve());
        steps.push(`narrate ${text}`);
        release = end;
        signal.addEventListener('abort', () => over || (steps.push('cut'), end()), { once: true });
      }),
  });
  narrator.push('Sudah kebuka. ');
  const dive = newDive('drive', 30, voiceOf('on'));
  const term = fakeTerm();
  const ui = fakeUi();
  const round = voiceRound({ dive, reply: 'Sudah kebuka.', narrator, term, ui, speakImpl: async (t) => steps.push(`say ${t}`), hearImpl: async () => (steps.push('listen'), 'lanjut'), pollMs: 5 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(steps, ['narrate Sudah kebuka.'], 'not listening while the narrator still speaks');
  release();
  await round.done;
  assert.deepEqual(steps, ['narrate Sudah kebuka.', 'listen']);
  assert.equal(round.spoken, 'Sudah kebuka.');

  steps.length = 0;
  narrator.reset();
  narrator.push('Masih jalan. ');
  const typed = fakeTerm();
  const second = voiceRound({ dive, reply: 'Masih jalan.', narrator, term: typed, ui, hearImpl: async () => (steps.push('listen'), 'x'), pollMs: 5 });
  setTimeout(() => (typed.text = 'a'), 15);
  const keepAlive = setInterval(() => {}, 1000);
  await second.done;
  clearInterval(keepAlive);
  assert.deepEqual(steps, ['narrate Masih jalan.', 'cut'], 'typing cut the narrator off, and nothing was listened for');
});

test('dive voice: short commands said by themselves are screen actions done without the model', () => {
  assert.deepEqual(instantAction('Scroll down.'), { action: 'scroll', dy: 5 });
  assert.deepEqual(instantAction('tolong gulir ke bawah dong'), { action: 'scroll', dy: 5 });
  assert.deepEqual(instantAction('ke atas'), { action: 'scroll', dy: -5 });
  assert.deepEqual(instantAction('Tab baru'), { action: 'press', keys: 'cmd+t' });
  assert.deepEqual(instantAction('open a new tab'), { action: 'press', keys: 'cmd+t' });
  assert.deepEqual(instantAction('kembali'), { action: 'press', keys: 'cmd+[' });
  assert.deepEqual(instantAction('go forward'), { action: 'press', keys: 'cmd+]' });
  assert.deepEqual(instantAction('Undo!'), { action: 'press', keys: 'cmd+z' });
  assert.deepEqual(instantAction('Open Safari.'), { action: 'open', app: 'safari' });
  assert.deepEqual(instantAction('buka visual studio'), { action: 'open', app: 'visual studio' });
  assert.deepEqual(instantAction('buka google.com'), { action: 'open', url: 'https://google.com' });
  // Anything longer or different is for the model.
  for (const words of ['scroll down to the comments', 'buka file laporan di desktop', 'kembali ke halaman utama', 'open', 'stop', '', 'kirim pesan ke Budi', 'open safari; rm -rf']) {
    assert.equal(instantAction(words), null, words);
  }
});
