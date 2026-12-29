// A page that is asked for shows, whatever covers the screen: the wizard, the settings, the launcher, an agent page or the overview sheet.
import { test, expect, describe, beforeAll, beforeEach } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'open page')) {
  let p;
  let fromPush;
  beforeAll(async () => {
    p = await cockpit();
    Object.assign(p.host.replies, { '/memory/log': [], '/memory/learning': { runs: [] } });
    navigator.serviceWorker = { addEventListener: (_t, fn) => { fromPush = fn; }, removeEventListener() {}, getRegistration: async () => null, register: async () => null };
  }, 30_000);
  beforeEach(() => { localStorage.removeItem('arigami.wizardDismissed'); p.host.replies['/onboarding/wizard'] = { done: true }; });

  const session = (id, extra = {}) => ({ id, title: `Session ${id}`, cwd: '/work/repo', metadata: {}, claude: { state: 'idle' }, updatedAt: '2026-01-01T10:00:00Z', tabs: [{ id: `${id}-chat`, type: 'session', title: 'Session' }], activeTabId: `${id}-chat`, ...extra });
  const sessions = [session('a', { sessionState: { state: 'approve', reason: 'sign-in' } }), session('b')];
  const unfinished = { done: false, mode: 'full', required: [], current: 'claude', steps: [{ id: 'claude', title: 'Connect Claude', status: 'todo', skippable: false, fixable: true, detail: '' }] };
  const visible = () => p.$$('[data-pool-session]').find((e) => !e.hasAttribute('inert'))?.dataset.poolSession ?? null;
  const menuButton = () => p.$$('main button').find((b) => /sessions/i.test(b.getAttribute('aria-label') || ''));
  const COVERS = ['#/settings/appearance', '#/skills', '#/brain', '#/setup', '#/wizard', '#/new', '#/ticket/ABC-1', '#/agents/__new__'];

  describe('over every page', () => {
    for (const cover of COVERS) {
      test(`${cover}: a push notification opens its session`, async () => {
        await p.open({ hash: '#/session/b', sessions });
        await p.hash(cover);
        expect(visible()).toBeNull();
        await p.act(async () => fromPush({ data: { type: 'navigate-session', sessionId: 'a' } }));
        await p.settle();
        expect(visible()).toBe('a');
        expect(location.hash).toStartWith('#/session/a');
      });

      test(`${cover}: "next" opens the waiting session, also when it was the last one open`, async () => {
        await p.open({ hash: '#/session/a', sessions });
        await p.hash(cover);
        await p.fire(document.body, 'keydown', { key: 'j', metaKey: true });
        expect(visible()).toBe('a');
      });
    }
  });

  describe('the first-run wizard', () => {
    test('keeps the menu button on a phone, and New session replaces it', async () => {
      p.host.replies['/onboarding/wizard'] = unfinished;
      await p.open({ hash: '#/session/a', sessions, desktop: false });
      await p.hash('#/wizard');
      expect(visible()).toBeNull();
      expect(menuButton()).toBeTruthy();
      await p.click(menuButton());
      await p.click(p.$$('[data-rail-drawer] button').find((b) => /New session/.test(b.textContent)));
      expect(location.hash).toBe('#/new');
    });

    test('does not cover an address that names a session, and opens by itself only until it is left', async () => {
      p.host.replies['/onboarding/wizard'] = unfinished;
      await p.open({ hash: '#/session/a', sessions });
      expect(visible()).toBe('a');
      await p.open({ sessions });
      expect(visible()).toBeNull();
      await p.hash('#/session/a');
      expect(visible()).toBe('a');
      await p.open({ sessions });
      expect(visible()).toBe('a');
    });
  });

  test('the overview sheet closes when the machine opens in full', async () => {
    const side = await import('../web/src/lib/side.js');
    await p.open({ hash: '#/session/a', sessions, desktop: false });
    await p.act(async () => side.setSide({ sheet: true }));
    await p.settle();
    expect(p.$('[data-side-sheet]')).toBeTruthy();
    await p.act(async () => p.store.setScreenModal({ sessionId: 'a', control: true }));
    await p.settle(50);
    expect(side.getSide().sheet).toBe(false);
    await p.act(async () => p.store.setScreenModal(false));
  });
}
