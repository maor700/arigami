// Settings: one screen with small pages in groups (settings/pages.js, docs/SETTINGS-IA.md §7). A left rail on a desktop; on
// a phone the name of the page opens the same menu as a sheet. Deep links are #/settings/<page>[/<section>]. Each page is
// its own file under ./settings/; this shell only owns the menu, the Escape/hotkey-recording key handler and the
// scroll-to-section on open.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { setPrefs } from '../lib/prefs.js';
import { Wave } from './ui.jsx';
import { Button } from './ui/button.jsx';
import { Tip } from './ui/tooltip.jsx';
import { Icon } from './ChatIcon.jsx';
import { useT } from '../lib/i18n.js';
import { overlayOpen } from '../lib/esc-interrupt.js';
import { useStore } from '../lib/store.js';
import { useIsDesktop } from '../lib/useMedia.js';
import { faXmark, faChevronDown } from '@fortawesome/free-solid-svg-icons';
import General from './settings/Appearance.jsx';
import Voice from './settings/Voice.jsx';
import Connections, { Notifications } from './settings/Connections.jsx';
import Passwords from './settings/Passwords.jsx';
import MemoryLearning from './settings/MemoryLearning.jsx';
import { BrainHeartbeat } from './settings/Automation.jsx';
import HealthPage from './settings/HealthPage.jsx';
import { ADMIN_PAGES, PAGE_ICONS, SETTINGS_GROUPS, SETTINGS_NAV, resolveCategory } from './settings/pages.js';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from './ui/sheet.jsx';
import HostPage from './settings/Host.jsx';
import ExtensionsPage from './settings/Extensions.jsx';
import CustomizationPage from './settings/Customization.jsx';
import PermissionsPage from './settings/Permissions.jsx';
import SettingsFind from './settings/Find.jsx';
import RailMenuButton from './RailMenuButton.jsx';

export { SETTINGS_CATEGORIES } from '../lib/route.js';
export { SETTINGS_NAV, resolveCategory };

export default function Settings({ category = 'appearance', section = '', initialAdd = false, onCategory, onClose }) {
  const t = useT();
  const desktop = useIsDesktop();
  const { auth } = useStore();
  const admin = !!auth?.isAdmin || auth?.authMode === 'off';
  const [menu, setMenu] = useState(false);
  const [recordingHotkey, setRecordingHotkey] = useState(false);
  const { cat, section: sec } = resolveCategory(category, section);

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

  const pick = (id) => { setMenu(false); onCategory?.(id); };
  const navItem = (id) => (
    <button
      key={id}
      type="button"
      onClick={() => pick(id)}
      aria-current={cat === id ? 'page' : undefined}
      className={`flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-start text-sm outline-none focus-visible:outline-2 focus-visible:outline-ring coarse:min-h-11 ${cat === id ? 'row-selected font-medium text-fg' : 'text-fgdim hover:bg-muted hover:text-fg'}`}
    >
      <span className="w-4 text-center text-xs"><Icon icon={PAGE_ICONS[id]} /></span>
      {t(`settings.cat.${id}`)}
    </button>
  );
  const groups = SETTINGS_GROUPS.map((g) => (
    <div key={g.id} role="group" aria-label={t(`settings.group.${g.id}`)} data-settings-group={g.id} className="flex flex-col gap-0.5">
      <div aria-hidden="true" className="px-2.5 pb-1 text-xs font-medium text-fgdim">{t(`settings.group.${g.id}`)}</div>
      {g.pages.filter((id) => admin || !ADMIN_PAGES.has(id)).map(navItem)}
    </div>
  ));

  let body;
  if (cat === 'voice') body = <Voice recording={recordingHotkey} setRecording={setRecordingHotkey} />;
  else if (cat === 'notifications') body = <Notifications />;
  else if (cat === 'accounts' || cat === 'access' || cat === 'connections') body = <Connections part={cat} initialAdd={initialAdd} section={sec} />;
  else if (cat === 'memory') body = <><MemoryLearning first /><BrainHeartbeat /></>;
  else if (cat === 'passwords') body = admin ? <Passwords /> : null;
  else if (cat === 'host') body = <HostPage section={sec} />;
  else if (cat === 'health') body = <HealthPage />;
  else if (cat === 'extensions') body = <ExtensionsPage />;
  else if (cat === 'permissions') body = <PermissionsPage section={sec} />;
  else if (cat === 'customization') body = <CustomizationPage section={sec} />;
  else body = <General />;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-panel">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-hair px-4">
        <RailMenuButton />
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
        <>
          <button type="button" data-settings-menu onClick={() => setMenu(true)} aria-haspopup="dialog" aria-expanded={menu} className="flex h-11 shrink-0 cursor-pointer items-center gap-2 border-b border-hair px-4 text-start text-sm font-medium text-fg">
            <span className="w-4 text-center text-xs text-fgdim"><Icon icon={PAGE_ICONS[cat]} /></span>
            <span className="min-w-0 flex-1 truncate">{t(`settings.cat.${cat}`)}</span>
            <span className="text-xs text-fgdim"><Icon icon={faChevronDown} /></span>
          </button>
          <Sheet open={menu} onOpenChange={setMenu}>
            <SheetContent side="bottom" aria-describedby={undefined}>
              <SheetHeader><SheetTitle>{t('settings.title')}</SheetTitle></SheetHeader>
              <nav className="thin-scroll -mx-2 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">{groups}</nav>
            </SheetContent>
          </Sheet>
        </>
      )}

      <div className="flex min-h-0 flex-1">
        {desktop && (
          <nav className="thin-scroll flex w-[13rem] shrink-0 flex-col gap-4 overflow-y-auto border-e border-hair px-2 py-3">
            {groups}
          </nav>
        )}
        <div ref={pane} data-settings-pane className="thin-scroll min-h-0 flex-1 overflow-y-auto">
          <div key={cat} className="mx-auto w-full max-w-[40rem] px-4 py-5 sm:px-7 [&>section:first-child]:mt-0">{body}</div>
        </div>
      </div>
    </div>
  );
}
