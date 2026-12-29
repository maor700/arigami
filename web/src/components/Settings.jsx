// Settings — one screen, FOUR categories + a collapsed "Advanced" drawer per
// page (AUDIT2, docs/SETTINGS-IA.md §6): General · Connections · Host · Extensions. A left rail on
// desktop, horizontal chips on phones, deep-linkable as
// #/settings/<category>[/<section>]. Each category is its own file under
// ./settings/; this shell only owns the nav, the Escape/hotkey-recording key
// handler and the scroll-to-section on open.
//
// The old `voice` and `automation` categories are still accepted as route ids
// (BrainView links to #/settings/automation/heartbeat, older bookmarks to
// #/settings/voice): they land on the General page with the drawer open at
// the matching section. Nothing was deleted — the ADV/MOVE items of the audit
// sit inside each page's <Advanced> drawer.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { setPrefs } from '../lib/prefs.js';
import { Wave } from './ui.jsx';
import { Button } from './ui/button.jsx';
import { Tip } from './ui/tooltip.jsx';
import { Icon } from '../lib/icons.js';
import { useT } from '../lib/i18n.js';
import { overlayOpen } from '../lib/esc-interrupt.js';
import { useStore } from '../lib/store.js';
import { useIsDesktop } from '../lib/useMedia.js';
import { faXmark, faSliders, faLink, faServer, faPuzzlePiece, faWandMagicSparkles, faShieldHalved } from '@fortawesome/free-solid-svg-icons';
import General from './settings/Appearance.jsx';
import Connections from './settings/Connections.jsx';
import HostPage from './settings/Host.jsx';
import ExtensionsPage from './settings/Extensions.jsx';
import CustomizationPage from './settings/Customization.jsx';
import PermissionsPage from './settings/Permissions.jsx';
import SettingsFind from './settings/Find.jsx';

// Route ids App.jsx accepts. The first four are the nav; `voice` and
// `automation` are legacy aliases that resolve onto `appearance` (General).
// EXT added `extensions` as a category of its own rather than a block inside
// Host: installing one is a decision about running foreign code, and it needs
// room for a permission list and a settings form per extension.
// PROMPT1 added `customization`: how the agents behave (the instruction blocks; later per-agent/session inheritance)
// is not a fact about the machine, so it is not Host.
export const SETTINGS_CATEGORIES = ['appearance', 'connections', 'host', 'extensions', 'customization', 'permissions', 'voice', 'automation'];
export const SETTINGS_NAV = ['appearance', 'connections', 'host', 'extensions', 'customization', 'permissions'];
const ICONS = { appearance: faSliders, connections: faLink, host: faServer, extensions: faPuzzlePiece, customization: faWandMagicSparkles, permissions: faShieldHalved };

// Legacy category → {cat, section}. `automation` without a section opens the
// heartbeat (its only user-facing control); `voice` opens the voice block.
export function resolveCategory(category, section = '') {
  if (category === 'voice') return { cat: 'appearance', section: section || 'voice' };
  if (category === 'automation') return { cat: 'appearance', section: section || 'heartbeat' };
  return { cat: SETTINGS_NAV.includes(category) ? category : 'appearance', section };
}

export default function Settings({ category = 'appearance', section = '', initialAdd = false, onCategory, onClose }) {
  const t = useT();
  const desktop = useIsDesktop();
  const { config } = useStore();
  const [recordingHotkey, setRecordingHotkey] = useState(false);
  const { cat, section: sec } = resolveCategory(category, section);
  const voiceEnabled = !!config?.voiceEnabled;

  // While a voice hotkey is being recorded the next chord is captured (Voice.jsx owns the button, we own the
  // listener so the capture phase beats every other global key handler).
  useEffect(() => {
    if (!recordingHotkey) return undefined;
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const parts = [];
      if (e.metaKey) parts.push('Cmd');
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      const key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toUpperCase() : e.key;
      if (!['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) parts.push(key);
      if (parts.length > 1 || (parts.length === 1 && !['Cmd', 'Ctrl', 'Alt', 'Shift'].includes(parts[0]))) {
        setPrefs({ voiceHotkey: parts.join('+') });
        setRecordingHotkey(false);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [recordingHotkey]);

  // Escape closes the page, after a dialog or a field had the first use of it.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || overlayOpen()) return;
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Every page starts at its top. A link to a section scrolls there after it.
  const pane = useRef(null);
  useLayoutEffect(() => { if (pane.current) pane.current.scrollTop = 0; }, [cat]);

  // Deep link to a section (#/settings/connections/claude) → scroll to it once
  // the category has rendered (sections inside the drawer open it first).
  useEffect(() => {
    if (!sec) return;
    const id = setTimeout(() => document.getElementById(`settings-${sec}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 120);
    return () => clearTimeout(id);
  }, [cat, sec]);

  const navItem = (id) => (
    <button
      key={id}
      type="button"
      onClick={() => onCategory?.(id)}
      aria-current={cat === id ? 'page' : undefined}
      className={desktop
        ? `flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-start text-sm outline-none focus-visible:outline-2 focus-visible:outline-ring ${cat === id ? 'row-selected font-medium text-fg' : 'text-fgdim hover:bg-muted hover:text-fg'}`
        : `relative flex h-11 shrink-0 cursor-pointer items-center gap-1.5 px-3 text-sm outline-none after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full ${cat === id ? 'font-medium text-fg after:bg-foreground' : 'text-fgdim after:bg-transparent'}`}
    >
      <span className="w-4 text-center text-xs"><Icon icon={ICONS[id]} /></span>
      {t(`settings.cat.${id}`)}
    </button>
  );

  let body;
  if (cat === 'connections') body = <Connections initialAdd={initialAdd} section={sec} />;
  else if (cat === 'host') body = <HostPage section={sec} />;
  else if (cat === 'extensions') body = <ExtensionsPage />;
  else if (cat === 'permissions') body = <PermissionsPage section={sec} />;
  else if (cat === 'customization') body = <CustomizationPage section={sec} />;
  else body = <General section={sec} voiceEnabled={voiceEnabled} recording={recordingHotkey} setRecording={setRecordingHotkey} />;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-panel">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-hair px-4">
        <Wave />
        <span className="text-sm font-semibold text-fg">{t('settings.title')}</span>
        <span className="hidden text-xs text-fgdim sm:inline">/ {t(`settings.cat.${cat}`)}</span>
        <SettingsFind />
        <Tip label={t('chrome.settings.closeTitle')}>
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t('chrome.settings.closeTitle')}>
            <Icon icon={faXmark} />
          </Button>
        </Tip>
      </div>

      {!desktop && (
        <div className="thin-scroll flex shrink-0 overflow-x-auto border-b border-hair px-2">
          {SETTINGS_NAV.map(navItem)}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {desktop && (
          <nav className="flex w-[13rem] shrink-0 flex-col gap-0.5 border-e border-hair px-2 py-3">
            {SETTINGS_NAV.map(navItem)}
          </nav>
        )}
        <div ref={pane} data-settings-pane className="thin-scroll min-h-0 flex-1 overflow-y-auto">
          <div key={cat} className="mx-auto w-full max-w-[40rem] px-4 py-5 sm:px-7">{body}</div>
        </div>
      </div>
    </div>
  );
}
