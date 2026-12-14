// What a session row shows, and on which line. Plain data: the list, the preview and the editor share it, and it is saved
// in the prefs of the device. `key` names one token: an item has one, a space can be there many times.
export const LINES = ['top', 'middle', 'bottom', 'hidden'];
/** Every item and the forms it has, the first one by default. */
export const ITEMS = {
  source: ['wide', 'icon'],
  state: ['wide', 'icon'],
  title: ['wrap', 'one'],
  now: [],
  branch: ['wide', 'icon'],
  ticket: [],
  agents: [],
  pr: [],
  engine: [],
  space: [],
};

const token = (id, form, key = id) => ({ id, form: ITEMS[id].includes(form) ? form : ITEMS[id][0] || null, key });
const FIRST = { top: ['source', 'space', 'state'], middle: ['title'], bottom: ['now', 'space', 'agents', 'pr', 'engine'], hidden: ['branch', 'ticket'] };
const clean = new WeakSet(); // layouts that went through sanitizeLayout, so that one keeps its identity when another pref changes

/** A layout anybody can draw: every item once, the name on a line that shows, and no spaces among the hidden ones. */
export function sanitizeLayout(raw) {
  if (raw && clean.has(raw)) return raw;
  const seen = new Set();
  const out = { same: raw?.same === true };
  let next = 1;
  const spaceKey = (k) => {
    if (!/^space-\d+$/.test(k) || seen.has(k)) { while (seen.has(`space-${next}`)) next++; k = `space-${next}`; }
    seen.add(k);
    return k;
  };
  const from = raw && typeof raw === 'object' && LINES.some((l) => Array.isArray(raw[l])) ? raw : Object.fromEntries(LINES.map((l) => [l, FIRST[l].map((id) => ({ id }))]));
  for (const line of LINES) {
    out[line] = [];
    for (const x of Array.isArray(from[line]) ? from[line].slice(0, 30) : []) {
      if (!x || !Object.hasOwn(ITEMS, x.id)) continue;
      if (x.id === 'space') {
        if (line !== 'hidden') out[line].push(token('space', null, spaceKey(x.key)));
      } else if (!seen.has(x.id) && !(x.id === 'title' && line === 'hidden')) {
        seen.add(x.id);
        out[line].push(token(x.id, x.form));
      }
    }
  }
  if (!seen.has('title')) out.middle.unshift(token('title'));
  // an item this version added waits among the hidden ones
  for (const id of Object.keys(ITEMS)) if (id !== 'space' && id !== 'title' && !seen.has(id)) out.hidden.push(token(id));
  clean.add(out);
  return out;
}

export const defaultLayout = () => sanitizeLayout(null);
const signature = (l) => JSON.stringify([LINES.map((k) => l[k].map((x) => [x.id, x.form])), l.same]);
export const isDefaultLayout = (l) => signature(l) === signature(defaultLayout());

export function findToken(l, key) {
  for (const line of LINES) {
    const index = l[line].findIndex((x) => x.key === key);
    if (index >= 0) return { line, index, token: l[line][index] };
  }
  return null;
}

/** The name always shows, so it cannot go to the hidden ones. A space that goes there is removed. */
export function moveToken(l, key, line, index) {
  const f = findToken(l, key);
  if (!f || (f.token.id === 'title' && line === 'hidden')) return l;
  const next = { ...l, ...Object.fromEntries(LINES.map((k) => [k, l[k].filter((x) => x.key !== key)])) };
  if (f.token.id === 'space' && line === 'hidden') return next;
  next[line] = [...next[line].slice(0, index), f.token, ...next[line].slice(index)];
  return next;
}

export const setForm = (l, key, form) => ({ ...l, ...Object.fromEntries(LINES.map((k) => [k, l[k].map((x) => (x.key === key ? { ...x, form } : x))])) });
export const addSpace = (l) => ({ ...l, bottom: [...l.bottom, { id: 'space', form: null, key: 'space-new' }] });
