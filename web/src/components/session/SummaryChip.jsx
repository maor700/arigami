import { useState } from 'react';
import { ListChecks, RefreshCw, X } from 'lucide-react';
import { api } from '../../lib/api.js';
import { toastError } from '../../lib/toast.js';
import { useT, dirOf } from '../../lib/i18n.js';
import Md from '../Md.jsx';
import { Button } from '../ui/button.jsx';
import { Checkbox } from '../ui/checkbox.jsx';
import { Label } from '../ui/label.jsx';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.jsx';
import { Tip } from '../ui/tooltip.jsx';

// Auto (follow the conversation) | English segmented control, reused in the
// summary popover's empty state (pre-choice) and footer (post-generation).
function LangToggle({ value, onChange, disabled }) {
  const t = useT();
  return (
    <span role="group" aria-label={t('rail.summaryLanguage')} className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
      {[['auto', t('rail.auto')], ['he', t('rail.hebrew')], ['en', t('rail.english')]].map(([key, label]) => (
        <button
          key={key}
          type="button"
          aria-pressed={value === key}
          onClick={() => value !== key && onChange(key)}
          disabled={disabled}
          className={`h-5 cursor-pointer rounded-sm px-1.5 text-2xs leading-none outline-none focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 coarse:h-9 coarse:px-3 ${
            value === key ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {label}
        </button>
      ))}
    </span>
  );
}

// Manually-enabled status brief for the session. The button lives in the header;
// clicking opens a popover with the summary + controls. A cheap headless run
// generates it server-side (folding only the transcript delta on auto-update).
export default function SummaryChip({ session }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const summary = session.statusSummary;
  const busy = !!session.summarizing;
  const on = !!summary;
  const sid = session.id;
  // Language chosen in the empty state, before the first summary exists.
  const [pendingLang, setPendingLang] = useState('auto');

  const enable = () => api.post(`/sessions/${sid}/summary`, { autoUpdate: summary?.autoUpdate ?? false, lang: pendingLang })
    .catch((e) => toastError(t('rail.summaryFailed', { msg: e.message || e })));
  const updateNow = () => api.post(`/sessions/${sid}/summary/update`)
    .catch((e) => toastError(t('rail.updateFailed', { msg: e.message || e })));
  const toggleAuto = () => api.patch(`/sessions/${sid}/summary`, { autoUpdate: !summary?.autoUpdate }).catch(() => {});
  const setLang = (lang) => api.patch(`/sessions/${sid}/summary`, { lang }).catch((e) => toastError(t('rail.updateFailed', { msg: e.message || e })));
  const turnOff = () => { api.del(`/sessions/${sid}/summary`).catch(() => {}); setOpen(false); };
  const lang = summary?.lang || 'auto';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label={t('rail.statusSummary')}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            data-summary-chip
            aria-label={t('rail.statusSummary')}
            className={`shrink-0 gap-1.5 px-2 ${on ? 'text-foreground' : 'text-muted-foreground'} aria-expanded:bg-muted aria-expanded:text-foreground`}
          >
            {busy ? <span className="host-spinner size-3" /> : <ListChecks />}
            <span className="hidden sm:inline">{t('rail.summary')}</span>
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent align="end" className="w-[21.25rem] max-w-[calc(100vw-1rem)] p-0">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="text-sm font-medium text-foreground">{t('rail.statusSummary')}</span>
          <span className="ms-auto flex items-center gap-0.5">
            {on && (
              <Tip label={t('rail.updateNow')}>
                <Button variant="ghost" size="icon-xs" onClick={updateNow} disabled={busy} aria-label={t('rail.updateNow')} className="text-muted-foreground">
                  <RefreshCw className={busy ? 'animate-spin' : ''} />
                </Button>
              </Tip>
            )}
            <Button variant="ghost" size="icon-xs" onClick={() => setOpen(false)} aria-label={t('rail.close')} className="text-muted-foreground">
              <X />
            </Button>
          </span>
        </div>
        <div className="max-h-[42vh] overflow-y-auto px-3 py-2.5">
          {!on ? (
            <div className="text-xs text-muted-foreground">
              <p className="mb-2.5">{t('rail.summaryIntro')}</p>
              <div className="mb-2.5 flex items-center gap-2">
                <span>{t('rail.language')}</span>
                <LangToggle value={pendingLang} onChange={setPendingLang} />
              </div>
              <Button variant="default" onClick={enable}>{t('rail.summarizeConversation')}</Button>
            </div>
          ) : busy && !summary.text ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground"><span className="host-spinner size-3" /> {t('rail.generating')}</div>
          ) : (
            <div className="md text-sm" dir={dirOf(summary.text || '')}>
              <Md>{summary.text || '…'}</Md>
            </div>
          )}
        </div>
        {on && (
          <div className="flex items-center gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <Checkbox id={`sum-auto-${sid}`} checked={!!summary.autoUpdate} onCheckedChange={toggleAuto} />
              <Label htmlFor={`sum-auto-${sid}`} className="cursor-pointer text-xs font-normal">{t('rail.autoUpdateEachTurn')}</Label>
            </span>
            {/* Output language: Auto (follow the conversation) | English */}
            <span className="ms-auto">
              <LangToggle value={lang} onChange={setLang} disabled={busy} />
            </span>
          </div>
        )}
        {on && (
          <div className="border-t border-border px-3 py-1.5 text-end">
            <Button variant="link" size="xs" onClick={turnOff} className="text-destructive">{t('rail.turnOff')}</Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
