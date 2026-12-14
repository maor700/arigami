// The menu of a session, a folder or a section. One menu for the whole list: a row costs nothing until its menu opens, and
// ⋯, a right click, the menu key and a long press all open the same one.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArrowDown, ArrowUp, Check, CircleDotDashed, Folder, FolderInput, FolderPlus, FolderTree, Pencil, Plus, RotateCcw, RotateCw, Rows3, SlidersHorizontal, Sparkles, Trash2 } from 'lucide-react';
import { api } from '../../lib/api.js';
import { toast, toastError } from '../../lib/toast.js';
import { useStoreValue } from '../../lib/store.js';
import { useT, dirOf } from '../../lib/i18n.js';
import { setSectionOpen } from '../../lib/sectionOpen.js';
import { COLORS, StateGlyph, stateName } from '../session-state/index.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem as Item, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator as Separator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';
import { placeOf } from './layout.js';
import { placeInFolder, placeInSection, step, stepSection } from './moves.js';
import { sessionDetails, watchOf } from './SessionRow.jsx';

const LONG_PRESS_MS = 480;
const SLOP = 10; // px a finger may move before the press is a scroll

/** Opens the menu of the row under the pointer: `{kind, id, x, y, w, h, touch, row}`. Spread `props` on the element around the rows. */
export function useRailMenu() {
  const [menu, setMenu] = useState(null);
  const press = useRef(null); // {timer, x, y}
  const swallow = useRef(false); // the click that ends a long press is not a click on the row
  const openAt = (el, box, touch = false) => {
    const row = el?.closest?.('[data-menu]');
    if (!row) return false;
    const i = row.dataset.menu.indexOf(':');
    setMenu({ kind: row.dataset.menu.slice(0, i), id: row.dataset.menu.slice(i + 1), touch, row, ...box });
    return true;
  };
  const cancel = () => {
    clearTimeout(press.current?.timer);
    press.current = null;
  };
  useEffect(() => cancel, []);
  return {
    menu,
    close: () => setMenu(null),
    openFrom: (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      openAt(e.currentTarget, { x: r.left, y: r.top, w: r.width, h: r.height });
    },
    props: {
      onContextMenu: (e) => {
        // The menu key reports no point, so the menu opens under the row.
        const r = e.target.getBoundingClientRect?.();
        const at = e.clientX || e.clientY || !r ? { x: e.clientX, y: e.clientY } : { x: r.left + 8, y: r.bottom };
        const touch = !!press.current;
        cancel();
        if (!openAt(e.target, { ...at, w: 0, h: 0 }, touch)) return;
        e.preventDefault();
        if (touch) swallow.current = true;
      },
      onPointerDown: (e) => {
        swallow.current = false;
        if (e.pointerType !== 'touch') return;
        cancel();
        const { target, clientX: x, clientY: y } = e;
        press.current = { x, y, timer: setTimeout(() => {
          press.current = null;
          if (openAt(target, { x, y, w: 0, h: 0 }, true)) swallow.current = true;
        }, LONG_PRESS_MS) };
      },
      onPointerMove: (e) => {
        if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > SLOP) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      // Without this the browser follows the long press with a mouse click, and the menu is now under the finger.
      onTouchEnd: (e) => swallow.current && e.cancelable && e.preventDefault(),
      onClickCapture: (e) => {
        if (!swallow.current) return;
        swallow.current = false;
        e.preventDefault();
        e.stopPropagation();
      },
    },
  };
}

const Ticked = ({ on, children, ...props }) => (
  <Item {...props}><span className="flex size-4 shrink-0 items-center justify-center">{on && <Check className="size-3.5" />}</span>{children}</Item>
);
const fail = (t) => (e) => toastError(t('rail.couldntSave', { msg: e?.message || e }));

// One of the owner's own states, until the next turn. Without any, the way to make one.
function StateSub({ session }) {
  const t = useT();
  const own = useStoreValue((s) => s.states).filter((s) => s.id.startsWith('own_'));
  const set = (stateId) => api.put(`/sessions/${session.id}/state`, { stateId }).catch(fail(t));
  const cur = session.ownerState?.stateId || null;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-menu-state><CircleDotDashed /> {t('rail.menu.state')}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent data-row-submenu="">
        <Ticked on={!own.some((s) => s.id === cur)} onSelect={() => set(null)}>{t('rail.menu.stateByHost')}</Ticked>
        {own.map((s) => (
          <Ticked key={s.id} on={s.id === cur} data-set-state={s.id} onSelect={() => set(s.id)}>
            <span className={COLORS[s.color] || COLORS.wait}><StateGlyph icon={s.icon} className="size-3.5 text-current" /></span><bdi className="truncate">{stateName(s)}</bdi>
          </Ticked>
        ))}
        <Separator />
        <Item onSelect={() => { window.location.hash = '#/settings/customization/states'; }}><Plus /> {t('rail.menu.newState')}</Item>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function SectionSub({ item, at, layout, move, openDialog }) {
  const t = useT();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-menu-section><Rows3 /> {t('rail.menu.toSection')}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent data-row-submenu="">
        {layout.ownSections.map((s) => (
          <Ticked key={s.id} on={s.id === at} onSelect={() => { move(placeInSection(layout, item, s.id)); setSectionOpen(s.id, true); }}><bdi className="truncate">{sectionName(s, t)}</bdi></Ticked>
        ))}
        <Separator />
        <Item onSelect={() => openDialog({ type: 'new-section', items: [item] })}><Plus /> {t('rail.newSection')}</Item>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function FolderSub({ session, layout, move, openDialog }) {
  const t = useT();
  const folders = layout.ownSections.flatMap((s) => layout.items.get(s.id)).filter((x) => x.type === 'folder').map((x) => x.folder);
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-menu-folder><FolderInput /> {t('rail.menu.toFolder')}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent data-row-submenu="">
        {folders.map((f) => (
          <Ticked key={f.id} on={f.id === session.folderId} disabled={f.id === session.folderId} onSelect={() => move(placeInFolder(layout, session.id, f.id))}>
            {f.controllerSessionId ? <FolderTree /> : <Folder />}<bdi className="truncate">{f.name}</bdi>
          </Ticked>
        ))}
        {folders.length > 0 && <Separator />}
        <Item onSelect={() => openDialog({ type: 'new', session, sectionId: placeOf(session, layout).sectionId })}><FolderPlus /> {t('rail.newFolder')}</Item>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function Steps({ up, down, move }) {
  const t = useT();
  return (
    <>
      <Item disabled={!up} onSelect={() => move(up)}><ArrowUp /> {t('rail.menu.up')}</Item>
      <Item disabled={!down} onSelect={() => move(down)}><ArrowDown /> {t('rail.menu.down')}</Item>
    </>
  );
}

function SessionItems({ session, layout, move, openDialog, reordering, onArchive, onRestore, onRestart, onDelete, onEdit }) {
  const t = useT();
  const item = { type: 'session', id: session.id };
  const { folder, sectionId } = placeOf(session, layout);
  const manages = folder?.controllerSessionId === session.id; // the row of the project is its row, so it moves with the project
  const autoName = () => api.post(`/sessions/${session.id}/title/auto`).then(() => toast(t('rail.menu.autoNameStarted')), fail(t));
  return (
    <>
      <Item onSelect={() => openDialog({ type: 'rename-session', session })}><Pencil /> {t('rail.menu.rename')}</Item>
      {!session.archived && <Item data-menu-auto-name onSelect={autoName}><Sparkles /> {t('rail.menu.autoName')}</Item>}
      {!session.archived && (
        <>
          <Separator />
          <StateSub session={session} />
          {!manages && <SectionSub item={item} at={folder ? null : sectionId} layout={layout} move={move} openDialog={openDialog} />}
          {!manages && <FolderSub session={session} layout={layout} move={move} openDialog={openDialog} />}
          {folder && <Item onSelect={() => move(placeInSection(layout, item, sectionId))}><Folder /> {t('rail.removeFromFolder')}</Item>}
          {reordering && !manages && <Steps up={step(layout, item, -1)} down={step(layout, item, 1)} move={move} />}
        </>
      )}
      <Separator />
      <Item onSelect={() => onEdit(session)}><SlidersHorizontal /> {t('rail.editDetails')}</Item>
      {session.archived
        ? <Item onSelect={() => onRestore(session)}><RotateCcw /> {t('rail.restoreSession')}</Item>
        : (
          <>
            <Item onSelect={() => onRestart(session)}><RotateCw /> {t('rail.restartSession')}</Item>
            <Item onSelect={() => onArchive(session)}><Archive /> {t('rail.archiveSession')}</Item>
          </>
        )}
      <Separator />
      <Item variant="destructive" onSelect={() => onDelete(session)}><Trash2 /> {t('rail.deletePermanently')}</Item>
    </>
  );
}

function FolderItems({ folder, layout, move, openDialog, reordering }) {
  const t = useT();
  const item = { type: 'folder', id: folder.id };
  const kids = layout.folderKids.get(folder.id) || [];
  const project = layout.sessionById.has(folder.controllerSessionId);
  const makeProject = () => {
    // Prefill: the members' most common cwd (the server falls back to the same heuristic when left empty).
    const counts = new Map();
    for (const k of kids) counts.set(k.cwd, (counts.get(k.cwd) || 0) + 1);
    openDialog({ type: 'make-project', folder, defaultCwd: [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '' });
  };
  return (
    <>
      <Item onSelect={() => openDialog({ type: 'rename', folder })}><Pencil /> {t('rail.renameFolder')}</Item>
      {!project && <Item onSelect={makeProject}><FolderTree /> {t('rail.makeProjectFolder')}</Item>}
      <Separator />
      <SectionSub item={item} at={placeOf(folder, layout).sectionId} layout={layout} move={move} openDialog={openDialog} />
      {reordering && <Steps up={step(layout, item, -1)} down={step(layout, item, 1)} move={move} />}
      <Separator />
      {/* B36: always confirm — an empty folder used to vanish on a single click. */}
      <Item variant="destructive" onSelect={() => openDialog({ type: 'delete', folder, kids })}><Trash2 /> {t('rail.deleteFolder')}</Item>
    </>
  );
}

function SectionItems({ section, layout, shown, move, openDialog }) {
  const t = useT();
  const openBy = (v) => {
    if (v !== 'last') setSectionOpen(section.id, v === 'open');
    api.patch(`/sections/${section.id}`, { openBy: v }).catch(fail(t));
  };
  const remove = async () => {
    try {
      const { moved } = await api.del(`/sections/${section.id}`);
      const undo = () => api.post('/sections', { name: sectionName(section, t), openBy: section.openBy, index: layout.sections.findIndex((s) => s.id === section.id), items: moved }).catch(fail(t));
      toast(t('rail.sectionDeleted', { name: sectionName(section, t) }), { ttl: 7000, action: { label: t('rail.undo'), onClick: undo } });
    } catch (e) {
      fail(t)(e);
    }
  };
  return (
    <>
      <Item onSelect={() => openDialog({ type: 'rename-section', section })}><Pencil /> {t('rail.menu.rename')}</Item>
      <Separator />
      <DropdownMenuLabel>{t('rail.sectionOpenBy')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={section.openBy} onValueChange={openBy}>
        {['open', 'closed', 'last'].map((v) => <DropdownMenuRadioItem key={v} value={v}>{t(`rail.sectionOpenBy.${v}`)}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      <Separator />
      <Steps up={stepSection(layout, section.id, -1, shown)} down={stepSection(layout, section.id, 1, shown)} move={move} />
      {!section.system && (
        <>
          <Separator />
          <Item disabled={layout.ownSections.length < 2} onSelect={remove}><Trash2 /> {t('rail.deleteSection')}</Item>
        </>
      )}
    </>
  );
}

/** The owner's name for a section, or the cockpit's own word. */
export const sectionName = (s, t) => s.name || t(`rail.section.${s.system || 'first'}`);

/** `actions`: what a menu item does (see SessionItems). `shown`: the ids of the sections on the screen, in order. */
export default function RailMenu({ menu, onClose, sessions, layout, ...actions }) {
  const t = useT();
  const agents = useStoreValue((s) => s.agents);
  const listeners = useStoreValue((s) => s.listeners);
  if (!menu) return null;
  const target = menu.kind === 'session' ? sessions.find((s) => s.id === menu.id) : menu.kind === 'folder' ? layout.folderById.get(menu.id) : layout.sections.find((s) => s.id === menu.id);
  if (!target) return null;
  const Items = { session: SessionItems, folder: FolderItems, section: SectionItems }[menu.kind];
  // There is no hover on a phone, so the summary is at the top of the menu.
  const about = menu.touch ? (menu.kind === 'session' ? target : menu.kind === 'folder' ? layout.sessionById.get(target.controllerSessionId) : null) : null;
  // A long menu under a finger in the middle of the screen would get half of its height.
  const top = menu.touch ? Math.max(8, Math.min(menu.y, window.innerHeight - 640)) : menu.y;
  const details = about && sessionDetails(about, { t, agents, watch: watchOf(listeners, about.id) });
  return (
    <DropdownMenu open onOpenChange={(o) => !o && onClose()}>
      {/* on <body>: the phone's drawer moves with a transform, which would shift a fixed box inside it */}
      {createPortal(
        <DropdownMenuTrigger asChild>
          <span aria-hidden="true" className="pointer-events-none fixed" style={{ left: menu.x, top, width: menu.w, height: menu.h }} />
        </DropdownMenuTrigger>,
        document.body,
      )}
      <DropdownMenuContent align={menu.w ? 'end' : 'start'} data-row-menu="" onCloseAutoFocus={(e) => { e.preventDefault(); if (!menu.touch && document.activeElement === document.body) menu.row.focus?.({ preventScroll: true }); }}>
        {details && <div dir={dirOf(details)} className="max-w-72 px-2 pt-1.5 pb-2 text-xs leading-snug whitespace-pre-wrap text-muted-foreground">{details}</div>}
        {details && <Separator />}
        <Items {...{ [menu.kind]: target }} layout={layout} {...actions} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
