// The header above the tabs and the side of a session, on the whole cockpit: where you are, the overview and its cards, a tab
// brought beside the chat, the project view, a phone, and a search hit.
import { test, expect, describe, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'the header and the side of a session')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);

  const state = (state, extra = {}) => ({ sessionState: { state, reason: 'x', since: '2026-01-01T10:00:00Z' }, ...extra });
  const session = (id, extra = {}) => ({
    id, title: `Session ${id}`, titleSource: 'auto', cwd: '/work/repo', metadata: {}, claude: { state: 'idle' }, updatedAt: '2026-01-01T10:00:00Z', ...state('quiet'),
    brief: { now: `now ${id}`, tldr: `Short summary of ${id}`, atSeq: 3, at: '2026-01-01T10:00:00Z' },
    tabs: [{ id: 'chat', type: 'session', title: 'Session' }, { id: 'site', type: 'url', title: 'Site', url: '/__artifacts/one/' }],
    activeTabId: 'chat', ...extra,
  });
  const folder = { id: 'f1', name: 'Checkout', collapsed: false, controllerSessionId: 'pm' };
  const project = () => [
    session('pm', { sortOrder: 0, folderId: 'f1' }),
    session('a', { sortOrder: 1, folderId: 'f1', metadata: { master: 'pm' }, ...state('ask'), outcome: { kind: 'needs_answer', ask: 'Which one?' } }),
    session('b', { sortOrder: 2, folderId: 'f1', metadata: { master: 'pm', branch: 'feat/b' }, sessionState: { state: 'approve', reason: 'merge-pending', since: '2026-01-01T10:00:00Z' } }),
  ];
  const open = (extra = {}) => p.open({ hash: '#/session/a', sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 })], ...extra });
  const pool = (id) => p.$(`[data-pool-session="${id}"]`);
  const body = (id, tab) => pool(id).querySelector(`[data-tab-body="${tab}"]`);
  const side = () => p.$('[data-beside]');
  const tabs = () => p.$$('[role="tab"][data-tab-active]');
  const writes = (path) => p.writes().filter((c) => c.path.startsWith(path));

  describe('the header', () => {
    test('project / session on every tab; the arrow lists the sessions of the project with their state', async () => {
      await open({ hash: '#/session/a', sessions: project(), folders: [folder] });
      expect(p.$('[data-session-header] nav').textContent).toBe('Checkout/Session a');
      await p.click(tabs().find((x) => x.textContent === 'Site'));
      expect(p.$('[data-session-header] nav').textContent).toBe('Checkout/Session a');
      await p.menu(p.$('[data-crumb-menu]'));
      expect(p.$$('[data-crumb-session]').map((x) => [x.dataset.crumbSession, x.textContent])).toEqual([['a', 'Session aQuestion'], ['b', 'Session bApprove']]);
      await p.click(p.$('[data-crumb-session="b"]'));
      expect(location.hash).toBe('#/session/b');
      await p.click(p.$('[data-crumb-project]'));
      expect(location.hash).toBe('#/session/pm');
      expect(p.$('[data-session-title]')).toBeNull(); // the manager is the project
    });

    test('rename in place: Enter writes the name, Escape leaves it as it was', async () => {
      await open();
      await p.click(p.$('[data-session-title]'));
      await p.type(p.$('[data-session-title-input]'), 'A better name');
      await p.fire(p.$('[data-session-title-input]'), 'keydown', { key: 'Enter' });
      expect(writes('/sessions/a')).toEqual([{ method: 'PATCH', path: '/sessions/a', body: { title: 'A better name' } }]);
      await p.click(p.$('[data-session-title]'));
      await p.type(p.$('[data-session-title-input]'), 'Nothing');
      await p.fire(p.$('[data-session-title-input]'), 'keydown', { key: 'Escape' });
      expect(p.$('[data-session-title-input]')).toBeNull();
      expect(writes('/sessions/a').length).toBe(1);
    });

    test('a name the owner wrote can go back to an automatic one from the menu', async () => {
      await open({ sessions: [session('a', { titleSource: 'owner' })] });
      await p.menu(p.$('[data-header-menu]'));
      await p.click(p.$('[data-header-menu-autoname]'));
      expect(writes('/sessions/a/title').map((c) => c.path)).toEqual(['/sessions/a/title/auto']);
    });
  });

  describe('the overview', () => {
    test('the summary first, the full one in place, loaded with the session and loaded again when it changes', async () => {
      p.host.replies['/sessions/a'] = { brief: { goal: 'The goal', done: ['One thing'], decided: [], open: [], next: 'Next thing' } };
      await open();
      expect(side().dataset.beside).toBe('open');
      expect(side().querySelector('[data-brief-tldr]').textContent).toBe('Short summary of a');
      await p.click(p.$('[data-brief-toggle]'));
      expect(p.$('[data-brief-full]').textContent).toBe('GoalThe goalDoneOne thingNext stepNext thing');
      const loads = () => p.host.calls.filter((c) => c.path === '/sessions/a?fields=brief').length;
      expect(loads()).toBe(1);
      await p.pushSession(session('a', { sortOrder: 0, brief: { now: '', tldr: 'Newer', atSeq: 5, at: '2026-01-01T11:00:00Z' } }));
      expect(loads()).toBe(2);
      delete p.host.replies['/sessions/a'];
    });

    test('the full summary shows only the parts the owner chose in the settings; the short one always shows', async () => {
      p.host.replies['/sessions/a'] = { brief: { goal: 'The goal', done: ['One thing'], decided: ['A choice'], open: ['A question'], next: 'Next thing' } };
      p.prefs.setPrefs({ briefFields: { goal: true, done: false, decided: true, open: false, next: false } });
      await open({ sessions: [session('a', { brief: { now: '', tldr: 'Short', atSeq: 9, at: '2026-01-01T12:00:00Z' } })] });
      await p.click(p.$('[data-brief-toggle]'));
      expect(p.$('[data-brief-full]').textContent).toBe('GoalThe goalDecidedA choice');
      expect(p.$('[data-brief-tldr]').textContent).toBe('Short');
      const none = Object.fromEntries(['goal', 'done', 'decided', 'open', 'next'].map((k) => [k, false]));
      await p.act(async () => p.prefs.setPrefs({ briefFields: none }));
      expect([p.$('[data-brief-full]')?.textContent || '', p.$('[data-brief-toggle]')]).toEqual(['', null]);
      p.prefs.setPrefs({ briefFields: Object.fromEntries(Object.keys(none).map((k) => [k, true])) });
      delete p.host.replies['/sessions/a'];
    });

    test("an agent's card: drawn from GET …/overview, and closed for good after the owner confirms", async () => {
      p.host.replies['/sessions/a/overview'] = { cards: [{ id: 'tests', title: 'Tests', ui: 'root = Stack([])', at: 't' }] };
      await open({ sessions: [session('a', { panelCards: [{ id: 'tests', title: 'Tests', at: 't' }] })] });
      expect(p.$('[data-side-card="agent:a:tests"]').textContent).toContain('Tests');
      expect(p.$('[data-side-card="agent:a:tests"] [data-agent-card-loading]')).toBeNull();
      await p.click(p.$('[data-agent-card-close="tests"]'));
      await p.click(p.$('[data-confirm]'));
      expect(writes('/sessions/a/panel-cards')).toEqual([{ method: 'DELETE', path: '/sessions/a/panel-cards/tests', body: undefined }]);
    });

    test("an extension's card is its page in the sandbox of an extension tab", async () => {
      await open({ extensions: [] });
      await p.push({ type: 'extensions-updated', extensions: [{ name: 'deploys', state: 'loaded', enabled: true, permissions: [], cards: [{ id: 'last', title: 'Last deploys', entry: 'ui/card.html', height: 100 }] }] });
      const frame = p.$('[data-side-card="ext:deploys:last"] iframe');
      expect([frame.getAttribute('src'), frame.getAttribute('sandbox'), frame.style.height]).toEqual(['/__ext/deploys/card.html', 'allow-scripts allow-forms allow-popups', '100px']);
    });

    test('what the session asks comes with one thing to do', async () => {
      await open({ sessions: [session('a', { ...state('ask'), outcome: { kind: 'needs_answer', ask: 'Which one?' } })] });
      expect(p.$('[data-next-step="ask"]').textContent).toBe('Which one?Show in the chat');
    });

    test('a branch that the owner approved has the merge panel, also from a host that says "merge"', async () => {
      p.host.replies['/sessions/a/merge/status'] = { kind: 'local', base: 'main', offer: { show: false, reason: 'dirty' } };
      for (const name of ['approve', 'merge']) {
        await open({ sessions: [session('a', { metadata: { branch: 'feat/a', review: { state: 'approved' } }, sessionState: { state: name, reason: 'merge-pending', since: '2026-01-01T10:00:00Z' } })] });
        expect(p.$('[data-next-step="merge"] [data-merge-panel]')).not.toBeNull();
      }
    });
  });

  describe('a tab beside the chat', () => {
    test('the icon on the tab shows it beside the chat, as the same element; it stays in the tab bar', async () => {
      await open();
      await p.click(tabs().find((x) => x.textContent === 'Site'));
      const frame = body('a', 'site').querySelector('iframe');
      await p.click(tabs().find((x) => x.textContent === 'Chat'));
      await p.click(p.$('[data-tab-pin="site"]'));
      expect(body('a', 'site').dataset.place).toBe('side');
      expect(body('a', 'site').querySelector('iframe')).toBe(frame);
      expect(tabs().map((x) => x.textContent)).toEqual(['Chat', 'Changes', 'Site']);
      expect(p.$$('[data-beside] [data-side-view]').map((x) => x.dataset.sideView)).toEqual(['overview', 'site']);
    });

    test('"Open the tab" opens it in the normal place: the side steps aside, and comes back with the chat', async () => {
      await open();
      await p.click(p.$('[data-tab-pin="site"]'));
      await p.click(p.$('[data-side-expand]'));
      expect([body('a', 'site').dataset.place, side().dataset.beside, location.hash]).toEqual(['main', 'strip', '#/session/a/tab/site']);
      await p.click(tabs().find((x) => x.textContent === 'Chat'));
      expect([body('a', 'site').dataset.place, side().dataset.beside]).toEqual(['side', 'open']);
    });

    test('"+" offers the tabs that are not there yet; a dropped tab lands there too', async () => {
      await open();
      await p.menu(p.$('[data-side-add]'));
      expect(p.$$('[data-side-add-tab]').map((x) => x.dataset.sideAddTab)).toEqual(['__changes', 'site']);
      await p.click(p.$('[data-side-add-tab="__changes"]'));
      expect(body('a', '__changes').dataset.place).toBe('side');
      expect(p.$('[data-changes-tab="side"]')).not.toBeNull();
      await p.fire(tabs().find((x) => x.textContent === 'Site'), 'dragstart', { dataTransfer: { setData() {} } });
      await p.settle(10);
      await p.fire(p.$('[data-side-drop]'), 'drop', { dataTransfer: {} });
      expect(body('a', 'site').dataset.place).toBe('side');
      expect(body('a', '__changes').dataset.place).toBe('hidden');
    });

    test('it folds to a strip with one icon per view; the choice and the views are remembered', async () => {
      await open();
      await p.click(p.$('[data-tab-pin="site"]'));
      await p.click(p.$('[data-side-fold]'));
      expect(side().dataset.beside).toBe('strip');
      expect(p.$$('[data-beside] [data-side-view]').map((x) => x.dataset.sideView)).toEqual(['overview', 'site']);
      expect(JSON.parse(localStorage.getItem('arigami-side'))).toMatchObject({ open: false, sessions: { a: { tabs: ['site'], view: 'site' } } });
      await p.click(p.$('[data-beside] [data-side-view="overview"]'));
      expect(side().dataset.beside).toBe('open');
      expect(p.$('[data-overview="a"]')).not.toBeNull();
    });
  });

  describe('the project view', () => {
    test("the manager's side shows the project: what waits for you, with one action, and a merge that is left is not finished", async () => {
      p.host.replies['/sessions/pm/orchestration'] = {
        plan: { task: 'A clearer checkout', nodes: [{ id: 'x', title: 'Pick a method', state: 'blocked', worker: 'a', deps: [] }, { id: 'y', state: 'done', worker: 'b', deps: [] }, { id: 'z', title: 'Roll out', state: 'pending', deps: ['x'] }] },
        children: [{ id: 'a', branch: null }, { id: 'b', branch: 'feat/b', review: { state: 'approved' } }],
        outputs: [{ id: 'o1', title: 'Map of the screens', path: '/__artifacts/o1/', at: 't' }],
      };
      await open({ hash: '#/session/pm', sessions: project(), folders: [folder] });
      expect(body('pm', '__orchestration').dataset.place).toBe('side');
      const view = p.$('[data-project-view="side"]');
      expect(view.querySelector('[data-project-goal]').textContent).toBe('A clearer checkout');
      expect(view.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')).toBe('0');
      await p.click(view.querySelector('[data-task-group="next"] button')); // folded beside the chat
      const group = (id) => [...view.querySelectorAll(`[data-task-group="${id}"] [data-task]`)].map((x) => x.dataset.task);
      expect([group('need'), group('next'), group('finished')]).toEqual([['x', 'y'], ['z'], []]);
      expect(view.querySelector('[data-task="x"] [data-task-action]').textContent).toBe('Answer');
      expect(view.querySelector('[data-task="y"] [data-task-action]').textContent).toBe('Merge');
      expect(view.querySelector('[data-project-outputs]').textContent).toContain('Map of the screens');
      await p.click(view.querySelector('[data-task-open="x"]'));
      expect(location.hash).toBe('#/session/a');
    });

    test('retry and stop are in the menu of the row', async () => {
      await open({ hash: '#/session/pm', sessions: project(), folders: [folder] });
      await p.menu(p.$('[data-task-menu="x"]'));
      await p.click(p.$('[data-task-retry]'));
      expect(writes('/sessions/pm/message')[0].body.text).toContain('"x"');
      await p.menu(p.$('[data-task-menu="x"]'));
      await p.click(p.$('[data-task-stop]'));
      await p.click(p.$('[data-confirm]'));
      expect(writes('/sessions/a?')).toEqual([{ method: 'DELETE', path: '/sessions/a?runCleanup=true', body: undefined }]);
    });
  });

  describe('a phone', () => {
    test('the name opens the overview as a sheet; there is no side and no tab beside the chat', async () => {
      await open({ desktop: false });
      expect(side()).toBeNull();
      expect(p.$('[data-tab-pin]')).toBeNull();
      expect(p.$('[data-open-overview]').textContent).toBe('Session anow a');
      await p.click(p.$('[data-open-overview]'));
      expect(p.$('[data-side-sheet] [data-overview="a"]')).not.toBeNull();
    });

    test("a project's manager goes to the project tab, and says how many wait", async () => {
      await open({ desktop: false, hash: '#/session/pm', sessions: project(), folders: [folder] });
      expect(p.$('[data-open-overview]').textContent).toBe('Checkout2 wait for you'.replace('Checkout', 'Session pm'));
      await p.click(p.$('[data-open-overview]'));
      expect(body('pm', '__orchestration').dataset.place).toBe('main');
      expect(p.$('[data-side-sheet]')).toBeNull();
    });
  });

  describe('a search hit', () => {
    test('opens on the chat with the side or another tab open, and the side keeps its tab', async () => {
      await open();
      await p.click(p.$('[data-tab-pin="site"]'));
      await p.act(async () => { await p.store.jumpToMessage('a', 7); });
      await p.settle();
      expect([body('a', 'chat').dataset.place, body('a', 'site').dataset.place]).toEqual(['main', 'side']);
      await p.click(p.$('[data-side-expand]'));
      expect(body('a', 'site').dataset.place).toBe('main');
      await p.act(async () => { await p.store.jumpToMessage('a', 8); });
      await p.settle();
      expect([body('a', 'chat').dataset.place, body('a', 'site').dataset.place]).toEqual(['main', 'side']);
    });
  });
}
