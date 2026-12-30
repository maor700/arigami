// Where am I: project / session. It sits above the tabs, so it is there on every tab.
import { useEffect, useState } from 'react';
import { ChevronDown, Menu } from 'lucide-react';
import { api } from '../../lib/api.js';
import { chatModeOf } from '../../lib/chatMode.js';
import { engineTermName } from '../../lib/engines.js';
import { goToSession, goToTab } from '../../lib/go.js';
import { useT } from '../../lib/i18n.js';
import { revealCard, setSide } from '../../lib/side.js';
import { setChatMode, useStore } from '../../lib/store.js';
import { toastError } from '../../lib/toast.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { BgProcessesPanel, ProcessChip } from '../BgProcesses.jsx';
import LadderBadge from '../LadderBadge.jsx';
import { RestrictedBadge } from '../permissions/ProfileBits.jsx';
import { needsOwner, nowText, ProjectMark, sessionTitle, StateWord } from '../session-state/index.js';
import PhoneSheet from '../side/PhoneSheet.jsx';
import { TriggerTag } from '../ui.jsx';
import ConnState, { isOffline } from '../ConnState.jsx';
import { Button } from '../ui/button.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';
import { Tip } from '../ui/tooltip.jsx';
import HeaderMenu, { BornFromChip } from './HeaderMenu.jsx';
import { ORCH_TAB_ID } from './tabs.js';

/** The folder of a session, who manages it, and the other sessions in it. null for a session that stands alone. */
export function projectOf(session, { folders, sessions }) {
  const folder = folders.find((f) => f.id === session.folderId);
  if (!folder) return null;
  const inside = sessions.filter((s) => s.folderId === folder.id && !s.archived);
  const manager = inside.find((s) => s.id === folder.controllerSessionId) || null;
  const members = inside.filter((s) => s !== manager).sort((a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9));
  return { folder, manager, members };
}

// Per-session, persisted in metadata.chatMode (the host reads it every turn).
// The Simple default for an unset session on a phone-width viewport is what
// the human actually sees — persist it, so the model answers briefly too.
// The effect is here because the header is mounted whenever the session is shown.
function useChatModeDefault(session) {
  const isDesktop = useIsDesktop();
  const stored = session.metadata?.chatMode;
  useEffect(() => {
    if (!isDesktop && stored == null && !session.archived) setChatMode({ id: session.id }, 'simple');
  }, [session.id, isDesktop, stored, session.archived]);
  return chatModeOf(session, isDesktop);
}

const CRUMB = 'min-w-0 cursor-pointer truncate rounded-md px-1.5 py-1 text-sm outline-none hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring';

/** The name, which turns into its own field. A name the owner writes stays until they release it (HeaderMenu). */
function Title({ session }) {
  const t = useT();
  const [draft, setDraft] = useState(null);
  const name = sessionTitle(session);
  const save = () => {
    const title = draft?.trim();
    setDraft(null);
    if (title && title !== session.title) api.patch(`/sessions/${session.id}`, { title }).catch((e) => toastError(e));
  };
  if (draft === null)
    return (
      <Tip label={t('head.rename')}>
        <button type="button" data-session-title="" onClick={() => setDraft(name)} className={`${CRUMB} font-medium text-foreground`}><span dir="auto">{name}</span></button>
      </Tip>
    );
  return (
    <input
      autoFocus
      dir="auto"
      data-session-title-input=""
      value={draft}
      maxLength={200}
      aria-label={t('head.name')}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) save();
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(null); }
      }}
      className="h-8 min-w-24 flex-1 rounded-md border border-input bg-background px-2 text-sm font-medium text-foreground outline-none focus-visible:border-ring"
    />
  );
}

function Project({ session, project: { folder, manager, members } }) {
  const t = useT();
  const here = manager?.id === session.id;
  const label = t(manager ? 'head.projectSessions' : 'head.folderSessions');
  const name = <><ProjectMark controller={manager} /><span dir="auto" className="truncate">{folder.name}</span></>;
  const cls = `${CRUMB} inline-flex items-center gap-1.5 ${here ? 'font-medium text-foreground' : 'text-muted-foreground'}`;
  return (
    <DropdownMenu>
      <span className={`flex min-w-0 items-center ${here ? '' : 'max-w-[16rem] shrink-[4]'}`}>
        {manager ? <button type="button" data-crumb-project="" onClick={() => goToSession(manager.id)} className={cls}>{name}</button> : <span data-crumb-folder="" className={`${cls} cursor-default hover:bg-transparent`}>{name}</span>}
        <DropdownMenuTrigger asChild>
          <button type="button" data-crumb-menu="" aria-label={label} className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"><ChevronDown className="size-3" /></button>
        </DropdownMenuTrigger>
      </span>
      <DropdownMenuContent align="start" className="thin-scroll max-h-[60vh] w-80 overflow-y-auto">
        <DropdownMenuLabel>{label}</DropdownMenuLabel>
        {members.map((s) => (
          <DropdownMenuItem key={s.id} data-crumb-session={s.id} aria-current={s.id === session.id ? 'page' : undefined} onSelect={() => goToSession(s.id)} className={s.id === session.id ? 'bg-muted' : ''}>
            <span dir="auto" className="ui-start min-w-0 flex-1 truncate">{sessionTitle(s)}</span><StateWord session={s} />
          </DropdownMenuItem>
        ))}
        {!members.length && <DropdownMenuItem disabled>{t('head.noSessions')}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export default function SessionHeader({ session, managesProject, onEdit, onArchive, onRestore, setAddTabOpen }) {
  const t = useT();
  const desktop = useIsDesktop();
  const store = useStore();
  const [procPanel, setProcPanel] = useState(false);
  const mode = useChatModeDefault(session);
  const project = projectOf(session, store);
  const meta = [session.metadata?.ticket, session.metadata?.branch].filter(Boolean).join(' · ');
  const showMachine = () => {
    if (managesProject && !desktop) goToTab(session.id, ORCH_TAB_ID);
    revealCard(session.id, 'machine', { sheet: !desktop && !managesProject });
  };
  const menu = <HeaderMenu session={session} mode={mode} meta={meta} onEdit={onEdit} onArchive={onArchive} onRestore={onRestore} onMachine={showMachine} setAddTabOpen={setAddTabOpen} />;

  // One button on a phone: the name and what is going on. It opens the overview. For a project that is the project tab,
  // because the same thing is never in two places.
  if (!desktop) {
    const waiting = managesProject ? store.sessions.filter((s) => s.metadata?.master === session.id && !s.archived && needsOwner(s)).length : 0;
    const now = waiting ? t(waiting === 1 ? 'head.waitingOne' : 'head.waitingMany', { n: waiting }) : nowText(session);
    const open = () => (managesProject ? goToTab(session.id, ORCH_TAB_ID) : setSide({ sheet: true }));
    return (
      <header data-session-header="phone" data-engine={engineTermName(session.engine)} className="flex min-h-14 shrink-0 items-center gap-1 bg-background px-1.5">
        <Button variant="ghost" size="icon" aria-label={t('rail.openSessions')} onClick={() => window.dispatchEvent(new CustomEvent('host:open-rail'))} className="shrink-0 text-muted-foreground"><Menu /></Button>
        <button
          type="button"
          data-open-overview=""
          aria-label={`${sessionTitle(session)}. ${t(managesProject ? 'head.toProject' : 'head.openOverview')}`}
          onClick={open}
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-1.5 text-start outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          {project && <ProjectMark controller={project.manager} />}
          <span className="min-w-0 flex-1">
            <span dir="auto" className="ui-start block text-sm font-medium text-foreground max-sm:line-clamp-2 sm:truncate">{sessionTitle(session)}</span>
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              {isOffline(store) ? <ConnState /> : <>{!waiting && <StateWord session={session} />}<span dir="auto" className="ui-start min-w-0 truncate">{now}</span></>}
            </span>
          </span>
          {!managesProject && <ChevronDown className="size-4 shrink-0 text-muted-foreground" />}
        </button>
        <RestrictedBadge session={session} compact listen />
        {menu}
        {!managesProject && <PhoneSheet session={session} project={project} />}
      </header>
    );
  }

  return (
    <header data-session-header="" data-engine={engineTermName(session.engine)} className="flex h-11 min-w-0 shrink-0 items-center gap-1 bg-background ps-2 pe-2 text-foreground">
      <nav aria-label={t('head.where')} className="flex min-w-0 flex-1 items-center gap-0.5">
        {project && <Project session={session} project={project} />}
        {project && project.manager?.id !== session.id && <span aria-hidden="true" className="text-muted-foreground/60">/</span>}
        {/* a project is called by its name, and its session is renamed from the menu */}
        {project?.manager?.id !== session.id && <Title key={session.id} session={session} />}
      </nav>
      {/* The chips give way (clipped) before the buttons do. */}
      <div className="flex min-w-0 shrink items-center gap-x-2 overflow-hidden">
        <BornFromChip session={session} />
        {/* LADDER1: "running on haiku · fable's quota resets at 18:50" while on a weaker rung */}
        <LadderBadge session={session} />
        <RestrictedBadge session={session} listen />
        {session.metadata?.fromTriggerName && <TriggerTag name={session.metadata.fromTriggerName} className="max-w-[10rem] text-xs text-muted-foreground" />}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <ConnState className="px-1.5" />
        {session.claude?.state === 'restarting' ? (
          <span data-session-status="restarting" className="inline-flex items-center gap-1.5 px-1.5 text-xs text-muted-foreground"><span className="host-spinner size-3" /> {t('rail.statusRestartingDots')}</span>
        ) : <StateWord session={session} className="px-1.5" />}
        <ProcessChip session={session} onClick={() => setProcPanel(true)} />
        {menu}
      </div>
      {procPanel && <BgProcessesPanel session={session} onClose={() => setProcPanel(false)} />}
    </header>
  );
}
