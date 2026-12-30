// Settings › Connections › Accounts (was ClaudeAccounts.jsx): the logins the
// host runs sessions on, grouped by PROVIDER (lib/providers.js — Claude, Codex,
// …). Set active (per provider), pool membership, live usage, add and remove.
// Adding asks for the provider first, then the method that provider offers:
//   Claude — PKCE in the browser (paste the code back) / paste a setup-token
//   Codex  — `codex login` in the browser (sign in; if the browser is not on
//            the host machine, paste the callback address back and the host
//            forwards it to codex's loopback; the poller sees it finish) /
//            paste an OpenAI API key
//   Gemini — the Antigravity CLI's own Google sign-in on the host: open the
//            link, paste the code Google shows; the poller sees agy finish.
//            The one account is the machine's login, so this is also "sign in again".
// "Sign in again" renews a card's credentials in place (`accountId`); a new account that isn't active offers to become it.
// Backend: server/accounts.js + /__api/accounts (generic routes:
// /accounts/providers, POST /accounts {provider}, /accounts/login/*). Usage
// comes from the store's per-account 'account-usage' broadcasts. `initialAdd`
// opens the add flow straight away (#/accounts/add, the /mcp panel,
// SessionView's "sign in" button).
import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { toastSuccess } from '../../lib/toast.js';
import { confirmDialog } from '../../lib/confirm.js';
import { useStore, loadAccounts } from '../../lib/store.js';
import { UsageBar } from '../Usage.jsx';
import { untilTime } from '../../lib/time.js';
import { useT } from '../../lib/i18n.js';
import { Icon } from '../ChatIcon.jsx';
import { faWandMagicSparkles } from '@fortawesome/free-solid-svg-icons';
import { PROVIDERS, DEFAULT_PROVIDER, providerOf, mergeCatalog, TYPE_LABEL_KEYS, windowLabel, snapshotUsage } from '../../lib/providers.js';
import { Section, StatusPill, ErrorLine, BTN_SM, BTN_PRIMARY, BTN_DANGER, INPUT as FIELD } from './shared.jsx';
import { Badge } from '../ui/badge.jsx';
import { Checkbox } from '../ui/checkbox.jsx';
import { Tip } from '../ui/tooltip.jsx';

const INPUT = `${FIELD} mt-2 w-full`;
// Sign-ins a CLI on the host finishes by itself: the cockpit shows the link, takes what the browser gives back, and polls.
const POLLED_FLOW = {
  codex: { starting: 'codexStarting', verifying: 'codexVerifying', step1: 'codexStep1', step1b: 'codexStep1b', step2: 'codexStep2', placeholder: 'codexCallbackPlaceholder', hint: 'codexCallbackHint', done: 'codexDone', start: 'codexBrowser', body: 'codexAddBody' },
  gemini: { starting: 'geminiStarting', verifying: 'geminiVerifying', step1: 'geminiStep1', step1b: 'geminiStep1b', step2: 'geminiStep2', placeholder: 'geminiCodePlaceholder', hint: null, done: 'geminiDone', start: 'geminiBrowser', body: 'geminiAddBody' },
};
/** The host renews the account in place (`renewable`), or a dead login whose provider's browser sign-in IS its local login (gemini). */
export function canSignInAgain(account, usage, P) {
  if (account?.renewable) return true;
  const renews = P?.methods?.some((m) => m.id === 'browser' && m.type === P.localType) && account?.type === P.localType;
  return !!renews && !!usage && !usage.available && (usage.reason === 'http-401' || usage.reason === 'no-credentials');
}
// The filled action button: the one accent (primary) fill of the add flow.
const PRIMARY = `${BTN_PRIMARY} h-8 px-3 text-sm`;
const GHOST = BTN_SM;

/** The provider badge on a card: a coloured dot + the product name. Text, never colour alone. */
export function ProviderBadge({ provider, catalog }) {
  const t = useT();
  const p = (catalog || PROVIDERS)[provider] || PROVIDERS[DEFAULT_PROVIDER];
  return (
    <Tip label={t('launcher.account.providerBadge', { provider: p.label })}>
      <Badge variant="outline" className="h-5 text-foreground" data-provider={p.id}>
        <span className="inline-block h-2 w-2 rounded-full" style={{ background: p.dot || '#888' }} />
        {p.label}
      </Badge>
    </Tip>
  );
}

function StateBadge({ account, usage }) {
  const t = useT();
  const cooling = account.quarantineUntil && Date.parse(account.quarantineUntil) > Date.now();
  if (cooling) return <StatusPill status="error" label={t('launcher.account.coolingDown', { time: untilTime(account.quarantineUntil) })} />;
  if (usage?.available && usage.limitReached) return <StatusPill status="error" label={t('launcher.account.limitReached')} />;
  if (usage?.available && (usage.session?.pct ?? 0) >= 100) return <StatusPill status="error" label={t('launcher.account.atSessionLimit')} />;
  if (usage && !usage.available) {
    if (usage.reason === 'usage-throttled' || usage.reason === 'api-key') return usage.reason === 'api-key' ? <StatusPill status="ok" label={t('launcher.account.available')} /> : null;
    if (usage.reason === 'token-expired') return <StatusPill status="ok" label={t('launcher.account.available')} />; // gemini: agy renews its token on its next run
    const label = usage.reason === 'http-401' ? t('launcher.account.tokenInvalid')
      : usage.reason === 'http-403' ? t('launcher.account.usageNeedsRelogin') // token lacks user:profile scope — sessions still run
        : usage.reason === 'no-credentials' ? t('launcher.account.notSignedIn') : t('launcher.account.unavailable');
    return <StatusPill status="off" label={label} />;
  }
  return <StatusPill status="ok" label={t('launcher.account.available')} />;
}

function AccountCard({ account, usage, busy, catalog, onSetActive, onSetPool, onRemove, onSignIn }) {
  const t = useT();
  const provider = providerOf(account);
  const initial = ((account.label || '').trim()[0] || '?').toUpperCase();
  const typeKey = TYPE_LABEL_KEYS[account.type];
  return (
    <div data-account-card data-provider={provider} className={`mb-2 rounded-xl border p-3 ${account.active ? 'border-input bg-muted/50' : 'border-hair bg-panel'}`}>
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-chip text-[14px] font-medium text-fg">{initial}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium text-fg">{account.label}</span>
            <ProviderBadge provider={provider} catalog={catalog} />
            {account.active && <Badge variant="solid">{t('launcher.account.active')}</Badge>}
            <Badge variant="outline">{typeKey ? t(typeKey) : account.type}</Badge>
            <StateBadge account={account} usage={usage} />
          </div>
          {account.email || account.org || account.plan ? (
            <div className="mt-0.5 text-xs text-fgdim">{[account.email, account.org, account.plan].filter(Boolean).join(' · ')}</div>
          ) : account.type === 'oauth-token' ? (
            <div className="mt-0.5 text-xs text-fgdim">{t('launcher.account.browserToken')}</div>
          ) : null}
        </div>
      </div>
      <div className="mt-2 ps-12">
        {usage?.available && (usage.session || usage.week) ? (
          <>
            <UsageBar label={windowLabel(t, provider, 'session', usage.session)} win={usage.session} sub />
            <UsageBar label={windowLabel(t, provider, 'week', usage.week)} win={usage.week} sub />
          </>
        ) : (
          <div className="font-mono text-xs text-fgdim">
            {usage && !usage.available && usage.reason === 'api-key'
              ? t('launcher.account.apiKeyUsage')
              : usage && !usage.available && usage.reason === 'http-403'
                ? t('launcher.account.usageHidden')
                : usage && !usage.available && usage.reason === 'token-expired'
                  ? t('launcher.account.usageAfterRun', { provider: (catalog[provider] || PROVIDERS[provider])?.label })
                  : t('launcher.account.checkingUsage')}
          </div>
        )}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2 ps-12">
        {!account.active && (
          <button type="button" disabled={busy} onClick={() => onSetActive(account.id)} className={GHOST}>{t('launcher.account.setActive')}</button>
        )}
        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-fgdim">
          <Checkbox checked={!!account.pool} disabled={busy} onCheckedChange={(v) => onSetPool(account.id, v === true)} />
          {t('launcher.account.inPool')}
        </label>
        {canSignInAgain(account, usage, catalog[provider] || PROVIDERS[provider]) && (
          <button type="button" data-sign-in-again disabled={busy} onClick={() => onSignIn(account)} className={GHOST}>{t('launcher.account.signInAgain')}</button>
        )}
        <button type="button" disabled={busy} onClick={() => onRemove(account)} className={`${BTN_DANGER} ms-auto`}>
          {t('launcher.account.remove')}
        </button>
      </div>
    </div>
  );
}

// `footer`: the 3-line active/pool explainer — AUDIT2 moved it to the Advanced drawer.
export function AccountsFooter() {
  const t = useT();
  return (
    <p className="mt-2 px-1 text-xs leading-snug text-fgdim">
      <b>{t('launcher.account.footerActive')}</b> {t('launcher.account.footer1')} <b>{t('launcher.account.footerPool')}</b> {t('launcher.account.footer2')}
    </p>
  );
}

/** Provider chooser: one button per provider, the picked one filled. */
function ProviderPicker({ catalog, value, onChange }) {
  const t = useT();
  const ids = Object.keys(catalog);
  return (
    <div className="mt-2">
      <div className="text-xs text-fgdim">{t('launcher.account.providerLabel')}</div>
      <div role="radiogroup" aria-label={t('launcher.account.providerLabel')} className="mt-1 flex flex-wrap gap-2">
        {ids.map((id) => {
          const p = catalog[id];
          const on = id === value;
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={on}
              data-provider-choice={id}
              onClick={() => onChange(id)}
              className={`inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm tap coarse:min-h-9 ${on ? 'border-input bg-muted font-medium text-fg' : 'border-hair text-fgdim hover:bg-muted hover:text-fg'}`}
            >
              <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: p.dot || '#888' }} />
              {p.label}
            </button>
          );
        })}
      </div>
      <p className="mt-1 text-xs leading-snug text-fgdim">{t('launcher.account.providerHint')}</p>
    </div>
  );
}

export default function Accounts({ initialAdd = false, identity, onConnectAuto, footer = true }) {
  const t = useT();
  const { accounts, accountUsage } = useStore();
  const list = accounts?.accounts || [];
  const [catalog, setCatalog] = useState(PROVIDERS);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [addMode, setAddMode] = useState(initialAdd ? 'choose' : null); // null | 'choose' | 'auth' | 'paste'
  const [provider, setProvider] = useState(DEFAULT_PROVIDER);
  const [label, setLabel] = useState('');
  const [token, setToken] = useState('');
  const [auth, setAuth] = useState(null); // { id, provider, url, code?, state, error, renew? }
  const [code, setCode] = useState('');
  const pollRef = useRef(null);
  // The flow whose sign-in page was opened: one page per sign-in, also when its address arrives on a later poll.
  const openedRef = useRef(null);
  const openSignIn = (id, url) => {
    if (!url || openedRef.current === id) return;
    openedRef.current = id;
    try { window.open(url, '_blank', 'noopener'); } catch { /* the link on the card */ }
  };

  useEffect(() => { loadAccounts(); }, []);
  useEffect(() => { if (initialAdd) setAddMode('choose'); }, [initialAdd]);
  // The server's catalog wins over the local table (a new provider shows up
  // without a web change); old hosts without the route keep the local one.
  useEffect(() => {
    let alive = true;
    api.get('/accounts/providers').then((r) => { if (alive && r?.providers?.length) setCatalog(mergeCatalog(r.providers)); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const run = async (fn) => {
    setBusy(true); setErr('');
    try { await fn(); await loadAccounts(); } catch (e) { setErr(e?.message || String(e)); } finally { setBusy(false); }
  };
  const setActive = (id) => run(() => api.post('/accounts/active', { id }));
  const setPool = (id, pool) => run(() => api.post('/accounts/pool', { id, pool }));
  const remove = async (account) => {
    const local = account.type === (catalog[providerOf(account)] || PROVIDERS[providerOf(account)])?.localType;
    const ok = await confirmDialog({
      title: t('launcher.account.removeConfirmTitle', { name: account.label || t('launcher.account.thisAccount') }),
      body: t(local ? 'launcher.account.removeLocalBody' : 'launcher.account.removeConfirmBody'),
      confirmLabel: t('launcher.account.removeConfirm'),
      danger: true,
    });
    if (!ok) return;
    run(async () => { await api.post('/accounts/remove', { id: account.id }); toastSuccess(t('launcher.account.removedToast')); });
  };
  const resetAdd = () => { setAddMode(null); setLabel(''); setToken(''); setAuth(null); setCode(''); };
  // The host already made it active when its provider had none (`active` true); gemini's flow returns no `active` at all.
  const offerActivate = async (acc) => {
    if (!acc?.id || acc.active !== false) return;
    const ok = await confirmDialog({
      title: t('launcher.account.makeActiveTitle', { name: acc.label || t('launcher.account.thisAccount'), provider: (catalog[providerOf(acc)] || PROVIDERS[providerOf(acc)])?.label }),
      body: t('launcher.account.makeActiveBody'),
      confirmLabel: t('launcher.account.makeActiveConfirm'),
      cancelLabel: t('launcher.account.notNow'),
    });
    if (ok) await api.post('/accounts/active', { id: acc.id });
  };
  const add = () => run(async () => {
    const acc = await api.post('/accounts', { provider, label: label.trim() || undefined, token: token.trim() });
    resetAdd();
    await offerActivate(acc);
  });
  // The browser path. Claude: self-driven PKCE — mint the consent URL, open it,
  // exchange the pasted code. Codex / Gemini: a CLI on the host prints the URL
  // and finishes the sign-in itself; we poll until it reports done.
  // `renew`: the card whose "Sign in again" started this — its credentials are replaced in place.
  const startAuth = (prov = provider, renew = null) => run(async () => {
    const r = await api.post('/accounts/login/start', renew
      ? { provider: prov, accountId: renew.renewable ? renew.id : undefined }
      : { provider: prov, label: label.trim() || undefined });
    if (r?.state === 'error') throw new Error(r.error || t('launcher.account.startAuthError'));
    setProvider(prov); setAuth({ provider: prov, renew, ...r }); setCode(''); setAddMode('auth');
    openSignIn(r?.id, r?.url);
  });
  const submitCode = () => run(async () => {
    const r = await api.post('/accounts/login/code', { id: auth?.id, code: code.trim() });
    if (!r?.ok) { setAuth((a) => ({ ...(a || {}), state: 'error', error: r?.error || t('launcher.account.exchangeFailed') })); return; }
    // Codex: the host forwarded the callback; codex now exchanges the code and
    // exits — the poller below sees 'verifying' → 'done'. Claude: done here.
    if (POLLED_FLOW[auth?.provider]) { setAuth((a) => ({ ...(a || {}), state: 'verifying' })); setCode(''); return; }
    resetAdd();
    if (auth?.renew) toastSuccess(t('launcher.account.renewedToast'));
    else await offerActivate(r.account);
  });
  const pasteClip = async () => {
    try { const v = await navigator.clipboard.readText(); if (v) setCode(v.trim()); } catch { /* permission denied: the field is right there */ }
  };
  const cancelAuth = () => {
    if (auth?.id) api.post('/accounts/login/cancel', { id: auth.id }).catch(() => {});
    resetAdd();
  };
  // Codex / Gemini: the URL may arrive a moment after start, and the finish
  // happens on the host — poll the flow until it is done or failed.
  const flowText = POLLED_FLOW[auth?.provider] || null;
  const pollable = !!flowText && ['starting', 'awaiting', 'verifying'].includes(auth?.state);
  useEffect(() => {
    if (!pollable) { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } return undefined; }
    const tick = async () => {
      try {
        const r = await api.get(`/accounts/login/status?id=${encodeURIComponent(auth.id)}`);
        if (!r) return;
        // start() may have returned before the CLI printed the URL. `auth` here is the value of the render that
        // started this poll, so it cannot tell whether the page is open: openSignIn keeps that per flow.
        openSignIn(auth.id, r.url);
        setAuth((a) => ({ ...(a || {}), ...r }));
        if (r.state === 'done') {
          // Stop now: the next tick could land before the reset re-renders and ask to activate twice.
          if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
          toastSuccess(t(auth.renew ? 'launcher.account.renewedToast' : `launcher.account.${flowText.done}`));
          resetAdd();
          await loadAccounts();
          if (!auth.renew) run(() => offerActivate(r.account));
        }
      } catch { /* transient — keep polling */ }
    };
    pollRef.current = setInterval(tick, 2000);
    tick();
    return () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollable, auth?.id]);

  const P = catalog[provider] || PROVIDERS[DEFAULT_PROVIDER];
  const usageOf = (a) => accountUsage?.[a.id] || snapshotUsage(a);
  // Group by provider, in catalog order; a provider with no account gets one
  // explanatory line so "why can't my codex session start" is answered here.
  const groups = Object.keys(catalog).map((id) => ({ id, p: catalog[id], items: list.filter((a) => providerOf(a) === id) }));
  const present = groups.filter((g) => g.items.length);

  return (
    <Section id="claude" title={t('settings.connections.claude')}>
      <div className="mb-2 text-xs text-fgdim">{t('launcher.account.subtitle')}</div>
      <ErrorLine>{err}</ErrorLine>
      {present.map((g) => (
        <div key={g.id} data-provider-group={g.id} className="mb-3">
          {present.length > 1 && (
            <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-fg">
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: g.p.dot || '#888' }} />
              {t('launcher.account.groupHeading', { provider: g.p.label })}
            </div>
          )}
          {g.items.map((a) => (
            <AccountCard key={a.id} account={a} usage={usageOf(a)} busy={busy} catalog={catalog} onSetActive={setActive} onSetPool={setPool} onRemove={remove} onSignIn={(acc) => startAuth(providerOf(acc), acc)} />
          ))}
        </div>
      ))}
      {accounts && list.length === 0 && (
        <div className="mb-2 rounded-xl border border-hair bg-panel px-3 py-4 text-center text-sm text-fgdim">{t('launcher.account.emptyList')}</div>
      )}
      {accounts && list.length > 0 && groups.filter((g) => !g.items.length).map((g) => (
        <div key={g.id} data-provider-empty={g.id} className="mb-2 text-xs text-fgdim">{t('launcher.account.noneForProvider', { provider: g.p.label })}</div>
      ))}

      {addMode === null && (
        <div className="flex flex-wrap gap-2">
          <button type="button" data-add-account onClick={() => setAddMode('choose')} className="rounded-xl border border-dashed border-input px-3 py-2 text-sm text-fgdim hover:bg-muted hover:text-fg tap coarse:min-h-9">
            {t('launcher.account.addAccount')}
          </button>
          {identity && onConnectAuto && (
            <button type="button" onClick={onConnectAuto} className={BTN_SM}><Icon icon={faWandMagicSparkles} /> {t('setup.connectAuto')}</button>
          )}
        </div>
      )}

      {addMode === 'choose' && (
        <div className="rounded-xl border border-hair bg-panel p-3">
          <div className="text-sm font-medium text-fg">{t('launcher.account.addHeading')}</div>
          <ProviderPicker catalog={catalog} value={provider} onChange={setProvider} />
          <p className="mt-2 text-xs leading-snug text-fgdim" data-add-body={provider}>
            {!P.methods?.length ? t('launcher.account.localOnlyBody', { provider: P.label }) : POLLED_FLOW[provider] ? t(`launcher.account.${POLLED_FLOW[provider].body}`) : t('launcher.account.addBody')}
          </p>
          {/* a label names a NEW account; a provider whose sign-in is the machine's one login has nothing to name */}
          {!!P.methods?.length && !P.methods.some((m) => m.type === P.localType) && <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t('launcher.account.labelPlaceholder')} className={INPUT} />}
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {P.methods?.some((m) => m.id === 'browser') && (
              <button type="button" data-auth-browser disabled={busy} onClick={() => startAuth()} className={PRIMARY}>
                {POLLED_FLOW[provider] ? t(`launcher.account.${POLLED_FLOW[provider].start}`) : t('launcher.account.authBrowser')}
              </button>
            )}
            {P.methods?.some((m) => m.id === 'paste') && (
              <button type="button" data-auth-paste onClick={() => setAddMode('paste')} className={GHOST}>
                {provider === 'codex' ? t('launcher.account.codexPasteKey') : t('launcher.account.pasteInstead')}
              </button>
            )}
            <button type="button" onClick={resetAdd} className="ms-auto text-xs text-fgdim hover:text-fg">{t('launcher.account.cancel')}</button>
          </div>
        </div>
      )}

      {addMode === 'auth' && flowText && (
        <div className="rounded-xl border border-hair bg-panel p-3" data-login-flow={auth.provider} {...(auth.provider === 'codex' ? { 'data-codex-device-flow': '' } : {})} data-state={auth.state}>
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
            <ProviderBadge provider={auth.provider} catalog={catalog} />
            {auth.renew ? `${t('launcher.account.signInAgain')} · ${auth.renew.label}` : `${t('launcher.account.addAccountTitle')}${label ? ` · ${label}` : ''}`}
          </div>
          {auth.state === 'starting' && <p className="mt-1.5 text-xs text-fgdim">{t(`launcher.account.${flowText.starting}`)}</p>}
          {auth.state === 'verifying' && <p className="mt-1.5 text-xs text-fgdim">{t(`launcher.account.${flowText.verifying}`)}</p>}
          {auth.state === 'awaiting' && (
            <>
              <ol className="mt-1.5 ms-4 list-decimal text-xs leading-relaxed text-fgdim">
                <li>
                  {t(`launcher.account.${flowText.step1}`)}
                  {auth.url && <> — <a href={auth.url} target="_blank" rel="noreferrer" className="text-info underline">{t('launcher.account.openSignIn')}</a></>}
                  {t(`launcher.account.${flowText.step1b}`)}
                </li>
                <li>{t(`launcher.account.${flowText.step2}`)}</li>
              </ol>
              {/* a long address is hard to place in a small field on a phone: the Paste button is the setup card's (OAuthCodeStep) */}
              <div className="flex items-center gap-2">
                <input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && code.trim() && !busy) submitCode(); }}
                  placeholder={t(`launcher.account.${flowText.placeholder}`)}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoFocus
                  dir="ltr"
                  data-codex-callback
                  className={`${INPUT} min-w-0 flex-1 font-mono text-xs`}
                />
                {navigator.clipboard?.readText && (
                  <button type="button" data-paste-callback onClick={pasteClip} className={`${GHOST} mt-2 coarse:min-h-11`}>{t('setup.oauth.paste')}</button>
                )}
              </div>
              {flowText.hint && <p className="mt-1.5 text-xs text-fgdim">{t(`launcher.account.${flowText.hint}`)}</p>}
            </>
          )}
          {auth.state === 'error' && <p className="mt-1.5 text-xs text-err">{auth.error || t('launcher.account.startAuthError')}</p>}
          <div className="mt-2.5 flex items-center gap-2">
            {auth.state === 'awaiting' && <button type="button" disabled={busy || !code.trim()} onClick={submitCode} className={PRIMARY}>{busy ? t('launcher.account.finishing') : t('launcher.account.finish')}</button>}
            {auth.state === 'error' && <button type="button" disabled={busy} onClick={() => startAuth(auth.provider, auth.renew)} className={PRIMARY}>{t(`launcher.account.${flowText.start}`)}</button>}
            <button type="button" onClick={cancelAuth} className="text-xs text-fgdim hover:text-fg coarse:min-h-11">{t('launcher.account.cancel')}</button>
          </div>
        </div>
      )}

      {addMode === 'auth' && !flowText && (
        <div className="rounded-xl border border-hair bg-panel p-3">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
            <ProviderBadge provider="claude" catalog={catalog} />
            {auth?.renew ? `${t('launcher.account.signInAgain')} · ${auth.renew.label}` : `${t('launcher.account.addAccountTitle')}${label ? ` · ${label}` : ''}`}
          </div>
          <ol className="mt-1.5 ms-4 list-decimal text-xs leading-relaxed text-fgdim">
            <li>
              {t('launcher.account.step1a')}
              {auth?.url && <> — <a href={auth.url} target="_blank" rel="noreferrer" className="text-info underline">{t('launcher.account.openSignIn')}</a></>}
              {t('launcher.account.step1b')}
            </li>
            <li>{t('launcher.account.step2')}</li>
          </ol>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && code.trim() && !busy) submitCode(); }}
            placeholder={t('launcher.account.codePlaceholder')}
            spellCheck={false}
            autoFocus
            className={`${INPUT} font-mono text-xs`}
          />
          {auth?.state === 'error' && <p className="mt-1.5 text-xs text-err">{auth.error || t('launcher.account.exchangeFailedRetry')}</p>}
          <div className="mt-2.5 flex items-center gap-2">
            <button type="button" disabled={busy || !code.trim()} onClick={submitCode} className={PRIMARY}>{busy ? t('launcher.account.finishing') : t('launcher.account.finish')}</button>
            <button type="button" onClick={cancelAuth} className="text-xs text-fgdim hover:text-fg coarse:min-h-11">{t('launcher.account.cancel')}</button>
          </div>
        </div>
      )}

      {addMode === 'paste' && (
        <div className="rounded-xl border border-hair bg-panel p-3" data-paste-flow data-provider={provider}>
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
            <ProviderBadge provider={provider} catalog={catalog} />
            {provider === 'codex' ? t('launcher.account.codexPasteTitle') : t('launcher.account.pasteTitle')}
          </div>
          {provider === 'codex' ? (
            <p className="mt-1 text-xs leading-snug text-fgdim">{t('launcher.account.codexPasteBody')}</p>
          ) : (
            <p className="mt-1 text-xs leading-snug text-fgdim">
              {t('launcher.account.pasteBodyA')} <code className="rounded bg-chip px-1 font-mono">claude setup-token</code> {t('launcher.account.pasteBodyB')}{' '}
              <code className="font-mono">sk-ant-oat…</code> {t('launcher.account.pasteBodyC')}
            </p>
          )}
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t('launcher.account.labelPlaceholder')} className={INPUT} />
          <input value={token} onChange={(e) => setToken(e.target.value)} placeholder={P.pasteHint || 'sk-…'} spellCheck={false} className={`${INPUT} font-mono text-xs`} dir="ltr" />
          <div className="mt-2.5 flex items-center gap-2">
            <button type="button" disabled={busy || !token.trim()} onClick={add} className={PRIMARY}>{busy ? t('launcher.account.finishing') : t('launcher.account.addAccountBtn')}</button>
            <button type="button" onClick={() => setAddMode('choose')} className="text-xs text-fgdim hover:text-fg coarse:min-h-11">{t('launcher.account.back')}</button>
          </div>
        </div>
      )}

      {footer && <AccountsFooter />}
    </Section>
  );
}
