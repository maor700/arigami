import { useEffect, useRef, useState } from 'react';
import { GripVertical, Pause, Play, X, Zap } from 'lucide-react';
import { api } from '../../lib/api.js';
import { toast, toastError } from '../../lib/toast.js';
import { useT } from '../../lib/i18n.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { Truncate } from '../Truncate.jsx';
import { Badge } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropLine, dropZone, insertAt } from './drag.jsx';
import { SectionHeading } from './SectionHeading.jsx';

// A queued, not-yet-a-session item. Click → ticket preview (no session yet);
// ▶ starts it (via startPending); ✕ dismisses (kept in the trigger's seen set).
// Draggable — the queue order IS the autoplay execution order.
const UNDO_MS = 8000;
// The server names every task that a person queued by hand like this.
const sourceName = (item, t) => (item.triggerName === 'Manual' ? t('rail.pendingManual') : item.triggerName);

function PendingRow({ item, onPreview, onDragStart, onDragEnd, onDragOver, onDrop, over }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const start = async (e) => {
    e.stopPropagation();
    setBusy(true);
    try {
      await api.post(`/pending/${item.id}/start`);
    } catch {
      setBusy(false);
    }
  };
  const dismiss = async (e) => {
    e.stopPropagation();
    try {
      await api.del(`/pending/${item.id}`);
      // Dismiss is destructive (the ticket is also marked 'seen' so it won't
      // reappear) and the ✕ sits right beside ▶ — offer a one-click undo.
      toast(t('rail.dismissedX', { x: item.ticket || t('rail.emptySessionName') }), {
        ttl: UNDO_MS,
        action: {
          label: t('rail.undo'),
          onClick: () => {
            const body = isEmpty
              ? { kind: 'empty', title: item.title, prompt: item.prompt, cwd: item.cwd, permissionMode: item.permissionMode }
              : { ticket: item.ticket, title: item.title, prompt: item.prompt };
            api.post('/pending', body).catch((err) => toastError(t('rail.couldntRestore', { msg: err?.message || err })));
          },
        },
      });
    } catch (err) {
      toastError(t('rail.couldntDismiss', { msg: err?.message || err }));
    }
  };
  const isEmpty = item.kind === 'empty';
  return (
    <div
      draggable
      data-pending-row={item.id}
      onDragStart={(e) => onDragStart(e, item.id)}
      onDragEnd={onDragEnd}
      onDragOver={(e) => onDragOver(e, item.id)}
      onDrop={(e) => onDrop(e, item.id)}
      onClick={() => onPreview(isEmpty ? `pending:${item.id}` : item.ticket)}
      title={isEmpty ? t('rail.clickPreviewItem') : t('rail.clickPreviewTicket')}
      className="group relative mb-px flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md ps-1 pe-0.5 hover:bg-muted coarse:min-h-11"
    >
      {over && <DropLine pos={over} />}
      <Tip label={t('rail.dragToReorder')}>
        <span className="shrink-0 cursor-grab text-muted-foreground/70"><GripVertical className="size-3.5" /></span>
      </Tip>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
        {isEmpty ? '◇' : item.ticket}
      </span>
      <Truncate text={item.title} className="min-w-0 flex-1 text-start text-sm text-foreground/85" />
      <Tip label={t('rail.fromX', { x: sourceName(item, t) })}>
        <Badge className="max-w-[4.5rem] truncate">{sourceName(item, t)}</Badge>
      </Tip>
      <Tip label={t('rail.startNow')}>
        <Button variant="ghost" size="icon-xs" onClick={start} disabled={busy} aria-label={t('rail.startNow')} className="text-foreground">
          <Play className="size-3.5" />
        </Button>
      </Tip>
      <Tip label={t('rail.dismiss')}>
        <Button variant="ghost" size="icon-xs" onClick={dismiss} aria-label={t('rail.dismiss')} className="text-muted-foreground hover:text-destructive">
          <X className="size-3.5" />
        </Button>
      </Tip>
    </div>
  );
}

// The queue. While it is the last section it is stuck to the bottom of the sidebar, always visible (`pinned`). The heading
// carries the triggers shortcut + autoplay ▶/⏸ + concurrency cap.
export default function PendingSection({ pending, queue, onPreview, onOpenTriggers, open, onToggle, pinned, heading }) {
  const t = useT();
  const isDesktop = useIsDesktop();
  const [order, setOrder] = useState(pending);
  const dragId = useRef(null);
  const [over, setOver] = useState(null); // {id, zone: 'before'|'after'}
  useEffect(() => {
    setOrder(pending);
  }, [pending]);

  // Local echo for the concurrency field so typing doesn't get clamped/re-POSTed
  // on every keystroke (clearing it to type "10" no longer snaps to 1). Commit
  // on blur/Enter; keep in sync with the server value when not editing.
  const [maxDraft, setMaxDraft] = useState(String(queue.maxConcurrent));
  useEffect(() => {
    setMaxDraft(String(queue.maxConcurrent));
  }, [queue.maxConcurrent]);

  const onDragStart = (e, id) => {
    dragId.current = id;
    e.dataTransfer.effectAllowed = 'move';
  };
  const onDragEnd = () => {
    setOver(null);
    dragId.current = null;
  };
  const onDragOver = (e, id) => {
    e.preventDefault();
    const zone = dropZone(e);
    setOver((prev) => (prev?.id === id && prev.zone === zone ? prev : { id, zone }));
  };
  const onDrop = (e, id) => {
    e.preventDefault();
    const from = dragId.current;
    const zone = dropZone(e);
    setOver(null);
    dragId.current = null;
    if (!from || from === id) return;
    const ids = insertAt(order.map((p) => p.id), from, id, zone);
    setOrder(ids.map((x) => order.find((p) => p.id === x)));
    api.post('/pending/reorder', { order: ids }).catch(() => {});
  };

  const toggleAutoplay = () =>
    api.patch('/queue', { autoplay: !queue.autoplay }).catch(() => {});
  const commitMax = () => {
    const n = Math.min(10, Math.max(1, Number(maxDraft) || 1));
    setMaxDraft(String(n));
    if (n !== queue.maxConcurrent)
      api.patch('/queue', { maxConcurrent: n }).catch((e) => toastError(t('rail.couldntSetConcurrency', { msg: e?.message || e })));
  };

  return (
    <div className={pinned ? 'shrink-0 border-t border-border bg-rail px-1.5 py-1' : ''} data-rail-pending>
      <SectionHeading
        {...heading}
        open={open}
        onToggle={onToggle}
        title={open ? t('rail.collapse') : t('rail.expand')}
        className="h-8"
        end={<span data-rail-pending-count="" className="shrink-0 text-xs tabular-nums text-muted-foreground">{pending.length}</span>}
      />
      {/* A row of their own: beside the name they cut it to one letter. On a phone they come with the open list. */}
      {(isDesktop || open) && (
        <div className="flex h-7 items-center justify-end gap-1 pe-1.5 coarse:h-11" data-rail-pending-controls="">
          <Tip label={t('rail.manageTriggers')}>
            <Button variant="ghost" size="xs" onClick={onOpenTriggers} aria-label={t('rail.manageTriggers')} data-rail-triggers className="text-muted-foreground">
              <Zap /> <span className="capitalize">{t('rail.triggers')}</span>
            </Button>
          </Tip>
          <Tip label={queue.autoplay ? t('rail.autoplayOnPause') : t('rail.autoplayOffStart')}>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={toggleAutoplay}
              aria-pressed={!!queue.autoplay}
              aria-label={queue.autoplay ? t('rail.autoplayOnPause') : t('rail.autoplayOffStart')}
              className={queue.autoplay ? 'bg-muted text-foreground' : 'text-muted-foreground'}
            >
              {queue.autoplay ? <Pause /> : <Play />}
            </Button>
          </Tip>
          <Tip label={t('rail.maxConcurrent')}>
            <span className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground">
              <span aria-hidden="true">×</span>
              <input
                type="number"
                min="1"
                max="10"
                aria-label={t('rail.maxConcurrent')}
                value={maxDraft}
                onChange={(e) => setMaxDraft(e.target.value)}
                onBlur={commitMax}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                className="h-6 w-9 rounded-md border border-input bg-background px-1 text-center text-xs tabular-nums text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 coarse:h-11 coarse:w-12"
              />
            </span>
          </Tip>
        </div>
      )}
      {open && (
        <div className={pinned ? 'thin-scroll max-h-[38vh] overflow-y-auto pb-1 max-md:max-h-[28vh]' : ''}>
          {pending.length === 0 ? (
            <div className="px-2 py-2 text-center text-2xs text-muted-foreground">
              {t('rail.noPendingTasks')}{' '}
              {queue.autoplay ? t('rail.autoplayIsOn') : t('rail.autoplayIsOff')}
            </div>
          ) : (
            order.map((item) => (
              <PendingRow
                key={item.id}
                item={item}
                onPreview={onPreview}
                onDragStart={onDragStart}
                onDragEnd={onDragEnd}
                onDragOver={onDragOver}
                onDrop={onDrop}
                over={over?.id === item.id ? over.zone : null}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
}
