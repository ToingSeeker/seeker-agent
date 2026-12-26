// Reusable dive recipes (PRD V4-02): a few steps the user did once, reviewed and saved by name, run again later.
//
//   /dive recipe draft                  the steps of this dive as a recipe, to review (nothing saved)
//   /dive recipe save <name>            saves that draft as ~/.seeker/dive/recipes/<name>.json
//   /dive recipe run <name> [k=v …]     runs it in the current drive dive, each step through the permission check
//   /dive recipes · /dive recipe show|delete <name>
//
// What a recipe may hold: open (app or url), press, type, scroll, wait, click by a control's *label* (found again
// in a fresh look, never by old coordinates) and checkpoint (look, check the front app). A step aimed at a position
// with no label cannot be replayed safely and is left out of the draft, which says so. Typed text becomes a
// parameter ({{text1}}) unless the user keeps it, so a recipe stores no private content by default (V4-05).
// Nothing in a recipe is trusted: its safety is judged again at every run, step by step, as the model's would be.
import fs from 'node:fs';
import path from 'node:path';

export const RECIPE_SCHEMA = 'seeker-dive-recipe';
export const RECIPE_VERSION = 1;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KINDS = new Set(['open', 'press', 'type', 'scroll', 'wait', 'click', 'checkpoint']);
const PARAM = /\{\{([a-z][a-z0-9_]{0,23})\}\}/g;
const MAX_STEPS = 40;

export const recipesDir = (home) => path.join(home, 'dive', 'recipes');
const fileOf = (home, name) => path.join(recipesDir(home), `${name}.json`);

/** What is wrong with a recipe, or null. Checks shape, names, step kinds and that every {{param}} is declared. */
export function recipeProblem(recipe) {
  if (!recipe || recipe.schema !== RECIPE_SCHEMA) return 'not a dive recipe';
  if (recipe.version !== RECIPE_VERSION) return `recipe version ${recipe.version} is not supported (this SEEKER reads ${RECIPE_VERSION})`;
  if (!NAME.test(String(recipe.name ?? ''))) return 'the name must be lower-case letters, digits and dashes (up to 40)';
  if (!Array.isArray(recipe.steps) || !recipe.steps.length) return 'it has no steps';
  if (recipe.steps.length > MAX_STEPS) return `at most ${MAX_STEPS} steps`;
  const declared = new Set((recipe.params ?? []).map((p) => p.name));
  for (const [i, step] of recipe.steps.entries()) {
    const kind = step.checkpoint ? 'checkpoint' : String(step.action ?? '');
    if (!KINDS.has(kind)) return `step ${i + 1}: "${kind}" cannot be in a recipe`;
    if (kind === 'click' && !String(step.label ?? '').trim()) return `step ${i + 1}: a click needs the control's label`;
    if (step.x !== undefined || step.y !== undefined || step.element !== undefined) return `step ${i + 1}: positions and control ids are not replayable; use a label`;
    for (const value of Object.values(step)) for (const m of String(value).matchAll(PARAM)) if (!declared.has(m[1])) return `step ${i + 1}: {{${m[1]}}} is not a declared parameter`;
  }
  return null;
}

/**
 * A draft recipe from a dive's done steps (Desktop.history: { args, label }). Returns { recipe, skipped }:
 * `skipped` names the steps left out (aimed at a position with no label, or kinds a recipe cannot hold).
 */
export function draftRecipe(history, { name = 'draft', description = '', keepText = false, app = '' } = {}) {
  const steps = [];
  const params = [];
  const skipped = [];
  let texts = 0;
  for (const [i, { args, label }] of history.entries()) {
    const action = String(args?.action ?? '');
    if (action === 'click') {
      if (label) steps.push({ action: 'click', label: String(label).slice(0, 80) });
      else skipped.push(`step ${i + 1} (a click at a position with no label)`);
    } else if (action === 'type') {
      if (keepText) steps.push({ action: 'type', text: String(args.text) });
      else {
        const p = `text${++texts}`;
        params.push({ name: p, description: `text typed at step ${i + 1}` });
        steps.push({ action: 'type', text: `{{${p}}}` });
      }
    } else if (action === 'press') steps.push({ action: 'press', keys: String(args.keys) });
    else if (action === 'open') steps.push(args.url ? { action: 'open', url: String(args.url) } : { action: 'open', app: String(args.app) });
    else if (action === 'scroll') steps.push({ action: 'scroll', ...(args.dy !== undefined && { dy: Number(args.dy) }), ...(args.dx !== undefined && { dx: Number(args.dx) }) });
    else if (action === 'wait') steps.push({ action: 'wait', seconds: Number(args.seconds ?? 1) });
    else skipped.push(`step ${i + 1} (${action || 'unknown'})`);
  }
  if (steps.length) steps.push({ checkpoint: true, ...(app && { app }) });
  return { recipe: { schema: RECIPE_SCHEMA, version: RECIPE_VERSION, name, description, createdAt: new Date().toISOString(), params, preconditions: app ? { app } : {}, steps }, skipped };
}

/** The steps of a recipe in words, for review. */
export const describeRecipe = (recipe) =>
  recipe.steps
    .map((s, i) => `${i + 1}. ${s.checkpoint ? `checkpoint${s.app ? ` (front app ${s.app})` : ''}` : s.action === 'click' ? `click "${s.label}"` : s.action === 'type' ? `type ${JSON.stringify(s.text)}` : s.action === 'press' ? `press ${s.keys}` : s.action === 'open' ? `open ${s.app ?? s.url}` : s.action === 'scroll' ? `scroll ${s.dy ?? 0}/${s.dx ?? 0}` : `wait ${s.seconds}s`}`)
    .join('\n');

export function saveRecipe(home, recipe) {
  const problem = recipeProblem(recipe);
  if (problem) throw new Error(`Not saved: ${problem}.`);
  fs.mkdirSync(recipesDir(home), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fileOf(home, recipe.name), `${JSON.stringify(recipe, null, 2)}\n`, { mode: 0o600 });
  return fileOf(home, recipe.name);
}

export function loadRecipe(home, name) {
  if (!NAME.test(String(name ?? ''))) throw new Error('A recipe name is lower-case letters, digits and dashes.');
  let recipe;
  try {
    recipe = JSON.parse(fs.readFileSync(fileOf(home, name), 'utf8'));
  } catch {
    throw new Error(`There is no recipe "${name}". /dive recipes lists them.`);
  }
  const problem = recipeProblem(recipe);
  if (problem) throw new Error(`The recipe "${name}" cannot be used: ${problem}.`);
  return recipe;
}

export function listRecipes(home) {
  try {
    return fs.readdirSync(recipesDir(home)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  } catch {
    return [];
  }
}

export function deleteRecipe(home, name) {
  if (!NAME.test(String(name ?? ''))) return false;
  try {
    fs.rmSync(fileOf(home, name));
    return true;
  } catch {
    return false;
  }
}

/** `k=v` words as parameters ("title=Weekend in Seoul" may be quoted as one word by the caller). */
export function parseParams(words) {
  const out = {};
  for (const w of words) {
    const eq = w.indexOf('=');
    if (eq > 0) out[w.slice(0, eq)] = w.slice(eq + 1).replace(/^["']|["']$/g, '');
  }
  return out;
}

/** The steps with their parameters filled in; throws when one is missing. */
export function fillRecipe(recipe, params = {}) {
  const missing = (recipe.params ?? []).map((p) => p.name).filter((n) => params[n] === undefined);
  if (missing.length) throw new Error(`The recipe needs ${missing.map((n) => `${n}=…`).join(' ')}.`);
  return recipe.steps.map((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'string' ? v.replace(PARAM, (_, n) => String(params[n])) : v])));
}

/**
 * Runs a recipe's steps on `desktop` (src/desktop.mjs), each one through `check(args)` — the permission check of
 * screen_act, dive limits included — first. A click by label looks at the screen and aims at the control of that
 * name; none, or more than one, stops the run. A checkpoint looks and checks the front app. The first refusal or
 * failure stops the run and says how far it got; nothing is retried or guessed (V4-02, §9 step 8).
 */
export async function runRecipe(recipe, params, { desktop, check, signal, onStep = () => {} }) {
  const steps = fillRecipe(recipe, params);
  const done = [];
  const stop = (why) => ({ ok: false, done, stopped: why });
  if (recipe.preconditions?.app) {
    await desktop.look();
    if (desktop.last?.app && desktop.last.app.toLowerCase() !== recipe.preconditions.app.toLowerCase() && steps[0]?.action !== 'open') return stop(`the front app is ${desktop.last.app}, not ${recipe.preconditions.app}`);
  }
  for (const [i, step] of steps.entries()) {
    if (signal?.aborted) return stop('stopped by the user');
    onStep(i, step);
    if (step.checkpoint) {
      await desktop.look();
      if (step.app && desktop.last?.app?.toLowerCase() !== step.app.toLowerCase()) return stop(`checkpoint ${i + 1}: the front app is ${desktop.last?.app}, not ${step.app}`);
      done.push(`checkpoint ${i + 1}`);
      continue;
    }
    let args = { ...step };
    if (step.action === 'click') {
      await desktop.look();
      const matches = (desktop.last?.elements ?? []).filter((el) => String(el.name ?? '').toLowerCase() === step.label.toLowerCase());
      if (matches.length !== 1) return stop(`step ${i + 1}: ${matches.length ? `${matches.length} controls are labelled` : 'no control is labelled'} "${step.label}"`);
      args = { action: 'click', element: matches[0].id };
    }
    const verdict = await check(args);
    if (!verdict.ok) return stop(`step ${i + 1}: ${verdict.reason}`);
    try {
      await desktop.act(args, { signal, look: step.action === 'click' || i === steps.length - 1 });
    } catch (err) {
      return stop(`step ${i + 1}: ${err.message}`);
    }
    done.push(`step ${i + 1}`);
  }
  return { ok: true, done };
}
