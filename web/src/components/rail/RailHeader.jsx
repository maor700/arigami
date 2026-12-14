import { ChevronDown, FolderKanban, FolderPlus, Layers, Plus, Rows3, X } from 'lucide-react';
import { useShell, openMachines } from '../../lib/shell.js';
import { useT } from '../../lib/i18n.js';
import { Dot } from '../ui.jsx';
import { Logo } from '../Logo.jsx';
import { RailCallButton } from '../VoiceOutButtons.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { SearchField } from './RailSearch.jsx';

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

export default function RailHeader({ selectedId, isDesktop, onClose, onNew, q, setQ, searchRef, mode, setMode, activeCount, openDialog }) {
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
      {/* new session + search */}
      <div className="flex flex-col gap-2 px-3 pt-2 pb-2">
        <Button variant="default" onClick={onNew} data-rail-new className="w-full justify-start gap-2 text-foreground">
          <Plus /> {t('rail.newSession')}
        </Button>
        <SearchField q={q} setQ={setQ} inputRef={searchRef} />
      </div>

      {/* header row + new folder + flat/grouped toggle */}
      <div className="flex items-center gap-1.5 ps-4 pe-3 pt-2 pb-1">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
          {mode === 'grouped' ? t('rail.groupedByStatus') : t('rail.activeCount', { n: activeCount })}
        </span>
        {mode === 'flat' && (
          <Tip label={t('rail.newFolder')}>
            <Button variant="ghost" size="icon-sm" aria-label={t('rail.newFolder')} onClick={() => openDialog({ type: 'new' })} className="text-muted-foreground">
              <FolderPlus />
            </Button>
          </Tip>
        )}
        <Tip label={t('rail.newProject')}>
          <Button variant="ghost" size="icon-sm" aria-label={t('rail.newProject')} data-rail-new-project onClick={() => openDialog({ type: 'new-project' })} className="text-muted-foreground">
            <FolderKanban />
          </Button>
        </Tip>
        <span role="group" aria-label={t('rail.flatList')} className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
          {[
            ['flat', Rows3, t('rail.flatList')],
            ['grouped', Layers, t('rail.groupByStatus')],
          ].map(([key, Glyph, title]) => (
            <Tip key={key} label={title}>
              <button
                type="button"
                aria-label={title}
                aria-pressed={mode === key}
                onClick={() => setMode(key)}
                className={`flex size-6 cursor-pointer items-center justify-center rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-ring coarse:size-10 ${
                  mode === key ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Glyph className="size-3.5" />
              </button>
            </Tip>
          ))}
        </span>
      </div>
    </>
  );
}
