import { useEffect, useRef, useState } from 'react';
import { Eye, TriangleAlert, X } from 'lucide-react';
import { faStop } from '@fortawesome/free-solid-svg-icons';
import { api } from '../../lib/api.js';
import { useStore, listenersForSession } from '../../lib/store.js';
import { Icon } from '../../lib/icons.js';
import { useT } from '../../lib/i18n.js';
import { badgeVariants } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.jsx';
import { Tip } from '../ui/tooltip.jsx';

// Mobile stand-in for the full listeners row: one "👀 N" chip in the terminal
// header that opens the same ListenersPanel. The chips row itself is desktop-only.
export function ListenersChipCompact({ session }) {
  const t = useT();
  const store = useStore();
  const listeners = listenersForSession(store, session.id);
  const [open, setOpen] = useState(false);
  if (!listeners.length) return null;
  const errored = listeners.some((l) => l.status === 'errored');
  return (
    <>
      <Tip label={listeners.length > 1 ? t('rail.listenersWatching', { n: listeners.length }) : t('rail.listenerWatching', { n: listeners.length })}>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setOpen(true)}
          aria-label={listeners.length > 1 ? t('rail.listenersWatching', { n: listeners.length }) : t('rail.listenerWatching', { n: listeners.length })}
          className={`shrink-0 gap-1 px-1.5 sm:hidden ${errored ? 'text-destructive' : 'text-muted-foreground'}`}
        >
          {errored ? <TriangleAlert /> : <Eye />}
          <span className="text-xs tabular-nums">{listeners.length}</span>
        </Button>
      </Tip>
      {open && <ListenersPanel session={session} onClose={() => setOpen(false)} />}
    </>
  );
}

const fmtAgo = (ts) => {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
};
const fmtIn = (ts) => {
  if (!ts) return '—';
  const s = Math.round((ts - Date.now()) / 1000);
  return s <= 0 ? 'due now' : s < 60 ? `in ${s}s` : `in ${Math.floor(s / 60)}m`;
};
const fmtClock = (ts) =>
  new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const LOG_COLOR = { fire: '#7ee787', warn: '#e3b341', error: '#ff7b72', info: '#9aa0a6' };

// WAFILT1: a WhatsApp listener's contact filter, as the host stored it —
// [{raw, jids, name}]. A legacy single `contact`/`from` string is shown as a
// one-element list, mirroring the host's read-side normalisation.
export function listenerContacts(l) {
  const p = l?.params || {};
  if (Array.isArray(p.contacts) && p.contacts.length) {
    return p.contacts.map((c) => (typeof c === 'string' ? { raw: c, jids: [c], name: null } : c)).filter((c) => c && c.raw);
  }
  const legacy = p.contact ?? p.from;
  return typeof legacy === 'string' && legacy.trim() ? [{ raw: legacy.trim(), jids: [legacy.trim()], name: null }] : [];
}

export function ListenerChips({ session }) {
  const t = useT();
  const store = useStore();
  const listeners = listenersForSession(store, session.id);
  const [openId, setOpenId] = useState(null);
  if (!listeners.length) return null;
  const cancel = async (lid, e) => {
    e?.stopPropagation();
    try {
      await api.del(`/sessions/${session.id}/listeners/${lid}`);
    } catch {
      /* chip clears via WS echo on success */
    }
  };
  return (
    // Desktop-only: on phones this whole row folds into the header's 👀 chip.
    <div className="hidden shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-background px-4 py-1.5 sm:flex">
      <span className="text-xs text-muted-foreground">{t('rail.watching')}</span>
      {listeners.map((l) => {
        const errored = l.status === 'errored';
        const contacts = listenerContacts(l);
        return (
          <Tip
            key={l.id}
            label={contacts.length ? `${t('rail.contacts')} ${contacts.map((c) => `${c.name || c.raw} (${(c.jids || []).join(', ')})`).join('; ')}` : t('rail.openListenerDetails')}
          >
            <span aria-label={contacts.length ? `${t('rail.contacts')} ${contacts.map((c) => `${c.name || c.raw} (${(c.jids || []).join(', ')})`).join('; ')}` : undefined} className={`${badgeVariants({ variant: 'outline' })} h-6 gap-1.5 ps-2 pe-1 ${errored ? 'text-destructive' : 'text-foreground'}`}>
              <button type="button" onClick={() => setOpenId(l.id)} className="inline-flex cursor-pointer items-center gap-1.5 outline-none focus-visible:outline-2 focus-visible:outline-ring">
                {errored ? <TriangleAlert /> : <Eye />}
                <span className="font-medium">{l.label}</span>
                {l.firedCount > 0 && !errored && <span className="text-muted-foreground">{t('rail.firedCount', { n: l.firedCount })}</span>}
              </button>
              <Tip label={t('rail.cancelListener')}>
                <button
                  type="button"
                  onClick={(e) => cancel(l.id, e)}
                  aria-label={t('rail.cancelListener')}
                  className="flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-destructive"
                >
                  <X className="size-3" />
                </button>
              </Tip>
            </span>
          </Tip>
        );
      })}
      {openId && (
        <ListenersPanel session={session} initialId={openId} onClose={() => setOpenId(null)} />
      )}
    </div>
  );
}

function ListenersPanel({ session, initialId, onClose }) {
  const t = useT();
  const store = useStore();
  const list = (store.listeners || []).filter((l) => l.sessionId === session.id);
  const [selId, setSelId] = useState(initialId || list[0]?.id || null);
  const sel = list.find((l) => l.id === selId) || list[0] || null;
  const [detail, setDetail] = useState(null); // {..listener, log}
  const logRef = useRef(null);

  // Poll the selected listener's full detail + activity log.
  useEffect(() => {
    if (!sel) return;
    let stop = false;
    setDetail(null);
    const tick = async () => {
      try {
        const d = await api.get(`/sessions/${session.id}/listeners/${sel.id}`);
        if (!stop) setDetail(d);
      } catch {
        /* listener may have been cancelled */
      }
    };
    tick();
    const iv = setInterval(tick, 1500);
    return () => {
      stop = true;
      clearInterval(iv);
    };
  }, [sel?.id, session.id]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [detail?.log?.length]);


  const cancel = async (lid) => {
    try {
      await api.del(`/sessions/${session.id}/listeners/${lid}`);
    } catch {
      /* WS echo updates the list */
    }
  };

  const dotColor = (l) => (l.status === 'errored' ? '#B23B30' : l.status === 'stopped' ? '#9a9a9a' : '#3C9A4E');
  const log = detail?.log || [];

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent showClose={false} className="flex h-[78vh] w-[min(57.5rem,calc(100vw-1.5rem))] max-w-none flex-col gap-0 overflow-hidden p-0">
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
          <Eye className="size-4 text-muted-foreground" />
          <DialogTitle>{t('rail.listeners')}</DialogTitle>
          <DialogDescription className="text-xs">{t('rail.nWatching', { n: list.length })}</DialogDescription>
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t('rail.close')} className="ms-auto text-muted-foreground">
            <X />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* left: listener list — stacks on top of the details on phones */}
          <div className="thin-scroll max-h-[30vh] shrink-0 overflow-y-auto border-b border-hair bg-bg md:max-h-none md:w-[300px] md:border-e md:border-b-0">
            {list.map((l) => (
              <button
                key={l.id}
                type="button"
                onClick={() => setSelId(l.id)}
                className={`flex w-full flex-col gap-1 border-b border-hair px-3 py-2.5 text-start ${
                  l.id === sel?.id ? 'bg-chip' : 'hover:bg-panel'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: dotColor(l) }} />
                  <span className="font-mono text-[11px] font-bold text-fg">{l.label}</span>
                  <span className="ms-auto font-mono text-[11px] md:text-[9.5px] text-fgdim">{l.status}</span>
                </div>
                <span className="font-mono text-[11px] md:text-[9.5px] text-fgdim">
                  {l.type} · {t('rail.nFired', { n: l.firedCount || 0 })}
                </span>
              </button>
            ))}
            {!list.length && (
              <div className="px-3 py-4 text-center text-[11px] text-fgdim">{t('rail.noListeners')}</div>
            )}
          </div>

          {/* right: details + activity log */}
          <div className="flex min-w-0 flex-1 flex-col bg-term">
            {sel ? (
              <>
                <div className="border-b border-white/10 px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: dotColor(sel) }} />
                    <span className="font-mono text-[12px] font-bold text-[#e4e4e4]">{sel.label}</span>
                    <span className="font-mono text-[11.5px] md:text-[10px] text-[#8a8a8a]">{sel.status}</span>
                    {sel.status !== 'stopped' && (
                      <button
                        type="button"
                        onClick={() => cancel(sel.id)}
                        className="ms-auto flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-[1.5px] border-danger bg-transparent px-2.5 py-1 text-[11.5px] md:text-[10.5px] font-bold text-danger hover:bg-danger/10 coarse:min-h-11"
                      >
                        <Icon icon={faStop} className="text-[11px] md:text-[9px]" /> {t('rail.cancelLower')}
                      </button>
                    )}
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-[11.5px] md:text-[10px] text-[#9aa0a6]">
                    <span>{t('rail.firesOn')} <span className="text-[#cfcfcf]">{(sel.fireOn || []).join(', ') || '—'}</span></span>
                    <span>{t('rail.every')} <span className="text-[#cfcfcf]">{sel.intervalSec}s</span></span>
                    <span>{t('rail.lastPoll')} <span className="text-[#cfcfcf]">{fmtAgo(detail?.lastPolledAt ?? sel.lastPolledAt)}</span></span>
                    <span>{t('rail.nextPoll')} <span className="text-[#cfcfcf]">{fmtIn(detail?.nextPollAt ?? sel.nextPollAt)}</span></span>
                    <span>{t('rail.firedLabel')} <span className="text-[#cfcfcf]">{detail?.firedCount ?? sel.firedCount ?? 0}×</span></span>
                    <span>{t('rail.expires')} <span className="text-[#cfcfcf]">{fmtIn(sel.ttlAt)}</span></span>
                    {listenerContacts(sel).length > 0 && (
                      <span className="col-span-2">{t('rail.contacts')}{' '}
                        {listenerContacts(sel).map((c) => (
                          <span key={c.raw} className="me-1.5 inline-block rounded-full border border-white/15 px-1.5 text-[#cfcfcf]" title={`${c.raw} → ${(c.jids || []).join(', ')}`}>
                            {c.name || c.raw}
                          </span>
                        ))}
                      </span>
                    )}
                    {(detail?.lastError ?? sel.lastError) && (
                      <span className="col-span-2 text-danger">{t('rail.lastError')} {detail?.lastError ?? sel.lastError}</span>
                    )}
                  </div>
                </div>
                <div className="border-b border-white/10 px-3.5 py-1.5 font-mono text-[11px] md:text-[9.5px] tracking-wide text-[#6a6a6a] uppercase">
                  {t('rail.activity')}
                </div>
                <pre
                  ref={logRef}
                  dir="ltr"
                  className="thin-scroll min-h-0 flex-1 overflow-auto px-3.5 py-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap"
                >
                  {detail == null ? (
                    <span className="text-[#888]">{t('rail.loading')}</span>
                  ) : log.length === 0 ? (
                    <span className="text-[#888]">{t('rail.noActivityYet')}</span>
                  ) : (
                    log.map((e, i) => (
                      <div key={i}>
                        <span className="text-[#6a6a6a]">{fmtClock(e.ts)} </span>
                        <span style={{ color: LOG_COLOR[e.level] || '#cfcfcf' }}>{e.text}</span>
                      </div>
                    ))
                  )}
                </pre>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-[12px] text-[#888]">
                {t('rail.noActiveListeners')}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
