import { useRef, useState } from 'react';
import { placeBeside, placeInFolder, placeInSection, placeSection } from './moves.js';

// How far a row's neighbours part to open a drop slot (px). Roughly half a row
// so it reads as "space for the dragged item".
export const GAP = 24;

// Insertion indicator: a thin neutral line with a leading dot, centered inside
// the gap the neighbouring rows opened for it (or hugging the edge when no gap
// animation is in play, e.g. the Pending list).
export function DropLine({ pos, gap = 0 }) {
  const offset = gap ? gap / 2 - 1 : -2;
  return (
    <span
      className="pointer-events-none absolute inset-x-1 z-10 flex items-center"
      style={pos === 'before' ? { top: offset } : { bottom: offset }}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-foreground" />
      <span className="h-0.5 flex-1 rounded-full bg-foreground" />
    </span>
  );
}

// Which drop zone of the hovered row the pointer is in. Two-zone rows split
// 50/50 (pure reorder); three-zone rows reserve the middle 50% for "onto"
// (drop into / group with) with the outer quarters as insertion gaps.
//
// Measured against the row BODY (a fixed-height inner element tagged
// data-rowbody), never the wrapper — the wrapper grows as the gap opens, and
// measuring it would move the zone boundaries under the cursor and cause the
// indicator to jitter. The stable body keeps the zone rock-steady while the
// space animates open.
export function dropZone(e, withInto = false) {
  const body = e.currentTarget.querySelector('[data-rowbody]') || e.currentTarget;
  const r = body.getBoundingClientRect();
  const rel = (e.clientY - r.top) / Math.max(1, r.height);
  if (withInto) return rel < 0.25 ? 'before' : rel > 0.75 ? 'after' : 'into';
  return rel < 0.5 ? 'before' : 'after';
}

// Reorder helper: move `from` so it sits before/after `target` in `ids`.
export function insertAt(ids, from, target, zone) {
  const next = ids.filter((x) => x !== from);
  const ti = next.indexOf(target);
  if (ti < 0) return ids;
  next.splice(zone === 'after' ? ti + 1 : ti, 0, from);
  return next;
}

// The drag and drop of the list, over the layout of railLayout(). `enabled` is whether the list can be reordered now. A row
// can always be dragged, because the composer takes it as a reference. `onGroup` gets the two sessions when one is dropped
// on the other. `over` is {kind, id, zone: 'before' | 'after' | 'into'}, or {kind: 'end'} for the bare area below the rows.
export function useRailDrag({ layout, enabled, onGroup, onMove }) {
  const item = useRef(null); // {type: 'session' | 'folder' | 'section', id}
  const [over, setOver] = useState(null);
  const mark = (kind, id, zone) => setOver((prev) => (prev?.kind === kind && prev.id === id && prev.zone === zone ? prev : { kind, id, zone }));
  const end = () => {
    setOver(null);
    item.current = null;
  };
  const accept = (e) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move'; // show the move cursor, not "no-drop"
  };
  // An archived session is not in the list: it moves only with its section of the host.
  const movable = (d) => !!d && d.type !== 'section' && (d.type === 'folder' || layout.sessionById.has(d.id));
  const take = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const d = item.current;
    end(); // the browser can skip dragend when the drop moves the dragged row
    return d;
  };

  // Where a drop on this row would go. Null: it is not a target for what is dragged.
  const zoneOnSession = (e, d, s) => {
    const inFolder = s.folderId && layout.folderById.has(s.folderId);
    if (!movable(d) || d.id === s.id || (d.type === 'folder' && inFolder)) return null;
    const mine = d.type === 'session' ? layout.sessionById.get(d.id) : null;
    // The middle means "into the folder" or "group with", so it is there only when that would change something.
    return dropZone(e, !!mine && (!inFolder || mine.folderId !== s.folderId));
  };
  const zoneOnFolder = (e, d, id) => (!movable(d) || d.id === id ? null : dropZone(e, d.type === 'session'));

  const start = (e, type, id, title) => {
    e.stopPropagation();
    item.current = { type, id };
    e.dataTransfer.effectAllowed = 'move';
    try {
      // Cross-component payload: dropping a session on a chat composer attaches it as a reference.
      if (type === 'session') e.dataTransfer.setData('application/x-arigami-session', JSON.stringify({ id, title: title || '' }));
      e.dataTransfer.setData('text/plain', title || id);
    } catch { /* older engines can be picky about custom types */ }
  };

  return {
    over,
    start,
    end,
    overSession: (e, s) => {
      const zone = enabled ? zoneOnSession(e, item.current, s) : null;
      if (!zone) return;
      accept(e);
      mark('session', s.id, zone);
    },
    dropSession: (e, s) => {
      const zone = zoneOnSession(e, item.current, s);
      if (!zone) return;
      const d = take(e);
      if (s.folderId && layout.folderById.has(s.folderId)) onMove(placeInFolder(layout, d.id, s.folderId, zone === 'into' ? null : s.id, zone));
      else if (zone === 'into') onGroup(s, layout.sessionById.get(d.id)); // confirmed in a dialog: the drop itself changes nothing
      else onMove(placeBeside(layout, d, { type: 'session', id: s.id }, zone));
    },
    overFolder: (e, id) => {
      const zone = enabled ? zoneOnFolder(e, item.current, id) : null;
      if (!zone) return;
      accept(e);
      mark('folder', id, zone);
    },
    dropFolder: (e, id) => {
      const zone = zoneOnFolder(e, item.current, id);
      if (!zone) return;
      const d = take(e);
      onMove(zone === 'into' ? placeInFolder(layout, d.id, id) : placeBeside(layout, d, { type: 'folder', id }, zone));
    },
    // A heading, and an empty section, take an item: it goes to the start of the section.
    overHead: (e, section) => {
      const d = item.current;
      if (!enabled || !movable(d) || section.system) return;
      accept(e);
      mark('section', section.id, 'into');
    },
    dropHead: (e, section) => {
      if (!movable(item.current) || section.system) return;
      onMove(placeInSection(layout, take(e), section.id, 'start'));
    },
    // The whole section, rows and all, takes another section before or after it.
    overSection: (e, section) => {
      const d = item.current;
      if (!enabled || d?.type !== 'section' || d.id === section.id) return;
      accept(e);
      mark('section', section.id, halfOf(e));
    },
    dropSection: (e, section) => {
      if (item.current?.type !== 'section' || item.current.id === section.id) return;
      const zone = halfOf(e);
      onMove(placeSection(layout, take(e).id, section.id, zone));
    },
    listProps: {
      onDragOver: (e) => {
        if (!enabled || e.target !== e.currentTarget || !movable(item.current)) return;
        e.preventDefault();
        mark('end', null, 'before');
      },
      onDrop: (e) => {
        if (e.target !== e.currentTarget) return;
        const d = take(e);
        if (movable(d)) onMove(placeInSection(layout, d, layout.ownSections.at(-1).id));
      },
    },
  };
}

// Measured on the section itself: it has no gap that opens, so the box is steady under the pointer.
function halfOf(e) {
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientY - r.top < r.height / 2 ? 'before' : 'after';
}
