// The settings pages, in the groups of the menu, and where the sections of the older, larger pages went. The ids are in
// links that people and agents keep (#/settings/<page>/<section>), so an old address must go on working.
import { faBell, faBrain, faDisplay, faHeartPulse, faKey, faLink, faMicrophone, faMobileScreen, faPuzzlePiece, faServer, faShieldHalved, faSliders, faUserGear, faWandMagicSparkles } from '@fortawesome/free-solid-svg-icons';

export const SETTINGS_GROUPS = [
  { id: 'prefs', pages: ['appearance', 'voice', 'notifications'] },
  { id: 'agents', pages: ['accounts', 'customization', 'memory', 'permissions'] },
  { id: 'links', pages: ['connections', 'passwords', 'access', 'extensions'] },
  { id: 'system', pages: ['host', 'health'] },
];
export const SETTINGS_NAV = SETTINGS_GROUPS.flatMap((g) => g.pages);
export const ADMIN_PAGES = new Set(['passwords']);
export const PAGE_ICONS = {
  appearance: faDisplay, voice: faMicrophone, notifications: faBell,
  accounts: faUserGear, customization: faWandMagicSparkles, memory: faBrain, permissions: faShieldHalved,
  connections: faLink, passwords: faKey, access: faMobileScreen, extensions: faPuzzlePiece,
  host: faServer, health: faHeartPulse, fallback: faSliders,
};

const MOVED = {
  appearance: { voice: 'voice', 'voice-advanced': 'voice', memory: 'memory', heartbeat: 'memory', telemetry: 'host' },
  automation: { '': 'memory', heartbeat: 'memory', telemetry: 'host' },
  connections: { claude: 'accounts', 'claude-more': 'accounts', notifications: 'notifications', passwords: 'passwords', remote: 'access' },
  host: { users: 'access', 'users-list': 'access', screen: 'access', resources: 'health', budgets: 'health', health: 'health' },
};

/** The page that an address shows now. */
export function resolveCategory(category, section = '') {
  const moved = MOVED[category]?.[section];
  if (moved) return { cat: moved, section: section || (category === 'automation' ? 'heartbeat' : '') };
  return { cat: SETTINGS_NAV.includes(category) ? category : 'appearance', section };
}
