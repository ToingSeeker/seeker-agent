// Where an instruction in a dive goes (PRD V3-06), decided before any model is asked:
//   stop     "stop", "berhenti"… said or typed by itself: the dive ends
//   local    a short, unambiguous command in a drive dive ("scroll down", "tab baru", "open Safari"): done at once
//            as one screen_act, without a model (src/dive-voice.mjs instantAction)
//   coding   an explicit hand-off to the coding agent ("code: …" or "/code …"): the dive ends and the rest is
//            asked in the conversation as usual
//   planner  a long or multi-step task: the conversation's own model, which plans better
//   vision   everything else: the fast diveModel when one is set
// Every route goes through the same permission check: a local command is a screen_act like any other.
//
// Acting before an utterance ends (V3-07): earlyAction() takes a partial transcript and returns an action only when
// it is low-risk, unambiguous and reversible — scrolling — so a dive can start moving while the user still talks.
import { instantAction, isStopCommand } from '../dive-voice.mjs';

const CODING = /^(?:code|coding|kode)\s*:\s*(.+)$|^\/code\s+(.+)$/is;
const STEPS = /\b(?:then|after that|and then|next|lalu|kemudian|setelah itu|habis itu|terus)\b/i;

/** The route of `text` in a dive of `mode`: { route, action?, task? }. */
export function routeInstruction(text, { mode = 'drive' } = {}) {
  const said = String(text ?? '').trim();
  if (!said) return { route: 'none' };
  if (isStopCommand(said)) return { route: 'stop' };
  const coding = CODING.exec(said);
  if (coding) return { route: 'coding', task: (coding[1] ?? coding[2]).trim() };
  if (mode === 'drive') {
    const action = instantAction(said);
    if (action) return { route: 'local', action };
  }
  const words = said.split(/\s+/).length;
  if (words > 25 || (STEPS.test(said) && words > 6) || (said.match(/[,;]/g) ?? []).length >= 3) return { route: 'planner' };
  return { route: 'vision' };
}

const REVERSIBLE = new Set(['scroll']);

/** An action that may run on a partial transcript (low-risk, reversible), or null. */
export function earlyAction(partial, { mode = 'drive' } = {}) {
  if (mode !== 'drive') return null;
  const action = instantAction(partial);
  return action && REVERSIBLE.has(action.action) ? action : null;
}
