// {kind:'agents', ids}: the session started helpers. The chat says it once; following them happens beside it (decision 21).
import { useMemo } from 'react';
import { Bot } from 'lucide-react';
import { useT } from '../../lib/i18n.js';
import { revealCard } from '../../lib/side.js';
import { useStoreValue } from '../../lib/store.js';
import { countText, helpersOf } from '../../lib/subagents.js';
import { defineHostComponent, loose, str, any } from '../../openui/define.js';
import { ReceiptLine } from '../../openui/primitives.jsx';

const NONE = [];

// It opens the card of the overview: beside the chat, or the sheet on a phone.
function AgentsLineView({ props: { event, sessionId } }) {
  const t = useT();
  const session = useStoreValue((s) => s.sessions.find((x) => x.id === sessionId));
  const ids = Array.isArray(event.ids) ? event.ids : NONE;
  const list = useMemo(() => helpersOf(session).filter((x) => ids.includes(x.id)), [session, ids]);
  if (!ids.length) return null;
  const open = () => revealCard(sessionId, 'agents', { sheet: typeof window !== 'undefined' && window.matchMedia ? !window.matchMedia('(min-width: 768px)').matches : false });
  return (
    <ReceiptLine data-agents-line={ids.length}>
      <button type="button" onClick={open} className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring coarse:min-h-11">
        <Bot aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="font-medium">{ids.length === 1 ? t('sub.startedOne') : t('sub.started', { n: ids.length })}</span>
        {list.length > 0 && <span className="min-w-0 truncate">{countText(list)}</span>}
      </button>
    </ReceiptLine>
  );
}
export const AgentsLineDef = defineHostComponent({
  name: 'AgentsLine',
  description: 'Host: one line — the session started sub-agents; it opens their card beside the chat',
  props: loose({ sessionId: str, event: loose({ ids: any, titles: any }) }),
  component: AgentsLineView,
});
