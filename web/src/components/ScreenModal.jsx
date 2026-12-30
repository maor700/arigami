// The ONE interactive view of the shared host desktop. Opened three ways:
//   - the rail footer icon — the genuinely GLOBAL desktop, no sessionId
//     (`modal = true` → `{}`).
//   - "enlarge" on the session side panel (no open request) — that
//     session's OWN machine (T8c) (`modal = {sessionId}`).
//   Both plain views open in WATCH (view-only): other sessions may be driving
//   that machine, so a stray click must not land in their browser. The header
//   says whose machine it is and which mode you are in; "Take control" makes
//   it interactive, "Release" hands it back (`{control:true}` opens it already
//   in control — "My browser", where the human opened it to drive it).
//   - "Take over" on a request_screen card / side panel — that session's
//     machine PLUS the request's context (reason chip, prompt/hint) and a
//     footer: optional note, "Cancel request" and "Done" (`modal =
//     {sessionId, requestId}`). Closing it (X / Esc / backdrop) keeps the
//     request open — the card stays, "Take over" brings the modal back —
//     and resumes the Watch-mode snapshots.
// Control never happens inside the chat card: this is the only place input
// reaches the machine (the shared RFB in useScreenConnection.js gives the
// highest-priority visible consumer — us — the real canvas; the card and the
// side panel paint a mirror meanwhile).
// Modeled on the Listeners modal shell (session/Listeners.jsx) plus a real
// Fullscreen API toggle (the canvas benefits from true fullscreen / pointer
// lock). Mounted ONCE, in App.jsx, from store.screen.modal.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import ScreenView from './ScreenView.jsx';
import BrowserBar from './BrowserBar.jsx';
import { SCREEN_PRIORITY, typeIntoScreen } from '../lib/useScreenConnection.js';
import { answerScreenRequest, cancelScreenRequest, loadSharedDesktop, openScreenRequest, releaseSharedDesktop, setScreenModal, useStore } from '../lib/store.js';
import * as setupApi from '../lib/setup-api.js';
import { api } from '../lib/api.js';
import { useBackLayer } from '../lib/backLayer.js';
import { useT } from '../lib/i18n.js';
import { engineLabel } from '../lib/engines.js';
import { EyeIcon, KeyboardIcon, MaximizeIcon, MinimizeIcon, MonitorIcon, MousePointerClickIcon, XIcon } from 'lucide-react';
import { Badge, Button, Input, StatusDot } from './ui/index.js';

// `context` — store.screen.modal: {} for the global view, {sessionId} for a
// session's own machine (no open request), {sessionId, requestId} when
// opened by Take over. `onClose` closes WITHOUT answering.
export default function ScreenModal({ context, onClose }) {
  const t = useT();
  const s = useStore();
  const shellRef = useRef(null); // modal panel — target of the Fullscreen API
  const [status, setStatus] = useState('connecting');
  const [nativeFs, setNativeFs] = useState(false);
  // No Fullscreen API for an element (an older Mac app, an iPhone) or it was refused: the panel fills the window.
  const [filled, setFilled] = useState(false);
  const fullscreen = nativeFs || filled;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [setupErr, setSetupErr] = useState(null);
  // F8: "type into the desktop" — the human's clipboard never crosses VNC, so
  // a code copied on their own machine can be typed here and inserted where
  // the cursor is on the machine. On a phone it is also THE keyboard: the
  // remote field's focus cannot open the phone's own. Shown by default on a
  // session's machine in control; the keyboard button shows / hides it on any
  // screen, the shared one included (`typeOpen` null = the default).
  const [typed, setTyped] = useState('');
  const [typeBusy, setTypeBusy] = useState(false);
  const [typeErr, setTypeErr] = useState(null);
  const [typeOpen, setTypeOpen] = useState(null);
  const typeRef = useRef(null);
  // On a phone the request's prompt is clamped to two lines (the screen gets
  // the room); a tap opens it in full.
  const [bannerOpen, setBannerOpen] = useState(false);
  const typeIt = async (enter) => {
    if ((!typed && !enter) || !interactive) return;
    setTypeBusy(true);
    setTypeErr(null);
    try {
      await typeIntoScreen(screenSessionId, typed, { enter });
      setTyped('');
    } catch (e) {
      setTypeErr(t('screen.typeFailed', { error: String(e?.message || e).replace(/^HTTP \d+ — /, '').replace(/^xinput: /, '') }));
    } finally {
      setTypeBusy(false);
    }
  };
  // F6: opened from an identity Setup card (no screen-request) — Done verifies
  // the Google sign-in on the host and resolves the card as done.
  const setupCtx = !context?.requestId && context?.setupId ? context : null;
  const [page, setPage] = useState(null); // the tab in the picture, on a host that streams the browser alone
  const onStatusChange = useCallback((st) => setStatus(st), []);

  // Resolve the request live from the store so an answer arriving from
  // elsewhere (timeout, other tab) drops us back to the plain view.
  const openReq = context?.requestId ? openScreenRequest(s, context.sessionId) : null;
  // The note goes back to whichever engine drives THIS session, not to "Claude".
  const engine = engineLabel(s.sessions.find((x) => x.id === context?.sessionId)?.engine);
  const req = openReq && openReq.requestId === context.requestId ? openReq : null;
  // A request on the shared desktop (the session held its lease) shows THAT screen, not the session's own machine.
  const screenSessionId = req?.shared ? undefined : context?.sessionId;
  const globalView = !screenSessionId;
  const lease = s.sharedDesktop;
  const leaseHolder = lease?.holder ? s.sessions.find((x) => x.id === lease.holder.sessionId) : null;
  useEffect(() => {
    if (globalView) loadSharedDesktop();
  }, [globalView]);
  const [releasing, setReleasing] = useState(false);
  const releaseLease = async () => {
    setReleasing(true);
    try {
      await releaseSharedDesktop();
    } finally {
      setReleasing(false);
    }
  };

  // Watch vs control. A take-over (request) or a setup sign-in is control by
  // definition — the human clicked to drive. A plain view starts in Watch.
  const [control, setControl] = useState(!!context?.control);
  const interactive = !!req || !!setupCtx || control;
  const plain = !req && !setupCtx;
  const typeShown = typeOpen ?? (!!screenSessionId && interactive);
  // Typing is driving: opening the field in Watch takes control. flushSync so
  // the field exists when it is focused — a phone opens its keyboard only for a
  // focus() inside the tap itself.
  const toggleType = () => {
    const next = !typeShown;
    flushSync(() => {
      setTypeOpen(next);
      if (next && plain) setControl(true);
    });
    if (next) typeRef.current?.focus();
  };
  const ownerSession = context?.sessionId ? s.sessions.find((x) => x.id === context.sessionId) : null;
  const owner = context?.sessionId && !openReq?.shared
    ? t('screen.ownerSession', { title: ownerSession?.title || context.sessionId })
    : t('screen.ownerShared');

  useBackLayer(true, onClose);

  // Switching session / tab (a hash route change) leaves this view: a modal
  // that stays up over a different session reads as THAT session's machine.
  useEffect(() => {
    const onNav = () => onClose();
    window.addEventListener('hashchange', onNav);
    return () => window.removeEventListener('hashchange', onNav);
  }, [onClose]);

  useEffect(() => {
    const onFsChange = () => setNativeFs(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    // Esc closes the modal — but while fullscreen, the browser's own Esc
    // handling exits fullscreen first; only close on a second Esc after that.
    const onKey = (e) => {
      if (e.key !== 'Escape' || document.fullscreenElement) return;
      if (filled) setFilled(false);
      else onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, filled]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (filled) setFilled(false);
    else if (shellRef.current?.requestFullscreen) shellRef.current.requestFullscreen().catch(() => setFilled(true));
    else setFilled(true);
  };

  // CHAT1: a Done that did not land (the request already closed — timed out,
  // session restarted) is said out loud instead of a button that just
  // re-enables; the human then tells the agent in the composer.
  const [doneErr, setDoneErr] = useState(null);
  const done = async () => {
    if (!req) return;
    setBusy(true);
    setDoneErr(null);
    try {
      await answerScreenRequest(context.sessionId, req.requestId, note.trim(), true);
      window.dispatchEvent(new CustomEvent('host:focus-input'));
    } catch (e) {
      setDoneErr(e?.status === 404 ? t('chat.screenDoneFailed') : String(e?.message || e).replace(/^HTTP \d+ — /, ''));
      setBusy(false);
    }
  };
  const setupDone = async () => {
    if (!setupCtx) return;
    setBusy(true);
    setSetupErr(null);
    try {
      const r = await setupApi.connect(setupCtx.capability || 'identity', { action: 'verify', sessionId: setupCtx.sessionId });
      if (r && r.ok === false) throw new Error(r.error || t('setup.takeover.noAccount'));
      setScreenModal(false);
      window.dispatchEvent(new CustomEvent('host:focus-input'));
    } catch (e) {
      setSetupErr(/no Google sign-in|not signed|noAccount/i.test(String(e?.message || e)) ? t('setup.takeover.noAccount') : String(e?.message || e).replace(/^HTTP \d+ — /, ''));
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (!req) return;
    setBusy(true);
    try {
      await cancelScreenRequest(context.sessionId, req.requestId);
      window.dispatchEvent(new CustomEvent('host:focus-input'));
    } catch {
      setBusy(false);
    }
  };

  const statusLabel = {
    connecting: t('rail.screenConnecting'),
    disconnected: t('rail.screenDisconnected'),
    error: t('rail.screenError'),
  }[status];
  const reasonLabel = req?.reason ? t(`chat.screenReason.${req.reason}`) : '';

  // Portaled to <body> so no ancestor transform/overflow can clip it. The shell
  // is also the Fullscreen API target, so its buttons keep native `title`s: a
  // kit tooltip portals to <body> and would sit behind a fullscreen element.
  // On a phone the shell is the whole screen (no backdrop margin, no rounded
  // card, one header row) so the desktop gets every pixel; pinch zooms it.
  return createPortal(
    <div className={`fixed inset-x-0 top-0 z-50 flex h-[var(--app-height)] items-center justify-center bg-black/50 ${filled ? '' : 'md:p-6'}`} onMouseDown={onClose}>
      <div
        ref={shellRef}
        data-screen-modal=""
        className={`flex h-full w-full max-w-full flex-col overflow-hidden bg-popover pb-[env(safe-area-inset-bottom,0px)] text-popover-foreground md:pb-0 ${filled ? '' : 'md:h-[86vh] md:w-[1100px] md:rounded-xl md:border md:border-border md:shadow-dialog'}`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex min-h-10 items-center gap-x-2.5 gap-y-1.5 border-b border-border px-3 py-1 md:min-h-12 md:flex-wrap md:px-4 md:py-2">
          {req ? <StatusDot status="warn" pulse className="size-2" /> : <MonitorIcon className="size-4 text-muted-foreground" aria-hidden="true" />}
          <span className="whitespace-nowrap text-base font-semibold text-foreground max-md:hidden">{req ? t('screen.takeoverTitle') : context?.sessionId ? t('screen.panelTitle') : t('rail.screen')}</span>
          {reasonLabel && <Badge variant="outline">{reasonLabel}</Badge>}
          {/* whose machine this is — the shared one may have other sessions on
              it — and whether your input reaches it. On a phone only the mode
              stays, in the same row: the header is one line there. */}
          <span className="flex min-w-0 items-center gap-2">
            <Badge variant="outline" data-screen-owner="" className="min-w-0 max-w-[16rem] truncate max-md:hidden" title={owner}>{owner}</Badge>
            <span
              data-screen-mode={interactive ? 'control' : 'watch'}
              title={interactive ? t('screen.modeControl') : t('chat.screenModeWatch')}
              className={`inline-flex shrink-0 items-center gap-1 text-xs ${interactive ? 'font-medium text-warn' : 'text-muted-foreground'}`}
            >
              {interactive ? <MousePointerClickIcon className="size-3.5" aria-hidden="true" /> : <EyeIcon className="size-3.5" aria-hidden="true" />}
              <span className="max-md:hidden">{interactive ? t('screen.modeControl') : t('chat.screenModeWatch')}</span>
            </span>
          </span>
          {statusLabel && status !== 'connected' && <span className="hidden text-xs text-muted-foreground md:inline">{statusLabel}</span>}
          {plain && (
            <Button
              variant={control ? 'outline' : 'primary'}
              size="sm"
              data-screen-control-toggle=""
              onClick={() => setControl((c) => !c)}
              title={control ? t('screen.releaseHint') : t('screen.takeControlHint')}
              className="ms-auto"
            >
              {control ? t('screen.release') : t('screen.takeControl')}
            </Button>
          )}
          <Button
            variant={typeShown ? 'outline' : 'ghost'}
            size="icon"
            data-screen-type-toggle=""
            onClick={toggleType}
            title={t('screen.typeInto')}
            aria-label={t('screen.typeInto')}
            aria-pressed={typeShown}
            className={plain ? '' : 'ms-auto'}
          >
            <KeyboardIcon className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={toggleFullscreen}
            className={document.documentElement?.requestFullscreen ? '' : 'max-md:hidden'} // the panel already fills a phone
            title={fullscreen ? t('chat.exitFullscreen') : t('chat.fullscreen')}
            aria-label={fullscreen ? t('chat.exitFullscreen') : t('chat.fullscreen')}
          >
            {fullscreen ? <MinimizeIcon className="size-4" /> : <MaximizeIcon className="size-4" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            title={req ? t('screen.closeKeepOpen') : t('dialogs.close')}
            aria-label={req ? t('screen.closeKeepOpen') : t('dialogs.close')}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        {globalView && lease && (lease.holder || lease.queue?.length || lease.parked?.length || lease.humanActive) ? (
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-sm" data-shared-desktop-lease="">
            <span dir="auto" className="min-w-0 flex-1 text-muted-foreground">
              {lease.holder
                ? t('screen.leaseHeld', { title: leaseHolder?.title || lease.holder.sessionId, site: lease.holder.site || '—' })
                : t('screen.leaseFree')}
              {lease.queue?.length ? ` · ${t('screen.leaseQueue', { n: lease.queue.length })}` : ''}
              {lease.parked?.length ? ` · ${t('screen.leaseParked', { n: lease.parked.length })}` : ''}
              {lease.humanActive ? ` · ${t('screen.leaseYou')}` : ''}
            </span>
            {lease.holder && (
              <Button variant="outline" size="sm" disabled={releasing} onClick={releaseLease} title={t('screen.leaseReleaseHint')} data-shared-desktop-release="">
                {t('screen.leaseRelease')}
              </Button>
            )}
          </div>
        ) : null}

        {req && (
          <div
            className="flex items-start gap-2.5 border-b border-[var(--hb-warn-line)] bg-[var(--hb-warn-bg)] px-3 py-1.5 text-sm leading-snug md:px-4 md:py-2.5"
            data-screen-control-banner=""
            onClick={() => setBannerOpen((o) => !o)}
          >
            <div className={`min-w-0 ${bannerOpen ? '' : 'max-md:line-clamp-2'}`}>
              <div className="font-medium text-foreground max-md:hidden">{t('chat.screenControlBanner')}</div>
              {req.prompt && <div dir="auto" className="text-foreground md:mt-0.5">{req.prompt}</div>}
              {req.hint && (
                <div dir="auto" className={`mt-0.5 text-muted-foreground ${bannerOpen ? '' : 'max-md:hidden'}`}>
                  <span className="font-medium">{t('chat.screenHint')}:</span> {req.hint}
                </div>
              )}
            </div>
          </div>
        )}

        {page && screenSessionId && (
          <BrowserBar sessionId={screenSessionId} page={page} interactive={interactive} hidden={!!s.browsers[screenSessionId]?.hidden} onWindow={onClose} />
        )}
        <ScreenView onPageChange={setPage} priority={SCREEN_PRIORITY.modal} viewOnly={!interactive} sessionId={screenSessionId} zoomable className="min-h-0 flex-1" onStatusChange={onStatusChange} />

        {typeShown && (
          <div className="flex items-center gap-2 border-t border-border px-3 py-1.5 md:px-4 md:py-2" title={t('screen.typeIntoHint')} data-screen-type="">
            <Input
              ref={typeRef}
              value={typed}
              disabled={!interactive}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !typeBusy && typeIt(true)}
              enterKeyHint="send"
              placeholder={t('screen.typeInto')}
              dir="auto"
              spellCheck={false}
              className="min-w-0 flex-1 font-mono text-xs placeholder:font-sans"
            />
            <Button variant="outline" disabled={typeBusy || !typed} onClick={() => typeIt(false)}>{t('screen.typeSend')}</Button>
          </div>
        )}
        {typeShown && typeErr && <div role="alert" data-screen-type-error="" dir="auto" className="border-t border-border px-3 py-1.5 text-xs text-destructive md:px-4">{typeErr}</div>}
        {setupCtx && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2.5">
            <span dir="auto" className="min-w-0 flex-1 text-sm text-muted-foreground">
              {setupErr ? <span className="text-destructive">{setupErr}</span> : t('setup.card.identityHint')}
            </span>
            <Button variant="primary" disabled={busy} onClick={setupDone} title={t('setup.card.identityHint')}>
              {busy ? t('setup.takeover.verifying') : t('setup.takeover.modalDone')}
            </Button>
          </div>
        )}
        {req && (
          <div className="flex items-center gap-2 border-t border-border px-3 py-1.5 md:px-4 md:py-2.5">
            <Input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !busy && done()}
              placeholder={t('chat.screenRequestNotePlaceholder', { engine })}
              dir="auto"
              className="min-w-0 flex-1"
            />
            <Button variant="outline" disabled={busy} onClick={cancel} title={t('screen.cancelRequestHint')}>
              {t('screen.cancelRequest')}
            </Button>
            <Button variant="primary" disabled={busy} onClick={done} title={t('screen.doneHint')}>
              {t('chat.screenRequestDone')}
            </Button>
          </div>
        )}
        {req && doneErr && (
          <div data-screen-done-error dir="auto" className="border-t border-border px-4 py-2 text-xs font-medium text-destructive">{doneErr}</div>
        )}
      </div>
    </div>,
    document.body
  );
}
