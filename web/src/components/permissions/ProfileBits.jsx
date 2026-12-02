// Profiles outside the Permissions page: the launcher's picker, the badge of a restricted session (it opens that session's
// own permissions), its header-menu items.
import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { confirmDialog } from '../../lib/confirm.js';
import { toast, toastError } from '../../lib/toast.js';
import { Badge, Button, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, Label, Tip, TooltipProvider } from '../ui/index.js';
import { useProfiles } from '../../lib/profiles.js';
import { NativeSelect } from '../EngineToggle.jsx';
import AdjustDialog from './AdjustDialog.jsx';
import SessionPermissions from './SessionPermissions.jsx';

/** Next to the engine. Full (nothing) unless one is picked; not shown on a host that cannot run restricted sessions. */
/** `adjust` / `onAdjust`: the picked profile as changed for the session about to start (left out where there is none). */
export function ProfilePicker({ value, onChange, adjust, onAdjust, className = '' }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { list, on } = useProfiles();
  if (!on) return null;
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`} data-profile-picker>
      <Label>{t('perm.profile')}</Label>
      <NativeSelect value={value || ''} onChange={(e) => { onAdjust?.(undefined); onChange(e.target.value); }} aria-label={t('perm.profile')}>
        <option value="">{t('perm.full')}</option>
        {list.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </NativeSelect>
      {value && onAdjust && <Button size="sm" variant="outline" onClick={() => setOpen(true)} data-adjust-open>{t('perm.adjust')}</Button>}
      {adjust && <Badge status="info" data-adjusted><button type="button" className="cursor-pointer" onClick={() => onAdjust(undefined)} title={t('perm.adjust.undo')}>{t('perm.ses.changed')} ×</button></Badge>}
      {open && <AdjustDialog profile={value} value={adjust} onClose={() => setOpen(false)} onDone={(spec) => { onAdjust(spec); setOpen(false); }} />}
    </div>
  );
}

const OPEN = 'arigami:session-permissions';

/** Opens the session's own permissions. `listen`: this one answers the header menu's item too. */
export function RestrictedBadge({ session, compact = false, listen = false }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const id = session?.id;
  useEffect(() => {
    if (!listen) return undefined;
    const on = (e) => { if (e.detail === id) setOpen(true); };
    window.addEventListener(OPEN, on);
    return () => window.removeEventListener(OPEN, on);
  }, [listen, id]);
  if (!session?.profile) return null;
  const { name, changed, stale } = session.profile;
  const label = [t('perm.badge', { name }), changed && t('perm.ses.changed'), stale && t('perm.ses.staleShort')].filter(Boolean).join(' · ');
  const stop = (f) => (e) => { e.stopPropagation(); f?.(e); };
  return (
    <TooltipProvider>
      <Tip label={label}>
        <Badge variant="outline" status={stale ? 'warn' : changed ? 'info' : undefined} data-restricted={name} data-restricted-changed={changed || undefined} className="min-w-0">
          <ShieldCheck aria-hidden="true" />
          <button type="button" aria-label={label} onPointerDown={stop()} onClick={stop(() => setOpen(true))} onKeyDown={stop()} className={`cursor-pointer truncate ${compact ? 'max-w-[4.5rem]' : 'max-w-[18rem]'}`}>{compact ? <bdi>{name}</bdi> : label}</button>
        </Badge>
      </Tip>
      {/* a portal's events still bubble to the row the badge sits in */}
      {open && <span className="contents" onClick={stop()} onPointerDown={stop()} onKeyDown={stop()}><SessionPermissions session={session} onClose={() => setOpen(false)} /></span>}
    </TooltipProvider>
  );
}

/** Header menu: a restricted session's permissions, or another profile for it; a Full session's as a new profile. */
export function ProfileMenuItems({ session }) {
  const t = useT();
  const { list, on } = useProfiles();
  if (!on) return null;
  const apply = (id, name) =>
    api.post('/session-profiles/apply', { session: session.id, profile: id })
      .then(async (r) => {
        toast(`${t('perm.applied', { name })}. ${t('perm.appliedNote')}`);
        if (r.waiting && (await confirmDialog({ title: t('perm.restart.one'), body: t('perm.restart.hint'), confirmLabel: t('perm.restart.idle'), cancelLabel: t('perm.restart.no') }))) return api.post('/session-profiles/restart', { session: session.id, when: 'idle' });
        return undefined;
      })
      .catch((e) => toastError(e.body?.error || e.message));
  return (
    <>
      {session.profile
        ? <DropdownMenuItem data-session-permissions-open onSelect={() => setTimeout(() => window.dispatchEvent(new CustomEvent(OPEN, { detail: session.id })), 50)}>{t('perm.ses.title')}</DropdownMenuItem>
        : <DropdownMenuItem data-save-profile onSelect={() => { location.hash = `#/settings/permissions/from-${session.id}`; }}>{t('perm.saveAs')}</DropdownMenuItem>}
      {session.profile && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-apply-profile>{t('perm.apply')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {list.map(([id, name]) => <DropdownMenuItem key={id} onSelect={() => apply(id, name)}>{name}</DropdownMenuItem>)}
            <div className="max-w-56 px-2 py-1.5 text-xs text-muted-foreground">{t('perm.appliedNote')}</div>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
    </>
  );
}
