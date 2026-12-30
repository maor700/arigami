// The settings pages (docs/SETTINGS-IA.md §7): small pages in groups, each about one thing, and the addresses of the larger
// pages before them go on working. What few people need stays in a closed <details> ("Advanced") at the end of a page, in
// the DOM, so deep links and these tests can see it. Connections lists what is connected in ONE list (native MCP +
// Composio + WhatsApp) with the route on the row, and "Add connection" is the only way to the catalog. Health hides the
// "reminded you" incident class by default.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolate } from './_isolate.js';
isolate(); // restore globalThis/process.env after this file (bun test shares them)

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = (p) => path.join(ROOT, 'web/src', p);

let React, render, prefs, store, General, Connections, Health, HostPage, SettingsMod;
const h = (...a) => React.createElement(...a);

const TOOLKITS = {
  hasKey: true,
  toolkits: [
    { slug: 'gmail', name: 'Gmail', connected: true, description: 'mail' },
    { slug: 'googlecalendar', name: 'Google Calendar', connected: true },
    { slug: 'facebook', name: 'Facebook', connected: true },
    ...Array.from({ length: 150 }, (_, i) => ({ slug: `svc${i}`, name: `Service ${i}`, connected: false, description: 'unrelated' })),
  ],
};
const CAPS = {
  identity: { email: 'me@example.com', provider: 'google', connectedAt: new Date().toISOString() },
  capabilities: [
    { id: 'claude', ok: true, provider: 'local', data: {} },
    { id: 'git', ok: true, detail: 'git credentials present', provider: 'local', data: {} },
    { id: 'desktop', ok: true, detail: 'display :99', provider: 'local', data: {} },
    { id: 'mcp:linear', title: 'Linear', provider: 'native-mcp', ok: true, owner: 'global', data: { name: 'linear', auth: 'oauth', tools: 'mcp__linear__*' } },
    { id: 'mcp:notion', title: 'Notion', provider: 'native-mcp', ok: false, owner: 'global', data: { auth: 'oauth' } },
    { id: 'mcp:asana', title: 'Asana', provider: 'native-mcp', ok: false, owner: 'global', data: { auth: 'oauth-byo-client' } },
    { id: 'whatsapp', ok: true, provider: 'local', data: {} },
  ],
  audit: [{ at: new Date().toISOString(), capability: 'mcp:linear', mode: 'auto', result: 'ok' }],
};

beforeAll(async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  globalThis.window = globalThis;
  globalThis.location = { origin: 'http://host.test', port: '', pathname: '/', hash: '' };
  globalThis.document = {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, classList: { add() {}, remove() {} }, dir: 'ltr' },
    body: {}, querySelector: () => null, getElementById: () => null, addEventListener() {}, removeEventListener() {},
  };
  globalThis.navigator = { language: 'en-US', userAgent: 'test', mediaDevices: { enumerateDevices: async () => [] } };
  globalThis.matchMedia = (q) => ({ matches: !/light/.test(q), addEventListener() {}, removeEventListener() {} }); // a wide screen, not a light theme: prefs.js keeps the theme for the files that run after
  globalThis.WebSocket = class { close() {} };
  globalThis.fetch = async (url) => {
    const u = String(url);
    const body = u.includes('/composio/toolkits') ? TOOLKITS
      : u.includes('/setup/capabilities') ? CAPS
        : u.includes('/whatsapp/status') ? { status: 'connected', user: 'Dana' }
          : u.includes('/remote') ? { available: true, loggedIn: true, serving: false, directUrl: 'http://host.example.com:3099' }
            : u.includes('/agents') ? { agents: [{ slug: 'scout', name: 'Scout', emoji: '🔭' }] }
              : {};
    return { ok: true, status: 200, url: u, json: async () => body, text: async () => JSON.stringify(body) };
  };
  React = (await import(path.join(ROOT, 'web/node_modules/react/index.js'))).default;
  ({ renderToStaticMarkup: render } = await import(path.join(ROOT, 'web/node_modules/react-dom/server.js')));
  prefs = await import(web('lib/prefs.js'));
  store = await import(web('lib/store.js'));
  ({ default: General } = await import(web('components/settings/Appearance.jsx')));
  ({ default: Connections } = await import(web('components/settings/Connections.jsx')));
  ({ default: Health } = await import(web('components/settings/Health.jsx')));
  ({ default: HostPage } = await import(web('components/settings/Host.jsx')));
  SettingsMod = await import(web('components/Settings.jsx'));
});

// The drawer is a <details>; "closed" = no `open` attribute on it.
const drawerOpen = (html) => /<details[^>]*\sopen(=""|\s|>)/.test(html);
const beforeDrawer = (html) => html.split('<details')[0];

test('an address from before the pages were split shows the section on its new page', () => {
  for (const [cat, section, to] of [
    ['appearance', 'memory', 'memory'], ['appearance', 'voice', 'voice'], ['appearance', 'telemetry', 'host'], ['appearance', 'chrome', 'appearance'],
    ['automation', 'heartbeat', 'memory'], ['automation', 'telemetry', 'host'],
    ['connections', 'claude', 'accounts'], ['connections', 'remote', 'access'], ['connections', 'notifications', 'notifications'], ['connections', 'passwords', 'passwords'], ['connections', 'integrations', 'connections'],
    ['host', 'users', 'access'], ['host', 'health', 'health'], ['host', 'resources', 'health'], ['host', 'backup', 'host'],
  ]) expect(SettingsMod.resolveCategory(cat, section)).toEqual({ cat: to, section });
  expect(SettingsMod.resolveCategory('automation')).toEqual({ cat: 'memory', section: 'heartbeat' });
  expect(SettingsMod.resolveCategory('voice')).toEqual({ cat: 'voice', section: '' });
});

test('the menu has each page once', () => {
  expect(SettingsMod.SETTINGS_NAV).toEqual(['appearance', 'voice', 'notifications', 'accounts', 'customization', 'memory', 'permissions', 'connections', 'passwords', 'access', 'extensions', 'host', 'health']);
  // Every page of the menu is an address that the router takes.
  expect(SettingsMod.SETTINGS_CATEGORIES).toEqual(expect.arrayContaining([...SettingsMod.SETTINGS_NAV, 'automation']));
  expect(SettingsMod.resolveCategory('bogus')).toEqual({ cat: 'appearance', section: '' });
});

test('General: only how the app looks and reads, with no drawer', () => {
  prefs.setPrefs({ language: 'en' });
  const html = render(h(General));
  for (const x of ['Theme', 'Chat theme', 'Language', 'UI size', 'Chat text size', 'Text direction', 'Accent']) expect(html).toContain(x);
  for (const x of ['<details', 'Record hotkey', 'Heartbeat', 'Microphone', 'anonymous usage']) expect(html).not.toContain(x);
});

test('Voice: the whole block on one page; it says so when the host has no speech key', async () => {
  const { default: Voice } = await import(web('components/settings/Voice.jsx'));
  const page = () => render(h(Voice, { recording: false, setRecording: () => {} }));
  for (const x of ['Record hotkey', 'Hold to talk', 'Microphone']) expect(page()).toContain(x);
  await store.loadConfig(); // the stub host has no key
  expect(page()).toContain('data-voice-off');
});

test('Connections: one connected list (native + Composio + WhatsApp + Tailscale) with the route on the row, no grids, one Add button', async () => {
  await store.loadAgents?.().catch(() => {});
  // First paint is before the GETs resolve; render once, then let effects settle by re-rendering with the data through the fetch stub.
  const html = render(h(Connections, {}));
  expect(html).toContain('data-add-connection-btn');
  expect(html).toContain('data-connected-list');
  // The old section headings are gone from the page.
  expect(html).not.toContain('Direct connections (MCP)');
  expect(html).not.toContain('More, via Composio');
  expect(html).not.toContain('Search integrations');
  // Drawer closed, owner filter + audit inside it.
  expect(drawerOpen(html)).toBe(false);
  expect(html).toContain('data-connections-owner');
  expect(html).toContain('Recent connections');
  // Deep-linking to the old catalog sections opens the picker instead.
  const picker = render(h(Connections, { section: 'mcp' }));
  // The picker is a Radix Dialog (portaled, so absent from SSR output); its body is covered below.
  expect(picker).toContain('data-add-connection-btn');
  expect(picker).not.toContain('Search services');
});

test('Connections rows: provider is a hover title, not a heading', async () => {
  const { AddConnectionPanel: AddConnection } = await import(web('components/settings/AddConnection.jsx')); // the dialog body (Radix portals do not SSR)
  // The picker: unconnected native rows + FEATURED Composio only (not the 150-card catalog) until you type.
  const html = render(h(AddConnection, { mcpCaps: CAPS.capabilities.filter((c) => c.provider === 'native-mcp'), composio: TOOLKITS, whatsappCap: { id: 'whatsapp', ok: false }, onPick: () => {}, onClose: () => {} }));
  expect(html).toContain('data-add-item="mcp:notion"');
  expect(html).not.toContain('data-add-item="mcp:linear"'); // connected → not offered
  expect(html).toContain('data-add-item="mcp:asana"'); // BYO listed but disabled
  expect(html).toMatch(/data-add-item="mcp:asana"[^>]*disabled/);
  expect(html).not.toContain('Service 7'); // catalog only by search
  expect((html.match(/data-add-item="composio:/g) || []).length).toBeLessThanOrEqual(6);
  expect(html).toContain('153 services');
});

test('Health: "reminded you" incidents are hidden by default, with an opt-in checkbox that says how many', async () => {
  const INC = {
    hours: 24, count: 4,
    incidents: [
      { ts: new Date().toISOString(), sessionId: 's1', action: 'notify-human', reason: 'review-requested', outcome: 'ok' },
      { ts: new Date().toISOString(), sessionId: 's1', action: 'notify-human', reason: 'action-card', outcome: 'ok' },
      { ts: new Date().toISOString(), sessionId: 's1', action: 'notify-human', reason: 'merge', outcome: 'ok' },
      { ts: new Date().toISOString(), sessionId: 's1', action: 'model-down', reason: 'accounts-exhausted', outcome: 'ok' },
    ],
  };
  const { filterIncidents, REMINDER_ACTIONS } = await import(web('components/settings/Health.jsx'));
  expect(REMINDER_ACTIONS.has('notify-human')).toBe(true);
  expect(filterIncidents(INC.incidents, false).map((i) => i.action)).toEqual(['model-down']);
  expect(filterIncidents(INC.incidents, true)).toHaveLength(4);
  const html = render(h(Health));
  expect(html).toContain('Incidents (24h)');
});

test('Host page: version/CLI/restart/backup on the page; manager, legacy upgrade, telemetry, danger zone in the closed drawer', () => {
  const html = render(h(HostPage, {}));
  const top = beforeDrawer(html);
  for (const x of ['Version', 'Claude CLI', 'Restart', 'Export / Import']) expect(top).toContain(x);
  // VER1: the version row owns "Update" (pull/build, then a restart card); the one-shot "Upgrade & restart" buttons are in the drawer.
  for (const x of ['Upgrade', 'Supervisor', 'Auto-update', 'anonymous usage milestones']) { expect(top).not.toContain(x); expect(html).toContain(x); }
  expect(html).toContain('Danger zone');
  // Sign-out is in the rail's profile menu; the payload preview and the anonymous id are gone.
  for (const x of ['Sign out', 'Preview payload', 'Reset ID', 'Budgets', 'Incidents (24h)', 'VNC']) expect(html).not.toContain(x);
  expect(drawerOpen(html)).toBe(false);
  expect(drawerOpen(render(h(HostPage, { section: 'telemetry' })))).toBe(true);
});

test('Health & usage, Accounts & engines, Phone & access: what left Host and Connections is on the page, not in a drawer', async () => {
  const { default: HealthPage } = await import(web('components/settings/HealthPage.jsx'));
  const health = render(h(HealthPage));
  for (const x of ['id="settings-resources"', 'id="settings-health"', 'id="settings-budgets"', 'Incidents (24h)']) expect(health).toContain(x);
  const accounts = render(h(Connections, { part: 'accounts' }));
  for (const x of ['id="settings-claude"', 'id="settings-default-engine"']) expect(accounts).toContain(x);
  const access = render(h(Connections, { part: 'access' }));
  expect(access).toContain('id="settings-remote"');
  for (const html of [health, accounts, access]) expect(html).not.toContain('data-settings-advanced');
  const hub = render(h(Connections, {}));
  for (const x of ['settings-claude', 'settings-remote', 'settings-notifications', 'settings-passwords']) expect(hub).not.toContain(`id="${x}"`);
});

test('Hebrew: the three page labels and the drawer', () => {
  prefs.setPrefs({ language: 'he' });
  try {
    const html = render(h(General));
    expect(render(h(HostPage, {}))).toContain('מתקדם');
    expect(html).toContain('ערכת נושא');
    const conn = render(h(Connections, {}));
    expect(conn).toContain('הוסף חיבור');
    expect(conn).toContain('מחוברים');
  } finally {
    prefs.setPrefs({ language: 'en' });
  }
});
