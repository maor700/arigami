// A session's helpers (server/lib/subagents.ts). They are not sessions: they never join the list or a project, and what
// they need or find comes back through the session that started them. Three places show them: one card of the overview,
// one line in the chat, and one helper's conversation, beside the chat or as a tab.
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Square } from 'lucide-react';
import { api } from '../../lib/api.js';
import { engineLabel } from '../../lib/engines.js';
import { useT } from '../../lib/i18n.js';
import { loadChat, onWireEvent, useStoreValue } from '../../lib/store.js';
import { countText, helperOf, helpersOf, openHelper } from '../../lib/subagents.js';
import { toastError } from '../../lib/toast.js';
import Md from '../Md.jsx';
import { COLORS, EngineLogo, StateGlyph } from '../session-state/index.js';
import ChatTab from '../session/ChatTab.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';

const ICON = { approve: 'approve', work: 'work', fail: 'fail', done: 'done', stopped: 'pause' };

export function SubState({ sub }) {
  const t = useT();
  const word = sub.state === 'stopped' ? t('sub.stopped') : t(`state.${sub.state}`);
  return (
    <span data-sub-state={sub.state} className={`inline-flex shrink-0 items-center gap-1 text-xs font-medium ${COLORS[sub.state] || 'text-muted-foreground'}`}>
      <StateGlyph icon={ICON[sub.state] || 'pause'} spin={sub.state === 'work'} className="size-3.5" />
      {word}
    </span>
  );
}

const stop = (session, sub) => api.post(`/sessions/${session.id}/subagents/${encodeURIComponent(sub.id)}/stop`).catch((e) => toastError(e));

const FIRST = 5;
/** The card of the overview: the count by state, then each helper, what needs the owner first. */
export function SubAgentsCard({ session }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const list = helpersOf(session);
  const shown = all ? list : list.slice(0, FIRST);
  return (
    <div data-subagents={session.id}>
      <p className="mb-1 text-xs text-muted-foreground">{countText(list)}</p>
      <div className="-mx-1.5">
        {shown.map((x) => (
          <div key={x.id} data-sub={x.id} className="group/sub relative">
            <button type="button" aria-label={t('sub.open', { title: x.title })} onClick={() => openHelper(session, x.id)} className="flex w-full cursor-pointer items-start gap-2 rounded-md px-1.5 py-1.5 text-start outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring coarse:min-h-11">
              <span className="mt-0.5"><EngineLogo engine={x.engine} /></span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2"><span dir="auto" className="ui-start min-w-0 flex-1 truncate text-sm text-foreground">{x.title}</span><SubState sub={x} /></span>
                <span className="flex gap-1 text-xs text-muted-foreground">
                  {x.model && <><bdi dir="ltr" className="shrink-0">{x.model}</bdi>{x.now && <span aria-hidden="true">·</span>}</>}
                  {x.now && <span dir="auto" className="ui-start min-w-0 truncate">{x.now}</span>}
                </span>
              </span>
            </button>
            {!x.native && x.state === 'work' && (
              <Tip label={t('sub.stopNamed', { title: x.title })}>
                <Button variant="outline" size="icon-xs" data-sub-stop={x.id} aria-label={t('sub.stopNamed', { title: x.title })} onClick={() => stop(session, x)} className="absolute end-1.5 bottom-1 bg-background opacity-0 group-hover/sub:opacity-100 focus-visible:opacity-100 coarse:hidden"><Square className="size-3 fill-current" /></Button>
              </Tip>
            )}
          </div>
        ))}
      </div>
      {list.length > FIRST && (
        <Button variant="ghost" size="xs" data-sub-more="" aria-expanded={all} onClick={() => setAll((v) => !v)} className="mt-1 text-muted-foreground">
          <ChevronDown className={all ? 'rotate-180' : ''} />{all ? t('sub.less') : t('sub.more', { n: list.length - FIRST })}
        </Button>
      )}
    </div>
  );
}

function Head({ session, sub }) {
  const t = useT();
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
      <EngineLogo engine={sub.engine} />
      <bdi className="min-w-0 flex-1 truncate">{[engineLabel(sub.engine), sub.model].filter(Boolean).join(' · ')}</bdi>
      <SubState sub={sub} />
      {!sub.native && sub.state === 'work' && <Button variant="outline" size="xs" data-sub-stop={sub.id} onClick={() => stop(session, sub)}><Square className="size-3 fill-current" /> {t('sub.stop')}</Button>}
    </div>
  );
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : JSON.stringify(c ?? ''));
const inputLine = (input) => (input && typeof input === 'object' ? String(input.command || input.description || input.file_path || input.pattern || input.query || JSON.stringify(input)) : String(input ?? ''));

/** What a helper the engine runs said and did. Read only: it answers to its session, not to the owner. */
function NativeConversation({ session, sub }) {
  const t = useT();
  const [events, setEvents] = useState(null);
  const end = useRef(null);
  useEffect(() => {
    let gone = false;
    const seen = new Set();
    const add = (list) => setEvents((cur) => {
      const next = [...(cur || [])];
      for (const e of list) if (!seen.has(e.seq)) { seen.add(e.seq); next.push(e); }
      return next.sort((a, b) => a.seq - b.seq);
    });
    const off = onWireEvent((msg) => { if (msg?.type === `subagent:${session.id}` && msg.sub === sub.id && msg.event) add([msg.event]); });
    api.get(`/sessions/${session.id}/subagents/${encodeURIComponent(sub.id)}`).then((r) => { if (!gone) add(r.events || []); }).catch((e) => { if (!gone) { setEvents((c) => c || []); toastError(e); } });
    return () => { gone = true; off(); };
  }, [session.id, sub.id]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [events?.length]);
  return (
    <>
      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <div className="mx-auto flex max-w-3xl flex-col gap-3 text-sm leading-relaxed">
          {events === null && <div className="h-6 animate-pulse rounded-md bg-muted" />}
          {events?.length === 0 && <p className="text-muted-foreground">{t('sub.empty')}</p>}
          {(events || []).map((e) =>
            e.kind === 'task' ? (
              <div key={e.seq} data-sub-task="" className="rounded-lg border border-border bg-muted/50 px-3 py-2"><div className="mb-0.5 text-2xs text-muted-foreground">{t('sub.task')}</div><div dir="auto" className="whitespace-pre-wrap">{e.text}</div></div>
            ) : e.kind === 'tool-use' ? (
              <div key={e.seq} data-sub-tool={e.name} className="flex items-center gap-1.5 text-xs text-muted-foreground"><span className="shrink-0">{e.name}</span><bdi dir="ltr" className="min-w-0 truncate font-mono">{inputLine(e.input)}</bdi></div>
            ) : e.kind === 'tool-result' ? (
              <pre key={e.seq} dir="ltr" className={`max-h-32 overflow-hidden rounded-md bg-muted/40 px-2 py-1 font-mono text-2xs whitespace-pre-wrap ${e.isError ? 'text-err' : 'text-muted-foreground'}`}>{textOf(e.content).slice(0, 1200)}</pre>
            ) : e.kind === 'thinking' ? null : (
              <div key={e.seq} data-sub-said={e.kind} dir="auto" className={e.kind === 'report' ? 'rounded-lg border border-border px-3 py-2' : ''}>
                {e.kind === 'report' && <div className="mb-0.5 text-2xs text-muted-foreground">{t('sub.report')}</div>}
                <Md>{String(e.text || '')}</Md>
              </div>
            ),
          )}
          <span ref={end} />
        </div>
      </div>
      <p data-sub-readonly="" className="shrink-0 border-t border-border px-3 py-2 text-xs text-muted-foreground">{t('sub.native', { engine: engineLabel(sub.engine) })}</p>
    </>
  );
}

/** A helper the host runs is a session record of its own: its chat, its approvals and its composer are the session's. */
function HostRunConversation({ id }) {
  const child = useStoreValue((s) => s.sessions.find((x) => x.id === id));
  const events = useStoreValue((s) => s.chats[id]);
  const loaded = useStoreValue((s) => !!s.chatLoaded[id]);
  useEffect(() => { loadChat(id); }, [id]);
  return child ? <ChatTab session={child} events={events || []} loading={!loaded} /> : null;
}

/** One helper's conversation: the body of a `subagent` tab, beside the chat or in the tab bar's place. */
export function SubagentView({ session, tab }) {
  const t = useT();
  const sub = helperOf(session, tab.sub);
  if (!sub) return <p data-sub-gone="" className="p-4 text-sm text-muted-foreground">{t('sub.gone')}</p>;
  return (
    <div data-sub-view={sub.id} className="flex min-h-0 flex-1 flex-col">
      <Head session={session} sub={sub} />
      {sub.native ? <NativeConversation session={session} sub={sub} /> : <HostRunConversation id={sub.id} />}
    </div>
  );
}
