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
//
// A correction (isCorrection): words that open by saying the dive is doing the wrong thing ("no", "wait", "bukan",
// "salah", "jangan", "tunggu"). Said while SEEKER works, it stops the step at once — the model call in flight and
// any action already planned — instead of waiting for the step to end; the whole sentence is then the next
// instruction.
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

// The first words of a correction. Matched on whole words at the start only, so "buka" is not "bukan" and "no"
// is not "nomor"; "stop" and "berhenti" stop the step here, and said by themselves they still end the dive.
const CORRECTION = /^(?:(?:eh|eits|aduh|ups|oops|hey|hei)\s+)?(?:no|nope|wait|hold on|stop|not that|not this|wrong|cancel|undo that|bukan|salah|jangan|tunggu|tunggu dulu|stop dulu|berhenti|batal|batalkan|gak|nggak|enggak|ga|bukan itu|bukan yang itu|yang lain)(?:\s|[,.!?]|$)/;

/** Whether `text` (partial or final) opens as a correction of what the dive is doing. */
export function isCorrection(text) {
  const said = String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}' ,.!?]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return CORRECTION.test(said);
}

const REVERSIBLE = new Set(['scroll']);

/** An action that may run on a partial transcript (low-risk, reversible), or null. */
export function earlyAction(partial, { mode = 'drive' } = {}) {
  if (mode !== 'drive') return null;
  const action = instantAction(partial);
  return action && REVERSIBLE.has(action.action) ? action : null;
}
