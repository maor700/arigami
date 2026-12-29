// The iframe of an extension page, for a tab and for a card of the side: its trust tier, its bridge, and one recovery.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { useStore } from '../../lib/store.js';
import { findExtension } from '../../lib/ext.js';
import { createExtBridge } from '../../lib/ext-bridge.js';
import { currentLang } from '../../lib/i18n.js';
import { currentTheme, usePrefs } from '../../lib/prefs.js';

/** `tabId` is null for a card: it has no tab to rename or to close. `reload` mounts the iframe again. */
export function useExtFrame({ extName, session, tabId, reload }) {
  const { extensions } = useStore();
  const extRecord = useMemo(() => findExtension(extensions, extName), [extensions, extName]);
  // No record can also mean that the list did not arrive yet, so the host answers before the tab says that its extension is gone.
  const [gone, setGone] = useState(false);
  useEffect(() => {
    if (!extName || extRecord) return setGone(false);
    let live = true;
    api.get('/extensions').then((r) => live && setGone(Array.isArray(r?.extensions) && !findExtension(r.extensions, extName))).catch(() => {});
    return () => { live = false; };
  }, [extName, extRecord]);
  // An extension page gets the artifact sandbox (opaque origin: no
  // cookie, no /__api) plus the postMessage bridge, which is the ONLY way it can
  // reach the session, and only as far as its manifest permissions allow.
  // …unless the human granted it the TRUSTED tier, in which case the host also
  // omits the CSP sandbox header and the page is same-origin with the cockpit.
  // This is required by extensions that embed host-proxied URLs. Fail-closed:
  // an extension we have no record for yet is sandboxed,
  // and the iframe is remounted if that answer ever flips, because `sandbox`
  // only takes effect at navigation.
  const sandboxed = !!extName && extRecord?.trusted !== true;
  const iframeRef = useRef(null);
  const bridgeRef = useRef(null);
  // EXT3 recovery: the page's own <script src> is fetched from an opaque origin
  // and therefore cookie-less — it rides the asset token in the entry HTML's
  // <base>. A token that went stale while the tab sat open (24h TTL) makes that
  // script 401, so the SDK never says hello. Remounting the iframe re-fetches
  // the entry HTML (a same-site navigation: the cookie IS sent) and mints a
  // fresh token. Once per mount, so a genuinely broken page doesn't loop.
  const helloRef = useRef(false);
  const extRetriedRef = useRef(false);
  const helloTimerRef = useRef(null);
  // Read live by the bridge, so a settings change or a reload lands without
  // tearing the bridge (and the iframe's own state) down.
  const liveRef = useRef(null);
  liveRef.current = { ext: extRecord, session, tabId };

  useEffect(() => {
    if (!extName || !session?.id) return;
    const bridge = createExtBridge({
      sessionId: session.id,
      tabId,
      extension: extName,
      getWindow: () => iframeRef.current?.contentWindow || null,
      getPermissions: () => liveRef.current?.ext?.permissions || [],
      // Read live, not captured: `sendPrompt` mode 'auto' routes on whether the
      // session is idle AT THE MOMENT OF THE CALL.
      getSessionState: () => liveRef.current?.session?.claude?.state || '',
      getContext: () => {
        const l = liveRef.current || {};
        return {
          sessionId: l.session?.id || '',
          tabId: l.tabId || '',
          extension: extName,
          apiVersion: l.ext?.apiVersion ?? 1,
          agent: l.session?.metadata?.agent || null,
          cwd: l.session?.cwd || '',
          settings: l.ext?.settings || {},
          lang: currentLang(),
          theme: currentTheme(),
          permissions: l.ext?.permissions || [],
        };
      },
      // targetOrigin '*' is forced: the page has an OPAQUE origin (sandbox
      // without allow-same-origin) and cannot be named. Inbound messages are
      // authenticated the other way round — by contentWindow identity.
      post: (msg) => {
        try { iframeRef.current?.contentWindow?.postMessage(msg, '*'); } catch { /* iframe gone */ }
      },
      onHello: () => { helloRef.current = true; },
    });
    bridgeRef.current = bridge;
    const onMsg = (e) => bridge.onMessage(e);
    window.addEventListener('message', onMsg);
    return () => {
      window.removeEventListener('message', onMsg);
      clearTimeout(helloTimerRef.current);
      bridge.dispose();
      bridgeRef.current = null;
    };
  }, [extName, session?.id, tabId]);
  // A live theme switch must reach the page: it is a separate document that
  // cannot see our CSS, so without this it keeps the palette it booted with.
  // Re-sending the context is enough — the SDK treats init as idempotent.
  const extPrefs = usePrefs();
  useEffect(() => { bridgeRef.current?.sendInit?.(); }, [extPrefs.theme]);

  const onLoad = () => {
    // EXT: hand the page its context the moment it exists. The SDK also
    // says hello until it hears back, so a late-evaluating script is
    // covered too — init is idempotent.
    bridgeRef.current?.sendInit();
    if (!extName) return;
    clearTimeout(helloTimerRef.current);
    helloTimerRef.current = setTimeout(() => {
      if (helloRef.current || extRetriedRef.current) return;
      extRetriedRef.current = true;
      reload();
    }, 4000);
  };
  return { iframeRef, sandboxed, onLoad, gone };
}
