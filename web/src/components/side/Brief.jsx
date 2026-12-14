// One summary, two lengths. The short one is the text the list shows on hover. The full one opens under it, in place.
import { ChevronDown, MoreHorizontal, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useT } from '../../lib/i18n.js';
import { setSide, useSideState } from '../../lib/side.js';
import { toastError } from '../../lib/toast.js';
import { useLoaded } from '../../lib/useLoaded.js';
import { usePrefs } from '../../lib/prefs.js';
import BidiText from '../BidiText.jsx';
import { Ago } from '../session-state/index.js';
import { Button } from '../ui/button.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';
import { Tip } from '../ui/tooltip.jsx';

const LANGS = [['auto', 'rail.auto'], ['he', 'rail.hebrew'], ['en', 'rail.english']];

function Part({ label, value }) {
  const list = Array.isArray(value) ? value : null;
  if (list ? !list.length : !value) return null;
  return (
    <div className="mt-2.5">
      <div className="text-2xs text-muted-foreground">{label}</div>
      {list ? (
        <ul className="mt-0.5 list-disc ps-4 text-sm leading-snug text-foreground/90 marker:text-muted-foreground">
          {list.map((x, i) => <BidiText key={i} as="li" text={x} className="mt-1" />)}
        </ul>
      ) : <BidiText text={value} className="text-sm leading-snug text-foreground/90" />}
    </div>
  );
}

/** `goal={false}` where the goal is on the screen already. `children` sits between the short text and the full one. */
export function Brief({ session, goal = true, children }) {
  const t = useT();
  const open = !!useSideState().full[session.id];
  const short = session.brief;
  const loaded = useLoaded(`/sessions/${session.id}?fields=brief`, open && short?.at);
  const full = loaded?.brief;
  const { briefFields } = usePrefs(); // which parts of the full summary this device shows
  const shows = (k) => briefFields[k];
  const toggle = () => setSide((s) => ({ full: { ...s.full, [session.id]: !open } }));
  if (!short?.tldr) {
    const start = () => api.post(`/sessions/${session.id}/summary`, {}).catch((e) => toastError(t('rail.summaryFailed', { msg: e.message || e })));
    return (
      <div data-brief="none">
        <p className="text-sm leading-relaxed text-muted-foreground">{session.summarizing ? t('rail.generating') : t(session.briefPrefs?.off ? 'side.brief.off' : 'side.brief.none')}</p>
        {children}
        {!session.summarizing && <Button variant="outline" size="sm" className="mt-2" data-brief-start onClick={start}>{t('side.brief.start')}</Button>}
      </div>
    );
  }
  return (
    <div data-brief={open ? 'full' : 'short'}>
      <BidiText as="p" text={short.tldr} data-brief-tldr="" className="text-sm leading-relaxed text-foreground" />
      {children}
      {open && (full ? (
        <div data-brief-full="">
          {goal && shows('goal') && <Part label={t('brief.goal')} value={full.goal} />}
          {shows('done') && <Part label={t('brief.done')} value={full.done} />}
          {shows('decided') && <Part label={t('brief.decided')} value={full.decided} />}
          {shows('open') && <Part label={t('brief.open')} value={full.open} />}
          {shows('next') && <Part label={t('brief.next')} value={full.next} />}
        </div>
      ) : <span className="host-spinner mt-2 block size-3" />)}
      {Object.values(briefFields).some(Boolean) && <button
        type="button"
        data-brief-toggle=""
        aria-expanded={open}
        onClick={toggle}
        className="mt-2 inline-flex cursor-pointer items-center gap-1 rounded-md py-0.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring coarse:min-h-11"
      >
        {t(open ? 'side.brief.less' : 'side.brief.more')}<ChevronDown className={`size-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>}
    </div>
  );
}

/** When it was written, "now", and how it is written: the language, and whether the host keeps it up to date. */
export function BriefTools({ session }) {
  const t = useT();
  const at = `/sessions/${session.id}/summary`;
  const run = (p) => p.catch((e) => toastError(t('rail.updateFailed', { msg: e.message || e })));
  if (!session.brief?.tldr) return null;
  return (
    <>
      <Ago at={session.brief.at} className="text-2xs whitespace-nowrap text-muted-foreground" />
      <Tip label={t('rail.updateNow')}>
        <Button variant="ghost" size="icon-xs" data-brief-update="" aria-label={t('rail.updateNow')} disabled={!!session.summarizing} onClick={() => run(api.post(`${at}/update`))}>
          <RefreshCw className={session.summarizing ? 'animate-spin' : ''} />
        </Button>
      </Tip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" data-brief-menu="" aria-label={t('side.brief.settings')}><MoreHorizontal /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuItem onSelect={() => run(api.post(`${at}/update?full=true`))}>{t('side.brief.rewrite')}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{t('rail.summaryLanguage')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={session.briefPrefs?.lang || 'auto'} onValueChange={(lang) => run(api.patch(at, { lang }))}>
            {LANGS.map(([id, key]) => <DropdownMenuRadioItem key={id} value={id}>{t(key)}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" data-brief-off="" onSelect={() => run(api.del(at))}>{t('side.brief.turnOff')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
