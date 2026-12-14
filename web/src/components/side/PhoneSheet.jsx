import { ChevronRight } from 'lucide-react';
import { useT } from '../../lib/i18n.js';
import { goToSessionTab } from '../../lib/go.js';
import { setSide, useSideState } from '../../lib/side.js';
import { ProjectMark, sessionTitle } from '../session-state/index.js';
import { ORCH_TAB_ID } from '../session/tabs.js';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '../ui/sheet.jsx';
import Overview from './Overview.jsx';

/** A phone has no room beside the chat: the overview comes up from the name of the session. `project`: {folder, manager}, when it belongs to one. */
export default function PhoneSheet({ session, project }) {
  const t = useT();
  const { sheet } = useSideState();
  return (
    <Sheet open={sheet} onOpenChange={(open) => setSide({ sheet: open })}>
      <SheetContent side="bottom" data-side-sheet="" className="flex h-[84dvh] flex-col gap-0 p-0" onOpenAutoFocus={(e) => e.preventDefault()}>
        <SheetTitle className="flex min-h-11 shrink-0 items-center border-b border-border ps-4 pe-12 text-sm"><span dir="auto" className="ui-start truncate">{sessionTitle(session)}</span></SheetTitle>
        <SheetDescription className="sr-only">{t('side.overview')}</SheetDescription>
        {project?.manager && (
          <button
            type="button"
            data-sheet-project=""
            onClick={() => { setSide({ sheet: false }); goToSessionTab(project.manager, ORCH_TAB_ID); }}
            className="flex min-h-11 shrink-0 cursor-pointer items-center gap-2 border-b border-border px-3 text-start text-sm outline-none focus-visible:bg-muted active:bg-muted"
          >
            <ProjectMark controller={project.manager} />
            <span dir="auto" className="ui-start min-w-0 flex-1 truncate">{project.folder.name}</span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
          </button>
        )}
        <Overview session={session} />
      </SheetContent>
    </Sheet>
  );
}
