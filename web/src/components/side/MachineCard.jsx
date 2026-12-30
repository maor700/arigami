// The session's own machine, live and view-only, as a card of the side. A request_screen is answered here or in its chat
// card: both open the same take-over. The connection lives only while the picture is on the screen (useScreenConnection.js).
import { useCallback, useEffect, useRef, useState } from 'react';
import ScreenView from '../ScreenView.jsx';
import { SCREEN_PRIORITY } from '../../lib/useScreenConnection.js';
import { api } from '../../lib/api.js';
import { openScreenRequest, openScreenTakeover, setFloatClosed, setMachineSeen, setScreenModal, useStore } from '../../lib/store.js';
import { useT } from '../../lib/i18n.js';
import { MaximizeIcon, MonitorIcon, PictureInPicture2Icon, PlusIcon } from 'lucide-react';
import { Button, StatusDot, Tip } from '../ui/index.js';

// T8c / BROWSE1: this card must show the SESSION's own machine, never the
// shared one just because none was allocated yet (that's how one session
// ends up watching/clicking inside another's browser — see
// SPEC-ARIGAMI-BROWSER-FOR-AGENTS.md #2). So it does NOT connect ScreenView
// (and therefore never opens /__vnc?session=…) until it knows the session
// actually has its own desktop — an explicit empty state offers to allocate
// one instead. A pending request_screen already means the host allocated one
// server-side (see server/vnc.ts's own ensureDesktop), so that case skips
// straight to connected.
function useOwnDesktop(sessionId, known) {
  const [own, setOwn] = useState(known ? true : null); // null = unknown yet
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!sessionId) return;
    if (known) { setOwn(true); return; }
    let stop = false;
    api.get(`/screen/status?session=${encodeURIComponent(sessionId)}`)
      // `perSession:false` (the winvnc driver — a Windows machine with ONE
      // console desktop that every session shares) means no session can ever
      // own a machine here, which is a different thing from "hasn't got one
      // yet". Without this the card would sit on its empty state forever,
      // offering to allocate a machine that already exists, in front of a
      // perfectly working desktop.
      .then((r) => { if (!stop) setOwn(r?.perSession === false ? true : !!r?.own); })
      .catch(() => { if (!stop) setOwn(false); });
    return () => { stop = true; };
  }, [sessionId, known]);
  const allocate = useCallback(async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      await api.post(`/sessions/${sessionId}/screen/allocate`);
      setOwn(true);
    } catch {
      /* leave the empty state up — the button stays clickable to retry */
    } finally {
      setBusy(false);
    }
  }, [sessionId, busy]);
  return { own, busy, allocate };
}

// Extracted so it's directly testable (renderToStaticMarkup) without the
// async useOwnDesktop effect that decides WHEN to show it.
export function ScreenEmptyState({ busy, onAllocate, onViewShared }) {
  const t = useT();
  return (
    <div data-screen-empty-state className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-3 text-center">
      <MonitorIcon className="size-5 text-muted-foreground" aria-hidden="true" />
      <span className="text-xs text-muted-foreground">{t('screen.noMachine')}</span>
      <Button variant="primary" size="sm" disabled={busy} onClick={onAllocate}>
        <PlusIcon className="size-3.5" /> {t('screen.allocate')}
      </Button>
      <Button variant="link" size="xs" className="text-xs text-muted-foreground" onClick={onViewShared}>
        {t('screen.viewShared')}
      </Button>
    </div>
  );
}

/** The picture is in sight: the card is scrolled into view and the page is in front. */
function useInSight() {
  const ref = useRef(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  const [front, setFront] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const onPage = () => setFront(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onPage);
    const io = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((es) => setSeen(es[es.length - 1].isIntersecting));
    io?.observe(ref.current);
    return () => { document.removeEventListener('visibilitychange', onPage); io?.disconnect(); };
  }, []);
  return [ref, seen && front];
}

/** A request makes it a take-over: the modal is interactive, so the watch-mode snapshots must pause. */
export const enlarge = (session, req, control = false) => (req ? openScreenTakeover(session.id, req.requestId) : setScreenModal({ sessionId: session.id, control }));

export function MachineTools({ session }) {
  const t = useT();
  const s = useStore();
  const req = openScreenRequest(s, session.id);
  return (
    <>
      {s.floatClosed[session.id] && (
        <Tip label={t('float.again')}>
          <Button variant="ghost" size="icon-xs" data-machine-float="" onClick={() => setFloatClosed(session.id, false)} aria-label={t('float.again')}><PictureInPicture2Icon /></Button>
        </Tip>
      )}
      <Tip label={t('screen.enlarge')}>
        <Button variant="ghost" size="icon-xs" data-machine-enlarge="" onClick={() => enlarge(session, req)} aria-label={t('screen.enlarge')}><MaximizeIcon /></Button>
      </Tip>
    </>
  );
}

export default function MachineCard({ session }) {
  const t = useT();
  const s = useStore();
  const req = openScreenRequest(s, session.id);
  const browser = s.browsers[session.id];
  const { own, busy, allocate } = useOwnDesktop(session.id, !!req || !!browser?.open);
  const [status, setStatus] = useState('connecting');
  const [ref, inSight] = useInSight();
  useEffect(() => {
    setMachineSeen(session.id, !!own && inSight);
    return () => setMachineSeen(session.id, false);
  }, [session.id, own, inSight]);
  const word = { connecting: t('rail.screenConnecting'), disconnected: t('rail.screenDisconnected'), error: t('rail.screenError') }[status];
  return (
    <div ref={ref} data-machine-card="">
      {/* T8c: no ScreenView (and no /__vnc connection) until this session is
          known to have its own machine — an explicit empty state instead of
          silently showing the shared desktop. */}
      {own === false ? (
        <ScreenEmptyState busy={busy} onAllocate={allocate} onViewShared={() => setScreenModal(true)} />
      ) : (
        <>
          {req && (
            <p className="mb-2 flex items-start gap-2 text-sm text-foreground" data-screen-needs-you="">
              <StatusDot status="warn" pulse className="mt-1.5" /><span className="min-w-0">{t('screen.requestInChat')}</span>
            </p>
          )}
          <div className="relative aspect-[16/10] w-full overflow-hidden rounded-lg border border-border">
            {own && inSight && <ScreenView key={browser?.hidden || browser?.windowed ? browser.at : 0} priority={SCREEN_PRIORITY.panel} viewOnly sessionId={session.id} onStatusChange={setStatus} className="h-full w-full" />}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
            <Button variant={req ? 'primary' : 'outline'} size="sm" data-machine-take="" onClick={() => enlarge(session, req, true)}>{t('screen.takeControl')}</Button>
            {/* a computer whose browsers are hidden, or on its own screen, has no shared desktop */}
            {!browser?.hidden && !browser?.windowed && <Button variant="link" size="xs" data-screen-view-shared onClick={() => setScreenModal(true)} className="text-xs text-muted-foreground">{t('screen.viewShared')}</Button>}
            {own && inSight && word && <span className="ms-auto truncate text-xs text-muted-foreground">{word}</span>}
          </div>
        </>
      )}
    </div>
  );
}
