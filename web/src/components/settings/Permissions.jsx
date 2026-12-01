// Settings › Permissions — the library of named profiles (server/session-profile.ts, profile-api.ts) and where they apply.
// One session's own permissions are on the session (its Restricted badge). Only an admin person writes here; the host
// checks it. Sessions without a profile are Full and nothing here touches them.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { confirmDialog } from '../../lib/confirm.js';
import { toast, toastError } from '../../lib/toast.js';
import { Badge, Button, Input } from '../ui/index.js';
import { NativeSelect } from '../EngineToggle.jsx';
import { allowing, BLANK, BlockedRow, errOf, ProfileEditor, RestartCard, specOf, Trial, usePermissionData } from '../permissions/ProfileEditor.jsx';
import { FoldersSection } from '../permissions/Folders.jsx';
import { ErrorLine, Field, LIST, ROW, Section, Segmented, SettingCard } from './shared.jsx';

export default function Permissions({ section = '' }) {
  const t = useT();
  const { data, error: loadError, load, setStore } = usePermissionData();
  const store = data?.store;
  const [fromError, setError] = useState('');
  const error = loadError || fromError;
  const [edit, setEdit] = useState(null); // { id, draft, isNew }
  const [trial, setTrial] = useState(null); // { id, adjust? }
  const [newId, setNewId] = useState('');
  const [blocked, setBlocked] = useState({ of: '', list: [] });
  const [places, setPlaces] = useState({ folder: [], agent: [], trigger: [] });
  useEffect(() => {
    const list = (r, k) => (Array.isArray(r) ? r : r?.[k] || []);
    Promise.all([api.get('/folders').catch(() => []), api.get('/agents').catch(() => []), api.get('/triggers').catch(() => [])]).then(([f, a, g]) => setPlaces({
      folder: list(f, 'folders').map((x) => ({ id: x.id, label: x.name || x.id })),
      agent: list(a, 'agents').map((x) => ({ id: x.slug, label: `${x.emoji || ''} ${x.name || x.slug}`.trim() })),
      trigger: list(g, 'triggers').map((x) => ({ id: x.id, label: [x.name || x.id, x.schedule?.value].filter(Boolean).join(' · ') })),
    }));
  }, []);
  const loadBlocked = useCallback(() => api.get(`/session-profiles/blocked?profile=${encodeURIComponent(blocked.of)}`).then((r) => setBlocked((b) => ({ ...b, list: r.blocked }))).catch((e) => setError(errOf(e))), [blocked.of]);
  useEffect(() => { loadBlocked(); }, [loadBlocked]);
  // "Save as profile" from a session: #/settings/permissions/from-<session id>
  useEffect(() => {
    if (!section.startsWith('from-')) return;
    api.get(`/session-profiles/from?session=${encodeURIComponent(section.slice(5))}`)
      .then((r) => setEdit({ id: '', isNew: true, draft: { ...BLANK, ...r.spec } })).catch((e) => setError(errOf(e)));
  }, [section]);
  useEffect(() => { setNewId(''); }, [edit?.draft]);
  const all = useMemo(() => ({ ...store?.builtin, ...store?.profiles }), [store]);
  const builtin = (id) => !!store?.builtin?.[id] && !store?.profiles?.[id];

  const put = async (profiles, attach = store.attach || {}) => {
    const r = await api.put('/session-profiles', { profiles, attach });
    setStore(r);
    toast(r.changed ? t('perm.savedChanged', { n: r.changed }) : t('perm.saved'));
  };
  const bind = async (key, id) => {
    const { [key]: _, ...rest } = store.attach || {};
    try { await put(store.profiles, id ? { ...rest, [key]: id } : rest); } catch (e) { toastError(errOf(e)); }
  };
  const startFrom = (template) => setEdit({ id: '', isNew: true, template, draft: { ...BLANK, ...data.catalog.templates[template] } });
  const save = async (id, d) => {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) return toastError(t('perm.badId'));
    if (edit.isNew && all[id]) return toastError(t('perm.exists', { id }));
    const spec = specOf(d, data.actions);
    try { await put({ ...store.profiles, [id]: { ...spec, name: spec.name || id } }); setEdit(null); load(); } catch (e) { toastError(errOf(e)); }
    return undefined;
  };
  const remove = async (id) => {
    const n = store.usage?.[id] || 0;
    if (Object.values(store.attach || {}).includes(id)) return toastError(t('perm.attached'));
    if (!(await confirmDialog({ title: t('perm.deleteTitle', { name: all[id].name || id }), body: n ? t('perm.deleteUsed', { n }) : '', confirmLabel: t('perm.delete'), cancelLabel: t('perm.cancel'), danger: true }))) return undefined;
    const { [id]: _, ...rest } = store.profiles;
    try { await put(rest); setEdit(null); } catch (e) { toastError(errOf(e)); }
    return undefined;
  };
  const allowLabel = (e) => t(store.profiles[trial?.id] && !allowing(store.profiles[trial.id], e) ? 'perm.blocked.open' : 'perm.blocked.allow');
  // a trial of unsaved changes: they stay in the editor, and on the trial, until the profile is saved
  const allowInDraft = (e) => {
    const n = allowing(trial.adjust, e);
    if (!n) return setTrial(null);
    trial.set(n);
    setTrial({ ...trial, adjust: n });
    return api.put('/session-profiles/session', { session: e.session, spec: n }).then(() => toast(t('perm.allowedNow', { tool: e.tool }))).catch((x) => toastError(errOf(x)));
  };
  const allow = async (e, opening) => {
    const id = e.profileId;
    const next = store.profiles[id] && allowing(store.profiles[id], e);
    if (next) { try { await put({ ...store.profiles, [id]: next }); toast(t('perm.allowedNow', { tool: e.tool })); } catch (x) { toastError(errOf(x)); } } else if (store.profiles[id]) { opening?.(); setEdit({ id, draft: { ...store.profiles[id], id }, isNew: false }); }
  };

  // a blocked call in the list of all sessions: allowed in the profile it came from, for every session on it
  const allowInLibrary = async (e) => {
    const p = store.profiles[e.by];
    const next = allowing(p, e);
    if (!next) { setEdit({ id: e.by, draft: { ...p, id: e.by }, isNew: false }); return; }
    if (JSON.stringify(next) === JSON.stringify(p)) { toast(t('perm.blocked.already', { name: p.name || e.by })); return; }
    if (!(await confirmDialog({ title: t('perm.ses.updateTitle', { name: p.name || e.by }), body: t('perm.affects', { n: store.usage?.[e.by] || 0 }), confirmLabel: t('perm.ses.update'), cancelLabel: t('perm.cancel') }))) return;
    try { await put({ ...store.profiles, [e.by]: next }); toast(t('perm.allowedNow', { tool: e.tool })); } catch (x) { toastError(errOf(x)); }
  };

  if (error) return <ErrorLine>{error}</ErrorLine>;
  if (!data) return <div className="text-xs text-fgdim">…</div>;
  const ids = Object.keys(all).sort();
  const usage = store.usage?.[edit?.id] || 0;
  return (
    <div data-permissions>
      {!store.sandbox && <ErrorLine>{t('perm.noSandbox')}</ErrorLine>}
      {edit ? (
        <ProfileEditor
          key={edit.id || section || `new-${edit.template || ''}`} draft={edit.draft} data={data} name={edit.id || 'new'}
          header={(d, set) => (
            <SettingCard title={edit.isNew ? t('perm.new') : d.name} pill={!edit.isNew && <Badge mono>{edit.id}</Badge>} actions={<Button size="sm" variant="ghost" onClick={() => setEdit(null)}>{t('perm.back')}</Button>}>
              {edit.template && <Field label={t('perm.template')} hint={t(`perm.template.${edit.template}Hint`)} wrap><Segmented value={edit.template} onChange={(x) => startFrom(x)} options={['open', 'untrusted'].map((v) => ({ value: v, label: t(`perm.template.${v}`) }))} /></Field>}
              {edit.isNew && <Field label={t('perm.id')} hint={t('perm.idHint')}><Input dir="ltr" value={newId} onChange={(e) => setNewId(e.target.value.trim().toLowerCase())} className="w-48 font-mono" /></Field>}
              <Field label={t('perm.name')}><Input dir="auto" value={d.name} onChange={(e) => set({ name: e.target.value })} className="w-48" /></Field>
            </SettingCard>
          )}
          footer={(d, set) => (
            <div className="mt-6 flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 text-xs text-fgdim" data-affects={usage}>{edit.isNew ? '' : usage ? t('perm.affects', { n: usage }) : t('perm.affectsNone')}</span>
              {!edit.isNew && <Button variant="ghost" onClick={() => remove(edit.id)}>{t('perm.delete')}</Button>}
              {!edit.isNew && <Button variant="outline" onClick={() => setTrial({ id: edit.id, adjust: specOf(d, data.actions), set })} data-trial>{t('perm.trial')}</Button>}
              <Button variant="primary" onClick={() => save(edit.isNew ? newId : edit.id, d)} data-save>{t('perm.save')}</Button>
            </div>
          )}
        />
      ) : (
        <>
          {store.waiting?.length > 0 && <RestartCard title={t('perm.restart.n', { n: store.waiting.length })} onDone={load} />}
          <Section first title={t('perm.profiles')} onRefresh={load}>
            <div className="text-xs text-fgdim">{t('perm.intro')}</div>
            <div className={LIST}>
              {ids.map((id) => (
                <div key={id} className={ROW} data-profile={id}>
                  <span className="min-w-0 flex-1"><bdi className="font-medium text-fg">{all[id].name || id}</bdi> {builtin(id) && <Badge>{t('perm.builtin')}</Badge>} <span className="text-xs text-fgdim">{store.usage?.[id] ? t('perm.usedBy', { n: store.usage[id] }) : ''}</span></span>
                  {!builtin(id) && <Button size="sm" variant="ghost" onClick={() => setTrial({ id })}>{t('perm.trial')}</Button>}
                  <Button size="sm" variant="outline" onClick={() => setEdit(builtin(id) ? { id: '', isNew: true, draft: { ...BLANK, ...all[id], name: t('perm.copyOf', { name: all[id].name || id }) } } : { id, isNew: false, draft: { ...all[id], id } })} data-edit={id}>{builtin(id) ? t('perm.copy') : t('perm.edit')}</Button>
                </div>
              ))}
            </div>
            <Button className="mt-2" variant="outline" onClick={() => startFrom('open')} data-new-profile>{t('perm.new')}</Button>
          </Section>
          <Section id="applies" title={t('perm.applies')}>
            <div className="text-xs text-fgdim">{t('perm.applies.hint')}</div>
            {['folder', 'agent', 'trigger'].map((kind) => (
              <div key={kind} className={LIST} data-applies={kind}>
                <div className="py-1.5 text-xs font-medium text-fgdim">{t(`perm.applies.${kind}`)}</div>
                {places[kind].map((x) => {
                  const bound = store.attach?.[`${kind}:${x.id}`];
                  return (
                    <div key={x.id} className={ROW}>
                      <span className="min-w-0 flex-1 truncate"><bdi>{x.label}</bdi></span>
                      {bound && typeof bound === 'object' ? <Badge>{t('perm.applies.snapshot')}</Badge> : (
                        <NativeSelect value={bound || ''} onChange={(e) => bind(`${kind}:${x.id}`, e.target.value)} aria-label={x.label}>
                          <option value="">{t('perm.full')}</option>
                          {ids.map((id) => <option key={id} value={id}>{all[id].name || id}</option>)}
                        </NativeSelect>
                      )}
                    </div>
                  );
                })}
                {!places[kind].length && <div className="py-1.5 text-xs text-fgdim">{t('perm.applies.none')}</div>}
              </div>
            ))}
            <div className="mt-1 text-xs text-fgdim">{t('perm.applies.listeners')}</div>
          </Section>
          <FoldersSection profiles={all} />
          <Section id="blocked" title={t('perm.blockedCalls')} onRefresh={loadBlocked}>
            <div className="flex flex-wrap items-center gap-2 text-xs text-fgdim">
              <span className="min-w-[12rem] flex-1">{t('perm.blocked.allHint')}</span>
              <NativeSelect value={blocked.of} onChange={(e) => setBlocked({ ...blocked, of: e.target.value })} aria-label={t('perm.blocked.filter')} data-blocked-filter>
                <option value="">{t('perm.blocked.every')}</option>
                {ids.map((id) => <option key={id} value={id}>{all[id].name || id}</option>)}
              </NativeSelect>
            </div>
            <div className={LIST} data-blocked-all>
              {blocked.list.map((e, i) => (
                <BlockedRow key={i} e={e} t={t} name={t(store.profiles[e.by] && !allowing(store.profiles[e.by], e) ? 'perm.blocked.open' : 'perm.blocked.allow')} onAllow={store.profiles[e.by] ? () => allowInLibrary(e) : null}
                  extra={!store.profiles[e.by] && builtin(e.by) && <span className="text-xs text-fgdim">{t('perm.ses.noUpdateBuiltin')}</span>} />
              ))}
              {!blocked.list.length && <div className="py-2 text-xs text-fgdim">{t('perm.blocked.none')}</div>}
            </div>
          </Section>
        </>
      )}
      {trial && <Trial id={trial.id} adjust={trial.adjust} name={all[trial.id]?.name || trial.id} label={allowLabel} onClose={() => { setTrial(null); load(); }} onEdit={(e) => (trial.adjust ? allowInDraft(e) : allow({ ...e, profileId: trial.id }, () => setTrial(null)))} />}
    </div>
  );
}
