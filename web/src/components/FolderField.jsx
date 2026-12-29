// Where a new session works: the default folder, a repository of this host, a folder of an open session, or a typed path.
import { useEffect, useId, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { useT } from '../lib/i18n.js';
import { sessionLabel } from './ui.jsx';
import { NativeSelect } from './EngineToggle.jsx';
import { Checkbox } from './ui/checkbox.jsx';
import { Input } from './ui/input.jsx';
import { Label } from './ui/label.jsx';

const RECENT = 6;
const OTHER = '__other';
const norm = (p) => String(p || '').trim().replace(/(.)[\\/]+$/, '$1');
const lastPart = (p) => norm(p).split(/[\\/]/).filter(Boolean).pop() || norm(p);
const folderOf = (s) => norm(s.metadata?.worktree || s.cwd);

/** The choices of the list as [path, name]: repositories first, then the folders of the open sessions. */
export function folderChoices({ defaultCwd, repos, sessions }) {
  const seen = new Set([norm(defaultCwd)]);
  const add = (path) => { const p = norm(path); if (!p || seen.has(p)) return false; seen.add(p); return true; };
  const own = (repos || []).filter((r) => r.present && add(r.dir)).map((r) => [norm(r.dir), r.name]);
  const recent = [...(sessions || [])]
    .filter((s) => !s.archived && s.cwd && !s.metadata?.worktree)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .filter((s) => add(s.cwd)).slice(0, RECENT).map((s) => [norm(s.cwd), lastPart(s.cwd)]);
  return { repos: own, recent };
}

/** The open sessions that work in this very folder. */
export const sessionsIn = (sessions, path) => (sessions || []).filter((s) => !s.archived && !!path && folderOf(s) === norm(path));

export default function FolderField({ value, onChange, defaultCwd, sessions, separate, onSeparate, canSeparate, className = '' }) {
  const t = useT();
  const id = useId();
  const [repos, setRepos] = useState([]);
  const [typing, setTyping] = useState(false);
  const [info, setInfo] = useState(null); // {for, exists, isGit, path}
  useEffect(() => { api.get('/onboarding/repos').then((r) => setRepos(Array.isArray(r) ? r : [])).catch(() => {}); }, []);
  const choices = useMemo(() => folderChoices({ defaultCwd, repos, sessions }), [defaultCwd, repos, sessions]);
  const path = norm(value) || norm(defaultCwd);
  const listed = path === norm(defaultCwd) || [...choices.repos, ...choices.recent].some(([p]) => p === path);
  const other = typing || !listed;

  useEffect(() => {
    if (!path) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      api.post('/onboarding/detect-local', { path }).then((r) => { if (live) setInfo({ ...r, for: path }); }).catch(() => { if (live) setInfo(null); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [path]);
  const now = info?.for === path ? info : null;
  const isGit = !!now?.isGit;
  const offer = isGit && canSeparate;
  useEffect(() => { if (now && !offer && separate) onSeparate(false); }, [now, offer, separate]); // eslint-disable-line react-hooks/exhaustive-deps

  const others = isGit || path !== norm(defaultCwd) ? sessionsIn(sessions, now?.path || path) : [];
  const pick = (v) => { if (v === OTHER) return setTyping(true); setTyping(false); onChange(v); };

  return (
    <div className={`flex flex-col gap-1.5 ${className}`} data-folder-field>
      <Label htmlFor={id}>{t('launcher.folder.label')}</Label>
      <NativeSelect id={id} value={other ? OTHER : path} onChange={(e) => pick(e.target.value)} className="w-full" wrapperClassName="w-full">
        {defaultCwd && <option value={norm(defaultCwd)}>{t('launcher.folder.default')}</option>}
        {choices.repos.length > 0 && <optgroup label={t('launcher.folder.repos')}>{choices.repos.map(([p, name]) => <option key={p} value={p}>{name}</option>)}</optgroup>}
        {choices.recent.length > 0 && <optgroup label={t('launcher.folder.recent')}>{choices.recent.map(([p, name]) => <option key={p} value={p}>{`${name} · ${p}`}</option>)}</optgroup>}
        <option value={OTHER}>{t('launcher.folder.other')}</option>
      </NativeSelect>
      {other && (
        <Input
          value={value}
          dir="ltr"
          autoFocus={typing}
          aria-label={t('launcher.empty.workingDir')}
          onChange={(e) => { setTyping(true); onChange(e.target.value); }}
          placeholder={defaultCwd || '~/projects/my-app'}
          className="text-start font-mono"
        />
      )}
      {now && !now.exists && <div role="alert" data-folder-missing className="text-xs text-destructive">{t('launcher.folder.missing', { path })}</div>}
      {others.length > 0 && !separate && (
        <div role="status" data-folder-shared={others.length} className="rounded-md border border-[var(--hb-warn)] px-3 py-2 text-xs leading-relaxed text-foreground">
          {others.length === 1 ? t('launcher.folder.sharedOne', { name: sessionLabel(others[0]) }) : t('launcher.folder.sharedMany', { n: others.length })}
        </div>
      )}
      {offer && (
        <label className="flex cursor-pointer items-start gap-2 py-1 text-sm coarse:min-h-11 coarse:items-center">
          <Checkbox checked={separate} onCheckedChange={(v) => onSeparate(v === true)} data-folder-separate className="mt-0.5" />
          <span className="min-w-0">
            <span className="block text-foreground">{t('launcher.folder.separate')}</span>
            <span className="block text-xs text-muted-foreground">{t('launcher.folder.separateHint')}</span>
          </span>
        </label>
      )}
    </div>
  );
}
