import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Folder, Plus, Search, X } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useT, dirOf } from '../../lib/i18n.js';
import { setPrefs, usePrefs } from '../../lib/prefs.js';
import { jumpToMessage } from '../../lib/store.js';
import { relTime } from '../../lib/time.js';
import { Truncate } from '../Truncate.jsx';
import { Button } from '../ui/button.jsx';
import { Checkbox } from '../ui/checkbox.jsx';
import { Input } from '../ui/input.jsx';
import { Tip } from '../ui/tooltip.jsx';

const TYPING_MS = 180;
const NO_IDS = new Set();

/**
 * What the host finds for `q`: `ids`, the sessions whose details match (the list itself knows only a part of them), and
 * `chats`, what was said. `busy` is true until the answer is for this very query.
 */
export function useRailSearch(q) {
  const { searchChats } = usePrefs();
  const query = q.trim();
  const key = query && `${searchChats ? 1 : 0}${query}`;
  const [got, setGot] = useState({ key: '' });
  useEffect(() => {
    if (!key) return setGot({ key: '' });
    let current = true;
    const timer = setTimeout(async () => {
      const r = await api.get(`/search?q=${encodeURIComponent(query)}${searchChats ? '&chats=1' : ''}`).catch(() => null);
      if (current) setGot({ key, ids: new Set(r?.sessions || []), chats: searchChats ? r?.chats || { groups: [], failed: true } : null });
    }, TYPING_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const busy = got.key !== key;
  return { ids: busy ? NO_IDS : got.ids || NO_IDS, chats: searchChats ? got.chats || null : null, busy };
}

/** The top row of the list: "New session" with the search folded into an icon beside it, or the search in its place. */
export function SearchRow({ q, setQ, onNew, searchRef }) {
  const t = useT();
  const { searchChats } = usePrefs();
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  const input = useRef(null);
  const icon = useRef(null);
  const closedByKey = useRef(false);
  useImperativeHandle(searchRef, () => ({ focus: () => { setOpen(true); input.current?.focus(); } }), []);
  useEffect(() => {
    if (!open && closedByKey.current) icon.current?.focus();
    closedByKey.current = false;
  }, [open]);
  const close = () => { setQ(''); setOpen(false); };

  if (!open) {
    return (
      <div className="flex items-center gap-2 px-3 pt-2 pb-2">
        <Button variant="default" onClick={onNew} data-rail-new className="min-w-0 flex-1 justify-start gap-2 text-foreground">
          <Plus /> {t('rail.newSession')}
        </Button>
        <Tip label={t('rail.searchSessions')} shortcut="/">
          <Button ref={icon} variant="ghost" size="icon" data-rail-search aria-label={t('rail.searchSessions')} onClick={() => setOpen(true)} className="text-muted-foreground">
            <Search />
          </Button>
        </Tip>
      </div>
    );
  }
  return (
    <div
      ref={box}
      data-rail-search-open
      className="px-3 pt-2 pb-1"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        closedByKey.current = true;
        close();
      }}
      onBlur={(e) => { if (!q && !box.current.contains(e.relatedTarget)) setOpen(false); }}
    >
      <div className="relative">
        <Search aria-hidden="true" className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={input}
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label={t('rail.searchSessions')}
          placeholder={t('rail.searchSessions')}
          className="ps-8 pe-9 text-base sm:text-sm"
        />
        <Button variant="ghost" size="icon-xs" aria-label={t('rail.searchClose')} data-rail-search-close onClick={close} className="absolute end-1.5 top-1/2 -translate-y-1/2 text-muted-foreground">
          <X />
        </Button>
      </div>
      {/* A press here must not blur the empty field: that folds the row before the click lands. */}
      <label onMouseDown={(e) => e.preventDefault()} className="flex min-h-8 w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none coarse:min-h-11">
        <Checkbox data-search-chats checked={searchChats} onCheckedChange={(v) => setPrefs({ searchChats: !!v })} className="after:-inset-1" />
        {t('rail.searchChats')}
      </label>
    </div>
  );
}

// Search flattens the layout: matching folders appear as bare header
// rows, matching sessions carry a folder breadcrumb.
export const matchingFolders = (folders, q) => (folders || []).filter((f) => f.name.toLowerCase().includes(q.trim().toLowerCase()));
export function SearchResults({ q, sessions, folders, folderKids, renderSession }) {
  return (
    <>
      {matchingFolders(folders, q).map((f) => (
        <div key={f.id} className="mb-px flex items-center gap-2 rounded-md px-2.5 py-1.5">
          <Folder className="size-4 text-muted-foreground" aria-hidden="true" />
          <Truncate text={f.name} dir={dirOf(f.name)} className="min-w-0 flex-1 text-sm font-medium leading-tight text-foreground/90" />
          <span className="shrink-0 px-1.5 text-2xs tabular-nums leading-4 text-muted-foreground">{(folderKids.get(f.id) || []).length}</span>
        </div>
      ))}
      {sessions.map(renderSession)}
    </>
  );
}

const Note = ({ children, ...props }) => <div role="status" className="px-2.5 py-2 text-xs text-muted-foreground" {...props}>{children}</div>;

function ChatHit({ sessionId, hit, onSelect }) {
  const t = useT();
  return (
    <button
      type="button"
      data-chat-hit={hit.seq}
      onClick={() => { onSelect(sessionId); jumpToMessage(sessionId, hit.seq); }}
      className="flex w-full cursor-pointer items-baseline gap-2 rounded-md px-2.5 py-1 text-start text-xs leading-relaxed text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring coarse:min-h-11"
    >
      <span dir={dirOf(hit.before + hit.match + hit.after)} className="ui-start line-clamp-2 min-w-0 flex-1 break-words">
        {hit.by === 'owner' && <><bdi className="text-foreground/80">{t('rail.searchYou')}</bdi>{' '}</>}
        {hit.before}
        <mark className="rounded-[3px] bg-foreground/15 text-foreground">{hit.match}</mark>
        {hit.after}
      </span>
      <span className="shrink-0">{relTime(hit.ts)}</span>
    </button>
  );
}

/** Under the matching rows: what was said in the conversations, and what there is to say when nothing matches. */
export function SearchFooter({ search, found, sessions, onSelect }) {
  const t = useT();
  const { searchChats } = usePrefs();
  const { chats, busy } = search;
  const groups = chats?.groups || [];
  const told = chats?.failed ? t('rail.searchFailed') : chats?.short ? t('rail.searchShort') : chats?.building ? t('rail.searchBuilding') : '';
  return (
    <>
      {groups.length > 0 && (
        <section data-chat-hits aria-label={t('rail.searchInChats')}>
          <div className="px-2.5 pt-3 pb-1 text-xs font-medium text-muted-foreground">{t('rail.searchInChats')}</div>
          {groups.map((g) => {
            const title = sessions.find((s) => s.id === g.sessionId)?.title || g.sessionId;
            return (
              <div key={g.sessionId} data-chat-group={g.sessionId} className="mb-1.5">
                <Truncate text={title} dir={dirOf(title)} className="block px-2.5 text-sm font-medium text-foreground" />
                {g.hits.map((h) => <ChatHit key={h.seq} sessionId={g.sessionId} hit={h} onSelect={onSelect} />)}
                {g.count > g.hits.length && <div className="px-2.5 text-2xs text-muted-foreground">{t('rail.searchMore', { n: g.count - g.hits.length })}</div>}
              </div>
            );
          })}
          {chats.more > 0 && <Note>{t('rail.searchMoreChats', { n: chats.more })}</Note>}
        </section>
      )}
      {!found && !groups.length && (
        <div data-search-empty className="px-2 py-4 text-center text-xs text-muted-foreground" role="status">
          {busy ? t('rail.searching') : t('rail.searchNothing')}
          {!busy && !searchChats && (
            <button
              type="button"
              data-search-more
              onClick={() => setPrefs({ searchChats: true })}
              className="mx-auto mt-2 block min-h-6 cursor-pointer rounded-sm text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring coarse:min-h-11"
            >
              {t('rail.searchChats')}
            </button>
          )}
        </div>
      )}
      {!busy && told && <Note data-search-note>{told}</Note>}
    </>
  );
}
