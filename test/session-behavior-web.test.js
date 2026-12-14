// What the session view DOES, on the whole cockpit: which tabs exist, what activates one (a click, the URL, the host,
// a command), what a hidden session keeps and stops doing, and the panel beside the chat.
import { test, expect, describe, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'session view behaviour')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);

  const CHANGES = '__changes', ORCH = '__orchestration';
  const session = (id, extra = {}) => ({
    id, title: `Session ${id}`, color: '#2C6BD6', cwd: '/work/repo', metadata: {}, claude: { state: 'idle' }, updatedAt: '2026-01-01T10:00:00Z',
    tabs: [{ id: 'chat', type: 'session', title: 'Session' }, { id: 'site', type: 'url', title: 'Site', url: '/__artifacts/one/' }, { id: 'notes', type: 'content', title: 'Notes', format: 'markdown', body: 'Hello notes' }],
    activeTabId: 'chat', ...extra,
  });
  const pool = (id) => p.$(`[data-pool-session="${id}"]`);
  const bodyOf = (id, tab) => pool(id).querySelector(`[data-tab-body="${tab}"]`);
  const shown = (id) => [...pool(id).querySelectorAll('[data-tab-body]')].filter((x) => !x.className.includes('kept-hidden')).map((x) => x.dataset.tabBody);
  const tabs = () => p.$$('[data-tab-active]');
  const tab = (name) => tabs().find((x) => x.textContent.startsWith(name));
  const activations = () => p.writes().filter((c) => c.path.endsWith('/activate-tab')).map((c) => [c.path, c.body.tabId]);
  const open = (extra = {}) => p.open({ hash: '#/session/a', sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 })], ...extra });
  const row = (id) => p.$(`[data-session-row="${id}"]`);

  describe('which tabs exist', () => {
    test('Changes follows the chat; Orchestration follows it once the session has children', async () => {
      await open();
      expect(tabs().map((x) => x.textContent)).toEqual(['Session', 'Changes', 'Site', 'Notes']);
      await p.pushSession(session('b', { sortOrder: 1, metadata: { master: 'a' } }));
      expect(tabs().map((x) => x.textContent)).toEqual(['Session', 'Changes', 'Orchestration', 'Site', 'Notes']);
    });

    test('a Changes tab the agent opened is not doubled, and a session without tabs still has a chat', async () => {
      await open({ sessions: [session('a', { tabs: [{ id: 'chat', type: 'session', title: 'Session' }, { id: 'mine', type: 'changes', title: 'My changes' }] })] });
      expect(tabs().map((x) => x.textContent)).toEqual(['Session', 'My changes']);
      await open({ sessions: [session('a', { tabs: [], activeTabId: null })] });
      expect(tabs().map((x) => x.textContent)).toEqual(['Session', 'Changes']);
      expect(shown('a')).toEqual(['__session']);
    });
  });

  describe('what activates a tab', () => {
    test('a click shows the tab, tells the host and writes the URL; the chat has the bare URL', async () => {
      await open();
      await p.click(tab('Site'));
      expect(shown('a')).toEqual(['site']);
      expect(activations()).toEqual([['/sessions/a/activate-tab', 'site']]);
      expect(location.hash).toBe('#/session/a/tab/site');
      await p.click(tab('Session'));
      expect(shown('a')).toEqual(['chat']);
      expect(location.hash).toBe('#/session/a');
    });

    test('Changes is local: the host is not told', async () => {
      await open();
      await p.fire(tab('Changes'), 'keydown', { key: 'Enter' });
      expect(shown('a')).toEqual([CHANGES]);
      expect(location.hash).toBe(`#/session/a/tab/${CHANGES}`);
      expect(activations()).toEqual([]);
    });

    test('the tab in the URL wins on load and on a later hash change; an unknown tab is ignored', async () => {
      await open({ hash: '#/session/a/tab/notes' });
      expect(shown('a')).toEqual(['notes']);
      await p.hash(`#/session/a/tab/${CHANGES}`);
      expect(shown('a')).toEqual([CHANGES]);
      await p.hash('#/session/a/tab/gone');
      expect(shown('a')).toEqual([CHANGES]);
    });

    test('the host activates a tab over the local choice, but an update that does not change it leaves the choice alone', async () => {
      await open();
      await p.click(tab('Changes'));
      await p.pushSession(session('a', { sortOrder: 0, status: 'In Review' }));
      expect(shown('a')).toEqual([CHANGES]);
      await p.pushSession(session('a', { sortOrder: 0, activeTabId: 'site' }));
      expect(shown('a')).toEqual(['site']);
    });

    test('the chat is shown when the host names a tab that is not there, and when the open tab closes', async () => {
      await open({ sessions: [session('a', { activeTabId: 'gone' })] });
      expect(shown('a')).toEqual(['chat']);
      await p.click(tab('Notes'));
      const s = session('a');
      await p.pushSession({ ...s, tabs: s.tabs.slice(0, 2) });
      expect(shown('a')).toEqual(['chat']);
    });

    test('window commands: an addressed one reaches its session, an unaddressed one reaches the visible session only', async () => {
      await open();
      await p.click(row('b'));
      await p.forget();
      await p.command('host:activate-tab', { tabId: 'site' });
      expect([shown('a'), shown('b')]).toEqual([['chat'], ['site']]);
      await p.command('host:open-changes', {});
      expect([shown('a'), shown('b')]).toEqual([['chat'], [CHANGES]]);
      await p.command('host:open-changes', { sessionId: 'a' });
      await p.click(row('a'));
      expect(shown('a')).toEqual([CHANGES]);
      await p.command('host:activate-tab', { sessionId: 'a', tabId: 'notes' });
      expect(shown('a')).toEqual(['notes']);
    });

    test('the chat tab asks for the cursor on a wide screen, unless the session waits for an answer', async () => {
      let asks = 0;
      const on = () => { asks += 1; };
      window.addEventListener('host:focus-input', on);
      const during = async (fn) => { asks = 0; await fn(); return asks > 0; };
      expect(await during(() => open())).toBe(true);
      expect(await during(() => p.click(tab('Site')))).toBe(false);
      expect(await during(() => p.click(tab('Session')))).toBe(true);
      expect(await during(() => open({ sessions: [session('a', { claude: { state: 'awaiting-input' } })] }))).toBe(false);
      expect(await during(() => open({ desktop: false }))).toBe(false);
      window.removeEventListener('host:focus-input', on);
    });
  });

  describe('keep-alive', () => {
    test('a session left behind keeps its tab bodies (the same iframe) and its tab; it drops the tab bar and the chat', async () => {
      await open();
      await p.click(tab('Site'));
      const frame = bodyOf('a', 'site').querySelector('iframe');
      expect(frame).not.toBeNull();
      await p.click(row('b'));
      expect(pool('a').className).toContain('kept-hidden');
      expect(pool('a').hasAttribute('inert')).toBe(true);
      expect(pool('a').querySelector('[data-tab-active]')).toBeNull();
      expect(bodyOf('a', 'chat').children.length).toBe(0);
      expect(bodyOf('a', 'site').querySelector('iframe')).toBe(frame);
      await p.click(row('a'));
      expect(shown('a')).toEqual(['site']);
      expect(bodyOf('a', 'site').querySelector('iframe')).toBe(frame);
      expect(bodyOf('a', 'chat').children.length).toBeGreaterThan(0);
    });

    test('a hidden session is frozen: its updates are drawn when it comes back, and it never writes the URL', async () => {
      await open();
      await p.click(row('b'));
      const s = session('a', { sortOrder: 0 });
      await p.pushSession({ ...s, activeTabId: 'late', tabs: [...s.tabs, { id: 'late', type: 'content', title: 'Late', body: 'Late body' }] });
      expect(bodyOf('a', 'late')).toBeNull();
      expect(location.hash).toBe('#/session/b');
      await p.click(row('a'));
      expect(shown('a')).toEqual(['late']);
      expect(bodyOf('a', 'late').textContent).toContain('Late body');
    });

    test('a page opened over the session (settings, new session) keeps the session mounted', async () => {
      await open();
      await p.click(tab('Site'));
      const frame = bodyOf('a', 'site').querySelector('iframe');
      await p.click(p.$('[data-rail-new]'));
      expect(pool('a').className).toContain('kept-hidden');
      await p.click(row('a'));
      expect(bodyOf('a', 'site').querySelector('iframe')).toBe(frame);
    });

    test('reload remounts the visible site tab only', async () => {
      await open();
      const frames = () => ['a', 'b'].map((id) => bodyOf(id, 'site').querySelector('iframe'));
      await p.click(row('b'));
      await p.click(tab('Site'));
      const [a, b] = frames();
      await p.command('host:reload-tab');
      expect(frames()[0]).toBe(a);
      expect(frames()[1]).not.toBe(b);
    });
  });

  describe('the tab bodies and the header', () => {
    test('a site in a sandbox, html content in a sandbox, markdown content, and a site without an address', async () => {
      const extra = [{ id: 'html', type: 'content', title: 'Html', format: 'html', body: '<b>x</b>' }, { id: 'empty', type: 'url', title: 'Empty' }, { id: 'app', type: 'url', title: 'App', url: 'http://localhost:4000/' }];
      await open({ sessions: [session('a', { tabs: [...session('a').tabs, ...extra] })] });
      expect(bodyOf('a', 'site').querySelector('iframe').getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-popups');
      expect(bodyOf('a', 'app').querySelector('iframe').hasAttribute('sandbox')).toBe(false);
      expect(bodyOf('a', 'html').querySelector('iframe').getAttribute('sandbox')).toBe('allow-scripts');
      expect(bodyOf('a', 'notes').textContent).toContain('Hello notes');
      expect(bodyOf('a', 'empty').querySelector('iframe')).toBeNull();
    });

    test('an archived session has no composer; its restore button brings it back', async () => {
      await open({ sessions: [session('a', { archived: true })] });
      const chat = bodyOf('a', 'chat');
      expect(chat.querySelector('textarea')).toBeNull();
      await p.click([...chat.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Restore session'));
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/sessions/a', body: { archived: false } }]);
    });

    test('the header menu offers edit, add a tab, restart, clear and archive; archive asks first', async () => {
      await open();
      await p.menu(p.$('[data-header-menu]'));
      const items = p.$$('[role="menuitem"]').map((x) => x.textContent.replace(/⌘T$/, '').trim());
      for (const name of ['Edit details', 'Open a URL as a tab', 'Restart session', 'Clear conversation', 'Archive session']) expect(items).toContain(name);
      await p.click(p.$$('[role="menuitem"]').find((x) => x.textContent.trim() === 'Archive session'));
      expect(p.$('[role="dialog"]')).not.toBeNull();
    });

    test('the listeners of the session show above the chat and can be cancelled', async () => {
      const listeners = [{ id: 'l1', sessionId: 'a', label: 'PR watch', type: 'poll', status: 'active', firedCount: 2 }, { id: 'l2', sessionId: 'b', label: 'Other', type: 'poll', status: 'active' }];
      await open({ listeners });
      expect(bodyOf('a', 'chat').textContent).toContain('PR watch');
      expect(bodyOf('a', 'chat').textContent).not.toContain('Other');
      await p.click(bodyOf('a', 'chat').querySelector('button[aria-label="Cancel listener"]'));
      expect(p.writes()).toEqual([{ method: 'DELETE', path: '/sessions/a/listeners/l1', body: undefined }]);
    });
  });

  describe('the panel beside the chat', () => {
    test('the machine button docks it beside the visible session, outside the tabs, and it follows the selection', async () => {
      p.host.replies['/config'] = { effectiveDefaultEngine: 'claude', screen: { enabled: true } };
      await open();
      expect(p.$('[data-screen-panel]')).toBeNull();
      await p.click(p.$('[data-machine-chip]'));
      const panel = pool('a').querySelector('[data-screen-panel]');
      expect(panel.parentElement).toBe(pool('a'));
      expect(panel.previousElementSibling.contains(bodyOf('a', 'chat'))).toBe(true);
      await p.click(tab('Site'));
      expect(p.$$('[data-screen-panel]').length).toBe(1);
      await p.click(row('b'));
      expect(pool('a').querySelector('[data-screen-panel]')).toBeNull();
      expect(pool('b').querySelector('[data-screen-panel]')).not.toBeNull();
      await p.click(p.$('[data-machine-chip]'));
      expect(p.$('[data-screen-panel]')).toBeNull();
      p.host.replies['/config'] = { effectiveDefaultEngine: 'claude' };
    });
  });
}
