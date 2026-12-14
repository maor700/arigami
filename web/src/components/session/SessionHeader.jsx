import { useEffect, useState } from 'react';
import { Archive, CircleUser, Eraser, Monitor, MoreHorizontal, Pencil, Plus, RefreshCw, RotateCcw } from 'lucide-react';
import { useStore, openScreenRequest, screenPanelOpen, setScreenPanel, setChatMode, needsAttention, restartSession, clearSessionConversation } from '../../lib/store.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { chatModeOf } from '../../lib/chatMode.js';
import { engineTermName } from '../../lib/engines.js';
import { providerForEngine, providerOf } from '../../lib/providers.js';
import { statusLabel } from '../../lib/status.js';
import { useT } from '../../lib/i18n.js';
import { Dot, TriggerTag } from '../ui.jsx';
import { Truncate } from '../Truncate.jsx';
import { AgentAvatar } from '../AgentCard.jsx';
import { openAgent } from '../DelegatedLine.jsx';
import { ChatModeItems, ChatTextSizeSub } from '../ChatReadingMenu.jsx';
import { ChatDisplayItems } from '../TermControls.jsx';
import LadderBadge, { ladderText } from '../LadderBadge.jsx';
import { ProfileMenuItems, RestrictedBadge } from '../permissions/ProfileBits.jsx';
import { ProcessChip, BgProcessesPanel } from '../BgProcesses.jsx';
import { Badge, StatusDot, badgeVariants } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';
import { ListenersChipCompact } from './Listeners.jsx';
import SummaryChip from './SummaryChip.jsx';

// The ONE status indicator of the header: a neutral chip with a status dot —
// amber (pulsing) when it is waiting for you, green working, red dead, grey idle.
function StatusChip({ session }) {
  const t = useT();
  const cState = session.claude?.state;
  // A restart in flight beats the free-form status — it's the live signal the
  // user is waiting on (upsertSession toasts when it completes).
  const restarting = cState === 'restarting';
  // B28: a waiting request_action / request_screen / question is the headline, not the stale free-form status.
  const attention = !restarting && needsAttention(session);
  const status = restarting ? t('rail.statusRestartingDots') : attention ? t('status.needsYou') : statusLabel(session.status || cState) || t('rail.statusIdle');
  const awaiting = !restarting && (attention || /review/i.test(session.status || '') || cState === 'awaiting-input');
  const dot = awaiting ? 'warn' : cState === 'working' ? 'ok' : cState === 'dead' ? 'err' : 'idle';
  return (
    <Badge variant="outline" className="shrink-0 text-foreground" data-session-status={restarting ? 'restarting' : awaiting ? 'needs-you' : cState || 'idle'}>
      {restarting ? <span className="host-spinner size-2.5" /> : <StatusDot status={dot} pulse={awaiting} />}
      <span className="max-w-[10rem] truncate">{String(status).toLowerCase()}</span>
    </Badge>
  );
}

// Which account this session runs on. Reads the session's pinned accountId (or
// the active account of the PROVIDER its engine consumes, if unpinned) so
// switching accounts is VISIBLE per session — otherwise a switch looks like it
// did nothing. A codex session never shows a Claude login here. D11: it lives
// in the header's "…" menu now (one click there opens the accounts page).
function useSessionAccount(session) {
  const { accounts } = useStore();
  const list = accounts?.accounts || [];
  const provider = providerForEngine(session.engine);
  const pinned = session.claude?.accountId;
  const pinnedAcc = pinned ? list.find((a) => a.id === pinned) : null;
  return (pinnedAcc && providerOf(pinnedAcc) === provider ? pinnedAcc : null) || list.find((a) => a.active && providerOf(a) === provider) || null;
}

// 🖥 "Machine" — toggles the session side panel with the live shared desktop
// (ScreenSidePanel.jsx). Amber dot (pulsing) while a request_screen is waiting on you.
function MachineChip({ session }) {
  const t = useT();
  const s = useStore();
  if (!s.config?.screen?.enabled) return null;
  const open = screenPanelOpen(s, session.id);
  const pending = !!openScreenRequest(s, session.id);
  return (
    <Tip label={open ? t('screen.hidePanel') : t('screen.showPanel')}>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setScreenPanel(!open)}
        aria-label={open ? t('screen.hidePanel') : t('screen.showPanel')}
        aria-pressed={open}
        data-machine-chip
        className={`hidden shrink-0 gap-1.5 px-2 md:inline-flex ${open ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
      >
        {pending ? <StatusDot status="warn" pulse /> : <Monitor />}
        <span>{t('screen.panelTitle')}</span>
      </Button>
    </Tip>
  );
}

/**
 * UX1 — a session born from an agent is a JOB, not the agent. It keeps the
 * agent's face, and says so in words: "Work session · born from <agent>", linking back
 * to the agent surface. The agent's own home chat never renders this header (it
 * is the Home tab of the agent surface instead).
 */
function useBornFrom(session) {
  const { agents } = useStore();
  const slug = session.metadata?.agent;
  if (!slug || session.metadata?.agentHome) return null;
  const agent = (agents || []).find((a) => a.slug === slug) || { slug, name: slug };
  return { slug, agent, name: agent.name || slug };
}

export function BornFromChip({ session, className = '' }) {
  const tt = useT();
  const born = useBornFrom(session);
  if (!born) return null;
  const { slug, agent, name } = born;
  return (
    <Tip label={tt('session.bornFromTitle', { name })}>
      <button
        type="button"
        data-born-from={slug}
        onClick={(e) => { e.stopPropagation(); openAgent(slug); }}
        className={`${badgeVariants()} max-w-[14rem] cursor-pointer hover:text-foreground ${className}`}
      >
        <AgentAvatar agent={agent} size={12} />
        <span className="truncate">{tt('session.bornFrom', { name })}</span>
      </button>
    </Tip>
  );
}

/* ---------- SIMPLE1: chat view (Simple | Terminal) ---------------------------- */

// Per-session, persisted in metadata.chatMode (the host reads it every turn).
// The Simple default for an unset session on a phone-width viewport is what
// the human actually sees — persist it, so the model answers briefly too.
// D9: the control is a radio group inside the header's "…" menu now; the
// effect below keeps running because the header is always mounted.
function useChatModeDefault(session) {
  const isDesktop = useIsDesktop();
  const stored = session.metadata?.chatMode;
  useEffect(() => {
    if (!isDesktop && stored == null && !session.archived) setChatMode({ id: session.id }, 'simple');
  }, [session.id, isDesktop, stored, session.archived]);
  return chatModeOf(session, isDesktop);
}

// The "…" menu: everything that is not state and not daily. Each item is two
// clicks away (… then the item).
export function HeaderMenu({ session, mode, meta, onEdit, onArchive, onRestore, setAddTabOpen }) {
  const t = useT();
  const isDesktop = useIsDesktop();
  const born = useBornFrom(session);
  const ladder = ladderText(session.claude?.ladder, t);
  const account = useSessionAccount(session);
  const accountName = account ? account.email || account.label || t('rail.accountFallback') : null;
  return (
    <DropdownMenu>
      <Tip label={t('rail.sessionActions')}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t('rail.sessionActions')} data-header-menu className="shrink-0 text-muted-foreground aria-expanded:text-foreground">
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="flex flex-col gap-0.5 font-normal">
          <span className="text-2xs text-muted-foreground">{engineTermName(session.engine)}</span>
          {meta && <bdi className="truncate text-xs text-foreground">{meta}</bdi>}
          {/* phones show only the model's name in the header chip — the whole sentence lives here */}
          {!isDesktop && ladder && <span data-header-menu-ladder className="text-xs text-[#d9a521]">{ladder.full}</span>}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {/* phones: the "born from <agent>" chip does not fit the header row */}
        {!isDesktop && born && (
          <DropdownMenuItem data-header-menu-born-from onSelect={() => openAgent(born.slug)}>
            <AgentAvatar agent={born.agent} size={16} /> <span className="min-w-0 truncate">{t('session.bornFrom', { name: born.name })}</span>
          </DropdownMenuItem>
        )}
        {onEdit && (
          <DropdownMenuItem onSelect={() => onEdit(session)}>
            <Pencil /> {t('rail.editDetails')}
          </DropdownMenuItem>
        )}
        {setAddTabOpen && (
          <DropdownMenuItem onSelect={() => setAddTabOpen(true)}>
            <Plus /> {t('rail.openUrlAsTab')}
            <DropdownMenuShortcut>⌘T</DropdownMenuShortcut>
          </DropdownMenuItem>
        )}
        <ProfileMenuItems session={session} />
        {accountName && (
          <DropdownMenuItem onSelect={() => window.dispatchEvent(new CustomEvent('host:open-accounts'))}>
            <CircleUser /> <span className="min-w-0 truncate">{t('rail.runsOn', { name: accountName })}</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <ChatModeItems
          M={{ Group: DropdownMenuGroup, Label: DropdownMenuLabel, RadioGroup: DropdownMenuRadioGroup, RadioItem: DropdownMenuRadioItem }}
          session={session}
          mode={mode}
        />
        <ChatTextSizeSub />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-chat-display-menu>{t('rail.chatDisplay')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <ChatDisplayItems
              M={{ Group: DropdownMenuGroup, Label: DropdownMenuLabel, RadioGroup: DropdownMenuRadioGroup, RadioItem: DropdownMenuRadioItem }}
              session={session}
            />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {!session.archived && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={session.claude?.state === 'restarting'} onSelect={() => restartSession(session)}>
              <RefreshCw /> {session.claude?.state === 'restarting' ? t('rail.restartingEllipsis') : t('rail.restartSession')}
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" disabled={session.claude?.state === 'restarting'} onSelect={() => clearSessionConversation(session)}>
              <Eraser /> {t('rail.clearConversation')}
            </DropdownMenuItem>
          </>
        )}
        {(session.archived ? onRestore : onArchive) && <DropdownMenuSeparator />}
        {session.archived
          ? onRestore && (
            <DropdownMenuItem onSelect={() => onRestore(session)}>
              <RotateCcw /> {t('rail.restoreSession')}
            </DropdownMenuItem>
          )
          : onArchive && (
            <DropdownMenuItem onSelect={() => onArchive(session)}>
              <Archive /> {t('rail.archiveSession')}
            </DropdownMenuItem>
          )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export default function SessionHeader({ session, onEdit, onArchive, onRestore, setAddTabOpen }) {
  const isDesktop = useIsDesktop();
  const [procPanel, setProcPanel] = useState(false);
  const mode = useChatModeDefault(session);
  // Same derivation the rail row uses (rail/SessionRow.jsx) — the header had no
  // session identifier at all when the rail (the only other place showing it)
  // is collapsed behind the mobile hamburger.
  const name = session.metadata?.ticket || session.title || session.id;
  const meta = [session.metadata?.ticket, session.metadata?.branch].filter(Boolean).join(' · ');
  return (
    <div data-engine={engineTermName(session.engine)} className="flex min-h-11 shrink-0 items-center gap-x-2 border-b border-border bg-background px-3 text-sm text-foreground md:px-4">
      <Dot color={session.color} size={9} />
      <Tip label={meta || undefined}>
        <span className="min-w-12 shrink-[20]">
          <Truncate text={name} className="block text-sm font-medium text-foreground" />
        </span>
      </Tip>
      {/* The chips give way (clipped) before the buttons do: a long status or
          ladder sentence used to push ⋯ and the summary off a phone screen.
          The title's larger shrink lets it truncate down to its min-w first. */}
      <div className="flex min-w-0 shrink items-center gap-x-2 overflow-hidden">
        <StatusChip session={session} />
        {/* phones: born-from and the full ladder sentence move into the ⋯ menu */}
        {isDesktop && <BornFromChip session={session} />}
        {/* LADDER1: "running on haiku · fable's quota resets at 18:50" while on a weaker rung */}
        <LadderBadge session={session} compact={!isDesktop} />
        <RestrictedBadge session={session} compact={!isDesktop} listen />
        {session.metadata?.fromTriggerName && (
          <TriggerTag
            name={session.metadata.fromTriggerName}
            className="hidden max-w-[10rem] text-xs text-muted-foreground sm:inline-flex"
          />
        )}
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-0.5">
        <ProcessChip session={session} onClick={() => setProcPanel(true)} />
        <ListenersChipCompact session={session} />
        <SummaryChip session={session} />
        <MachineChip session={session} />
        <HeaderMenu session={session} mode={mode} meta={meta} onEdit={onEdit} onArchive={onArchive} onRestore={onRestore} setAddTabOpen={setAddTabOpen} />
      </div>
      {procPanel && <BgProcessesPanel session={session} onClose={() => setProcPanel(false)} />}
    </div>
  );
}
