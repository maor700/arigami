import { useEffect, useRef } from 'react';
import { ChevronRight } from 'lucide-react';
import { setSide, useSideState } from '../../lib/side.js';

/** One card of the side. Whether it is folded is remembered by its id, for every session. `children` mounts only while it is open. */
export default function SideCard({ id, title, extra, closed = false, children }) {
  const { cards, reveal } = useSideState();
  const open = cards[id] ?? !closed;
  const ref = useRef(null);
  useEffect(() => {
    if (reveal !== id) return;
    setSide((s) => ({ reveal: null, cards: { ...s.cards, [id]: true } }));
    ref.current?.scrollIntoView({ block: 'nearest' });
  }, [reveal, id]);
  return (
    <section ref={ref} data-side-card={id} className="border-b border-border px-1.5 py-1.5 last:border-b-0">
      <div className="flex min-h-7 items-center gap-1 pe-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setSide((s) => ({ cards: { ...s.cards, [id]: !open } }))}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring coarse:min-h-11"
        >
          <ChevronRight className={`size-3.5 shrink-0 transition-transform ${open ? 'rotate-90' : 'rtl:rotate-180'}`} />
          <span dir="auto" className="truncate">{title}</span>
        </button>
        {open && extra}
      </div>
      {open && <div className="px-2 pt-0.5 pb-2">{children}</div>}
    </section>
  );
}
