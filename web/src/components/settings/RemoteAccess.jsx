// Settings › Connections › "Phone and remote access": what to install where, the switch for the private address, and that
// address as a link and a QR code. The state is GET /remote (server/remote.js).
import { useEffect, useState } from 'react';
import { CheckIcon } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { useStore } from '../../lib/store.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { Section, Toggle, CopyRow, ErrorLine, BTN_SM } from './shared.jsx';

const LINK = 'inline-flex items-center underline underline-offset-4 outline-none hover:decoration-2 focus-visible:outline-2 focus-visible:outline-ring coarse:min-h-11';
const DOWNLOAD = 'https://tailscale.com/download';

function QrCode({ url }) {
  const t = useT();
  const [src, setSrc] = useState('');
  useEffect(() => {
    let live = true;
    import('uqr').then(({ renderSVG }) => { if (live) setSrc(`data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(url, { border: 2 }))}`); }).catch(() => {});
    return () => { live = false; };
  }, [url]);
  return src ? <img src={src} alt={t('remote.qr')} data-remote-qr="" className="size-40 rounded-md border border-hair bg-white" /> : null;
}

function Step({ n, done = false, title, children }) {
  return (
    <li className="flex gap-3 border-b border-hair py-3 last:border-b-0" data-remote-step={n} data-done={done || undefined}>
      <span aria-hidden="true" className={`mt-px flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-medium ${done ? 'bg-primary text-primary-foreground' : 'bg-muted text-fg'}`}>
        {done ? <CheckIcon className="size-3" /> : n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2 text-sm">
        <span className="font-medium text-fg">{title}</span>
        {children}
      </div>
    </li>
  );
}

/** `status`: GET /remote, null while it loads. `inContainer`: the host has no Tailscale of its own to switch. */
export default function RemoteAccess({ status, inContainer = false, onStatus, onRefresh }) {
  const t = useT();
  const desktop = useIsDesktop();
  const { config } = useStore();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const toggle = async (enable) => {
    setBusy(true);
    setErr('');
    try { const r = await api.post('/remote', { enable }); onStatus(r); setErr(r?.error || ''); } catch (e) { setErr(String(e?.message || e)); }
    setBusy(false);
  };
  const connected = !!status?.loggedIn;
  const secure = connected && status.serving ? status.httpsUrl : null;
  const address = secure || (connected && status.directUrl) || null;
  const port = (typeof location !== 'undefined' && location.port) || config?.port || 3099;
  const manual = inContainer && !status?.available;

  return (
    <Section id="remote" title={t('remote.title')} onRefresh={onRefresh}>
      <p className="text-xs text-fgdim">{t('remote.intro')}</p>
      <ol className="mt-1">
        <Step n={1} done={connected} title={t('remote.step1')}>
          {status && !status.available && <a href={DOWNLOAD} target="_blank" rel="noreferrer" className={BTN_SM}>{t('remote.download')}</a>}
          {status?.available && !connected && (
            <>
              <span className="text-xs text-fgdim">{t('remote.signIn')}</span>
              <button type="button" className={BTN_SM} onClick={onRefresh}>{t('chrome.remote.recheck')}</button>
            </>
          )}
        </Step>
        <Step n={2} title={t('remote.step2')}>
          <span className="flex flex-wrap gap-x-4 text-xs text-fg">
            <a href={`${DOWNLOAD}/ios`} target="_blank" rel="noreferrer" className={LINK}>iPhone</a>
            <a href={`${DOWNLOAD}/android`} target="_blank" rel="noreferrer" className={LINK}>Android</a>
          </span>
        </Step>
        <Step n={3} done={!!secure} title={t('remote.step3')}>
          {manual ? (
            <>
              <span className="text-xs text-fgdim">{t('remote.container')}</span>
              <div className="w-full"><CopyRow url={`tailscale serve --bg ${port}`} /></div>
            </>
          ) : connected ? (
            <Toggle on={!!status.serving} disabled={busy} onChange={toggle} aria-label={t('remote.switch')} />
          ) : (
            <span className="text-xs text-fgdim">{t('remote.afterStep1')}</span>
          )}
          {err && (
            <ErrorLine>
              <span dir="ltr">{err}</span>{' '}
              <a href="https://login.tailscale.com/admin/dns" target="_blank" rel="noreferrer" className="underline">{t('chrome.remote.adminConsole')}</a>
            </ErrorLine>
          )}
          {address && <div className="w-full"><CopyRow url={address} /></div>}
          {address && desktop && <QrCode url={address} />}
          {(address || manual) && <span className="text-xs text-fgdim">{t('remote.pair')} <a href="#/settings/access/users" className={LINK}>{t('remote.pairLink')}</a></span>}
        </Step>
      </ol>
    </Section>
  );
}
