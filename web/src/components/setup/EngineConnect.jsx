// Connect an AI engine — Claude, Codex and Gemini as EQUAL choices, side by side:
// same card, same numbered steps, same primary button, same live state. Used by
// the chat's setup card, the Setup screen and the wizard, so a person who only
// has one of them is never pushed to another.
//
//   card     title · 3 numbered steps (the current one is highlighted) ·
//            ONE primary button · "use a token instead" · live state / failure
//   states   not installed → one Install button (Gemini: a link) and no steps yet;
//            connecting → waiting + what to do; failed → reason + Try again;
//            connected → green "<name> is connected"
// An engine already connected does not hide the other one: it stays a normal
// card, with a quiet "optional" line.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../lib/i18n.js';
import { Icon } from '../ChatIcon.jsx';
import * as setupApi from '../../lib/setup-api.js';
import OAuthCodeStep from './OAuthCodeStep.jsx';
import { BTN, BTN2, ErrorBox, Spinner } from './shared.jsx';
import { Badge } from '../ui/badge.jsx';
import { cn } from '../../lib/utils.js';
import { faCheck, faRotateRight } from '@fortawesome/free-solid-svg-icons';

export const ENGINE_SPECS = [
  { id: 'claude', name: 'Claude', flow: 'pkce', cli: 'Claude Code' },
  { id: 'codex', name: 'Codex', flow: 'codex', cli: 'Codex' },
  // agy has no one-line install: the card links to its own getting-started page (the address agy's help prints).
  { id: 'gemini', name: 'Gemini', flow: 'gemini', token: false, installUrl: 'https://antigravity.google/docs/getting-started.md' },
];
export const ENGINE_CAP_IDS = ENGINE_SPECS.map((e) => e.id);

/** A setup overview → {claude, codex, gemini}: each engine's capability row (or null). */
export const enginesFrom = (overview) => Object.fromEntries(ENGINE_CAP_IDS.map((id) => [id, overview?.capabilities?.find((c) => c.id === id) || null]));

/** {claude, codex, gemini} → true when at least one engine can run (pure; the Setup screen and tests use it). */
export const anyEngineConnected = (engines) => ENGINE_SPECS.some((e) => !!engines?.[e.id]?.ok);

const INSTALL_POLL_MS = 2000;

/** One button that installs the engine's CLI on the host. The host keeps the state, so a reload picks it up again. */
function InstallStep({ spec, onChanged }) {
  const t = useT();
  const [view, setView] = useState(null); // {state: 'idle'|'running'|'failed'|'done', error, command}
  const running = view?.state === 'running';
  const changedRef = useRef(onChanged);
  changedRef.current = onChanged;
  useEffect(() => {
    let live = true;
    const load = () => setupApi.engineInstall(spec.id).then((v) => {
      if (!live) return;
      setView(v);
      if (v.state === 'done') changedRef.current?.();
    }).catch(() => {});
    load();
    // Not only after a click: the host can install the CLI by itself, and a person can do it in a terminal.
    const id = setInterval(load, INSTALL_POLL_MS);
    return () => { live = false; clearInterval(id); };
  }, [spec.id]);
  const start = async () => {
    setView((v) => ({ ...v, state: 'running', error: null }));
    try { setView(await setupApi.startEngineInstall(spec.id)); } catch (e) { setView((v) => ({ ...v, state: 'failed', error: e.message })); }
  };
  if (running) return <Spinner>{t('setup.engine.install.running', { name: spec.cli })}</Spinner>;
  return (
    <>
      <p className="text-xs leading-snug text-fgdim">{t('setup.engine.install.body', { name: spec.cli })}</p>
      <ErrorBox err={view?.state === 'failed' ? t(view.reason === 'memory' ? 'setup.engine.install.memory' : 'setup.engine.install.failed') : null} />
      <button type="button" onClick={start} className={`${BTN} mt-3`}>{view?.state === 'failed' ? t('setup.engine.install.retry') : t('setup.engine.install.button', { name: spec.cli })}</button>
      {view?.command && (
        <details className="mt-3 text-xs text-fgdim">
          <summary className="cursor-pointer coarse:min-h-11">{t('setup.engine.install.manual')}</summary>
          {view.error && <p dir="ltr" className="mt-1.5 break-words text-err">{view.error}</p>}
          <code dir="ltr" className="mt-1.5 block break-all rounded-md border border-hair bg-muted px-2 py-1.5 font-mono select-all">{view.command}</code>
          <button type="button" onClick={onChanged} className={`${BTN2} mt-2`}><Icon icon={faRotateRight} /> {t('setup.engine.recheck')}</button>
        </details>
      )}
    </>
  );
}

function EngineCard({ spec, cap, others, renew, sessionId, owner, onChanged, onDone }) {
  const t = useT();
  const [phase, setPhase] = useState('idle'); // idle | waiting | error — from the OAuth step
  const ok = !!cap?.ok && !renew; // the host still counts an expired sign-in as connected
  const cli = cap?.data?.cli !== false || !!cap?.data?.autoInstall;
  const step = ok ? 4 : phase === 'waiting' ? 2 : phase === 'error' ? 1 : 1;
    return (
    <section data-engine={spec.id} data-connected={ok ? 'true' : 'false'} className="flex min-w-0 flex-col rounded-lg border border-hair bg-panel px-4 py-4">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-medium text-fg">{t(`setup.engine.${spec.id}.connect`)}</h3>
        {ok && <Badge status="ok" className="ms-auto"><Icon icon={faCheck} /> {t('setup.engine.connected', { name: spec.name })}</Badge>}
      </div>
      <div className="mt-0.5 text-xs text-fgdim">{t(`setup.engine.${spec.id}.sub`)}</div>
      {!ok && (
        <>
          {cli && <ol className="mt-3 flex flex-col gap-1.5">
            {[1, 2, 3].map((n) => (
              <li key={n} className={`flex items-start gap-2 text-xs leading-snug ${n === step ? 'font-medium text-fg' : 'text-fgdim'}`}>
                <span className={`mt-px inline-flex size-[18px] shrink-0 items-center justify-center rounded-full border text-2xs font-medium tabular-nums ${n === step ? 'border-foreground bg-foreground text-background' : n < step ? 'border-transparent bg-ok text-white' : 'border-input text-fgdim'}`}>
                  {n < step ? <Icon icon={faCheck} /> : n}
                </span>
                <span>{t(`setup.engine.${spec.id}.step${n}`)}</span>
              </li>
            ))}
          </ol>}
          <div className={cli ? 'mt-auto pt-3' : 'pt-3'}>
            {!cli && spec.cli ? <InstallStep spec={spec} onChanged={onChanged} /> : !cli ? (
              <>
                <p className="text-xs leading-snug text-fgdim">{t(`wizard.${spec.id}.noCli`)}</p>
                <a href={spec.installUrl} target="_blank" rel="noopener noreferrer" dir="ltr" className="mt-1.5 block break-all text-xs text-info underline">{spec.installUrl}</a>
                <button type="button" onClick={onChanged} className={`${BTN2} mt-2`}><Icon icon={faRotateRight} /> {t('setup.engine.recheck')}</button>
              </>
            ) : (
              <OAuthCodeStep
                capability={spec.id}
                manual={{ kind: 'oauth', flow: spec.flow, token: spec.token !== false }}
                sessionId={sessionId}
                owner={owner}
                accountId={renew?.renewable ? renew.accountId : undefined}
                signInLabel={t(`setup.engine.${spec.id}.connect`)}
                neutral
                onPhase={setPhase}
                onDone={(r) => { onChanged?.(); onDone?.(spec.id, r); }}
              />
            )}
          </div>
          {others && <div className="mt-2 text-xs text-fgdim">{t('setup.engine.have', { name: others })}</div>}
        </>
      )}
    </section>
  );
}

/**
 * Every engine, side by side. `engines` ({claude, codex, gemini}: {ok, data:{cli}}) may be
 * passed in (the Setup screen already holds them); otherwise this polls the host
 * itself, so a sign-in that finishes in another window turns the card green.
 * `only` = one engine. `needs` = the engine of the session that asks. `renew` = the account whose sign-in stopped working: {accountId, renewable}.
 */
export default function EngineConnect({ engines: given, onChanged, onDone, sessionId, owner, intro = true, only, needs, renew }) {
  const t = useT();
  const [own, setOwn] = useState(null);
  const poll = !given;
  const refresh = useCallback(async () => {
    try {
      setOwn(enginesFrom(await setupApi.overview()));
    } catch { /* keep the last view */ }
  }, []);
  useEffect(() => {
    if (!poll) return undefined;
    refresh();
    const id = setInterval(refresh, 3000);
    return () => clearInterval(id);
  }, [poll, refresh]);
  const changedRef = useRef(onChanged);
  changedRef.current = onChanged;
  const changed = useCallback(() => { if (poll) refresh(); changedRef.current?.(); }, [poll, refresh]);
  const engines = given || own;
  const others = (id) => ENGINE_SPECS.filter((o) => o.id !== id && engines?.[o.id]?.ok).map((o) => o.name).join(', ');
  // A session that needs its own engine gets no choice, unless this is the first engine on this host.
  const single = only || (needs && others(needs) ? needs : null);
  const specs = single ? ENGINE_SPECS.filter((e) => e.id === single) : ENGINE_SPECS;
  return (
    <div>
      {intro && !single && <p className="mb-3 text-sm leading-relaxed text-fgdim">{t('setup.engine.intro')}</p>}
      <div className={cn('grid gap-3', !single && 'sm:grid-cols-2 xl:grid-cols-3')}>
        {specs.map((spec) => (
          <EngineCard
            key={spec.id}
            spec={spec}
            cap={engines?.[spec.id]}
            renew={renew}
            others={!single && others(spec.id)}
            sessionId={sessionId}
            owner={owner}
            onChanged={changed}
            onDone={onDone}
          />
        ))}
      </div>
    </div>
  );
}
