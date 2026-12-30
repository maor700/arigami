import { useEffect, useRef, useState } from 'react';
import { faRotateRight } from '@fortawesome/free-solid-svg-icons';
import { api } from '../../lib/api.js';
import { tabSrc } from '../../lib/hostUrl.js';
import { extOfTab } from '../../lib/ext.js';
import { useT } from '../../lib/i18n.js';
import { Icon } from '../ChatIcon.jsx';
import { toastError } from '../../lib/toast.js';
import { Button } from '../ui/button.jsx';
import { useExtFrame } from './useExtFrame.js';

export default function UrlTab({ tab, active, session }) {
  const t = useT();
  const [reloadKey, setReloadKey] = useState(0);
  const [loading, setLoading] = useState(true);

  // EXT — an extension tab is a url tab the host stamped with `ext`/`extTab`
  // (server/state.ts addTab).
  const extName = extOfTab(tab);
  const { iframeRef, sandboxed: extSandboxed, onLoad, gone } = useExtFrame({ extName, session, tabId: tab.id, reload: () => setReloadKey((k) => k + 1) });
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // The host's own PR / ticket pages (server/assets/card.jsx) may hand this session's chat a prompt — the PR tab's
  // "Merge via chat". Only from that iframe, and only while it still shows one of those pages (a same-origin
  // proxied site could post too, so the document's path is checked, not just the window).
  useEffect(() => {
    if (extName || !session?.id || !/^\/__(pr|ticket)\//.test(String(tab.url || ''))) return;
    const onMsg = async (e) => {
      const w = iframeRef.current?.contentWindow;
      const d = e.data;
      if (!w || e.source !== w || !d || d.type !== 'arigami:host-page') return;
      let path = '';
      try { path = w.location.pathname; } catch { return; }
      if (!/^\/__(pr|ticket)\//.test(path)) return;
      const reply = (m) => { try { w.postMessage({ type: 'arigami:host-page', ...m }, '*'); } catch { /* gone */ } };
      if (d.op === 'hello') return reply({ op: 'hello-ack' });
      if (d.op !== 'sendPrompt') return;
      try {
        const text = String(d.text || '').slice(0, 8000);
        if (!text.trim()) throw new Error('empty prompt');
        const s = sessionRef.current;
        // the host's own delivery rule: an idle session gets it now; a busy one queues it and plays it when the turn ends
        if (s?.claude?.state === 'idle') await api.post(`/sessions/${s.id}/message`, { text });
        else {
          await api.post(`/sessions/${s.id}/prompts`, { text });
          await api.post(`/sessions/${s.id}/prompts/autoplay`, { on: true });
        }
        reply({ op: 'sent', id: d.id, delivered: s?.claude?.state === 'idle' ? 'now' : 'queued' });
      } catch (err) {
        reply({ op: 'sent', id: d.id, error: String(err?.message || err) });
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [extName, session?.id, tab.url]);

  // Command bus → reload the live tab (voice: "reload the page"). Only the
  // ACTIVE tab responds — otherwise every hidden URL tab in the session would
  // remount its iframe and lose its navigation/scroll/login state. Bumping the
  // iframe key forces a fresh mount, the simplest cross-origin-safe reload.
  useEffect(() => {
    if (!active) return;
    const onReload = () => { setLoading(true); setReloadKey((k) => k + 1); };
    window.addEventListener('host:reload-tab', onReload);
    return () => window.removeEventListener('host:reload-tab', onReload);
  }, [active]);
  // A url tab with no url is malformed (nothing to show) — render a calm empty
  // state rather than an iframe, so it can never spin the host-proxy bootstrap.
  if (!tab.url) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 bg-bg text-center">
        <div className="text-[13px] font-bold text-fg">{t('rail.noUrlForTab')}</div>
        <div className="text-[11.5px] text-fgdim">{t('rail.noAddressToLoad')}</div>
      </div>
    );
  }
  if (gone) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-bg px-6 text-center" data-ext-gone={extName}>
        <div className="text-sm text-fgdim">{t('ext.tabGone')}</div>
        <Button variant="outline" size="sm" onClick={() => api.del(`/sessions/${session.id}/tabs/${tab.id}`).catch(toastError)}>{t('rail.closeTab')}</Button>
      </div>
    );
  }
  const src = tabSrc(tab.url);
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-hair bg-panel px-2.5 coarse:h-11">
        <button
          type="button"
          onClick={() => { setLoading(true); setReloadKey((k) => k + 1); }}
          title={t('rail.reloadPreview')}
          aria-label={t('rail.reloadPreviewAria')}
          className="flex shrink-0 cursor-pointer items-center justify-center rounded-[5px] border border-border px-1.5 leading-[18px] text-fgdim hover:border-ink hover:text-fg tap coarse:h-8 coarse:min-w-11"
        >
          <Icon icon={faRotateRight} />
        </button>
        {/* an address reads left-to-right even in a Hebrew cockpit (else "/__pr/…" renders as "pr/…__/") */}
        <span className="min-w-0 flex-1 truncate text-start font-mono text-[11.5px] md:text-[10px] text-fgdim"><span dir="ltr">{tab.url}</span></span>
        <a
          /* proxied so it opens from any device — the raw tab.url may point at
             the HOST's localhost, which a phone over VPN can't reach */
          href={tabSrc(tab.url)}
          target="_blank"
          rel="noreferrer"
          title={t('rail.openInNewTab')}
          aria-label={t('rail.openInNewTab')}
          className="flex shrink-0 cursor-pointer items-center justify-center rounded-[5px] border border-border px-1.5 leading-[18px] text-fgdim hover:border-ink hover:text-fg tap coarse:h-8 coarse:min-w-11"
        >
          ↗
        </a>
      </div>
      <div className="relative min-h-0 flex-1">
        {loading && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 bg-white/80 text-[11px] text-fgdim">
            <span className="host-spinner h-3.5 w-3.5" /> {t('rail.loadingPreview')}
          </div>
        )}
        <iframe
          /* the tier is part of the key: `sandbox` is only read at navigation,
             so a grant/revoke that lands while the tab is open must remount */
          key={`${reloadKey}:${extSandboxed ? 'sandboxed' : 'trusted'}`}
          ref={iframeRef}
          title={tab.title || t('rail.tabFallback')}
          src={src}
          onLoad={() => {
            setLoading(false);
            onLoad();
          }}
          /* Published artifacts (A1) and SANDBOXED extension tabs (EXT) run with
             an opaque origin — no allow-same-origin — so a page can't call
             /__api as the cockpit. The host also sends a CSP sandbox header;
             this is belt+braces. A TRUSTED extension tab gets neither, by
             design, exactly like /__ticket or a proxied url tab. */
          {...(extSandboxed || String(tab.url || '').startsWith('/__artifacts/')
            ? { sandbox: 'allow-scripts allow-forms allow-popups' }
            : {})}
          className="absolute inset-0 h-full w-full border-0 bg-white"
        />
      </div>
    </div>
  );
}
