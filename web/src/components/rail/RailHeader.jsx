import { Bot, ChevronDown, FolderKanban, FolderPlus, Rows3, SlidersHorizontal, SquarePlus, X, Zap } from 'lucide-react';
import { useShell, openMachines } from '../../lib/shell.js';
import { useT } from '../../lib/i18n.js';
import { Dot } from '../ui.jsx';
import { Logo } from '../Logo.jsx';
import { RailCallButton } from '../VoiceOutButtons.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { Kbd } from '../ui/kbd.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';
import { openRowLook } from '../../lib/rowLook.js';
import { waitingText } from './parts.jsx';
import { SearchRow } from './RailSearch.jsx';

// The desktop shell's machine switcher. Hidden in a browser (no
// window.__arigami) and hidden while "this computer" is the only machine —
// there is nothing to switch to, and a control that never does anything is
// worse than no control. The way to get a second machine is Settings › Host ›
// Machines, which opens the same window this chip does.
//
// Deliberately quiet: a dot in the machine's colour and the name in the dim
// foreground, not a filled pill. The 3px strip the shell paints across the top
// of the window is the loud signal; this is the label for it.
function MachineChip() {
  const t = useT();
  const shell = useShell();
  const machines = shell?.machines || [];
  if (!shell || machines.length < 2) return null;
  const cur = machines.find((m) => m.id === shell.current) || machines[0];
  return (
    <Tip label={t('rail.machines.switch')}>
      <Button
        variant="ghost"
        size="xs"
        onClick={openMachines}
        aria-label={t('rail.machines.switch')}
        className="ms-auto max-w-[8rem] min-w-0 text-muted-foreground"
      >
        <Dot color={shell.color || '#9CA3AF'} size={6} />
        <span className="truncate">{cur?.name || ''}</span>
        <ChevronDown aria-hidden="true" />
      </Button>
    </Tip>
  );
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');

/** How many sessions wait for the owner, and the way to the next one. Nothing when none does. */
export function NextWaiting({ count, onNext }) {
  const t = useT();
  if (!count) return null;
  return (
    <button type="button" data-rail-next onClick={onNext} className="mx-1.5 mb-0.5 flex min-h-8 shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 text-start text-sm outline-none hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring coarse:min-h-11">
      <span className="min-w-0 flex-1 truncate font-medium text-[var(--hb-warn)]">{waitingText(count, t)}</span>
      <span className="text-xs text-muted-foreground">{t('rail.next')}</span>
      <Kbd className="coarse:hidden">{isMac ? '⌘J' : 'Ctrl+J'}</Kbd>
    </button>
  );
}

export default function RailHeader({ selectedId, isDesktop, onClose, onNew, onNewAgent, onOpenTriggers, q, setQ, searchRef, grouped, activeCount, openDialog }) {
  const t = useT();
  return (
    <>
      {/* brand row: the origami mark + wordmark and — desktop shell only, and
          only once a second machine exists — the machine switcher, end-justified
          against the wordmark; the phone drawer's close button sits at the end. */}
      <div className="flex items-center gap-2 px-3 pt-3 pb-1">
        <Logo size="1.25rem" />
        <span className="text-sm font-semibold tracking-tight text-foreground">Arigami</span>
        <MachineChip />
        {/* stage 1d: the global voice call (only with a realtime provider) */}
        <span className="ms-auto flex items-center"><RailCallButton contextSessionId={selectedId} /></span>
        {!isDesktop && (
          <Button variant="ghost" size="icon" onClick={onClose} aria-label={t('rail.closeSessions')} className="text-muted-foreground">
            <X />
          </Button>
        )}
      </div>
      <SearchRow q={q} setQ={setQ} onNew={onNew} searchRef={searchRef} />

      <div className="flex items-center gap-0.5 ps-4 pe-3 pt-1 pb-1">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
          {grouped ? t('rail.groupedByStatus') : t('rail.activeCount', { n: activeCount })}
        </span>
        <DropdownMenu>
          <Tip label={t('rail.add')}>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" data-rail-add aria-label={t('rail.add')} className="text-muted-foreground"><SquarePlus /></Button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end">
            <DropdownMenuItem data-rail-new-folder onSelect={() => openDialog({ type: 'new' })}><FolderPlus /> {t('rail.newFolder')}</DropdownMenuItem>
            <DropdownMenuItem data-rail-new-project onSelect={() => openDialog({ type: 'new-project' })}><FolderKanban /> {t('rail.newProject')}</DropdownMenuItem>
            <DropdownMenuItem data-rail-new-section onSelect={() => openDialog({ type: 'new-section' })}><Rows3 /> {t('rail.newSection')}</DropdownMenuItem>
            {/* Their sections are hidden while they are empty, so this is the way to the first one. */}
            <DropdownMenuSeparator />
            <DropdownMenuItem data-rail-new-agent onSelect={onNewAgent}><Bot /> {t('rail.teamNewAgent').replace(/^\+\s*/, '')}</DropdownMenuItem>
            <DropdownMenuItem data-rail-open-triggers onSelect={onOpenTriggers}><Zap /> {t('rail.queueAndTriggers')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Tip label={t('row.look')}>
          <Button variant="ghost" size="icon-sm" data-rail-look aria-label={t('row.look')} onClick={openRowLook} className="text-muted-foreground"><SlidersHorizontal /></Button>
        </Tip>
      </div>
    </>
  );
}
