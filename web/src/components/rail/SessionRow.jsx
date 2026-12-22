import { memo } from 'react';
import { TriangleAlert } from 'lucide-react';
import { statusLabel } from '../../lib/status.js';
import { fmtDateTime } from '../../lib/time.js';
import { useStoreValue } from '../../lib/store.js';
import { engineLabel } from '../../lib/engines.js';
import { useT } from '../../lib/i18n.js';
import LadderBadge from '../LadderBadge.jsx';
import { RestrictedBadge } from '../permissions/ProfileBits.jsx';
import { ProjectMark, stateOf, statusesText } from '../session-state/index.js';
import { DropLine, GAP } from './drag.jsx';
import { HealthDot, MoreButton, ROW_CARD, useHoverTip } from './parts.jsx';
import RowBody from './RowBody.jsx';

/** The short summary, and under it what the row itself has no place for. The hover text, and the head of the menu on a phone. */
export function sessionDetails(session, { t, agents, watch }) {
  const m = session.metadata || {};
  const pr = String(m.prNumber || m.pr || '').replace(/^#/, '');
  const agent = m.agent && (agents || []).find((a) => a.slug === m.agent);
  const facts = [
    m.ticket,
    pr && !session.statuses?.some((s) => s.pr) && `#${pr}`,
    m.branch,
    engineLabel(session.engine),
    session.status && statusLabel(session.status),
    agent && t('session.bornFrom', { name: agent.name }),
    m.fromTriggerName && t('dialogs.startedByTrigger', { name: m.fromTriggerName }),
    watch && (watch.errored ? t('rail.listenerErrored') : `${t(watch.count > 1 ? 'rail.watchingSources' : 'rail.watchingSource', { n: watch.count })}${watch.fired ? t('rail.firedSuffix', { n: watch.fired }) : ''}`),
    m.port != null && `:${m.port}`,
    fmtDateTime(session.updatedAt || session.createdAt, { dateStyle: 'short', timeStyle: 'short' }),
  ];
  // U+2068 … U+2069: each fact keeps its own direction
  return [session.brief?.tldr, statusesText(session), facts.filter(Boolean).map((x) => `⁨${x}⁩`).join(' · ')].filter(Boolean).join('\n\n');
}

function Alerts({ session, watch, health }) {
  const t = useT();
  return (
    <>
      {watch?.errored && <span title={t('rail.listenerErrored')} className="inline-flex h-5 shrink-0 items-center text-destructive"><TriangleAlert aria-label={t('rail.listenerErrored')} className="size-3.5" /></span>}
      {/* A session the host found stuck. Its state cannot say so: the engine still reports that it works. */}
      {health?.dot === 'red' && stateOf(session) !== 'fail' && <span className="inline-flex h-5 items-center"><HealthDot health={health} /></span>}
      <LadderBadge session={session} compact />
      <RestrictedBadge session={session} compact />
    </>
  );
}

/**
 * One session in the list. It redraws only when one of its props changes, so `on` is one stable object for the whole list
 * and every other prop is a plain value or an object of the store.
 * `parentName` / `parentOwner`: shown outside its folder, it says whose it is. `zone`: where a drop on it would go.
 */
function SessionRow({ session, selected, layout, home, child, parentName, parentOwner, zone, draggable, faded, on }) {
  const t = useT();
  const agents = useStoreValue((s) => s.agents);
  const health = useStoreValue((s) => s.health?.[session.id]);
  const watch = useStoreValue((s) => watchOf(s.listeners, session.id));
  const tip = useHoverTip(() => sessionDetails(session, { t, agents, watch }));
  const open = () => on.select(session.id);
  const place = parentName && (
    <button
      type="button"
      data-row-parent=""
      disabled={!parentOwner}
      title={t('rail.parentOf', { name: parentName })}
      aria-label={t('rail.parentOf', { name: parentName })}
      onClick={(e) => { e.stopPropagation(); on.select(parentOwner.id); }}
      className="flex min-w-0 cursor-pointer items-center gap-1 rounded-sm enabled:hover:text-foreground disabled:cursor-default"
    >
      <ProjectMark controller={parentOwner} /><bdi className="truncate">{parentName}</bdi>
    </button>
  );
  return (
    <div
      draggable={draggable}
      onDragStart={(e) => on.dragStart(e, 'session', session.id, session.title)}
      onDragEnd={on.dragEnd}
      onDragOver={(e) => on.overSession(e, session)}
      onDrop={(e) => on.dropSession(e, session)}
      className={`relative rounded-lg ${zone === 'into' ? 'ring-1 ring-foreground/40 ring-inset' : ''}`}
      style={{ paddingTop: zone === 'before' ? GAP : 0, paddingBottom: zone === 'after' ? GAP : 0, transition: 'padding 140ms ease' }}
    >
      {(zone === 'before' || zone === 'after') && <DropLine pos={zone} gap={GAP} />}
      <div
        ref={tip.ref}
        data-rowbody
        data-session-row={session.id}
        data-rail-child={child ? '' : undefined}
        data-menu={`session:${session.id}`}
        role="button"
        tabIndex={0}
        aria-current={selected ? 'true' : undefined}
        onMouseEnter={tip.show}
        onMouseLeave={tip.hide}
        onClick={open}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } else on.moveKey(e, { type: 'session', id: session.id });
        }}
        className={`${ROW_CARD} ${selected ? 'border-border bg-background shadow-xs' : 'border-transparent hover:bg-muted'} ${faded ? 'opacity-70' : ''}`}
      >
        {tip.tip}
        <RowBody session={session} layout={layout} home={home} place={place} alerts={<Alerts session={session} watch={watch} health={health} />} />
        <MoreButton label={t('rail.sessionActions')} onOpen={on.menu} />
      </div>
    </div>
  );
}
export default memo(SessionRow);

// The live listeners of a session, the same object until the list of listeners changes.
const watches = new WeakMap();
export function watchOf(listeners, id) {
  if (!listeners?.length) return null;
  let bySession = watches.get(listeners);
  if (!bySession) {
    bySession = new Map();
    for (const l of listeners) {
      if (l.status === 'stopped') continue;
      const w = bySession.get(l.sessionId) || { count: 0, errored: false, fired: 0 };
      bySession.set(l.sessionId, { count: w.count + 1, errored: w.errored || l.status === 'errored', fired: w.fired + (l.firedCount || 0) });
    }
    watches.set(listeners, bySession);
  }
  return bySession.get(id) || null;
}
