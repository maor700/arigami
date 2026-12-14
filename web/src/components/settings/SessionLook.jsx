// Settings › Customization: how sessions look and read. What the rows show and their order, the full summary, the background
// call that writes the names and the summaries, and its texts.
import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { engineLabel, engineOptions, modelOptionsFor } from '../../lib/engines.js';
import { useModels } from '../../lib/models.js';
import { setPrefs, usePrefs } from '../../lib/prefs.js';
import { openRowLook } from '../../lib/rowLook.js';
import { useStoreValue } from '../../lib/store.js';
import { toastError } from '../../lib/toast.js';
import { useT } from '../../lib/i18n.js';
import { NativeSelect } from '../EngineToggle.jsx';
import { isListed } from '../rail/layout.js';
import { sessionTitle } from '../session-state/index.js';
import { Button } from '../ui/button.jsx';
import { BlockEditor } from './Instructions.jsx';
import { BTN_SM, Field, Section, Segmented, Toggle } from './shared.jsx';

/** The texts that this page edits. The expert list of instructions leaves them out. */
export const SESSION_BLOCKS = ['session-title', 'session-brief', 'turn-outcome'];

export function SessionRows() {
  const t = useT();
  const { listOrder, briefFields } = usePrefs();
  return (
    <>
      <Section id="session-rows" title={t('look.rows')} first>
        <Field label={t('row.look')} hint={t('row.lookHint')}><Button variant="outline" size="sm" data-open-rows onClick={openRowLook}>{t('look.edit')}</Button></Field>
        <Field label={t('look.order')} hint={t('look.orderHint')}>
          <Segmented value={listOrder} onChange={(v) => setPrefs({ listOrder: v })} options={[{ value: 'manual', label: t('look.order.manual') }, { value: 'status', label: t('look.order.status') }]} />
        </Field>
      </Section>
      <Section id="summary" title={t('look.summary')}>
        <p className="mb-1 text-xs text-fgdim">{t('look.summaryHint')}</p>
        {Object.keys(briefFields).map((k) => (
          <Field key={k} label={t(`brief.${k}`)}><Toggle data-brief-field={k} on={briefFields[k]} onChange={(v) => setPrefs({ briefFields: { ...briefFields, [k]: v } })} /></Field>
        ))}
      </Section>
    </>
  );
}

/** The engine, the model and the off switch of the background call. Admins only: it spends the host's quota. */
export function BackgroundCall() {
  const t = useT();
  const models = useModels();
  const [cfg, setCfg] = useState(null);
  const fail = (e) => toastError(t('rail.couldntSave', { msg: e?.message || e }));
  useEffect(() => { api.get('/config/brief').then((r) => setCfg(r.brief || {}), fail); }, []);
  if (!cfg) return null;
  const on = cfg.enabled !== false;
  const save = (patch) => api.post('/config/brief', { enabled: on, engine: cfg.engine || null, model: cfg.model || null, ...patch }).then((r) => setCfg(r.brief), fail);
  return (
    <Section id="background-call" title={t('look.background')}>
      <Field label={t('look.backgroundOn')} hint={t('look.backgroundHint')}><Toggle data-brief-enabled on={on} onChange={(v) => save({ enabled: v })} /></Field>
      {on && (
        <Field label={t('look.backgroundEngine')} hint={t('look.backgroundEngineHint')}>
          <span className="flex flex-wrap items-center gap-2">
            <NativeSelect data-brief-engine aria-label={t('rail.engine')} value={cfg.engine || ''} onChange={(e) => save({ engine: e.target.value || null, model: null })}>
              <option value="">{t('look.engineAuto')}</option>
              {engineOptions().map((o) => <option key={o.value} value={o.value}>{engineLabel(o.value)}</option>)}
            </NativeSelect>
            {cfg.engine && (
              <NativeSelect data-brief-model aria-label={t('rail.model')} value={cfg.model || ''} onChange={(e) => save({ model: e.target.value || null })}>
                <option value="">{t('look.modelSmall')}</option>
                {modelOptionsFor(cfg.engine, models.models).filter((m) => m.value).map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                {cfg.model && !modelOptionsFor(cfg.engine, models.models).some((m) => m.value === cfg.model) && <option value={cfg.model}>{cfg.model}</option>}
              </NativeSelect>
            )}
          </span>
        </Field>
      )}
    </Section>
  );
}

const WHY_NOT = { 'no-quota': 'look.try.noQuota', 'no-delta': 'look.try.nothing' };

// One run of the text as it stands in the editor, on a session of the owner. Nothing is saved.
function Try({ id, text, session }) {
  const t = useT();
  const [out, setOut] = useState(null); // {busy} | {error} | {result}
  const run = async () => {
    setOut({ busy: true });
    try {
      const r = await api.post('/prompts/try', { session: session.id, texts: { [id]: text } });
      setOut(r.skipped ? { error: t(WHY_NOT[r.skipped] || 'look.try.refused') } : { result: r });
    } catch (e) {
      setOut({ error: e?.message || String(e) });
    }
  };
  const r = out?.result;
  return (
    <>
      <button type="button" data-try={id} disabled={!session || out?.busy} onClick={run} className={BTN_SM}>{out?.busy ? t('look.try.busy') : t('look.try')}</button>
      {out?.error && <span className="basis-full text-xs text-err">{out.error}</span>}
      {r && (
        <div data-try-result className="basis-full rounded-md border border-hair bg-bg p-2 text-xs text-fgdim">
          {id === 'session-title' && <div dir="auto" className="text-sm text-fg">{r.title}</div>}
          {id === 'session-brief' && ['now', 'tldr', 'goal', 'done', 'decided', 'open', 'next'].filter((k) => r.brief?.[k]?.length).map((k) => (
            <div key={k} className="mt-1 first:mt-0"><span>{t(`brief.${k}`)}: </span><span dir="auto" className="text-fg">{[].concat(r.brief[k]).join(' · ')}</span></div>
          ))}
          <div className="mt-1.5">{engineLabel(r.engine)} · <bdi>{r.model}</bdi> · {t('look.try.seconds', { n: (r.ms / 1000).toFixed(1) })}</div>
        </div>
      )}
    </>
  );
}

export function SessionPrompts() {
  const t = useT();
  const sessions = useStoreValue((s) => s.sessions);
  const openId = useStoreValue((s) => s.openSessionId);
  const [blocks, setBlocks] = useState(null);
  const [picked, setPicked] = useState('');
  const load = () => api.get('/prompts').then((r) => setBlocks(SESSION_BLOCKS.map((id) => (r.blocks || []).find((b) => b.id === id)).filter(Boolean)), (e) => toastError(e?.message || String(e)));
  useEffect(() => { load(); }, []);
  const some = sessions.filter((s) => !s.archived && isListed(s));
  const session = some.find((s) => s.id === (picked || openId)) || some[0];
  return (
    <Section id="session-prompts" title={t('look.prompts')}>
      <p className="mb-2 text-xs text-fgdim">{t('look.promptsHint')}</p>
      {some.length > 0 && (
        <Field label={t('look.tryOn')} hint={t('look.tryOnHint')}>
          <NativeSelect data-try-session value={session.id} onChange={(e) => setPicked(e.target.value)} className="max-w-64">
            {some.map((s) => <option key={s.id} value={s.id}>{sessionTitle(s)}</option>)}
          </NativeSelect>
        </Field>
      )}
      <div className="mt-2 rounded-lg border border-hair px-3 py-1">
        {(blocks || []).map((b) => (
          <BlockEditor key={b.id} block={{ ...b, title: t(`look.prompt.${b.id}`), description: t(`look.prompt.${b.id}.hint`) }} onSaved={load} extra={b.id === 'turn-outcome' ? undefined : (text) => <Try id={b.id} text={text} session={session} />} />
        ))}
      </div>
    </Section>
  );
}
