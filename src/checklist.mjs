// The project checklist: a list of deliverables, grouped in sections, that lasts across sessions.
//
// Unlike todo_write (the plan for the conversation in hand), it is kept on this machine in
// ~/.seeker/checklists/<project>.md, outside the project, so it never lands in a public repository.
// The file is plain markdown the user may edit by hand:
//
//   # v1.2 — JSON output
//   ## Foundation
//   - [x] Add the --json flag <!-- {"id":"2","at":"2026-12-03T10:00:00.000Z","by":"seeker","proof":"npm test 42/42"} -->
//   - [~] Typed output schema <!-- {"id":"3"} -->
//   - [ ] Release 1.2
//
// [ ] open · [~] in progress · [x] done. The comment carries the item's id and, once done, when, by
// whom and the proof. An item written by hand without one gets an id on the next save. Other lines
// (notes under a heading) are kept where they are.
//
// Layout: parse/serialize (text ⇄ list), the edits (add, setStatus, remove), progress and render,
// then the file (load, save, update) and runChecklist, the tool both engines call.
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR, projectSlug } from './config.mjs';

export const CHECKLISTS_DIR = path.join(HOME_DIR, 'checklists');
export const checklistFile = (cwd) => path.join(CHECKLISTS_DIR, `${projectSlug(cwd)}.md`);

const BOX = { open: ' ', doing: '~', done: 'x' };
const STATUS_OF_BOX = { ' ': 'open', '~': 'doing', x: 'done', X: 'done' };
export const CHECK_MARK = { open: '☐', doing: '◐', done: '☑' };
const ITEM = /^\s*[-*]\s+\[([ xX~])\]\s+(.*?)\s*(?:<!--\s*(\{.*\})\s*-->)?\s*$/;
const MAX_TEXT = 300;
const MAX_ITEMS = 500;

/** Markdown → { title, sections: [{ title, entries: [item | { text }] }] }. Never throws. */
export function parseChecklist(text) {
  const list = { title: '', sections: [] };
  let section = null;
  const open = (title) => (section = { title, entries: [] }) && list.sections.push(section);
  for (const line of String(text ?? '').split('\n')) {
    let m;
    if (!list.title && !list.sections.length && (m = /^#\s+(.+?)\s*$/.exec(line))) {
      list.title = m[1];
      continue;
    }
    if ((m = /^##\s+(.+?)\s*$/.exec(line))) {
      open(m[1]);
      continue;
    }
    if ((m = ITEM.exec(line))) {
      let meta = {};
      try {
        meta = m[3] ? JSON.parse(m[3]) : {};
      } catch {}
      if (!section) open('');
      section.entries.push({
        id: typeof meta.id === 'string' && /^[\w-]{1,12}$/.test(meta.id) ? meta.id : null,
        text: m[2],
        status: STATUS_OF_BOX[m[1]],
        ...(typeof meta.at === 'string' ? { at: meta.at } : {}),
        ...(typeof meta.by === 'string' ? { by: meta.by } : {}),
        ...(typeof meta.proof === 'string' ? { proof: meta.proof } : {}),
      });
      continue;
    }
    if (!line.trim()) continue;
    if (!section) open('');
    section.entries.push({ text: line });
  }
  return withIds(list);
}

const isItem = (entry) => 'status' in entry;
export const itemsOf = (list) => list.sections.flatMap((s) => s.entries.filter(isItem));

/** Gives every item without an id (or with one already taken) the next free number. */
function withIds(list) {
  const seen = new Set();
  let next = 1 + Math.max(0, ...itemsOf(list).map((i) => (/^\d+$/.test(i.id ?? '') ? Number(i.id) : 0)));
  for (const item of itemsOf(list)) {
    if (!item.id || seen.has(item.id)) item.id = String(next++);
    seen.add(item.id);
  }
  return list;
}

/** The list → markdown, the inverse of parseChecklist. */
export function serializeChecklist(list) {
  const out = [];
  if (list.title) out.push(`# ${list.title}`, '');
  for (const section of list.sections) {
    if (section.title) out.push(`## ${section.title}`);
    for (const entry of section.entries) {
      if (!isItem(entry)) {
        out.push(entry.text);
        continue;
      }
      const meta = { id: entry.id, ...(entry.at ? { at: entry.at } : {}), ...(entry.by ? { by: entry.by } : {}), ...(entry.proof ? { proof: entry.proof } : {}) };
      out.push(`- [${BOX[entry.status]}] ${entry.text} <!-- ${JSON.stringify(meta)} -->`);
    }
    out.push('');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

const clean = (text, what) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!one) throw new Error(`${what} is empty.`);
  // A "-->" would close the comment that holds the item's id.
  return one.slice(0, MAX_TEXT).replace(/-->/g, '->');
};

/** Adds items to a section (made at the end when there is none of that name). Returns the new items. */
export function addItems(list, sectionTitle, texts) {
  const wanted = (Array.isArray(texts) ? texts : [texts]).map((t) => clean(t, 'An item'));
  if (!wanted.length) throw new Error('Give at least one item.');
  if (itemsOf(list).length + wanted.length > MAX_ITEMS) throw new Error(`A checklist holds at most ${MAX_ITEMS} items.`);
  const title = sectionTitle == null || sectionTitle === '' ? '' : clean(sectionTitle, 'The section name');
  let section = list.sections.find((s) => s.title.toLowerCase() === title.toLowerCase());
  if (!section) list.sections.push((section = { title, entries: [] }));
  const added = wanted.map((text) => ({ id: null, text, status: 'open' }));
  section.entries.push(...added);
  withIds(list);
  return added;
}

export function findItem(list, id) {
  const item = itemsOf(list).find((i) => i.id === String(id ?? '').trim().replace(/^#/, ''));
  if (!item) throw new Error(`No item "${id ?? ''}" on the checklist. "show" lists the ids.`);
  return item;
}

/**
 * Moves an item to open, doing or done. Done needs proof when SEEKER marks it (`by: 'seeker'`):
 * what shows it is finished (the test that passed, the commit, the PR). The user's own tick needs none.
 */
export function setStatus(list, id, status, { by = 'user', proof = '', now = new Date() } = {}) {
  if (!BOX[status]) throw new Error('The status is open, doing or done.');
  const item = findItem(list, id);
  if (status === 'done') {
    const shown = String(proof ?? '').replace(/\s+/g, ' ').trim();
    if (by === 'seeker' && !shown) throw new Error('Marking an item done needs "proof": what shows it is finished (the test run, the commit, the PR). Check it first.');
    Object.assign(item, { status, at: now.toISOString(), by, ...(shown ? { proof: shown.slice(0, MAX_TEXT).replace(/-->/g, '->') } : {}) });
    if (!shown) delete item.proof;
  } else {
    item.status = status;
    delete item.at;
    delete item.by;
    delete item.proof;
  }
  return item;
}

export function removeItem(list, id) {
  const item = findItem(list, id);
  for (const section of list.sections) section.entries = section.entries.filter((e) => e !== item);
  list.sections = list.sections.filter((s) => s.entries.length || s.title);
  return item;
}

/** { done, total, percent, doing: [items] } for the whole list. */
export function progressOf(list) {
  const items = itemsOf(list);
  const done = items.filter((i) => i.status === 'done').length;
  return { done, total: items.length, percent: items.length ? Math.round((done / items.length) * 100) : 0, doing: items.filter((i) => i.status === 'doing') };
}

/** Plain text for the model and the terminal: the title, progress, then each section with ids. */
export function renderChecklist(list, { color = null } = {}) {
  const c = color ?? { dim: (s) => s, green: (s) => s, accent: (s) => s, yellow: (s) => s };
  const { done, total, percent } = progressOf(list);
  const rows = [`${list.title || 'Checklist'} — ${done}/${total} done (${percent}%)`];
  for (const section of list.sections) {
    const items = section.entries.filter(isItem);
    if (section.title) rows.push('', `${section.title}  ${c.dim(`${items.filter((i) => i.status === 'done').length}/${items.length}`)}`);
    for (const item of items) {
      const mark = item.status === 'done' ? c.green(CHECK_MARK.done) : item.status === 'doing' ? c.yellow(CHECK_MARK.doing) : CHECK_MARK.open;
      rows.push(`${mark} ${c.accent(item.id.padStart(3))}  ${item.text}${item.proof ? c.dim(` — ${item.proof}`) : ''}`);
    }
  }
  return rows.join('\n');
}

// ── the file ──

/** This project's checklist, or null when it has none. */
export function loadChecklist(cwd) {
  try {
    return parseChecklist(fs.readFileSync(checklistFile(cwd), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Written whole to a temporary file and renamed over the old one, so a reader never sees half of it. */
export function saveChecklist(cwd, list) {
  const file = checklistFile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, serializeChecklist(list));
  fs.renameSync(tmp, file);
  cached.delete(file);
  return list;
}

/** Reads, changes and writes back in one step: `change(list)` gets the list (null when there is none). */
export function updateChecklist(cwd, change) {
  const list = loadChecklist(cwd);
  const result = change(list);
  const changed = result?.list ?? list;
  if (changed) saveChecklist(cwd, changed);
  return result;
}

/**
 * The list as the phone's Checklist tab draws it: sections of items, each with its id, text, status and,
 * once done, when, by whom and the proof. Notes under a heading stay on the Mac. `stamp` names this
 * version of the file, so the phone knows when to ask again.
 */
export function checklistView(list, stamp = null) {
  if (!list) return null;
  const { done, total, percent } = progressOf(list);
  return {
    title: list.title || 'Checklist',
    done,
    total,
    percent,
    stamp,
    sections: list.sections
      .map((s) => ({ title: s.title, items: s.entries.filter(isItem).map(({ id, text, status, at, by, proof }) => ({ id, text, status, ...(at ? { at } : {}), ...(by ? { by } : {}), ...(proof ? { proof } : {}) })) }))
      .filter((s) => s.items.length || s.title),
  };
}

/** When the checklist file last changed (ms), or null when there is none: the phone's `stamp`. */
export function checklistStamp(cwd) {
  try {
    return fs.statSync(checklistFile(cwd)).mtimeMs;
  } catch {
    return null;
  }
}

// The status row asks at every paint; the file is read again only when it changed, at most every 2 s.
const cached = new Map();
/** { done, total, stamp } for the status row and the phone, or null. Cheap enough to call on every paint. */
export function checklistCount(cwd, now = Date.now()) {
  const file = checklistFile(cwd);
  const hit = cached.get(file);
  if (hit && now - hit.checked < 2000) return hit.count;
  let count = null;
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (hit && hit.mtime === mtime) count = hit.count;
    else {
      const { done, total } = progressOf(parseChecklist(fs.readFileSync(file, 'utf8')));
      count = total ? { done, total, stamp: mtime } : null;
    }
    cached.set(file, { checked: now, mtime, count });
  } catch {
    cached.set(file, { checked: now, mtime: null, count: null });
  }
  return count;
}

// ── the tool ──

export const CHECKLIST_DESCRIPTION =
  "The project checklist: deliverables in sections, kept across sessions (unlike todo_write, which is this conversation's plan). " +
  '"show" lists it with ids. "create" starts one (title, sections of items) when the project has none; make one only when the user asks for a checklist or a plan to track. ' +
  '"add" puts items in a section. "start" marks the item you begin; "done" closes it and needs "proof": what shows it is finished (the test that passed, the commit, the PR), so check before you mark it. "reopen" undoes a mark.';

export const CHECKLIST_PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['show', 'create', 'add', 'start', 'done', 'reopen'] },
    title: { type: 'string', description: 'For "create": the checklist\'s name' },
    sections: {
      type: 'array',
      description: 'For "create": the sections in order, each { title, items: [text] }',
      items: { type: 'object', properties: { title: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } }, required: ['items'] },
    },
    section: { type: 'string', description: 'For "add": the section (made when missing)' },
    items: { type: 'array', items: { type: 'string' }, description: 'For "add": the items, a line each' },
    id: { type: 'string', description: 'For "start", "done" and "reopen": the item\'s id from "show"' },
    proof: { type: 'string', description: 'For "done": what shows it is finished — the test run, commit or PR' },
  },
  required: ['action'],
};

const asList = (value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value.split('\n').map((l) => l.trim()).filter(Boolean);
  }
};

/**
 * What the checklist tool does, for SEEKER's own loop and the Claude Code engine alike.
 * Returns { output, display, note }; throws an Error with a message for the model when a call is wrong.
 */
export function runChecklist(args, cwd) {
  const action = String(args?.action ?? '').toLowerCase();
  const none = 'This project has no checklist yet. "create" starts one, when the user asks for it.';
  const shown = (list, note) => ({ output: renderChecklist(list), display: renderChecklist(list), note });
  switch (action) {
    case 'show': {
      const list = loadChecklist(cwd);
      if (!list) return { output: none, note: 'none' };
      const { done, total } = progressOf(list);
      return shown(list, `${done}/${total} done`);
    }
    case 'create': {
      const sections = asList(args.sections);
      if (!Array.isArray(sections) || !sections.length) throw new Error('"create" needs "sections": [{ title, items: [text] }].');
      return updateChecklist(cwd, (existing) => {
        if (existing && itemsOf(existing).length) throw new Error('This project already has a checklist. "show" it, then "add" to it.');
        const list = { title: args.title ? clean(args.title, 'The title') : 'Checklist', sections: [] };
        for (const s of sections) addItems(list, s?.title ?? '', asList(s?.items) ?? []);
        return { list, ...shown(list, `${itemsOf(list).length} items`) };
      });
    }
    case 'add':
      return updateChecklist(cwd, (list) => {
        if (!list) throw new Error(none);
        const added = addItems(list, args.section ?? '', asList(args.items) ?? []);
        return { list, ...shown(list, `added ${added.map((i) => i.id).join(', ')}`) };
      });
    case 'start':
    case 'done':
    case 'reopen':
      return updateChecklist(cwd, (list) => {
        if (!list) throw new Error(none);
        const status = action === 'start' ? 'doing' : action === 'done' ? 'done' : 'open';
        const item = setStatus(list, args.id, status, { by: 'seeker', proof: args.proof });
        const { done, total } = progressOf(list);
        return { list, output: `${CHECK_MARK[status]} ${item.id} ${item.text} — ${done}/${total} done.`, display: renderChecklist(list), note: `${item.id} ${status}` };
      });
    default:
      throw new Error('"action" is show, create, add, start, done or reopen.');
  }
}
