import { useEffect, useState } from 'react';
import { Brain, ChevronDown, Globe, LogOut, Monitor, Puzzle, Settings as SettingsIcon, Wrench } from 'lucide-react';
import { setScreenModal, signOut, useStore } from '../../lib/store.js';
import { api } from '../../lib/api.js';
import { toastError } from '../../lib/toast.js';
import { DEFAULT_ENGINE, normalizeEngine } from '../../lib/engines.js';
import { snapshotUsage, providerForEngine } from '../../lib/providers.js';
import { useT, dirOf } from '../../lib/i18n.js';
import { UsageMini } from '../Usage.jsx';
import { MachineMini } from '../Machine.jsx';
import MicButton from '../MicButton.jsx';
import { StatusDot } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';

// Footer profile dropdown — consolidates the former standalone footer buttons
// (setup / skills / brain / settings) behind one menu, fronted by the account
// the host is currently running as. Accounts, Integrations and Voice moved
// into Settings (SET): #/settings/connections, #/settings/voice. AUDIT2: sign
// out lives here (it left Settings › Host › danger zone) — the only logout.
function ProfileMenu({ active, onOpenSkills, onOpenBrain, onOpenSetup, onOpenSettings }) {
  const t = useT();
  const { auth } = useStore();
  const canLogout = !!auth && auth.authMode !== 'off';
  // "My browser": the owner's own profile. Sign in to a site here once; an agent
  // can then ASK for that one site (request_login) and you approve per site.
  // On Linux it opens on the shared desktop, so the global screen view shows it.
  const openMyBrowser = async () => {
    try {
      const r = await api.post('/browser/vault/open', {});
      if (r?.display) setScreenModal({ control: true });
    } catch (e) {
      toastError(t('rail.myBrowserFailed', { error: e.message || e }));
    }
  };
  const logout = async () => {
    await api.post('/auth/logout').catch(() => {});
    signOut();
  };
  const label = active?.label || t('rail.noAccount');
  const initial = (label.trim()[0] || '?').toUpperCase();
  return (
    <div className="min-w-0 flex-1">
      <DropdownMenu>
        <Tip label={t('rail.profileSettings')}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" aria-label={t('rail.profileSettings')} data-profile-menu className="w-full min-w-0 justify-start gap-2 px-1.5 text-muted-foreground">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-semibold text-foreground">{initial}</span>
              <span dir={dirOf(label)} className="ui-start min-w-0 flex-1 truncate text-xs">{label}</span>
              <ChevronDown className="size-3.5 shrink-0" />
            </Button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent side="top" align="start" className="w-56">
          <DropdownMenuLabel className="text-2xs font-normal text-muted-foreground">{t('rail.runningAs')}</DropdownMenuLabel>
          <div className="flex items-center gap-2 px-2 pb-1.5">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-semibold text-foreground">{initial}</span>
            <span className="min-w-0 truncate text-sm font-medium text-foreground">{label}</span>
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => onOpenSkills?.()}><Puzzle /> {t('rail.skills')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onOpenBrain?.()}><Brain /> {t('rail.brain')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onOpenSetup?.()}><Wrench /> {t('rail.setup')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={openMyBrowser}><Globe /> {t('rail.myBrowser')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onOpenSettings?.()}><SettingsIcon /> {t('rail.settings')}</DropdownMenuItem>
          {canLogout && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={logout}><LogOut /> {t('auth.settings.logout')}</DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export default function RailFooter({ sessions, selectedId, serverCount, config, conn, isDesktop, onOpenSettings, onOpenSkills, onOpenBrain, onOpenSetup, onOpenShortcuts }) {
  const t = useT();
  const { usage, accounts, accountUsage } = useStore();
  const [screenAvailable, setScreenAvailable] = useState(false);
  // Global (not per-session) screen-share — poll availability so the icon
  // hides itself cleanly instead of showing a button that fails on click
  // (e.g. before VNC setup runs on a machine, or if the service stops).
  useEffect(() => {
    let stop = false;
    const tick = () => api.get('/screen/status').then((r) => { if (!stop) setScreenAvailable(!!r?.available); }).catch(() => { if (!stop) setScreenAvailable(false); });
    tick();
    const iv = setInterval(tick, 15_000);
    return () => { stop = true; clearInterval(iv); };
  }, []);
  // The header reflects the ACTIVE account. Derive it from the per-account map so
  // switching accounts updates instantly instead of lagging on the generic
  // usage-updated broadcast (which only fires when the active usage changes).
  // P1-11: the active engine = the selected session's, else the host default.
  const selSession = selectedId ? sessions.find((s) => s.id === selectedId) : null;
  const activeEngine = selSession ? normalizeEngine(selSession.engine) : DEFAULT_ENGINE;
  const activeProvider = providerForEngine(activeEngine);
  const otherId = activeProvider === 'claude' ? null : accounts?.activeIds?.[activeProvider];
  const activeUsage = activeProvider !== 'claude'
    ? (otherId && (accountUsage?.[otherId] || snapshotUsage((accounts?.accounts || []).find((a) => a.id === otherId)))) || null
    : (accounts?.activeId && accountUsage?.[accounts.activeId]) || usage;
  const proxyUp = !!config;
  return (
    <>
      {/* usage charts (session / week) — compact, above the footer. Reflects the
          active account (see activeUsage above). F8: hidden until the first
          session exists — a percentage without context on the first screen. */}
      {serverCount > 0 && <UsageMini usage={activeUsage} provider={activeProvider} />}
      {/* what the machine is doing — the snapshot sessions read via host_resources — under the usage. On a phone
          the rail's height belongs to the sessions: shown only under pressure. */}
      <MachineMini quiet={!isDesktop} />

      {/* footer: proxy status line, then the profile menu with the small utilities */}
      <div className="border-t border-border px-2 pt-1 pb-2">
        {(isDesktop || !proxyUp) && <div className="flex items-center gap-1.5 px-1.5 py-1 text-2xs text-muted-foreground" data-rail-proxy>
          <StatusDot status={proxyUp ? 'ok' : conn === 'open' ? 'warn' : 'idle'} />
          <span className="min-w-0 flex-1 truncate">
            {proxyUp ? t('rail.proxyUp', { n: serverCount }) : t('rail.proxyUnreachable')}
          </span>
        </div>}
        <div className="flex items-center gap-0.5">
          <ProfileMenu
            active={(accounts?.accounts || []).find((a) => a.id === (accounts?.activeIds?.[activeProvider] ?? accounts?.activeId)) || null}
            onOpenSkills={onOpenSkills}
            onOpenBrain={onOpenBrain}
            onOpenSetup={onOpenSetup}
            onOpenSettings={onOpenSettings}
          />
          {!isDesktop && serverCount > 0 && <UsageMini usage={activeUsage} provider={activeProvider} chip />}
          {/* VOICE1: voice COMMANDS (switch/create sessions, settings…) — the
              composer mic dictates; this one goes through the router. */}
          <MicButton
            mode="command"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-xs text-muted-foreground hover:bg-muted hover:text-foreground tap coarse:h-8 coarse:w-11 [&_svg]:size-4"
          />
          {screenAvailable && (
            <Tip label={t('rail.screen')}>
              <Button variant="ghost" size="icon-sm" onClick={() => setScreenModal(true)} aria-label={t('rail.screen')} className="text-muted-foreground">
                <Monitor />
              </Button>
            </Tip>
          )}
          {/* Keyboard shortcuts: nothing to press on a phone — desktop only. */}
          {onOpenShortcuts && isDesktop && (
            <Tip label={t('rail.keyboardShortcutsTitle')}>
              <Button variant="ghost" size="icon-sm" onClick={onOpenShortcuts} aria-label={t('rail.keyboardShortcuts')} className="text-muted-foreground">
                <span aria-hidden="true">?</span>
              </Button>
            </Tip>
          )}
        </div>
      </div>
    </>
  );
}
