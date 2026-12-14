import { Folder, Search } from 'lucide-react';
import { useT, dirOf } from '../../lib/i18n.js';
import { Truncate } from '../Truncate.jsx';
import { Input } from '../ui/input.jsx';
import { Kbd } from '../ui/kbd.jsx';

export function SearchField({ q, setQ, inputRef }) {
  const t = useT();
  return (
    <div className="relative">
      <Search aria-hidden="true" className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={inputRef}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setQ('');
            e.currentTarget.blur();
          }
        }}
        aria-label={t('rail.searchSessions')}
        placeholder={t('rail.searchSessions')}
        className="ps-8 pe-8 text-base sm:text-sm"
      />
      <Kbd className="pointer-events-none absolute end-2 top-1/2 -translate-y-1/2 coarse:hidden">/</Kbd>
    </div>
  );
}

// Search flattens the layout: matching folders appear as bare header
// rows, matching sessions carry a folder breadcrumb.
export function SearchResults({ q, sessions, folders, folderKids, renderSession }) {
  return (
    <>
      {(folders || [])
        .filter((f) => f.name.toLowerCase().includes(q.toLowerCase()))
        .map((f) => (
          <div
            key={f.id}
            className="mb-px flex items-center gap-2 rounded-md px-2.5 py-1.5"
          >
            <Folder className="size-4 text-muted-foreground" aria-hidden="true" />
            <Truncate
              text={f.name}
              dir={dirOf(f.name)}
              className="min-w-0 flex-1 text-sm font-medium leading-tight text-foreground/90"
            />
            <span className="shrink-0 px-1.5 text-2xs tabular-nums leading-4 text-muted-foreground">
              {(folderKids.get(f.id) || []).length}
            </span>
          </div>
        ))}
      {sessions.map(renderSession)}
    </>
  );
}
