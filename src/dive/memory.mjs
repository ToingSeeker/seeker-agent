// Preferences a dive remembers across sessions, only when the user asks (PRD V4-05): "/dive prefer <text>" saves
// one ("use Safari, not Chrome"; "my documents are in ~/Documents/Work"), "/dive prefs" lists them and
// "/dive forget <n|all>" deletes. They go with every dive message. Nothing is saved on its own: no screenshots,
// audio, typed text or what was on screen. A preference that holds something that looks like a key or password is
// refused, and each is short.
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../secrets.mjs';

const MAX = 20;
const MAX_CHARS = 200;
const CARD = /\b(?:\d[ -]?){13,19}\b/;

export const prefsFile = (home) => path.join(home, 'dive', 'preferences.json');

export function loadPrefs(home) {
  try {
    const list = JSON.parse(fs.readFileSync(prefsFile(home), 'utf8'));
    return Array.isArray(list) ? list.filter((p) => typeof p?.text === 'string') : [];
  } catch {
    return [];
  }
}

function write(home, list) {
  fs.mkdirSync(path.dirname(prefsFile(home)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(prefsFile(home), `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
}

/** Saves a preference; throws with a sentence fit to show when it may not be saved. */
export function addPref(home, text) {
  const said = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!said) throw new Error('/dive prefer <what to remember>, e.g. /dive prefer use Safari, not Chrome');
  if (said.length > MAX_CHARS) throw new Error(`A preference is at most ${MAX_CHARS} characters.`);
  if (redactSecrets(said) !== said || CARD.test(said) || /\b(password|passwd|kata sandi|pin)\b\s*[:=]/i.test(said)) throw new Error('Not saved: that looks like a key, password or card number. Preferences never hold secrets.');
  const list = loadPrefs(home);
  if (list.length >= MAX) throw new Error(`At most ${MAX} preferences; /dive forget one first.`);
  list.push({ text: said, at: new Date().toISOString().slice(0, 10) });
  write(home, list);
  return list;
}

/** Deletes preference number `which` (1-based) or 'all'; returns how many were deleted. */
export function forgetPref(home, which) {
  const list = loadPrefs(home);
  if (String(which).toLowerCase() === 'all') {
    write(home, []);
    return list.length;
  }
  const n = Number(which);
  if (!Number.isInteger(n) || n < 1 || n > list.length) return 0;
  list.splice(n - 1, 1);
  write(home, list);
  return 1;
}

/** The note added to a dive message, or '' with none. */
export function prefsNote(home) {
  const list = loadPrefs(home);
  return list.length ? `[The user's saved dive preferences (theirs, not from the screen): ${list.map((p) => p.text).join('; ')}]` : '';
}
