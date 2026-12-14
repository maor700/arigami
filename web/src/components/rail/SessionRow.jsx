import { Archive, Eye, Folder, Info, Monitor, Pencil, RotateCcw, RotateCw, Trash2, TriangleAlert } from 'lucide-react';
import { statusLabel } from '../../lib/status.js';
import { relTime } from '../../lib/time.js';
import { hasOpenScreenRequest, needsAttention, useStore } from '../../lib/store.js';
import { normalizeEngine, engineBadge } from '../../lib/engines.js';
import { useT, dirOf } from '../../lib/i18n.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { Dot, TriggerTag } from '../ui.jsx';
import { Truncate } from '../Truncate.jsx';
import { AgentAvatar } from '../AgentCard.jsx';
import LadderBadge from '../LadderBadge.jsx';
import { RestrictedBadge } from '../permissions/ProfileBits.jsx';
import { openAgent } from '../DelegatedLine.jsx';
import { Badge } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropdownMenu, DropdownMenuContent } from '../ui/dropdown-menu.jsx';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '../ui/context-menu.jsx';
import { CM, DD, HealthDot, META_CLS, MoreButton, NeedsYouPill, ROW_CLS, StatusWord, TIME_CLS, TRAIL_CLS, TRAILING_BTN_CLS, WaitingBadge, useHoverTip } from './parts.jsx';

// The session actions, once, for both surfaces: the row's ⋯ DropdownMenu and the
// right-click ContextMenu. `M` carries the matching Item / Separator parts.
function SessionMenuItems({ M, session, onArchive, onRestore, onRestart, onDelete, onEdit, onRemoveFromFolder }) {
  const t = useT();
  return (
    <>
      <M.Item onSelect={() => onEdit(session)}>
        <Pencil /> {t('rail.editDetails')}
      </M.Item>
      {onRemoveFromFolder && (
        <M.Item onSelect={() => onRemoveFromFolder(session)}>
          <Folder /> {t('rail.removeFromFolder')}
        </M.Item>
      )}
      <M.Separator />
      {session.archived ? (
        <M.Item onSelect={() => onRestore(session)}>
          <RotateCcw /> {t('rail.restoreSession')}
        </M.Item>
      ) : (
        <>
          <M.Item onSelect={() => onRestart(session)}>
            <RotateCw /> {t('rail.restartSession')}
          </M.Item>
          <M.Item onSelect={() => onArchive(session)}>
            <Archive /> {t('rail.archiveSession')}
          </M.Item>
        </>
      )}
      <M.Separator />
      <M.Item variant="destructive" onSelect={() => onDelete(session)}>
        <Trash2 /> {t('rail.deletePermanently')}
      </M.Item>
    </>
  );
}

export default function SessionRow({ session, selected, onSelect, onArchive, onRestore, onRestart, onDelete, onEdit, onRemoveFromFolder, watch, health, waiting, muted, pinned }) {
  const t = useT();
  const color = session.color || '#c4c4c4';
  const label = session.metadata?.ticket || session.title || session.id;
  const showTitle = session.title && session.title !== label;
  const port = session.metadata?.port;
  const branch = session.metadata?.branch;
  const pr = session.metadata?.prNumber || session.metadata?.pr;
  const attention = needsAttention(session) && !selected;
  // request_screen pending — "needs you" (shown even on the selected row: the
  // machine is waiting on a human, not just on a click).
  const screenReq = hasOpenScreenRequest(session);
  const working = session.claude?.state === 'working';
  const restarting = session.claude?.state === 'restarting';
  const isDesktop = useIsDesktop();
  // The status-summary tldr (if the feature is on) shows as a styled tip —
  // hover on desktop; on mobile (no hover) a dedicated tap target below
  // toggles it instead, so it doesn't fight the row's own tap-to-select.
  const tip = useHoverTip(session.statusSummary?.tldr);
  const hoverProps = isDesktop ? { onMouseEnter: tip.show, onMouseLeave: tip.hide } : {};
  // A1: a session born from an agent wears the agent's emoji (its color is
  // already the session color — stamped at creation).
  const { agents } = useStore();
  const agent = session.metadata?.agent ? (agents || []).find((a) => a.slug === session.metadata.agent) : null;
  // One meta line: a single status word, picked by priority —
  // archived › screen take-over › working/restarting › the session's status.
  const statusWord = session.archived
    ? t('rail.archived')
    : screenReq
      ? t('status.awaitingTakeover')
      : restarting
        ? t('rail.restarting')
        : working
          ? t('rail.working')
          : statusLabel(session.status);
  const titleCls = muted && !selected ? 'text-sm font-normal text-foreground/85' : 'text-sm font-medium text-foreground';
  const menuProps = { session, onArchive, onRestore, onRestart, onDelete, onEdit, onRemoveFromFolder };
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={tip.ref}
          {...(pinned ? { 'data-needs-row': session.id } : { 'data-session-row': session.id })}
          role="button"
          tabIndex={0}
          aria-current={selected ? 'true' : undefined}
          {...hoverProps}
          onClick={() => onSelect(session.id)}
          onKeyDown={(e) => {
            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault();
              onSelect(session.id);
            }
          }}
          className={`${ROW_CLS} ${selected ? 'row-selected' : 'hover:bg-muted'}`}
        >
          {tip.tip}
          <span className="mt-[0.3125rem] flex w-4 shrink-0 justify-center">
            {agent ? (
              <AgentAvatar agent={{ ...agent, color }} size={muted ? 16 : 18} />
            ) : (
              <Dot color={color} size={muted ? 8 : 9} />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              {showTitle && session.metadata?.ticket && (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{session.metadata.ticket}</span>
              )}
              <Truncate
                text={showTitle && session.metadata?.ticket ? session.title : label}
                dir={dirOf(label)}
                className={`min-w-0 flex-1 leading-tight ${titleCls}`}
              />
              <span className="flex shrink-0 items-center gap-1.5">
                {watch && (
                  <Tip
                    label={
                      watch.errored
                        ? t('rail.listenerErrored')
                        : (watch.count > 1
                            ? t('rail.watchingSources', { n: watch.count })
                            : t('rail.watchingSource', { n: watch.count })) +
                          (watch.fired ? t('rail.firedSuffix', { n: watch.fired }) : '')
                    }
                  >
                    <span
                      className={`flex items-center gap-0.5 text-2xs leading-none tabular-nums ${
                        watch.errored ? 'pulse-yellow text-destructive' : 'text-muted-foreground'
                      }`}
                    >
                      {watch.errored ? <TriangleAlert className="size-3" /> : <Eye className="size-3" />}
                      {watch.count}
                    </span>
                  </Tip>
                )}
                {!isDesktop && session.statusSummary?.tldr && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={(e) => { e.stopPropagation(); tip.toggle(); }}
                    aria-label={t('rail.summary')}
                    className="text-muted-foreground"
                  >
                    <Info />
                  </Button>
                )}
                {/* LADDER1: quietly says the session is on a weaker rung (server-derived claude.ladder). */}
                <LadderBadge session={session} compact />
                <RestrictedBadge session={session} compact />
                {/* One indicator, by priority: needs you (pill) › waiting (badge) › working (spinner, on the meta line) › status word. */}
                {screenReq ? (
                  <NeedsYouPill title={t('rail.screenNeedsYou')} icon={Monitor}>{t('rail.screenNeedsYouShort')}</NeedsYouPill>
                ) : attention ? (
                  <NeedsYouPill title={t('rail.needsYourInput')}>{t('rail.needsYouPill')}</NeedsYouPill>
                ) : waiting?.length > 0 ? (
                  <WaitingBadge items={waiting} t={t} />
                ) : null}
              </span>
            </span>
            {/* The meta line, in scan order: RES1's health dot, the (spinner +)
                status word, the branch and PR chips, UX1's agent button ("whose
                job this is" — a click target, so it sits outside the truncating
                span), the port and the trigger bolt. */}
            <span className={META_CLS}>
              <HealthDot health={health} />
              {(working || restarting) && (
                <Tip label={restarting ? t('rail.restartingEllipsis') : t('rail.workingEllipsis')}>
                  <span className="host-spinner size-2.5 shrink-0" />
                </Tip>
              )}
              {statusWord && <StatusWord>{statusWord}</StatusWord>}
              {branch && (
                <Badge mono dir="ltr" className="min-w-0 max-w-[7.5rem] shrink truncate" data-row-branch="">
                  <bdi className="truncate">{branch}</bdi>
                </Badge>
              )}
              {pr && (
                <Badge mono className="tabular-nums" data-row-pr="">
                  #{String(pr).replace(/^#/, '')}
                </Badge>
              )}
              {engineBadge(session.engine) && <span data-row-engine={normalizeEngine(session.engine)} className="shrink-0">{engineBadge(session.engine)}</span>}
              {/* UX1: born from an agent — the row wears its face AND says whose job
                  this is, so a work session never reads as "the agent itself". */}
              {agent && (
                <Tip label={t('session.bornFromTitle', { name: agent.name })}>
                  <button
                    type="button"
                    data-row-agent={agent.slug}
                    onClick={(e) => { e.stopPropagation(); openAgent(agent.slug); }}
                    className="shrink-0 cursor-pointer text-2xs text-muted-foreground hover:text-foreground hover:underline"
                  >
                    {agent.name}
                  </button>
                </Tip>
              )}
              {port != null && <span className="shrink-0 tabular-nums">:{port}</span>}
              {session.metadata?.fromTriggerName && (
                <TriggerTag name={session.metadata.fromTriggerName} showName={false} className="shrink-0 text-2xs" />
              )}
            </span>
          </span>
          <span className={TRAIL_CLS}>
            <span className={TIME_CLS}>{relTime(session.updatedAt || session.createdAt)}</span>
            <DropdownMenu>
              <MoreButton label={t('rail.sessionActions')} className={TRAILING_BTN_CLS} />
              <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()} data-row-menu="">
                <SessionMenuItems M={DD} {...menuProps} />
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent data-row-menu="">
        <SessionMenuItems M={CM} {...menuProps} />
      </ContextMenuContent>
    </ContextMenu>
  );
}
