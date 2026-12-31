import { Archive, CircleUser, Eraser, Monitor, MoreHorizontal, Pencil, Plus, RefreshCw, RotateCcw, Sparkles } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useStore, restartSession, clearSessionConversation } from '../../lib/store.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { engineTermName } from '../../lib/engines.js';
import { providerForEngine, providerOf } from '../../lib/providers.js';
import { toastError } from '../../lib/toast.js';
import { useT } from '../../lib/i18n.js';
import { AgentAvatar } from '../AgentCard.jsx';
import { openAgent } from '../DelegatedLine.jsx';
import { ChatModeItems, ChatTextSizeSub } from '../ChatReadingMenu.jsx';
import { ChatDisplayItems } from '../TermControls.jsx';
import { ladderText } from '../LadderBadge.jsx';
import { ProfileMenuItems } from '../permissions/ProfileBits.jsx';
import { badgeVariants } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';

// Which account this session runs on. Reads the session's pinned accountId (or
// the active account of the PROVIDER its engine consumes, if unpinned) so
// switching accounts is VISIBLE per session — otherwise a switch looks like it
// did nothing. A codex session never shows a Claude login here. D11: it lives
// in the header's "…" menu and in the details of the side (one click there opens the accounts page).
export function useSessionAccount(session) {
  const { accounts } = useStore();
  const list = accounts?.accounts || [];
  const provider = providerForEngine(session.engine);
  const pinned = session.claude?.accountId;
  const pinnedAcc = pinned ? list.find((a) => a.id === pinned) : null;
  return (pinnedAcc && providerOf(pinnedAcc) === provider ? pinnedAcc : null) || list.find((a) => a.active && providerOf(a) === provider) || null;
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

// The "…" menu: everything that is not state and not daily. Each item is two
// clicks away (… then the item).
export default function HeaderMenu({ session, mode, meta, onEdit, onArchive, onRestore, onMachine, setAddTabOpen }) {
  const t = useT();
  const isDesktop = useIsDesktop();
  const born = useBornFrom(session);
  const { config } = useStore();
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
        {session.titleSource === 'owner' && (
          <DropdownMenuItem data-header-menu-autoname onSelect={() => api.post(`/sessions/${session.id}/title/auto`).catch((e) => toastError(e))}>
            <Sparkles /> {t('head.autoName')}
          </DropdownMenuItem>
        )}
        {(config?.screen?.view ?? config?.screen?.enabled) && (
          <DropdownMenuItem data-header-menu-machine onSelect={onMachine}>
            <Monitor /> {t('screen.panelTitle')}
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
