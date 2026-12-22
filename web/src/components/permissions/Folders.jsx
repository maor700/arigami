// Folders and restricted sessions (server/lib/taint.ts, restricted-repo.ts): why a Full session was refused on one and the
// ways back, the folder of its own a restricted session was given, and the record of what restricted sessions wrote.
// The host decides and checks: every change here is an admin person's alone.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { confirmDialog } from '../../lib/confirm.js';
import { toast, toastError } from '../../lib/toast.js';
import { useProfiles } from '../../lib/profiles.js';
import { Button } from '../ui/index.js';
import { NativeSelect } from '../EngineToggle.jsx';
import { ErrorLine, LIST, ROW, Section, SettingCard, Toggle, fmtWhen } from '../settings/shared.jsx';

const errOf = (e) => e.body?.error || e.message || String(e);
const go = (id) => { location.hash = `#/session/${id}`; };
/** Runs one thing at a time; says what went wrong. */
function useAct() {
  const [busy, setBusy] = useState(false);
  return [busy, async (f) => { setBusy(true); try { await f(); } catch (e) { toastError(errOf(e)); } finally { setBusy(false); } }];
}
const Path = ({ children }) => <bdi dir="ltr" className="break-all font-mono">{children}</bdi>;
const Wrote = ({ e }) => <><bdi title={e.by}>{e.title || e.by}</bdi> · <bdi dir="ltr">{fmtWhen(e.at)}</bdi></>;

/** A clean clone of a repo a restricted session wrote, and a Full session in it. */
async function importInto(path, session, t) {
  if (!(await confirmDialog({ title: t('perm.folder.import'), body: t('perm.folder.importBody'), confirmLabel: t('perm.folder.import'), cancelLabel: t('perm.cancel') }))) return;
  const r = await api.post('/taint/import', { path });
  const s = await api.post('/sessions', { title: session?.title || r.path.split('/').pop(), cwd: r.path, engine: session?.engine, model: session?.model, folderId: session?.folderId });
  toast(t('perm.folder.imported', { path: r.path }));
  go(s.id);
}
async function rebuild(t) {
  if (!(await confirmDialog({ title: t('perm.folder.rebuild'), body: t('perm.folder.rebuildBody'), confirmLabel: t('perm.folder.rebuild'), cancelLabel: t('perm.cancel'), danger: true }))) return false;
  const r = await api.post('/taint/rebuild', {});
  toast(t('perm.folder.rebuilt', { n: r.entries }));
  return true;
}

/** In a Full session's chat, when its engine was not started because a restricted session wrote its folder. */
export function FolderRefused({ session }) {
  const t = useT();
  const [v, setV] = useState(null);
  const [pick, setPick] = useState('');
  const [busy, act] = useAct();
  const { list, on } = useProfiles(!!v?.refused);
  const dead = !session.profile && !session.archived && session.claude?.state === 'dead';
  const load = useCallback(() => api.get(`/taint?session=${encodeURIComponent(session.id)}`).then((r) => { setV(r); return r; }).catch(() => null), [session.id]);
  useEffect(() => { if (dead) load(); else setV(null); }, [dead, load]);
  if (!dead || !v?.refused) return null;
  const restart = () => api.post(`/sessions/${session.id}/restart`, {});
  const anyway = async () => {
    if (!(await confirmDialog({ title: t('perm.folder.anywayTitle'), body: t('perm.folder.anywayBody'), confirmLabel: t('perm.folder.anyway'), cancelLabel: t('perm.cancel'), danger: true }))) return;
    await api.post(`/sessions/${session.id}/taint/open-anyway`, {});
    await restart();
  };
  const restricted = async () => go((await api.post('/sessions', { title: session.title, cwd: v.path, profile: pick || list[0][0], engine: session.engine, folderId: session.folderId })).id);
  return (
    <div className="max-h-[50vh] shrink-0 overflow-y-auto border-t border-hair px-3.5 pt-2.5" data-folder-refused={session.id}>
      <div className="mx-auto w-full max-w-3xl"><SettingCard tone="danger" title={t(v.lost ? 'perm.folder.lost' : 'perm.folder.refused')} hint={t(v.lost ? 'perm.folder.lostHint' : 'perm.folder.refusedHint')}>
        <div className="mt-1 text-xs text-fgdim"><Path>{v.path}</Path></div>
        {v.wrote.map((e, i) => <div key={i} className="text-xs text-fgdim" data-wrote={e.by}>{t('perm.folder.by')} <Wrote e={e} /></div>)}
        <details className="text-xs text-fgdim"><summary className="cursor-pointer">{t('perm.blocked.raw')}</summary><bdi dir="ltr" className="[overflow-wrap:anywhere]">{v.refused}</bdi></details>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {v.lost && <Button size="sm" variant="primary" disabled={busy} onClick={() => act(async () => { if ((await rebuild(t)) && !(await load())?.refused) await restart(); })} data-rebuild>{t('perm.folder.rebuild')}</Button>}
          {on && list.length > 0 && (
            <span className="flex items-center gap-1.5">
              <NativeSelect value={pick || list[0][0]} onChange={(e) => setPick(e.target.value)} aria-label={t('perm.profile')}>
                {list.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </NativeSelect>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => act(restricted)} data-open-restricted>{t('perm.folder.restricted')}</Button>
            </span>
          )}
          {!v.lost && <Button size="sm" variant="outline" disabled={busy || !v.repo} title={v.repo ? '' : t('perm.folder.notRepo')} onClick={() => act(() => importInto(v.path, session, t))} data-import>{t('perm.folder.import')}</Button>}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(anyway)} data-open-anyway>{t('perm.folder.anyway')}</Button>
        </div>
      </SettingCard></div>
    </div>
  );
}

/** In a restricted session's permissions: it was given a folder of its own, and the owner may send it back. */
export function OwnFolder({ session, from }) {
  const t = useT();
  const [busy, act] = useAct();
  const own = session.metadata?.ownFolder;
  if (!own?.path || !(session.cwd === own.path || session.cwd?.startsWith(`${own.path}/`))) return null;
  const use = async (profile) => {
    if (!(await confirmDialog({ title: t(profile ? 'perm.folder.useAllTitle' : 'perm.folder.useTitle', { name: from?.name || '' }), body: profile ? t('perm.folder.useBody') : `${t('perm.folder.useBody')} ${t('perm.folder.useSession')}`, confirmLabel: t('perm.folder.use'), cancelLabel: t('perm.cancel'), danger: true }))) return;
    if (profile) { await api.post('/taint/folder-anyway', { profile, on: true }); toast(t('perm.saved')); return; }
    await api.post(`/sessions/${session.id}/folder/use-anyway`, {});
    await api.post(`/sessions/${session.id}/restart`, {});
    toast(t('perm.restart.done'));
  };
  return (
    <div data-own-folder={session.id}>
      <SettingCard title={t('perm.folder.own')} hint={t('perm.folder.ownHint')} actions={<>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => use())} data-use-anyway>{t('perm.folder.use')}</Button>
        {from && !from.gone && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => use(from.id))} data-use-anyway-profile>{t('perm.folder.useAll', { name: from.name })}</Button>}
      </>}>
        <div className="mt-1 text-xs text-fgdim">{t('perm.folder.worksIn')} <Path>{own.path}</Path></div>
        <div className="text-xs text-fgdim">{t('perm.folder.given')} <Path>{own.origin}</Path> · <bdi dir="ltr" className="[overflow-wrap:anywhere]">{own.reason}</bdi></div>
      </SettingCard>
    </div>
  );
}

/** Settings › Permissions: which profiles use the folder they are given, and every folder restricted sessions wrote. */
export function FoldersSection({ profiles }) {
  const t = useT();
  const [v, setV] = useState(null);
  const [anyway, setAnyway] = useState({});
  const [error, setError] = useState('');
  const [busy, act] = useAct();
  const load = useCallback(() => Promise.all([api.get('/taint'), api.get('/taint/folder-anyway')]).then(([a, b]) => { setV(a); setAnyway(b.profiles); setError(''); }).catch((e) => setError(errOf(e))), []);
  useEffect(() => { load(); }, [load]);
  const flip = async (id, on) => {
    if (on && !(await confirmDialog({ title: t('perm.folder.useAllTitle', { name: profiles[id]?.name || id }), body: t('perm.folder.useBody'), confirmLabel: t('perm.folder.use'), cancelLabel: t('perm.cancel'), danger: true }))) return;
    setAnyway((await api.post('/taint/folder-anyway', { profile: id, on })).profiles);
  };
  return (
    <Section id="folders" title={t('perm.folder.title')} onRefresh={load}>
      <ErrorLine>{error}</ErrorLine>
      {v?.lost && <SettingCard tone="danger" title={t('perm.folder.lost')} hint={t('perm.folder.lostHint')} actions={<Button size="sm" variant="primary" disabled={busy} onClick={() => act(async () => { if (await rebuild(t)) await load(); })} data-rebuild>{t('perm.folder.rebuild')}</Button>} />}
      <div className="text-xs text-fgdim">{t('perm.folder.useHint')}</div>
      <div className={LIST} data-folder-anyway>
        {/* one that was deleted stays listed while it is on: a new profile by that id would get it */}
        {[...new Set([...Object.keys(profiles), ...Object.keys(anyway)])].sort().map((id) => (
          <div key={id} className={ROW}>
            <span className="min-w-0 flex-1"><bdi>{profiles[id]?.name || id}</bdi></span>
            <Toggle on={!!anyway[id]} aria-label={profiles[id]?.name || id} disabled={busy} onChange={(on) => act(() => flip(id, on))} data-folder-anyway-of={id} />
          </div>
        ))}
      </div>
      <div className="mt-3 text-xs text-fgdim">{t('perm.folder.listHint')}</div>
      <div className={`${LIST} max-h-64 overflow-y-auto`} data-folder-list>
        {v?.entries.map((e, i) => (
          <div key={i} className={`${ROW} flex-wrap`} data-written={e.path}>
            <span className="min-w-[9rem] flex-1 text-xs"><Path>{e.path}</Path><span className="block text-fgdim"><Wrote e={e} /></span></span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => importInto(e.path, null, t))} data-import>{t('perm.folder.import')}</Button>
          </div>
        ))}
        {v && !v.entries.length && <div className="py-2 text-xs text-fgdim">{t('perm.folder.none')}</div>}
      </div>
    </Section>
  );
}
