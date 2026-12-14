import { ChevronRight } from 'lucide-react';
import { Tip } from '../ui/tooltip.jsx';

// A collapsible section header (Team, Archived, Pending tasks): chevron + label
// + count, quiet, sentence case — the rail's own sections are not shouty.
export function SectionToggle({ label, count, open, onToggle, title, className = '', children, ...props }) {
  return (
    <div className={`flex w-full items-center gap-1 pe-1 ${className}`}>
      <Tip label={title}>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring coarse:min-h-11"
          {...props}
        >
          <ChevronRight className={`size-3.5 shrink-0 transition-transform ${open ? 'rotate-90' : 'rtl:rotate-180'}`} />
          <span className="min-w-0 truncate">{label}</span>
          <span className="tabular-nums text-muted-foreground">{count}</span>
        </button>
      </Tip>
      {children}
    </div>
  );
}

export function GroupHeader({ label, count }) {
  return (
    <div className="flex items-center gap-1.5 px-2.5 pt-3 pb-1 text-xs font-medium text-muted-foreground">
      <span className="min-w-0 truncate">{label}</span>
      <span className="tabular-nums text-muted-foreground">{count}</span>
    </div>
  );
}
