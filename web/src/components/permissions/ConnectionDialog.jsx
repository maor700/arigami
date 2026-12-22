// Advanced settings of ONE connection in a profile: the Read / Write groups over its tools, per-tool allow / block and
// read / write, rules on the call's arguments, one script per tool, "don't ask again" — and a try of all of it on a
// sample call. Nothing here is live until the profile is saved (Permissions.jsx). The host enforces it
// (server/connection-policy.ts).
import { useEffect, useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { Badge, Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Label, Skeleton, Textarea } from '../ui/index.js';
import { NativeSelect } from '../EngineToggle.jsx';
import { ErrorLine, Field, Toggle } from '../settings/shared.jsx';

const OPS = ['eq', 'in', 'not', 'glob', 'regex'];
/** What a person typed → the rule's value (JSON when it reads as JSON, a list for `in`). */
export const ruleValue = (op, text) => {
  const one = (x) => { try { const v = JSON.parse(x); return v !== null && typeof v === 'object' ? x : v; } catch { return x; } };
  if (op === 'glob' || op === 'regex') return text;
  return op === 'in' ? text.split(',').map((x) => one(x.trim())).filter((x) => x !== '') : one(text.trim());
};
export const ruleText = (v) => (Array.isArray(v) ? v.map(String).join(', ') : typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? ''));

/** A policy with every empty part left out (an absent part is "open"). */
export function tidy(p) {
  const out = { ...p };
  for (const k of ['tools', 'kind', 'scripts']) if (out[k] && !Object.keys(out[k]).length) delete out[k];
  if (out.rules && !out.rules.length) delete out.rules;
  for (const k of ['read', 'write']) if (out[k] !== false) delete out[k];
  if (!out.noAsk) delete out.noAsk;
  return out;
}
const without = (o, k) => { const { [k]: _, ...rest } = o || {}; return rest; };

export default function ConnectionDialog({ name, policy, onDone, onClose }) {
  const t = useT();
  const [p, setP] = useState(policy || {});
  const [tools, setTools] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [error, setError] = useState('');
  const [find, setFind] = useState('');
  const [script, setScript] = useState({ tool: '', code: '' });
  const [trial, setTrial] = useState({ tool: '', args: '{}', out: null, busy: false });
  useEffect(() => {
    api.get(`/session-profiles/tools?connection=${encodeURIComponent(name)}`).then((r) => setTools(r.tools)).catch((e) => { setError(e.body?.error || e.message); setTools([]); });
    api.get('/session-profiles/drafts').then((r) => setDrafts(r.drafts.filter((d) => d.connection === name))).catch(() => {});
  }, [name]);
  const set = (patch) => setP((x) => ({ ...x, ...patch }));
  const kindOf = (x) => p.kind?.[x.name] || x.kind;
  const shown = useMemo(() => (tools || []).filter((x) => `${x.name} ${x.description}`.toLowerCase().includes(find.toLowerCase())), [tools, find]);
  const rule = (i, patch) => set({ rules: p.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const pickScript = (tool) => setScript({ tool, code: p.scripts?.[tool] || '' });
  const toolOptions = (tools || []).map((x) => <option key={x.name} value={x.name}>{x.name}</option>);

  const tryIt = async () => {
    setTrial((x) => ({ ...x, busy: true, out: null }));
    try {
      const policyNow = tidy({ ...p, ...(script.tool && script.code.trim() ? { scripts: { ...p.scripts, [script.tool]: script.code } } : {}) });
      const out = await api.post('/session-profiles/try', { connection: name, policy: policyNow, tool: trial.tool, args: JSON.parse(trial.args || '{}') });
      setTrial((x) => ({ ...x, out, busy: false }));
    } catch (e) {
      setTrial((x) => ({ ...x, out: { allow: false, reason: e.body?.error || e.message }, busy: false }));
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-[min(52rem,calc(100vw-1.5rem))]" data-connection-dialog={name}>
        <DialogHeader>
          <DialogTitle><bdi dir="ltr">{name}</bdi></DialogTitle>
          <DialogDescription>{t('perm.conn.desc')}</DialogDescription>
        </DialogHeader>
        <ErrorLine>{error}</ErrorLine>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          {['read', 'write'].map((k) => (
            <label key={k} className="inline-flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox checked={p[k] !== false} onCheckedChange={(on) => set({ [k]: !!on })} data-group={k} />
              {t(k === 'read' ? 'perm.read' : 'perm.write')}
              <span className="text-xs text-muted-foreground">{(tools || []).filter((x) => kindOf(x) === k).length}</span>
            </label>
          ))}
          <Input value={find} onChange={(e) => setFind(e.target.value)} placeholder={t('perm.conn.find')} aria-label={t('perm.conn.find')} className="ms-auto w-44" />
        </div>

        {!tools ? <Skeleton className="h-24" /> : (
          <div className="thin-scroll max-h-64 overflow-y-auto rounded-lg border border-hair px-3 py-1">
            {shown.map((x) => {
              const state = p.tools?.[x.name] || '';
              return (
                <div key={x.name} data-tool={x.name} className="flex flex-wrap items-center gap-2 border-b border-hair py-1.5 last:border-b-0">
                  <div className="min-w-[10rem] flex-1">
                    <div className="truncate font-mono text-xs text-foreground"><bdi dir="ltr">{x.name}</bdi></div>
                    {x.sends && !p.noAsk && <span className="block text-xs text-warn">{t('perm.conn.sends')}</span>}
                    <div className="truncate text-xs text-muted-foreground"><bdi>{x.description}</bdi></div>
                  </div>
                  <NativeSelect value={p.kind?.[x.name] || ''} onChange={(e) => set({ kind: e.target.value ? { ...p.kind, [x.name]: e.target.value } : without(p.kind, x.name) })} aria-label={t('perm.conn.kindOf', { tool: x.name })}>
                    <option value="">{t('perm.conn.kindAuto', { kind: t(x.kind === 'read' ? 'perm.read' : 'perm.write') })}</option>
                    <option value="read">{t('perm.read')}</option>
                    <option value="write">{t('perm.write')}</option>
                  </NativeSelect>
                  <NativeSelect value={state} onChange={(e) => set({ tools: e.target.value ? { ...p.tools, [x.name]: e.target.value } : without(p.tools, x.name) })} aria-label={t('perm.conn.stateOf', { tool: x.name })}>
                    <option value="">{t('perm.conn.follow', { state: t(p[kindOf(x)] === false ? 'perm.blocked' : 'perm.allowed') })}</option>
                    <option value="allow">{t('perm.allowed')}</option>
                    <option value="block">{t('perm.blocked')}</option>
                  </NativeSelect>
                </div>
              );
            })}
            {!shown.length && <div className="py-2 text-xs text-muted-foreground">{t('perm.conn.noTools')}</div>}
          </div>
        )}

        <Field label={t('perm.conn.noAsk')} hint={t('perm.conn.noAskHint')}><Toggle on={p.noAsk} onChange={(noAsk) => set({ noAsk })} data-noask /></Field>

        <section>
          <div className="mb-1 flex items-center gap-2">
            <Label>{t('perm.rules')}</Label>
            <Button size="sm" variant="ghost" className="ms-auto" onClick={() => set({ rules: [...(p.rules || []), { tool: '*', path: '', op: 'eq', value: '' }] })}>{t('perm.rules.add')}</Button>
          </div>
          <div className="mb-1 text-xs text-muted-foreground">{t('perm.rules.hint')}</div>
          {(p.rules || []).map((r, i) => (
            <div key={i} data-rule={i} className="mb-1.5 flex flex-wrap items-center gap-1.5">
              <NativeSelect value={r.tool} onChange={(e) => rule(i, { tool: e.target.value })} aria-label={t('perm.rules.tool')}><option value="*">{t('perm.rules.every')}</option>{toolOptions}</NativeSelect>
              <Input dir="ltr" value={r.path} onChange={(e) => rule(i, { path: e.target.value.trim() })} placeholder="filter.project" aria-label={t('perm.rules.path')} className="w-36 font-mono" />
              <NativeSelect value={r.op} onChange={(e) => rule(i, { op: e.target.value, value: ruleValue(e.target.value, ruleText(r.value)) })} aria-label={t('perm.rules.op')}>{OPS.map((o) => <option key={o} value={o}>{t(`perm.op.${o}`)}</option>)}</NativeSelect>
              <RuleValue rule={r} onChange={(value) => rule(i, { value })} label={t('perm.rules.value')} />
              <Button size="icon-sm" variant="ghost" aria-label={t('perm.remove')} onClick={() => set({ rules: p.rules.filter((_, j) => j !== i) })}><Trash2 /></Button>
            </div>
          ))}
        </section>

        <section>
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <Label>{t('perm.script')}</Label>
            <NativeSelect value={script.tool} onChange={(e) => pickScript(e.target.value)} aria-label={t('perm.script.tool')}>
              <option value="">{t('perm.script.pick')}</option>
              {toolOptions}
            </NativeSelect>
            {Object.keys(p.scripts || {}).map((x) => <Badge key={x} status="ok"><button type="button" dir="ltr" className="cursor-pointer" onClick={() => pickScript(x)}>{x}</button></Badge>)}
            {drafts.map((d) => <Badge key={d.id} status="warn"><button type="button" className="cursor-pointer" title={d.note} onClick={() => { setScript({ tool: d.tool, code: d.code, draft: d.id, samples: d.samples }); if (d.samples?.length) setTrial({ tool: d.tool, args: JSON.stringify(d.samples[0].args), out: null, busy: false }); }}>{t('perm.script.draft', { tool: d.tool })}</button></Badge>)}
          </div>
          {script.tool && (
            <>
              <Textarea dir="ltr" rows={5} spellCheck={false} value={script.code} onChange={(e) => setScript({ ...script, code: e.target.value })} aria-label={t('perm.script')} className="font-mono text-xs" placeholder={'(call, session, lookup) => ({ allow: call.args.project === "P1", reason: "…" })'} />
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 text-xs text-muted-foreground">{t('perm.script.hint')}</span>
                {p.scripts?.[script.tool] && <Button size="sm" variant="ghost" onClick={() => { set({ scripts: without(p.scripts, script.tool) }); setScript({ tool: '', code: '' }); }}>{t('perm.remove')}</Button>}
                <Button
                  size="sm" variant="outline" data-activate disabled={!script.code.trim() || p.scripts?.[script.tool] === script.code}
                  onClick={() => {
                    set({ scripts: { ...p.scripts, [script.tool]: script.code } });
                    if (script.draft) { api.del(`/session-profiles/drafts/${script.draft}`).catch(() => {}); setDrafts((x) => x.filter((d) => d.id !== script.draft)); }
                  }}
                >{t('perm.script.activate')}</Button>
              </div>
            </>
          )}
        </section>

        <section>
          <Label>{t('perm.try')}</Label>
          {script.samples?.length > 0 && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5" data-samples>
              <span className="text-xs text-muted-foreground">{t('perm.try.samples')}</span>
              {script.samples.map((x, i) => <Button key={i} size="xs" variant="outline" onClick={() => setTrial({ tool: script.tool, args: JSON.stringify(x.args), out: null, busy: false })}><bdi dir="ltr" className="max-w-40 truncate font-mono">{JSON.stringify(x.args)}</bdi>{x.expect && ` · ${t(x.expect === 'allow' ? 'perm.allowed' : 'perm.blocked')}`}</Button>)}
            </div>
          )}
          <div className="mt-1 flex flex-wrap items-start gap-1.5">
            <NativeSelect value={trial.tool} onChange={(e) => setTrial({ ...trial, tool: e.target.value, out: null })} aria-label={t('perm.rules.tool')}><option value="">{t('perm.script.pick')}</option>{toolOptions}</NativeSelect>
            <Textarea dir="ltr" rows={1} value={trial.args} onChange={(e) => setTrial({ ...trial, args: e.target.value })} aria-label={t('perm.try.args')} className="min-h-8 w-56 flex-1 font-mono text-xs" />
            <Button variant="outline" disabled={!trial.tool || trial.busy} onClick={tryIt} data-try>{t('perm.try.go')}</Button>
          </div>
          {trial.out && <div className="mt-1 text-sm" data-try-result={String(trial.out.allow)}><Badge status={trial.out.allow ? 'ok' : 'err'}>{t(trial.out.allow ? 'perm.allowed' : 'perm.blocked')}</Badge> <bdi dir="ltr" className="text-xs text-muted-foreground">{trial.out.reason || ''}</bdi></div>}
          <div className="mt-1 text-xs text-muted-foreground">{t('perm.try.hint')}</div>
        </section>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t('perm.cancel')}</Button>
          <Button variant="primary" onClick={() => onDone(tidy(p))} data-done>{t('perm.done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Typed text stays as typed (a trailing comma, a half-written word); the rule carries its value.
function RuleValue({ rule, onChange, label }) {
  const [text, setText] = useState(ruleText(rule.value));
  return <Input dir="ltr" value={text} onChange={(e) => { setText(e.target.value); onChange(ruleValue(rule.op, e.target.value)); }} aria-label={label} className="w-40 flex-1 font-mono" />;
}
