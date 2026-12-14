import { ChevronRight, Folder, FolderTree, Pencil, Trash2, TriangleAlert } from 'lucide-react';
import { statusLabel } from '../../lib/status.js';
import { relTime } from '../../lib/time.js';
import { needsAttention, useStore } from '../../lib/store.js';
import { useT, dirOf } from '../../lib/i18n.js';
import { cn } from '../../lib/utils.js';
import { Truncate } from '../Truncate.jsx';
import { AgentAvatar } from '../AgentCard.jsx';
import { StatusDot, badgeVariants } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropdownMenu, DropdownMenuContent } from '../ui/dropdown-menu.jsx';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '../ui/context-menu.jsx';
import { CM, DD, META_CLS, MoreButton, NeedsYouPill, StateDots, StatusWord, TRAIL_CLS, WaitingBadge, useHoverTip } from './parts.jsx';

// Folder actions, once for the ⋯ menu and the right-click menu.
function FolderMenuItems({ M, onRename, onMakeProject, onDelete }) {
  const t = useT();
  return (
    <>
      <M.Item onSelect={onRename}>
        <Pencil /> {t('rail.renameFolder')}
      </M.Item>
      {onMakeProject && (
        <M.Item onSelect={onMakeProject}>
          <FolderTree /> {t('rail.makeProjectFolder')}
        </M.Item>
      )}
      <M.Separator />
      <M.Item variant="destructive" onSelect={onDelete}>
        <Trash2 /> {t('rail.deleteFolder')}
      </M.Item>
    </>
  );
}

// Folder header row. Badge language (decision record §6): indicators next to
// the NAME belong to the folder's own session — in a PROJECT folder the header
// IS the controller (clicking the name selects it; the chevron collapses) —
// while delegated child indicators are rolled up on the count chip at the far
// edge, surfacing only while the folder is collapsed.
export default function FolderRow({
  folder,
  kids,
  controller,
  selectedId,
  onSelect,
  watchFor,
  waitingBySession,
  over,
  onToggle,
  onExpand,
  onRename,
  onMakeProject,
  onDelete,
}) {
  const t = useT();
  const collapsed = !!folder.collapsed;
  const isProject = !!controller;
  const ctlSelected = isProject && controller.id === selectedId;
  const attention = collapsed
    ? kids.filter((s) => needsAttention(s) && s.id !== selectedId).length
    : 0;
  // RES1 §4: a waiting badge hidden behind a collapsed folder would otherwise
  // vanish entirely — roll it up onto the count chip, same idiom as the
  // needsAttention rollup below.
  const waitingHidden = collapsed
    ? kids.reduce((n, s) => n + (waitingBySession?.get(s.id)?.length || 0), 0)
    : 0;
  const errored = collapsed && kids.some((s) => watchFor(s.id)?.errored);
  const working =
    collapsed && kids.some((s) => ['working', 'restarting'].includes(s.claude?.state));
  // The controller's OWN state renders exactly like a session row's badges —
  // solid, next to the name, visible expanded or collapsed (it has no row).
  const ctlAttention = isProject && needsAttention(controller) && !ctlSelected;
  const ctlWaiting = isProject ? waitingBySession?.get(controller.id) || [] : [];
  const ctlWorking = isProject && controller.claude?.state === 'working';
  const ctlRestarting = isProject && controller.claude?.state === 'restarting';
  const ctlColor = controller?.color || '#c4c4c4';
  // H4: a project header wears its controller's agent face at 22px (that big
  // avatar + "manager ·" on the meta line replaced the "manager" chip).
  const { agents } = useStore();
  const ctlAgent = controller?.metadata?.agent ? (agents || []).find((a) => a.slug === controller.metadata.agent) : null;

  // Two lines, like a session row: the name, then one meta line. A project
  // folder mirrors its controller session (the header IS that session); a
  // plain folder summarises its contents.
  const label = (s) => s.metadata?.ticket || s.title || s.id;
  const count = kids.length;
  const newest = kids.reduce(
    (t, s) => Math.max(t, +new Date(s.updatedAt || s.createdAt || 0)),
    0
  );
  const [ctlStatus, ctlTime] = isProject
    ? [statusLabel(controller.status), relTime(controller.updatedAt || controller.createdAt)]
    : ['', ''];
  const statusWord = isProject
    ? ctlRestarting
      ? t('rail.restarting')
      : ctlWorking
        ? t('rail.working')
        : ctlStatus
    : count
      ? count === 1
        ? t('rail.oneSession', { n: count })
        : t('rail.nSessions', { n: count })
      : t('rail.emptyFolder');
  const time = isProject ? ctlTime : newest ? relTime(new Date(newest).toISOString()) : '';
  // Folded secondary text: the controller's description, or — only while the
  // fold hides the rows — the members' names, so nothing disappears behind it.
  const descLine = collapsed && count ? kids.map(label).join(', ') : !isProject && !count ? t('rail.dropToGroup') : '';

  // A project folder's header IS the controller session — surface its tldr as
  // the same hover tip a normal session row gets.
  const tip = useHoverTip(controller?.statusSummary?.tldr);
  const hot = !!(attention || waitingHidden);
  const menuProps = { onRename, onMakeProject: isProject ? undefined : onMakeProject, onDelete };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={tip.ref}
          onMouseEnter={tip.show}
          onMouseLeave={tip.hide}
          data-rowbody
          onClick={() => (isProject ? onSelect(controller.id) : onToggle())}
          className={`group relative mb-px flex min-h-[2.25rem] cursor-pointer items-start gap-1.5 rounded-md py-1.5 ps-0.5 pe-1.5 coarse:min-h-11 ${
            ctlSelected ? 'row-selected' : 'hover:bg-muted'
          } ${over?.zone === 'into' ? 'ring-1 ring-foreground/40 ring-inset' : ''}`}
        >
          {tip.tip}
          <Tip label={collapsed ? t('rail.expandFolder') : t('rail.collapseFolder')}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={collapsed ? t('rail.expandFolder') : t('rail.collapseFolder')}
              aria-expanded={!collapsed}
              onClick={(e) => {
                e.stopPropagation();
                onToggle();
              }}
              className="text-muted-foreground"
            >
              <ChevronRight className={`size-3.5 transition-transform ${collapsed ? 'rtl:rotate-180' : 'rotate-90'}`} />
            </Button>
          </Tip>
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
            {isProject ? (
              ctlAgent ? (
                <Tip label={t('rail.projectFolderHint')}>
                  <span className="flex">
                    <AgentAvatar agent={{ ...ctlAgent, color: ctlColor }} size={20} />
                  </span>
                </Tip>
              ) : (
                <Tip label={t('rail.projectFolderHint')}>
                  <span
                    className="flex size-5 items-center justify-center rounded-md"
                    style={{ background: `color-mix(in oklab, ${ctlColor} 18%, transparent)`, color: ctlColor }}
                  >
                    <FolderTree className="size-3.5" />
                  </span>
                </Tip>
              )
            ) : (
              <Folder className="size-4 text-muted-foreground" aria-hidden="true" />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <Truncate
                text={folder.name}
                dir={dirOf(folder.name)}
                className={`min-w-0 flex-1 text-sm leading-tight ${isProject ? 'font-semibold text-foreground' : 'font-medium text-foreground/90'}`}
              />
              <span className="flex shrink-0 items-center gap-1.5">
                {/* Per-kid dots exist to survive a fold — so they show only on a
                    collapsed folder, and not when the rollup chip already says
                    "N · ? · !" (redundant, and it starves the title of width). */}
                {collapsed && !hot && <StateDots kids={kids} />}
                {ctlAttention ? (
                  <NeedsYouPill title={t('rail.controllerNeedsInput')}>{t('rail.needsYouPill')}</NeedsYouPill>
                ) : ctlWaiting.length > 0 ? (
                  <WaitingBadge items={ctlWaiting} t={t} />
                ) : null}
                {errored && (
                  <Tip label={t('rail.folderListenerErrored')}>
                    <span className="text-destructive"><TriangleAlert className="size-3.5" /></span>
                  </Tip>
                )}
                {!attention && working && (
                  <Tip label={t('rail.folderSessionWorking')}>
                    <span className="host-spinner size-2.5" />
                  </Tip>
                )}
                <Tip
                  label={[
                    count === 1 ? t('rail.oneSession', { n: count }) : t('rail.nSessions', { n: count }),
                    attention ? t('rail.needsInputClick', { n: attention }) : null,
                    waitingHidden ? t('rail.waitingInsideClick', { n: waitingHidden }) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onExpand();
                    }}
                    className={cn(
                      badgeVariants({ variant: hot ? 'outline' : 'default' }),
                      'cursor-pointer tabular-nums',
                      hot && 'text-foreground',
                      !hot && 'bg-transparent',
                    )}
                  >
                    {hot && <StatusDot status="warn" />}
                    {count}
                    {attention ? ` · ?${attention > 1 ? attention : ''}` : ''}
                    {waitingHidden ? ` · !${waitingHidden > 1 ? waitingHidden : ''}` : ''}
                  </button>
                </Tip>
              </span>
            </span>
            <span className={META_CLS}>
              {(ctlWorking || ctlRestarting) && (
                <Tip label={ctlRestarting ? t('rail.controllerRestarting') : t('rail.controllerWorking')}>
                  <span className="host-spinner size-2.5 shrink-0" />
                </Tip>
              )}
              {isProject && <span className="shrink-0">{t('rail.managerChip')} ·</span>}
              {statusWord && <StatusWord>{statusWord}</StatusWord>}
              {descLine && <span className="shrink-0">·</span>}
              {descLine && <Truncate as="span" text={descLine} dir={dirOf(descLine)} className="min-w-0" />}
              {time && <span className="ms-auto shrink-0 tabular-nums">{time}</span>}
            </span>
          </span>
          <span className={TRAIL_CLS}>
            <DropdownMenu>
              <MoreButton label={t('rail.folderActions')} />
              <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
                <FolderMenuItems M={DD} {...menuProps} />
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <FolderMenuItems M={CM} {...menuProps} />
      </ContextMenuContent>
    </ContextMenu>
  );
}
