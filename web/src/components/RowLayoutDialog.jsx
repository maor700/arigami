// "Session rows": a live preview, and the lines of a row with the items to move between them.
import { useRef, useState } from 'react';
import { Bot, ChevronDown, CircleDotDashed, Cpu, FolderGit2, GitBranch, GitPullRequest, GripVertical, MessageSquareText, Plus, Ticket, Type } from 'lucide-react';
import { useT } from '../lib/i18n.js';
import { setPrefs, usePrefs } from '../lib/prefs.js';
import { closeRowLook } from '../lib/rowLook.js';
import { ITEMS, LINES, addSpace, defaultLayout, findToken, isDefaultLayout, moveToken, setForm } from '../lib/rowLayout.js';
import { useStoreValue } from '../lib/store.js';
import { isListed, repoOf } from './rail/layout.js';
import RowBody from './rail/RowBody.jsx';
import { stateOf } from './session-state/index.js';
import { Segmented } from './settings/shared.jsx';
import { Button } from './ui/button.jsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from './ui/dropdown-menu.jsx';

const ICONS = { source: FolderGit2, state: CircleDotDashed, title: Type, now: MessageSquareText, branch: GitBranch, ticket: Ticket, agents: Bot, pr: GitPullRequest, engine: Cpu };
const save = (rowLayout) => setPrefs({ rowLayout });
const isRtl = () => document.documentElement.dir === 'rtl';

function Chip({ token, line, lifted, onGrab, onKey, layout }) {
  const t = useT();
  const label = t(`row.item.${token.id}`);
  const grab = {
    'data-chip': token.key,
    tabIndex: 0,
    role: 'button',
    'aria-label': t('row.moveItem', { item: label, line: t(`row.line.${line}`) }),
    onPointerDown: (e) => onGrab(e, token.key),
    onKeyDown: (e) => onKey(e, token.key),
    className: 'flex cursor-grab touch-none items-center select-none outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing',
  };
  if (token.id === 'space') return <span {...grab} className={`${grab.className} h-7 min-w-14 flex-1 justify-center rounded-md border border-dashed border-foreground/25 text-xs text-muted-foreground coarse:h-11 ${lifted ? 'opacity-40' : ''}`}>{label}</span>;
  const I = ICONS[token.id];
  const forms = ITEMS[token.id];
  return (
    <span className={`inline-flex h-7 items-center rounded-md border border-border bg-background text-xs coarse:h-11 ${lifted ? 'opacity-40' : ''}`}>
      <span {...grab} className={`${grab.className} h-full gap-1.5 rounded-md ps-1 pe-2`}>
        <GripVertical className="size-3 text-muted-foreground/60" />
        <I className="size-3.5 text-muted-foreground" />
        {label}
        {forms.length > 0 && <span className="text-muted-foreground max-sm:hidden">{t(`row.form.${token.id}.${token.form}`)}</span>}
      </span>
      {forms.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" data-chip-form={token.id} aria-label={t('row.formOf', { item: label })} className="flex h-full w-6 cursor-pointer items-center justify-center rounded-e-md text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring coarse:w-11"><ChevronDown className="size-3.5" /></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={token.form} onValueChange={(f) => save(setForm(layout, token.key, f))}>
              {forms.map((f) => <DropdownMenuRadioItem key={f} value={f}>{t(`row.form.${token.id}.${f}`)}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );
}

// Two rows in small: with `same`, the line that has nothing to show keeps its height.
function Sketch({ same }) {
  return (
    <span aria-hidden="true" className="flex w-16 shrink-0 flex-col gap-1 rounded-md bg-muted p-1.5">
      {[[1, 1, 1], [0, 1, 0]].map((lines, i) => (
        <span key={i} className="flex flex-col gap-0.5 rounded-sm bg-background px-1.5 py-1">
          {lines.map((on, j) => (on || same) && <span key={j} className={`h-0.5 rounded-full ${['w-3/5', 'w-full', 'w-4/5'][j]} ${on ? (j === 1 ? 'bg-foreground/70' : 'bg-foreground/30') : ''}`} />)}
        </span>
      ))}
    </span>
  );
}

// The owner's own sessions, the ones with the most to show first. With none yet, one example.
function usePreviewSessions(inside) {
  const t = useT();
  const sessions = useStoreValue((s) => s.sessions);
  const folders = useStoreValue((s) => s.folders);
  const projects = new Map(folders.filter((f) => f.controllerSessionId).map((f) => [f.id, f.controllerSessionId]));
  const rich = (s) => [s.metadata?.prNumber || s.metadata?.pr, s.statuses?.length, s.brief?.now, s.metadata?.branch, s.metadata?.ticket, stateOf(s) !== 'quiet'].filter(Boolean).length;
  const live = sessions.filter((s) => !s.archived && isListed(s) && ![...projects.values()].includes(s.id));
  const some = (list) => [...list].sort((a, b) => rich(b) - rich(a)).slice(0, 4);
  const here = some(live.filter((s) => projects.has(s.folderId) === inside));
  if (here.length) return here;
  if (live.length) return some(live);
  return [{ id: 'example', title: t('row.exampleTitle'), updatedAt: new Date().toISOString(), cwd: '/work/acme-web', metadata: { ticket: 'ACME-214', branch: 'fix/cart', prNumber: '482' }, statuses: [{ source: 'github', title: 'GitHub', color: 'warn', pr: { number: 482, stage: 'review', round: 0, waitsFor: { you: false, logins: [], team: false } } }], sessionState: { state: 'ask', reason: 'needs-answer' }, outcome: { ask: t('row.exampleNow') } }];
}

function Editor({ layout }) {
  const t = useT();
  const config = useStoreValue((s) => s.config);
  const [where, setWhere] = useState('in');
  const [drag, setDrag] = useState(null); // {key, x, y, to: {line, index} | null}
  const root = useRef(null);
  const preview = usePreviewSessions(where === 'in');

  // Where a drop at this point would land: the lane under it, and how many of its chips come before.
  const landing = (x, y, key) => {
    const lane = [...root.current.querySelectorAll('[data-lane]')].find((el) => { const r = el.getBoundingClientRect(); return y >= r.top - 3 && y <= r.bottom + 3; });
    if (!lane) return null;
    const line = lane.dataset.lane;
    if (line === 'hidden' && findToken(layout, key).token.id === 'title') return null;
    const index = [...lane.querySelectorAll('[data-chip]')].filter((el) => {
      if (el.dataset.chip === key) return false;
      const r = el.getBoundingClientRect();
      const mid = r.left + r.width / 2;
      return r.bottom < y || (r.top <= y && (isRtl() ? mid > x : mid < x));
    }).length;
    return { line, index };
  };
  const onGrab = (e, key) => {
    if (e.button) return;
    const { clientX: x0, clientY: y0 } = e;
    let d = null;
    const onMove = (ev) => {
      if (!d && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      d = { key, x: ev.clientX, y: ev.clientY, to: landing(ev.clientX, ev.clientY, key) };
      setDrag(d);
    };
    const onEnd = (ev) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      if (d?.to && ev.type === 'pointerup') save(moveToken(layout, key, d.to.line, d.to.index));
      setDrag(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };
  const onKey = (e, key) => {
    const { line, index } = findToken(layout, key);
    let to;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') to = { line, index: index + ((e.key === 'ArrowRight') === isRtl() ? -1 : 1) };
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') to = { line: LINES[LINES.indexOf(line) + (e.key === 'ArrowUp' ? -1 : 1)], index };
    else return;
    e.preventDefault();
    if (!to.line || to.index < 0 || to.index > layout[to.line].length) return;
    save(moveToken(layout, key, to.line, to.index));
    setTimeout(() => root.current?.querySelector(`[data-chip="${key}"]`)?.focus(), 0); // the chip was drawn again in another lane
  };

  const marker = <span key="marker" aria-hidden="true" data-drop-marker="" className="-mx-1 h-5 w-0.5 shrink-0 rounded-full bg-foreground" />;
  const lane = (line) => {
    const at = drag?.to?.line === line ? drag.to.index : -1;
    const nodes = [];
    let passed = 0;
    for (const token of layout[line]) {
      if (at === passed && token.key !== drag.key) nodes.push(marker);
      if (token.key !== drag?.key) passed++;
      nodes.push(<Chip key={token.key} token={token} line={line} lifted={drag?.key === token.key} onGrab={onGrab} onKey={onKey} layout={layout} />);
    }
    if (at >= passed) nodes.push(marker);
    return (
      <div key={line} data-lane={line} role="group" aria-label={t(`row.line.${line}`)} className={`flex min-h-11 items-center gap-2 rounded-lg px-3 py-1.5 ${line === 'hidden' ? 'border border-dashed border-border' : 'bg-muted/60'} ${at >= 0 ? 'ring-1 ring-foreground/40 ring-inset' : ''}`}>
        <span className="w-12 shrink-0 text-xs text-muted-foreground">{t(`row.line.${line}`)}</span>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{nodes}</div>
      </div>
    );
  };
  const box = drag && root.current.closest('[role=dialog]').getBoundingClientRect(); // the dialog is centred with a transform, so "fixed" counts from it

  return (
    <div ref={root} className="flex flex-col gap-4">
      <section>
        <div className="mb-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          {t('row.preview')}
          <Segmented label={t('row.preview')} value={where} onChange={setWhere} options={[{ value: 'in', label: t('row.inProject') }, { value: 'out', label: t('row.outOfProject') }]} />
        </div>
        <div className="thin-scroll max-h-64 overflow-y-auto rounded-lg border border-border bg-rail py-2">
          <div data-row-preview inert="" className="mx-auto w-[16.5rem] max-w-full">
            {preview.map((s) => <div key={s.id} className="flex px-2.5 py-1.5"><RowBody session={s} layout={layout} home={where === 'in' ? repoOf(s, config) : null} /></div>)}
          </div>
        </div>
      </section>
      <section>
        <div className="mb-2 flex items-center justify-between text-xs text-muted-foreground">
          {t('row.dragHint')}
          <Button variant="ghost" size="xs" data-add-space onClick={() => save(addSpace(layout))}><Plus /> {t('row.item.space')}</Button>
        </div>
        <div className="flex flex-col gap-1.5">{LINES.map(lane)}</div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t('row.note')}</p>
      </section>
      <section>
        <div className="mb-2 text-xs text-muted-foreground">{t('row.height')}</div>
        <div role="radiogroup" aria-label={t('row.height')} className="grid grid-cols-2 gap-2">
          {[false, true].map((same) => (
            <button key={String(same)} type="button" role="radio" aria-checked={layout.same === same} data-same={String(same)} onClick={() => save({ ...layout, same })} className={`flex cursor-pointer items-center gap-3 rounded-lg border p-2 text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${layout.same === same ? 'border-foreground/50 bg-muted/60' : 'border-border'}`}>
              <Sketch same={same} />{t(same ? 'row.heightSame' : 'row.heightContent')}
            </button>
          ))}
        </div>
      </section>
      {drag && <span aria-hidden="true" className="pointer-events-none fixed z-[200] rounded-md border border-border bg-background px-2 py-1 text-xs shadow-pop" style={{ left: drag.x - box.left + 8, top: drag.y - box.top + 8 }}>{t(`row.item.${findToken(layout, drag.key).token.id}`)}</span>}
    </div>
  );
}

export default function RowLayoutDialog() {
  const t = useT();
  const { rowLayout } = usePrefs();
  return (
    <Dialog open onOpenChange={(o) => !o && closeRowLook()}>
      <DialogContent data-row-dialog className="flex max-h-[calc(100dvh-1.5rem)] w-[min(44rem,calc(100vw-1rem))] max-w-none flex-col" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t('row.look')}</DialogTitle>
          <DialogDescription>{t('row.lookHint')}</DialogDescription>
        </DialogHeader>
        <div className="thin-scroll -mx-1 min-h-0 flex-1 overflow-y-auto px-1"><Editor layout={rowLayout} /></div>
        <DialogFooter className="flex-row justify-end">
          <Button variant="ghost" disabled={isDefaultLayout(rowLayout)} data-row-reset onClick={() => save(defaultLayout())}>{t('row.reset')}</Button>
          <Button variant="primary" onClick={closeRowLook}>{t('row.finish')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
