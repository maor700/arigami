// What sits beside the chat. It draws the frame, the list of views and the overview. A tab shown here stays the same element
// in the same place of the document (SessionView.jsx puts it in this column), so its page never loads again.
import { useEffect, useRef, useState } from 'react';
import { Bot, Diff, FileText, FolderTree, Globe, Maximize2, NotepadText, PanelRightClose, PanelRightOpen, Plus, X } from 'lucide-react';
import { setSide, WIDTH_LIMITS } from '../../lib/side.js';
import { useT } from '../../lib/i18n.js';
import { useStore } from '../../lib/store.js';
import { needsOwner } from '../session-state/index.js';
import { tabLabel } from '../session/tabs.js';
import { Button } from '../ui/button.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';
import { Tip } from '../ui/tooltip.jsx';
import Overview from './Overview.jsx';

const ICON = { changes: Diff, orchestration: FolderTree, url: Globe, content: FileText, subagent: Bot };
const BOX = 'col-start-2 row-start-1 row-end-4';

function AddTab({ rest, pin }) {
  const t = useT();
  if (!rest.length) return null;
  return (
    <DropdownMenu>
      <Tip label={t('side.addTab')}>
        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" data-side-add="" aria-label={t('side.addTab')}><Plus /></Button></DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="max-w-72">
        <DropdownMenuLabel>{t('side.addTab')}</DropdownMenuLabel>
        {rest.map((tab) => { const I = ICON[tab.type] || FileText; return <DropdownMenuItem key={tab.id} data-side-add-tab={tab.id} onSelect={() => pin(tab.id)}><I /> <span dir="auto" className="min-w-0 truncate">{tabLabel(tab)}</span></DropdownMenuItem>; })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// While it is dragged it covers the whole window: an iframe under the pointer would take the moves.
function Resizer({ side }) {
  const t = useT();
  const [from, setFrom] = useState(null);
  const toward = () => (document.documentElement.dir === 'rtl' ? 1 : -1);
  const clamp = (px) => Math.min(WIDTH_LIMITS[1], Math.max(WIDTH_LIMITS[0], px));
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('side.resize')}
      aria-valuemin={WIDTH_LIMITS[0]}
      aria-valuemax={WIDTH_LIMITS[1]}
      aria-valuenow={side.width}
      tabIndex={0}
      data-side-resize=""
      onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId); setFrom({ x: e.clientX, width: side.width }); }}
      onPointerMove={(e) => { if (from) side.resize(clamp(from.width + toward() * (e.clientX - from.x))); }}
      onPointerUp={() => setFrom(null)}
      onPointerCancel={() => setFrom(null)}
      onKeyDown={(e) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
        if (step) { e.preventDefault(); side.resize(clamp(side.width + step * toward() * 16)); }
      }}
      className={`${BOX} z-20 w-1.5 cursor-col-resize touch-none justify-self-start outline-none hover:bg-foreground/15 focus-visible:bg-ring ${from ? 'before:fixed before:inset-0' : ''}`}
    />
  );
}

/** Over everything while a tab is dragged: an iframe below would take the drag events. */
function DropZone({ side, children }) {
  return (
    <div
      data-side-drop=""
      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
      onDrop={(e) => { e.preventDefault(); side.pin(side.dragging); setSide({ drag: null }); }}
      className={`${BOX} z-30 m-1 flex items-center justify-center rounded-lg border-2 border-dashed border-foreground/40 bg-background/85 p-2 text-center text-sm font-medium text-foreground`}
    >
      {children}
    </div>
  );
}

export default function SessionSide({ session, side, tabs }) {
  const t = useT();
  const { sessions } = useStore();
  const toggle = useRef(null);
  const toggled = useRef(false); // the button that folds is gone after a click: the focus goes to the one that opens, and back
  useEffect(() => { if (toggled.current) { toggled.current = false; toggle.current?.focus(); } }, [side.shown]);
  const flip = (fn) => () => { toggled.current = true; fn(); };

  const views = side.views.map((id) => {
    const tab = tabs.find((x) => x.id === id);
    return { id, home: id === side.home, title: tab ? tabLabel(tab) : t('side.overview'), Icon: tab ? ICON[tab.type] || FileText : NotepadText };
  });
  const asks = needsOwner(session) || sessions.some((x) => x.metadata?.master === session.id && !x.archived && needsOwner(x));
  const drop = side.dragging && <DropZone side={side}>{side.shown && t('side.dropHere')}</DropZone>;

  if (!side.shown)
    return (
      <>
        <aside data-beside="strip" aria-label={t('side.label')} className={`${BOX} flex min-h-0 flex-col items-center gap-1 overflow-hidden border-s border-border bg-background py-2 coarse:[&_[data-slot=button]]:h-11`}>
          <Tip label={t('side.unfold')}>
            <Button ref={toggle} variant="ghost" size="icon-sm" data-side-unfold="" aria-label={t('side.unfold')} onClick={flip(() => side.select(side.current))}><PanelRightOpen className="rtl:-scale-x-100" /></Button>
          </Tip>
          <span aria-hidden="true" className="my-1 h-px w-5 shrink-0 bg-border" />
          {views.map(({ id, home, title, Icon }) => (
            <Tip key={id} label={title}>
              <Button variant="ghost" size="icon-sm" data-side-view={id} aria-label={title} onClick={flip(() => side.select(id))} className="relative">
                <Icon />
                {home && asks && <span data-side-asks="" className="absolute end-0.5 top-0.5 size-1.5 rounded-full bg-warn"><span className="sr-only">{t('status.needsYou')}</span></span>}
              </Button>
            </Tip>
          ))}
          <AddTab rest={side.rest} pin={side.pin} />
        </aside>
        {drop}
      </>
    );

  return (
    <>
      <aside data-beside="open" aria-label={t('side.label')} className={`${BOX} flex min-h-0 min-w-0 flex-col border-s border-border bg-background`}>
        <div className="flex h-11 shrink-0 items-center gap-0.5 border-b border-border px-1.5">
          <div role="tablist" aria-label={t('side.label')} className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
            {views.map(({ id, home, title }) => {
              const on = id === side.current;
              return (
                <span key={id} className={`flex items-center rounded-md text-sm ${home ? 'shrink-0' : 'min-w-16'} ${on ? `text-foreground ${views.length > 1 ? 'bg-muted' : ''}` : 'text-muted-foreground hover:text-foreground'}`}>
                  <button type="button" role="tab" aria-selected={on} data-side-view={id} onClick={() => side.select(id)} className="min-w-0 max-w-44 cursor-pointer truncate rounded-md px-2 py-1 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset coarse:py-2.5"><span dir="auto">{title}</span></button>
                  {!home && on && (
                    <button type="button" data-side-remove={id} aria-label={t('side.remove', { title })} onClick={() => side.remove(id)} className="me-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring coarse:size-9"><X className="size-3.5" /></button>
                  )}
                </span>
              );
            })}
          </div>
          <AddTab rest={side.rest} pin={side.pin} />
          {side.isTab(side.current) && (
            <Tip label={t('side.openTab')}>
              <Button variant="ghost" size="icon-sm" data-side-expand="" aria-label={t('side.openTab')} onClick={() => side.expand(side.current)}><Maximize2 /></Button>
            </Tip>
          )}
          <Tip label={t('side.fold')}>
            <Button ref={toggle} variant="ghost" size="icon-sm" data-side-fold="" aria-label={t('side.fold')} onClick={flip(side.fold)}><PanelRightClose className="rtl:-scale-x-100" /></Button>
          </Tip>
        </div>
        {!side.isTab(side.current) && <Overview session={session} />}
      </aside>
      <Resizer side={side} />
      {drop}
    </>
  );
}
