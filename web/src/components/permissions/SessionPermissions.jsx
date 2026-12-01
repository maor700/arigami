// One session's own permissions: opened from its Restricted badge. The same editor, on what the session may do now; a change
// is that session's alone (the host gives it a copy of its own, server/profile-api.ts) unless the owner saves it as a
// profile or updates the one it came from.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { confirmDialog } from '../../lib/confirm.js';
import { toast, toastError } from '../../lib/toast.js';
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input } from '../ui/index.js';
import { ErrorLine, LIST, Section, SettingCard } from '../settings/shared.jsx';
import { OwnFolder } from './Folders.jsx';
import { allowing, BlockedRow, BLANK, errOf, ProfileEditor, RestartCard, specOf, Trial, usePermissionData } from './ProfileEditor.jsx';

export default function SessionPermissions({ session, onClose }) {
  const t = useT();
  const { data, error: loadError, load: reload } = usePermissionData();
  const [v, setV] = useState(null);
  const [error, setError] = useState('');
  const [trial, setTrial] = useState(null);
  const [saveAs, setSaveAs] = useState(null); // { id, name } while asking for a new profile's name
  const [rev, setRev] = useState(0); // a new editor for what the host answered
  const load = useCallback(() => api.get(`/session-profiles/session?session=${encodeURIComponent(session.id)}`).then(setV).catch((e) => setError(errOf(e))), [session.id]);
  useEffect(() => { load(); }, [load]);
  const took = (r, said, keep) => { setV(r); if (!keep) setRev((n) => n + 1); reload(); toast(`${said}. ${t('perm.appliedNote')}`); };
  const put = (spec, said = t('perm.ses.kept'), keep) => api.put('/session-profiles/session', { session: session.id, spec }).then((r) => took(r, said, keep)).catch((e) => toastError(errOf(e)));
  const act = (what, more, said) => api.post('/session-profiles/session', { session: session.id, do: what, ...more }).then((r) => { setSaveAs(null); took(r, said); }).catch((e) => toastError(errOf(e)));
  const from = v?.from;
  const canUpdate = from && !from.builtin && !from.gone;

  const update = async (spec) => {
    const n = from.sessions + (v.changed ? 1 : 0);
    if (await confirmDialog({ title: t('perm.ses.updateTitle', { name: from.name }), body: t('perm.affects', { n }), confirmLabel: t('perm.ses.update'), cancelLabel: t('perm.cancel') })) act('update', { spec }, t('perm.saved'));
  };
  const adopt = async () => { if (await confirmDialog({ title: t('perm.ses.adoptTitle'), body: t('perm.ses.adoptBody'), confirmLabel: t('perm.ses.adopt'), cancelLabel: t('perm.cancel') })) act('adopt', {}, t('perm.ses.adopted')); };
  // A blocked call: allowed for this session; in its profile too when the owner says so. What is typed in the editor and not
  // saved stays there, unsaved — only the call is allowed.
  const allowed = (e) => t('perm.allowedNow', { tool: e.tool });
  const allowHere = (e, d, set) => {
    const n = allowing(v.spec, e);
    if (!n) return toast(t('perm.ses.look'));
    set(allowing(d, e));
    return put(n, allowed(e), true);
  };
  const allowInProfile = async (e, d, set) => {
    const p = data.store.profiles[from.id];
    const n = p && allowing(p, e);
    if (!n) return toast(t('perm.ses.look'));
    if (!(await confirmDialog({ title: t('perm.ses.updateTitle', { name: from.name }), body: t('perm.affects', { n: from.sessions }), confirmLabel: t('perm.ses.update'), cancelLabel: t('perm.cancel') }))) return undefined;
    try {
      await api.put('/session-profiles', { profiles: { ...data.store.profiles, [from.id]: n }, attach: data.store.attach || {} });
      if (v.changed) return allowHere(e, d, set);
      set(allowing(d, e));
      took(await api.get(`/session-profiles/session?session=${encodeURIComponent(session.id)}`), allowed(e), true);
    } catch (x) { toastError(errOf(x)); }
    return undefined;
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-[min(46rem,calc(100vw-1.5rem))] [&>*]:min-w-0" data-session-permissions={session.id}>
        <DialogHeader>
          <DialogTitle>{t('perm.ses.title')}: <bdi>{session.title || session.id}</bdi></DialogTitle>
          <DialogDescription>{t('perm.ses.hint')}</DialogDescription>
        </DialogHeader>
        <ErrorLine>{error || loadError}</ErrorLine>
        {v && data && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge><bdi>{v.name}</bdi></Badge>
              {v.changed && <Badge status="info" data-changed>{t('perm.ses.changed')}</Badge>}
              {v.changed && !v.gone.length && <Button size="sm" variant="ghost" onClick={adopt} data-back>{t('perm.ses.back')}</Button>}
            </div>
            {v.stale && (
              <SettingCard title={v.gone.length ? t('perm.ses.gone') : t('perm.ses.stale')} hint={v.gone.length ? t('perm.ses.goneHint') : t('perm.ses.staleHint')} actions={<>
                {!v.gone.length && <Button size="sm" variant="outline" onClick={adopt} data-adopt>{t('perm.ses.adopt')}</Button>}
                <Button size="sm" variant="outline" onClick={() => act('keep', {}, t('perm.ses.kept'))} data-keep>{t('perm.ses.keep')}</Button>
              </>} />
            )}
            {v.waiting && <RestartCard title={t('perm.restart.one')} session={session.id} busy={v.busy} onDone={() => setTimeout(load, 1500)} />}
            <OwnFolder session={session} from={from} />
            {v.parent && <div className="text-xs text-fgdim" data-parent-limited>{t('perm.ses.parent')}</div>}
            <ProfileEditor
              key={rev} name={session.id} draft={{ ...BLANK, ...v.spec }} data={data}
              footer={(d) => (
                <div className="mt-6 flex flex-col gap-2">
                  <div className="text-xs text-fgdim">{t('perm.appliedNote')}</div>
                  {saveAs && (
                    <div className="flex flex-wrap items-center gap-2" data-save-as>
                      <Input dir="ltr" value={saveAs.id} onChange={(e) => setSaveAs({ ...saveAs, id: e.target.value.trim().toLowerCase() })} placeholder={t('perm.id')} aria-label={t('perm.id')} className="w-40 font-mono" />
                      <Input dir="auto" value={saveAs.name} onChange={(e) => setSaveAs({ ...saveAs, name: e.target.value })} placeholder={t('perm.name')} aria-label={t('perm.name')} className="w-40" />
                      <Button variant="primary" disabled={!/^[a-z0-9][a-z0-9-]{0,39}$/.test(saveAs.id)} onClick={() => act('save-as', { ...saveAs, spec: specOf(d, data.actions) }, t('perm.saved'))} data-save-as-go>{t('perm.save')}</Button>
                      <Button variant="ghost" onClick={() => setSaveAs(null)}>{t('perm.cancel')}</Button>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {from && <Button variant="ghost" onClick={() => setTrial({ id: from.id, adjust: specOf(d, data.actions) })} disabled={from.gone} data-trial>{t('perm.trial')}</Button>}
                    <Button variant="outline" onClick={() => setSaveAs({ id: '', name: '' })} data-save-as-open>{t('perm.saveAs')}</Button>
                    <Button variant="outline" disabled={!canUpdate} title={canUpdate ? '' : t(from?.builtin ? 'perm.ses.noUpdateBuiltin' : 'perm.ses.noUpdate')} onClick={() => update(specOf(d, data.actions))} data-update>{from ? t('perm.ses.updateN', { name: from.name, n: from.sessions + (v.changed ? 1 : 0) }) : t('perm.ses.update')}</Button>
                    <Button variant="primary" onClick={() => put(specOf(d, data.actions))} data-keep-session>{t('perm.ses.keepFor')}</Button>
                  </div>
                </div>
              )}
              after={(d, set) => (
                <Section id="session-blocked" title={t('perm.blockedCalls')} onRefresh={load}>
                  <div className={LIST}>
                    {v.blocked.map((e, i) => {
                      const mine = !e.profileId || v.mine.includes(e.profileId);
                      return <BlockedRow key={i} e={e} t={t} name={allowing(v.spec, e) ? t('perm.ses.allowHere') : t('perm.ses.lookShort')} onAllow={mine ? () => allowHere(e, d, set) : null}
                        extra={!mine ? <span className="text-xs text-fgdim">{t('perm.ses.byParent')}</span> : canUpdate && allowing(v.spec, e) && <Button size="sm" variant="ghost" onClick={() => allowInProfile(e, d, set)} data-allow-profile>{t('perm.ses.allowProfile')}</Button>} />;
                    })}
                    {!v.blocked.length && <div className="py-2 text-xs text-fgdim">{t('perm.blocked.none')}</div>}
                  </div>
                </Section>
              )}
            />
          </>
        )}
        {trial && <Trial {...trial} name={v.name} label={() => t('perm.ses.allowHere')} onClose={() => setTrial(null)} onEdit={(e) => { const n = allowing(trial.adjust, e); if (!n) return toast(t('perm.ses.look')); api.put('/session-profiles/session', { session: e.session, spec: n }).catch(() => {}); setTrial({ ...trial, adjust: n }); return put(n, t('perm.allowedNow', { tool: e.tool })); }} />}
      </DialogContent>
    </Dialog>
  );
}
