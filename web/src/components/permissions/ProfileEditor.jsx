// The one editor of a profile — a library profile, a session's own permissions, or a launch adjusted for one session — with
// the list of blocked calls and the trial run that go with it. Nothing is live until the caller saves; the host enforces it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { Badge, Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Textarea } from '../ui/index.js';
import ConnectionDialog from './ConnectionDialog.jsx';
import { ErrorLine, Field, LIST, ROW, Section, Segmented, SettingCard, Toggle, fmtWhen } from '../settings/shared.jsx';
import { toast, toastError } from '../../lib/toast.js';

export const errOf = (e) => e.body?.error || e.message || String(e);

const TOOLS = ['git', 'web', 'publish'];
const CHILD_TOOLS = ['task_session', 'send_message', 'list_sessions', 'delete_session', 'restart_session'];
export const BLANK = { name: '', tools: ['git'], desktop: 'none', talkTo: ['parent', 'children'], maySpawn: false, triggers: false, hostRoutes: [], connections: {} };
/** A readable name; a group the cockpit does not know yet keeps its own. */
const hostName = (t, g) => { const k = `perm.host.${g}`; const v = t(k); return v === k ? t('perm.host', { group: g }) : v; };
export const toggled = (list, v, on) => (on ? [...new Set([...(list || []), v])] : (list || []).filter((x) => x !== v));
const words = (s) => s.split(/[\s,]+/).filter(Boolean);

/** "Allow from now on" for one blocked call: the profile with it allowed, or null when a person has to look (a rule, a script). */
export function allowing(spec, e) {
  const m = /^mcp__(.+?)(?:__(.+))?$/.exec(e.tool);
  if (e.cause === 'allowlist') return m ? null : { ...spec, tools: toggled(spec.tools, e.tool, true) };
  if (!m || !['off', 'group', 'tool', 'ask'].includes(e.cause)) return null;
  const c = spec.connections?.[m[1]] || {};
  const next = e.cause === 'off' ? c : e.cause === 'ask' ? { ...c, noAsk: true } : m[2] ? { ...c, tools: { ...c.tools, [m[2]]: 'allow' } } : null;
  return next && { ...spec, connections: { ...spec.connections, [m[1]]: next } };
}

/** `triggers` as stored ↔ as shown: "own-thread" is the earlier spelling of "own-origin" and is kept as written. */
export const triggersShown = (x) => (x === true ? 'all' : x === 'own-origin' || x === 'own-thread' ? 'own' : 'none');
export const triggersPicked = (v, was) => (v === 'all' ? true : v === 'own' ? (was === 'own-thread' ? was : 'own-origin') : false);

function Check({ on, onChange, children, ...rest }) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 py-0.5 text-sm">
      <Checkbox checked={!!on} onCheckedChange={(v) => onChange(!!v)} {...rest} /> <span>{children}</span>
    </label>
  );
}

/** What the editor offers: the store, what is connected, the skills, the gatekeeper's actions. */
export function usePermissionData(enabled = true) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      const [store, catalog] = await Promise.all([api.get('/session-profiles'), api.get('/session-profiles/catalog')]);
      const actions = await api.post('/ext/gatekeeper/tool/gk_admin_state', { args: {} }).then((r) => JSON.parse((r.result || []).map((b) => b.text || '').join('')).actions || []).catch(() => []);
      setData({ store, catalog, actions });
      setError('');
    } catch (e) { setError(errOf(e)); }
  }, []);
  useEffect(() => { if (enabled) load(); }, [enabled, load]);
  return { data, error, load, setStore: (store) => setData((d) => ({ ...d, store })) };
}

/** The profile as it is saved. The gatekeeper's tools are listed exactly while it grants something. */
export function specOf(d, actions) {
  const { id: _, ...spec } = d;
  if (!spec.domains?.length) delete spec.domains;
  if (actions.length) spec.tools = toggled(spec.tools, 'ext:gatekeeper', !!spec.grants?.length);
  return spec;
}

/** `header(d, set)`, `footer(d, set)` and `after(d, set)` are the caller's. */
export function ProfileEditor({ draft, data, header, footer, after, name = 'new' }) {
  const t = useT();
  const { catalog, actions } = data;
  const hostRouteGroups = data.store.hostRouteGroups || [];
  const [d, setD] = useState(draft);
  const [open, setOpen] = useState('');
  const set = (patch) => setD((x) => ({ ...x, ...patch }));
  const conns = d.connections || {};
  // what the profile turns on stays listed even when it is not connected right now
  const names = [...new Set([...catalog.connections.map((c) => c.name), ...Object.keys(conns)])].sort();
  const limit = (k, v) => { const { [k]: _, ...rest } = d.limits || {}; set({ limits: Number(v) > 0 ? { ...rest, [k]: Number(v) } : rest }); };
  const marks = (c) => [...(c.read === false ? [t('perm.mark.noRead')] : []), ...(c.write === false ? [t('perm.mark.noWrite')] : []),
    ...[['tools', 'perm.mark.tools'], ['rules', 'perm.mark.rules'], ['scripts', 'perm.mark.scripts']].flatMap(([k, key]) => { const n = Object.keys(c[k] || {}).length; return n ? [t(key, { n })] : []; }), ...(c.noAsk ? [t('perm.conn.noAsk')] : [])];
  return (
    <div data-profile-editor={name}>
      {header?.(d, set)}

      <Section title={t('perm.connections')}>
        <div className="text-xs text-fgdim">{t('perm.connections.hint')}</div>
        <div className={LIST}>
          {names.map((n) => {
            const c = conns[n];
            const kind = catalog.connections.find((x) => x.name === n)?.kind;
            return (
              <div key={n} className={ROW} data-connection={n}>
                <span className="min-w-0 flex-1">
                  <bdi dir="ltr" className="font-medium text-fg">{n}</bdi> <span className="text-xs text-fgdim">{kind ? t(`perm.kind.${kind}`) : t('perm.notConnected')}</span>
                  {c && <span className="block text-xs text-fgdim">{marks(c).join(' · ') || t('perm.open')}</span>}
                </span>
                {c && <Button size="sm" variant="outline" onClick={() => setOpen(n)} data-advanced={n}>{t('perm.advanced')}</Button>}
                <Toggle on={!!c} aria-label={n} onChange={(on) => { const { [n]: _, ...rest } = conns; set({ connections: on ? { ...conns, [n]: {} } : rest }); }} />
              </div>
            );
          })}
          {!names.length && <div className="py-2 text-xs text-fgdim">{t('perm.noConnections')}</div>}
        </div>
        {Object.keys(conns).length > 0 && (
          <div className="mt-2">
            <Check on={Object.values(conns).every((c) => c.noAsk)} onChange={(on) => set({ connections: Object.fromEntries(Object.entries(conns).map(([n, { noAsk: _, ...c }]) => [n, on ? { ...c, noAsk: true } : c])) })} data-no-ask-all>{t('perm.noAskAll')}</Check>
            <div className="text-xs text-fgdim">{t('perm.conn.noAskHint')}</div>
          </div>
        )}
      </Section>

      <Section title={t('perm.skills')}>
        <Check on={!d.skills} onChange={(all) => { const { skills: _, ...rest } = d; setD(all ? rest : { ...d, skills: catalog.skills.map((s) => s.name) }); }} data-all-skills>{t('perm.skills.all')}</Check>
        {d.skills && (
          <div className={`${LIST} max-h-64 overflow-y-auto`}>
            {catalog.skills.map((s) => <div key={`${s.source}:${s.name}`} data-skill={s.name}><Check on={d.skills.includes(s.name)} onChange={(on) => set({ skills: toggled(d.skills, s.name, on) })}><bdi dir="ltr">{s.name}</bdi></Check></div>)}
          </div>
        )}
      </Section>

      <Section title={t('perm.session')}>
        <div className="flex flex-col">
          {TOOLS.map((x) => <Check key={x} on={d.tools?.includes(x)} onChange={(on) => set({ tools: toggled(d.tools, x, on) })}>{t(`perm.tool.${x}`)}</Check>)}
          <Check on={CHILD_TOOLS.every((x) => d.tools?.includes(x))} onChange={(on) => set({ tools: CHILD_TOOLS.reduce((l, x) => toggled(l, x, on), d.tools) })}>{t('perm.tool.children')}</Check>
          <Check on={d.maySpawn} onChange={(maySpawn) => set({ maySpawn })}>{t('perm.maySpawn')}</Check>
          {['parent', 'children'].map((x) => <Check key={x} on={d.talkTo?.includes(x)} onChange={(on) => set({ talkTo: toggled(d.talkTo, x, on) })}>{t(`perm.talk.${x}`)}</Check>)}
          {hostRouteGroups.map((g) => <Check key={g} on={d.hostRoutes?.includes(g)} onChange={(on) => set({ hostRoutes: toggled(d.hostRoutes, g, on) })}>{hostName(t, g)}</Check>)}
          <Check on={d.readMemory !== false} onChange={(on) => set({ readMemory: on ? undefined : false })} data-read-memory>{t('perm.readMemory')}</Check>
          <div className="text-xs text-fgdim">{t('perm.memoryHint')}</div>
        </div>
        <Field label={t('perm.desktop')}><Segmented value={d.desktop || 'none'} onChange={(desktop) => set({ desktop })} options={['none', 'own', 'shared'].map((v) => ({ value: v, label: t(`perm.desktop.${v}`) }))} /></Field>
        <Field label={t('perm.triggers')}><Segmented value={triggersShown(d.triggers)} onChange={(v) => set({ triggers: triggersPicked(v, d.triggers) })} options={['none', 'own', 'all'].map((v) => ({ value: v, label: t(`perm.triggers.${v}`) }))} /></Field>
        <div className="text-xs text-fgdim">{t('perm.triggersHint')}</div>
      </Section>

      {actions.length > 0 && (
        <Section title={t('perm.grants')}>
          <div className="text-xs text-fgdim">{t('perm.grants.hint')}</div>
          <div className="flex flex-col">
            {actions.map((a) => <span key={a.grant} data-grant={a.grant}><Check on={d.grants?.includes(a.grant)} onChange={(on) => set({ grants: toggled(d.grants, a.grant, on) })}><bdi>{a.label}</bdi>{a.approval && <Badge status="warn" className="ms-2">{t('perm.grants.approval')}</Badge>}</Check></span>)}
          </div>
        </Section>
      )}

      <Section title={t('perm.network')}>
        <Field label={t('perm.internet')} hint={t(d.internet ? 'perm.internetOn' : 'perm.internetHint')}><Toggle on={!!d.internet} aria-label={t('perm.internet')} onChange={(on) => set({ internet: on || undefined })} data-internet /></Field>
        {d.egressWeb?.length > 0 && <Field label={t('perm.egressWeb')} hint={t('perm.egressWebHint')} wrap><bdi dir="ltr" className="font-mono text-xs" data-egress-web>{d.egressWeb.join(', ')}</bdi></Field>}
        <Field label={t('perm.egress')} hint={t('perm.egressHint')} wrap><Input dir="ltr" defaultValue={(d.egress || []).join(', ')} onChange={(e) => set({ egress: words(e.target.value) })} placeholder="npm, example.com" className="w-64 font-mono" data-egress /></Field>
        <Field label={t('perm.domains')} hint={t('perm.domainsHint')} wrap><Input dir="ltr" defaultValue={(d.domains || []).join(', ')} onChange={(e) => set({ domains: words(e.target.value) })} placeholder="docs.example.com" className="w-64 font-mono" /></Field>
        {['concurrent', 'spendUsd', 'tokens'].map((k) => <Field key={k} label={t(`perm.limit.${k}`)}><Input dir="ltr" type="number" min="0" value={d.limits?.[k] ?? ''} placeholder={t('perm.noLimit')} onChange={(e) => limit(k, e.target.value)} className="w-32" data-limit={k} /></Field>)}
      </Section>

      {footer?.(d, set)}
      {after?.(d, set)}
      {open && <ConnectionDialog name={open} policy={conns[open]} onClose={() => setOpen('')} onDone={(p) => { set({ connections: { ...conns, [open]: p } }); setOpen(''); }} />}
    </div>
  );
}

/** What was added reaches a running session when its engine starts again: now, or as soon as it is idle. `busy` = it is mid-turn. */
export function RestartCard({ title, busy = true, session, onDone }) {
  const t = useT();
  const [asked, setAsked] = useState(false);
  const go = (when) => api.post('/session-profiles/restart', { ...(session ? { session } : {}), when })
    .then((r) => { setAsked(when === 'idle'); toast(t(when === 'idle' ? 'perm.restart.later' : 'perm.restart.done')); onDone?.(r); }).catch((e) => toastError(errOf(e)));
  return (
    <div data-restart-card>
      <SettingCard title={title} hint={t(asked ? 'perm.restart.later' : 'perm.restart.hint')} actions={<>
        <Button size="sm" variant="primary" onClick={() => go(session && !busy ? 'now' : 'idle')} disabled={asked} data-restart-idle>{t(session && !busy ? 'perm.restart.apply' : 'perm.restart.idle')}</Button>
        {busy && session && <Button size="sm" variant="outline" onClick={() => go('now')} data-restart-now>{t('perm.restart.now')}</Button>}
      </>} />
    </div>
  );
}

export const BlockedRow = ({ e, name, onAllow, extra, t }) => (
  <div className={`${ROW} flex-wrap`} data-blocked={e.tool}>
    <span className="min-w-[9rem] flex-1">
      <span className="block truncate font-mono text-xs text-fg"><bdi dir="ltr">{e.tool}</bdi></span>
      <span className="block text-xs text-fg" data-cause={e.cause}>{t(`perm.cause.${e.cause || 'allowlist'}`)}</span>
      <details className="text-xs text-fgdim"><summary className="cursor-pointer">{t('perm.blocked.raw')}</summary><bdi dir="ltr">{e.reason}</bdi></details>
      <span className="block text-xs text-fgdim"><bdi>{e.profile}</bdi> · <bdi title={e.session}>{e.title || e.session}</bdi> · <bdi dir="ltr">{fmtWhen(e.ts)}</bdi></span>
    </span>
    {onAllow && <Button size="sm" variant="outline" onClick={onAllow} data-allow>{name}</Button>}
    {extra}
    {!onAllow && !extra && <span className="text-xs text-fgdim">{t('perm.blocked.look')}</span>}
  </div>
);

/** A real session under the profile for a few minutes: what it was not allowed to do shows up here. */
export function Trial({ id, name, adjust, label, onClose, onEdit }) {
  const t = useT();
  const [prompt, setPrompt] = useState('');
  const [cwd, setCwd] = useState('');
  const [sid, setSid] = useState('');
  const [blocked, setBlocked] = useState([]);
  const [error, setError] = useState('');
  const running = useRef('');
  const end = useCallback(() => { const x = running.current; running.current = ''; return x ? api.patch(`/sessions/${x}`, { archived: true }).catch(() => {}) : null; }, []);
  useEffect(() => {
    if (!sid) return undefined;
    const load = () => api.get('/session-profiles/blocked').then((r) => setBlocked(r.blocked.filter((b) => b.session === sid))).catch(() => {});
    load();
    const poll = setInterval(load, 2000);
    return () => clearInterval(poll);
  }, [sid]);
  useEffect(() => () => { end(); }, [end]); // closing the dialog ends it; the host ends it after 5 minutes anyway
  const start = async () => {
    setError('');
    try {
      const s = await api.post('/sessions', { title: t('perm.trial.title', { name }), profile: id, ...(adjust ? { adjust } : {}), prompt, trial: true, ...(cwd.trim() ? { cwd: cwd.trim() } : {}) });
      if (!s.id) throw new Error(s.why || s.error || t('perm.trial.failed'));
      running.current = s.id;
      setSid(s.id);
    } catch (e) { setError(errOf(e)); }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-trial-dialog>
        <DialogHeader><DialogTitle>{t('perm.trial.of', { name })}</DialogTitle><DialogDescription>{t('perm.trial.hint')}</DialogDescription></DialogHeader>
        <ErrorLine>{error}</ErrorLine>
        {!sid ? (
          <>
            <Textarea dir="auto" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={t('perm.trial.prompt')} aria-label={t('perm.trial.prompt')} />
            <Input dir="ltr" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder={t('perm.trial.cwd')} aria-label={t('perm.trial.cwd')} />
          </>
        ) : (
          <div>
            <a href={`#/session/${sid}`} target="_blank" rel="noreferrer" className="text-sm underline">{t('perm.trial.openSession')}</a>
            <div className="mt-2 text-xs text-fgdim">{blocked.length ? t('perm.trial.blocked', { n: blocked.length }) : t('perm.trial.none')}</div>
            <div className={LIST}>{blocked.map((e, i) => <BlockedRow key={i} e={e} t={t} name={label(e)} onAllow={() => onEdit(e)} />)}</div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{sid ? t('perm.trial.end') : t('perm.cancel')}</Button>
          {!sid && <Button variant="primary" disabled={!prompt.trim()} onClick={start} data-trial-start>{t('perm.trial.start')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
