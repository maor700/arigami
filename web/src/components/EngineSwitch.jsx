// The engine part of the composer's menu: which engine runs this session, and the step that moves it to another one
// (GET / POST /sessions/:id/engine).
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { useT } from '../lib/i18n.js';
import { ENGINE_IDS, engineLabel, normalizeEngine } from '../lib/engines.js';
import { untilTime } from '../lib/time.js';
import { ConnectEngine } from './EngineNotice.jsx';
import { Button } from './ui/index.js';

const REASONS = ['working', 'waiting', 'switching', 'restricted', 'asks-first', 'not-connected'];

/** What the host says about each engine for this session, read again each time the menu opens or the session changes state. */
export function useEngineChoices(session, open, version = 0) {
  const [info, setInfo] = useState(null);
  const load = useCallback(() => {
    api.get(`/sessions/${session.id}/engine`).then(setInfo).catch(() => setInfo(null));
  }, [session.id]);
  useEffect(() => { if (open) load(); }, [open, load, session.engine, session.claude?.state, session.action, session.switchingEngine, version]);
  return info;
}

const choiceOf = (info, engine) => info?.engines?.find((e) => e.engine === engine) || { engine, status: 'ready' };

/** The menu rows: an engine that cannot be used now says so, and still opens its step. */
export function engineOptionsFor(session, info, t) {
  const current = normalizeEngine(session.engine);
  return ENGINE_IDS.map((value) => {
    const c = choiceOf(info, value);
    const desc = value === current ? null
      : c.status === 'not-connected' ? t('rail.engine.notConnected')
        : c.status === 'refused' ? t('rail.engine.cannotRun')
          : c.status === 'no-quota' ? quotaText(c, t)
            : c.returns ? t('rail.engine.ranHere') : null;
    return { value, label: engineLabel(value), desc, selected: value === current };
  });
}

function quotaText(choice, t) {
  const left = untilTime(choice.resetAt);
  return left && left !== 'now' ? t('rail.engine.noQuotaUntil', { time: left }) : t('rail.engine.noQuota');
}

/** The step after an engine was picked: what goes over, or why it cannot and what to do about it. */
export function EngineSwitchStep({ session, info, engine, onClose, onConnected }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(null);
  const name = engineLabel(engine);
  const choice = choiceOf(info, engine);
  const code = busy ? null : failed?.code || info?.blocked?.code || choice.code;
  const title = t('rail.engine.confirm', { engine: name });
  const running = (session.bg || []).filter((b) => b.status === 'running').length;

  const go = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await api.post(`/sessions/${session.id}/engine`, { engine });
      onClose();
    } catch (e) {
      setFailed({ code: e?.body?.code, text: e?.body?.error || e?.message || String(e) });
    }
    setBusy(false);
  };

  if (code || failed) {
    return (
      <div className="p-2" role="alertdialog" aria-label={title} data-engine-refused={code || 'failed'}>
        <p className="text-sm font-medium text-foreground">{t('rail.engine.notNow', { engine: name })}</p>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground" dir="auto">
          {REASONS.includes(code) ? t(`rail.engine.why.${code}`, { engine: name, now: engineLabel(session.engine) }) : failed?.text}
        </p>
        <div className="mt-3 flex justify-end gap-2">
          <Button autoFocus variant="outline" size="sm" onClick={onClose}>{t('rail.engine.back')}</Button>
          {code === 'not-connected' && (
            <ConnectEngine engine={engine} variant="primary" onDone={() => { setFailed(null); onConnected?.(); }} />
          )}
          {!code && <Button variant="primary" size="sm" onClick={go}>{t('rail.engine.again')}</Button>}
        </div>
      </div>
    );
  }
  return (
    <div className="p-2" role="alertdialog" aria-label={title}>
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        {choice.returns ? t('rail.engine.goesBack', { engine: name }) : t('rail.engine.goesOver', { n: info?.lastTurns ?? 6 })}{' '}
        {t('rail.engine.staysBehind')}
      </p>
      {choice.status === 'no-quota' && <p className="mt-1.5 text-xs leading-relaxed text-warn" data-engine-quota>{quotaText(choice, t)} {t('rail.engine.quotaNote', { engine: name })}</p>}
      {running > 0 && <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground" data-engine-bg>{t('rail.engine.stopsBackground', { n: running })}</p>}
      <div className="mt-3 flex items-center justify-end gap-2">
        {busy && <span role="status" className="me-auto flex items-center gap-1.5 text-xs text-muted-foreground"><span className="host-spinner size-3" />{t('rail.engine.preparing')}</span>}
        <Button variant="outline" size="sm" onClick={onClose}>{busy ? t('rail.engine.hide') : t('rail.cancelBtn')}</Button>
        <Button autoFocus variant="primary" size="sm" data-engine-confirm disabled={busy} onClick={go}>{t('rail.engine.continueWith', { engine: name })}</Button>
      </div>
    </div>
  );
}

/** The line in the chat where another engine took over. */
export function EngineSwitchLine({ event }) {
  const t = useT();
  const passed = event.returns ? 'returned' : event.summary ? 'summary' : event.lastTurns ? 'all' : null;
  return (
    <div role="separator" data-engine-switch={event.to} className="my-5 flex items-center gap-3 text-xs text-[var(--term-dim)]">
      <span className="h-px flex-1 bg-[var(--term-border)]" />
      <span className="text-center">
        {t('chat.engineSwitch', { engine: engineLabel(event.to) })}
        {passed && <> · {t(`chat.engineSwitch.${passed}`, { n: event.lastTurns })}</>}
      </span>
      <span className="h-px flex-1 bg-[var(--term-border)]" />
    </div>
  );
}
