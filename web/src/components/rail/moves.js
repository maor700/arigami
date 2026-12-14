// Moves in the list as data: what one drop, or one command of a menu, sends to POST /rail/reorder. The host gets the full
// content of every section and folder that changed, and nothing about the others.
import { rowsOf } from './layout.js';

const ref = (x) => ({ type: x.type, id: x.id });
const same = (a, b) => a.type === b.type && a.id === b.id;

function modelOf(layout) {
  return {
    sections: Object.fromEntries(layout.ownSections.map((s) => [s.id, layout.items.get(s.id).map(ref)])),
    folders: Object.fromEntries([...layout.folderById.keys()].map((id) => [id, (layout.folderKids.get(id) || []).map((s) => s.id)])),
  };
}

function remove(m, item) {
  for (const id of Object.keys(m.sections)) m.sections[id] = m.sections[id].filter((x) => !same(x, item));
  if (item.type === 'session') for (const id of Object.keys(m.folders)) m.folders[id] = m.folders[id].filter((x) => x !== item.id);
}

function change(layout, edit) {
  const before = modelOf(layout);
  const after = modelOf(layout);
  if (edit(after) === false) return null;
  const changed = (k) => Object.fromEntries(Object.entries(after[k]).filter(([id, list]) => JSON.stringify(list) !== JSON.stringify(before[k][id])));
  const folderOf = (m) => new Map(Object.entries(m.folders).flatMap(([fid, ids]) => ids.map((id) => [id, fid])));
  const [was, is] = [folderOf(before), folderOf(after)];
  const moves = [...new Set([...was.keys(), ...is.keys()])].filter((id) => was.get(id) !== is.get(id)).map((id) => ({ sessionId: id, folderId: is.get(id) || null }));
  const body = { sections: changed('sections'), folders: changed('folders'), moves };
  return Object.keys(body.sections).length || Object.keys(body.folders).length || moves.length ? body : null;
}

/** Beside another item of the root, in that item's section. */
export const placeBeside = (layout, item, target, zone) => change(layout, (m) => {
  remove(m, item);
  for (const list of Object.values(m.sections)) {
    const i = list.findIndex((x) => same(x, target));
    if (i >= 0) return void list.splice(zone === 'after' ? i + 1 : i, 0, item);
  }
  return false;
});

/** Into a section: at its start, or at its end. */
export const placeInSection = (layout, item, sectionId, at = 'end') => change(layout, (m) => {
  if (!m.sections[sectionId]) return false;
  remove(m, item);
  m.sections[sectionId][at === 'start' ? 'unshift' : 'push'](item);
});

/** Into a folder: beside one of its members, or at its end. */
export const placeInFolder = (layout, sessionId, folderId, target = null, zone = 'after') => change(layout, (m) => {
  if (!m.folders[folderId]) return false;
  remove(m, { type: 'session', id: sessionId });
  const list = m.folders[folderId];
  const i = target ? list.indexOf(target) : -1;
  if (i < 0) list.push(sessionId);
  else list.splice(zone === 'after' ? i + 1 : i, 0, sessionId);
});

/** One step up (-1) or down (1): inside its folder or section, and over the edge of a section into the one beside it. */
export function step(layout, item, dir) {
  const session = item.type === 'session' ? layout.sessionById.get(item.id) : null;
  const folder = session?.folderId ? layout.folderById.get(session.folderId) : null;
  if (folder) {
    const rows = rowsOf(folder, layout);
    const target = rows[rows.findIndex((s) => s.id === item.id) + dir];
    return target ? placeInFolder(layout, item.id, folder.id, target.id, dir < 0 ? 'before' : 'after') : null;
  }
  const at = layout.ownSections.findIndex((s) => layout.items.get(s.id).some((x) => same(x, item)));
  if (at < 0) return null;
  const list = layout.items.get(layout.ownSections[at].id);
  const target = list[list.findIndex((x) => same(x, item)) + dir];
  if (target) return placeBeside(layout, item, ref(target), dir < 0 ? 'before' : 'after');
  const next = layout.ownSections[at + dir];
  return next ? placeInSection(layout, item, next.id, dir < 0 ? 'end' : 'start') : null;
}

/** The order of the sections after one moves beside another. */
export function placeSection(layout, id, target, zone) {
  const ids = layout.sections.map((s) => s.id).filter((x) => x !== id);
  const i = ids.indexOf(target);
  if (i < 0) return null;
  ids.splice(zone === 'after' ? i + 1 : i, 0, id);
  return ids.join() === layout.sections.map((s) => s.id).join() ? null : { sectionOrder: ids };
}

/** `shown`: the ids of the sections on the screen. One step passes over a section that is hidden because it is empty. */
export function stepSection(layout, id, dir, shown) {
  const target = shown[shown.indexOf(id) + dir];
  return target ? placeSection(layout, id, target, dir < 0 ? 'before' : 'after') : null;
}
