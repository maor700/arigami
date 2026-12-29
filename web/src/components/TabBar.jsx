import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Bot, ChevronDown, FolderTree, MessageSquare, PanelRight, Plus, Diff, X } from 'lucide-react';
import { api } from '../lib/api.js';
import { tabSrc } from '../lib/hostUrl.js';
import { useStore } from '../lib/store.js';
import { extTabItems } from '../lib/ext.js';
import { Truncate } from './Truncate.jsx';
import { useT } from '../lib/i18n.js';
import { Button } from './ui/button.jsx';
import { Input } from './ui/input.jsx';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.jsx';
import { Tip } from './ui/tooltip.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu.jsx';
import { useIsDesktop } from '../lib/useMedia.js';
import { canSitBeside, isExternal, setSide } from '../lib/side.js';
import { tabLabel } from './session/tabs.js';

function Badge({ badge }) {
  if (badge == null || badge === '') return null;
  const obj = typeof badge === 'object' ? badge : null;
  const kind =
    obj?.type ||
    (typeof badge === 'number'
      ? 'count'
      : badge === 'dot'
        ? 'dot'
        : badge === 'external' || badge === '↗'
          ? 'external'
          : 'text');
  // A tab's dot badge keeps the colour the agent gave it (default: the "ok" green).
  if (kind === 'dot') {
    return <span className="size-1.5 shrink-0 rounded-full" style={{ background: obj?.color || 'var(--hb-ok)' }} />;
  }
  if (kind === 'external') return <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" aria-label="external" />;
  const text = obj ? (obj.text ?? obj.count ?? obj.value ?? '') : badge;
  return <span className="shrink-0 rounded-sm bg-muted px-1 text-2xs tabular-nums text-muted-foreground">{String(text)}</span>;
}

// The "+" popover: a URL tab (the bar's own address field) or any tab an active
// extension declares. Controlled by the parent so ⌘T can toggle it.
function AddTabForm({ sessionId, onClose }) {
  const t = useT();
  const urlRef = useRef(null);
  const [title, setTitle] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // EXT: every tab an active extension declares is openable from here, exactly
  // like `open_tab({type:'ext'})` — the human is not worse off than the agent.
  const { extensions } = useStore();
  const extTabs = useMemo(() => extTabItems(extensions), [extensions]);

  useEffect(() => {
    urlRef.current?.focus();
  }, []);

  const openExt = async (row) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const tab = await api.post(`/sessions/${sessionId}/tabs`, { type: 'ext', ext: row.ext, tab: row.tab });
      if (tab?.id) await api.post(`/sessions/${sessionId}/activate-tab`, { tabId: tab.id });
      onClose();
    } catch (e) {
      setError(String(e.message || e));
      setBusy(false);
    }
  };

  const submit = async () => {
    if (busy) return; // guard: Enter can fire while the POST is already in flight
    let target = url.trim();
    if (!target) return;
    if (!/^https?:\/\//i.test(target)) target = `http://${target}`;
    let host;
    try {
      host = new URL(target).host;
      if (host.includes('%')) throw new Error('Chrome escapes a space in the host name instead of refusing it');
    } catch {
      setError(t('rail.badUrl'));
      return;
    }
    const name = title.trim() || host;
    setBusy(true);
    setError(null);
    try {
      const tab = await api.post(`/sessions/${sessionId}/tabs`, {
        type: 'url',
        title: name,
        url: target,
      });
      if (tab?.id) await api.post(`/sessions/${sessionId}/activate-tab`, { tabId: tab.id });
      onClose();
    } catch (e) {
      setError(String(e.message || e));
      setBusy(false);
    }
  };

  return (
    <>
      {extTabs.length > 0 && (
        <div className="mb-3 border-b border-border pb-3">
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">
            {t('ext.tabs.heading')}
          </div>
          <div className="flex flex-col gap-0.5">
            {extTabs.map((row) => (
              <button
                key={`${row.ext}/${row.tab}`}
                type="button"
                disabled={busy}
                onClick={() => openExt(row)}
                className="flex min-h-8 cursor-pointer items-baseline gap-1.5 rounded-md px-2 py-1 text-start text-sm text-foreground outline-none hover:bg-muted focus-visible:bg-muted disabled:opacity-50 coarse:min-h-11 coarse:items-center"
              >
                <Truncate text={row.title} className="min-w-0" />
                <span className="shrink-0 text-2xs text-muted-foreground">{row.extTitle}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="mb-2 text-xs font-medium text-muted-foreground">
        {t('rail.openUrlAsTab')}
      </div>
      <Input
        ref={urlRef}
        value={url}
        dir="ltr"
        onChange={(e) => setUrl(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && submit()}
        placeholder="http://localhost:3021/…"
        className="mb-2 font-mono text-xs"
      />
      <Input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && submit()}
        placeholder={t('rail.titleOptional')}
        className="mb-3"
      />
      {error && <div className="mb-2 text-xs text-destructive">{error}</div>}
      <Button variant="default" onClick={submit} disabled={busy || !url.trim()} className="w-full">
        {busy ? t('rail.opening') : t('rail.openTab')}
      </Button>
    </>
  );
}

/** The icon on a tab that shows it beside the chat. With a keyboard, the "+" of the side offers the same tabs. */
function PinTab({ tab, side }) {
  const t = useT();
  return (
    <Tip label={t('side.showHere')}>
      <span
        role="button"
        tabIndex={-1}
        data-tab-pin={tab.id}
        aria-label={t('side.showHere')}
        onClick={(e) => { e.stopPropagation(); side.pin(tab.id); }}
        className="-me-1 ms-0.5 hidden size-5 items-center justify-center rounded-sm text-muted-foreground group-hover:inline-flex hover:bg-muted hover:text-foreground"
      >
        <PanelRight className="size-3.5 rtl:-scale-x-100" />
      </span>
    </Tip>
  );
}

// `side`: what sits beside the chat (side/useSide.js), or null where there is no room for it.
export default function TabBar({ session, tabs: tabsProp, activeTabId, onActivate, addOpen, setAddOpen, side = null }) {
  const t = useT();
  const isDesktop = useIsDesktop();
  const tabs = tabsProp?.length
    ? tabsProp
    : session.tabs?.length
      ? session.tabs
      : [{ id: '__session', type: 'session' }];

  const activate = (tab) => {
    if (isExternal(tab) && tab.url) {
      // proxied → reachable from any device (the raw url may be host-localhost)
      window.open(tabSrc(tab.url), '_blank', 'noopener');
      return;
    }
    if (onActivate) {
      onActivate(tab);
      return;
    }
    if (tab.id !== activeTabId) {
      api.post(`/sessions/${session.id}/activate-tab`, { tabId: tab.id }).catch(() => {});
    }
  };

  const closeTab = (e, tab) => {
    e.stopPropagation();
    api.del(`/sessions/${session.id}/tabs/${tab.id}`).catch(() => {});
  };

  // On a phone the strip is far narrower than its tabs, so it scrolls. Without
  // this, opening a session whose active tab is the 6th one showed tabs 1–3 and
  // no hint that the tab you are looking at is off to the side.
  const stripRef = useRef(null);
  useEffect(() => {
    const el = stripRef.current?.querySelector('[data-tab-active="1"]');
    if (!el || !stripRef.current) return;
    if (stripRef.current.scrollWidth <= stripRef.current.clientWidth + 4) return;
    el.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [activeTabId, tabs.length]);

  // Phones: when the strip scrolls, a ⌄ menu lists every tab (and the "+"),
  // so a tab — or the way back to the chat — is never only reachable by
  // guessing that the strip scrolls sideways.
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const el = stripRef.current;
    if (!el || isDesktop || typeof ResizeObserver === 'undefined') {
      setOverflowing(false);
      return;
    }
    const check = () => setOverflowing(el.scrollWidth > el.clientWidth + 4);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isDesktop, tabs.length]);
  const openAddTab = () => {
    stripRef.current?.querySelector('[data-add-tab]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    setAddOpen?.(true);
  };
  // The tab itself: hairline row, the active one carries a 2px neutral
  // underline (tabs are navigation, not the primary action).
  const tabCls = (active) =>
    `group relative flex h-full shrink-0 cursor-pointer items-center gap-1.5 px-2.5 text-sm outline-none after:absolute after:inset-x-1.5 after:-bottom-px after:h-0.5 after:rounded-full focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${
      active ? 'font-medium text-foreground after:bg-foreground' : 'text-muted-foreground after:bg-transparent hover:text-foreground'
    }`;

  return (
    <div className="relative z-10 flex h-11 coarse:h-[calc(2.75rem+1px)] shrink-0 items-stretch border-b border-border bg-background ps-1 pe-2 md:ps-3 short:hidden">
      <div
        ref={stripRef}
        role="tablist"
        className="flex min-w-0 flex-1 items-stretch gap-px overflow-x-auto [scrollbar-width:none]"
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          const isSession = tab.type === 'session';
          const pinnable = side && canSitBeside(tab);
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={0}
              aria-selected={active}
              data-tab-active={active ? '1' : '0'}
              draggable={pinnable || undefined}
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = 'copy';
                e.dataTransfer.setData('text/plain', tabLabel(tab));
                setTimeout(() => setSide({ drag: tab.id })); // a drop zone that appears during dragstart ends the drag in Chrome
              }}
              onDragEnd={() => setSide({ drag: null })}
              onClick={() => activate(tab)}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  activate(tab);
                }
              }}
              // phones: the Session tab stays pinned while the other tabs scroll under it
              className={`${tabCls(active)} ${isSession ? 'sticky start-0 z-[1] bg-background md:relative md:z-auto md:bg-transparent md:min-w-0 md:flex-[0_1_auto]' : ''}`}
            >
              {tab.type === 'changes' && <Diff className="size-3.5 shrink-0 text-muted-foreground" />}
              {tab.type === 'subagent' && <Bot className="size-3.5 shrink-0 text-muted-foreground" />}
              {tab.color && <span className="size-3 shrink-0 rounded-[3px]" style={{ background: tab.color }} />}
              <Truncate text={tabLabel(tab)} className={isSession ? 'min-w-0' : 'max-w-[8.75rem]'} />
              <Badge badge={tab.badge} />
              {pinnable && <PinTab tab={tab} side={side} />}
              {!isSession && !tab.builtIn && tab.type !== 'changes' && (
                <Tip label={t('rail.closeTab')}>
                  <span
                    role="button"
                    tabIndex={-1}
                    aria-label={t('rail.closeTab')}
                    onClick={(e) => closeTab(e, tab)}
                    className="-me-1 ms-0.5 hidden size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground group-hover:inline-flex coarse:inline-flex coarse:size-10"
                  >
                    <X className="size-3.5" />
                  </span>
                </Tip>
              )}
            </div>
          );
        })}
        <Popover open={!!addOpen} onOpenChange={setAddOpen}>
          <Tip label={t('rail.openUrlAsTabCmd')}>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('rail.openUrlAsTabCmd')}
                data-add-tab
                className="shrink-0 self-center text-muted-foreground"
              >
                <Plus />
              </Button>
            </PopoverTrigger>
          </Tip>
          <PopoverContent align="start" className="w-[17.5rem]" onOpenAutoFocus={(e) => e.preventDefault()}>
            <AddTabForm sessionId={session.id} onClose={() => setAddOpen(false)} />
          </PopoverContent>
        </Popover>
      </div>
      {overflowing && (
        <DropdownMenu>
          <Tip label={t('rail.allTabs')}>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label={t('rail.allTabs')} data-tabs-menu className="shrink-0 self-center text-muted-foreground aria-expanded:text-foreground">
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end" className="w-64">
            {tabs.map((tab) => (
              <DropdownMenuItem
                key={tab.id}
                data-tabs-menu-item={tab.id}
                aria-current={tab.id === activeTabId ? 'page' : undefined}
                className={tab.id === activeTabId ? 'bg-muted font-medium' : undefined}
                onSelect={() => activate(tab)}
              >
                {tab.type === 'session' ? (
                  <MessageSquare />
                ) : tab.type === 'changes' ? (
                  <Diff />
                ) : tab.type === 'orchestration' ? (
                  <FolderTree />
                ) : tab.type === 'subagent' ? (
                  <Bot />
                ) : (
                  <span className="size-3 shrink-0 rounded-[3px]" style={{ background: tab.color || 'var(--hb-faint)' }} />
                )}
                <span dir="auto" className="min-w-0 truncate">{tabLabel(tab)}</span>
                {isExternal(tab) && <ArrowUpRight className="ms-auto size-3" />}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem data-tabs-menu-add onSelect={openAddTab}>
              <Plus /> {t('rail.openUrlAsTab')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
