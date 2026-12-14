// Settings › Customization › states. The host's eight keep what they mean and can change how they look. A state the owner
// adds is a name that the agent may declare at the end of a turn, or that the owner sets by hand.
import { useEffect, useState } from 'react';
import { Plus, RotateCcw, Trash2 } from 'lucide-react';
import { api } from '../../lib/api.js';
import { toastError } from '../../lib/toast.js';
import { useStoreValue } from '../../lib/store.js';
import { useT } from '../../lib/i18n.js';
import { COLORS, STATE_ICONS, STATE_IDS, StateGlyph, stateName } from '../session-state/index.js';
import { Button } from '../ui/button.jsx';
import { Input } from '../ui/input.jsx';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { Section, Segmented, Toggle } from './shared.jsx';

const GROUPS = ['need', 'progress', 'done'];
const isOwn = (s) => s.id.startsWith('own_');

function Look({ state, save }) {
  const t = useT();
  const color = COLORS[state.color];
  const cell = (on) => `flex size-7 cursor-pointer items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring coarse:size-11 ${on ? 'bg-muted ring-1 ring-border' : 'hover:bg-muted'}`;
  return (
    <Popover>
      <Tip label={t('states.look')}>
        <PopoverTrigger asChild>
          <Button variant="outline" size="icon-sm" data-state-look={state.id} aria-label={`${t('states.look')}: ${stateName(state)}`} className={color}><StateGlyph icon={state.icon} className="size-4" /></Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent align="start" className="w-64 coarse:w-80">
        <div className="mb-3 flex flex-wrap gap-1" role="radiogroup" aria-label={t('states.color')}>
          {Object.entries(COLORS).map(([id, cls]) => (
            <button key={id} type="button" role="radio" aria-checked={state.color === id} aria-label={t(`states.color.${id}`)} title={t(`states.color.${id}`)} onClick={() => save({ color: id })} className={`${cell(state.color === id)} ${cls}`}><span className="size-3.5 rounded-full bg-current" /></button>
          ))}
        </div>
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={t('states.icon')}>
          {Object.keys(STATE_ICONS).map((id) => (
            <button key={id} type="button" role="radio" aria-checked={state.icon === id} aria-label={t(`states.icon.${id}`)} title={t(`states.icon.${id}`)} onClick={() => save({ icon: id })} className={`${cell(state.icon === id)} ${color}`}><StateGlyph icon={id} className="size-4" /></button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// Saved when the owner leaves the field, so that a half-written name never reaches the list. Esc takes it back.
function Text({ value, save, ...props }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => draft.trim() !== value && save(draft.trim(), () => setDraft(value));
  return (
    <Input
      {...props}
      value={draft}
      dir="auto"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape' && draft !== value) { e.stopPropagation(); setDraft(value); }
      }}
    />
  );
}

export default function StateSettings() {
  const t = useT();
  const states = useStoreValue((s) => s.states);
  const [fresh, setFresh] = useState(null); // the id of the state that was just added: its name takes the cursor
  const fail = (e) => toastError(t('rail.couldntSave', { msg: e?.message || e }));
  const save = (s, patch, undo) => api.patch(`/states/${s.id}`, patch).catch((e) => { undo?.(); fail(e); });
  const system = STATE_IDS.map((id) => states.find((s) => s.id === id)).filter(Boolean);
  const own = states.filter(isOwn);
  const changed = system.some((s) => s.name || s.hidden || s.icon !== s.id || s.color !== (s.id === 'screen' ? 'ask' : s.id));
  const add = () => api.post('/states', { name: t('states.newName') }).then((r) => setFresh(r.state?.id), fail);
  return (
    <Section id="states" title={t('states.title')}>
      <p className="mb-2 text-xs text-fgdim">{t('states.intro')}</p>
      <div className="rounded-lg border border-hair px-3">
        {system.map((s) => (
          <div key={s.id} data-state-row={s.id} className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-b border-hair py-2 last:border-b-0">
            <Look state={s} save={(p) => save(s, p)} />
            {/* The cockpit's own word is not saved: it stays in the language of whoever reads. */}
            <Text value={stateName(s)} save={(v, undo) => save(s, { name: v === t(`state.${s.id}`) ? '' : v }, undo)} maxLength={40} aria-label={t('states.name')} data-state-name={s.id} className="h-8 w-32 shrink-0 text-sm" />
            <span className="min-w-0 flex-1 text-xs text-fgdim max-sm:order-last max-sm:basis-full">{t(`states.when.${s.id}`)}</span>
            {s.group === 'need'
              ? <span className="ms-auto text-xs text-fgdim">{t('states.always')}</span>
              : <span className="ms-auto"><Toggle aria-label={t('states.show', { name: stateName(s) })} on={!s.hidden} onChange={(v) => save(s, { hidden: !v })} /></span>}
          </div>
        ))}
      </div>
      {own.length > 0 && (
        <div className="mt-3 rounded-lg border border-hair px-3">
          {own.map((s) => (
            <div key={s.id} data-own-state={s.id} className="border-b border-hair py-2.5 last:border-b-0">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Look state={s} save={(p) => save(s, p)} />
                <Text value={s.name} save={(v, undo) => save(s, { name: v }, undo)} maxLength={40} aria-label={t('states.name')} data-state-name={s.id} autoFocus={fresh === s.id} onFocus={(e) => fresh === s.id && e.currentTarget.select()} className="h-8 w-32 shrink-0 text-sm" />
                <Segmented label={t('states.group')} value={s.group} onChange={(group) => save(s, { group })} options={GROUPS.map((g) => ({ value: g, label: t(`states.group.${g}`) }))} />
                <Tip label={t('states.delete')}>
                  <Button variant="ghost" size="icon-sm" data-state-delete={s.id} aria-label={`${t('states.delete')}: ${s.name}`} onClick={() => api.del(`/states/${s.id}`).catch(fail)} className="ms-auto text-muted-foreground"><Trash2 /></Button>
                </Tip>
              </div>
              <Text value={s.when || ''} save={(when, undo) => save(s, { when }, undo)} maxLength={200} data-state-when={s.id} aria-label={t('states.whenLabel')} placeholder={t('states.whenPlaceholder')} className="mt-2 h-8 w-full text-sm" />
            </div>
          ))}
        </div>
      )}
      <div className="mt-2 flex items-center gap-2">
        <Button variant="outline" size="sm" data-add-state onClick={add}><Plus /> {t('states.add')}</Button>
        {changed && <Button variant="ghost" size="sm" data-reset-states onClick={() => api.del('/states').catch(fail)}><RotateCcw /> {t('states.reset')}</Button>}
      </div>
      <p className="mt-2 text-xs text-fgdim">{t('states.ownHint')}</p>
    </Section>
  );
}
