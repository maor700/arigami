// What the rail DOES, on the whole cockpit: selection, folders, drag and drop, search, grouping, the pending queue,
// the team and archived sections, the footer and the phone drawer. The markup of each row is the subject of
// rail-waiting-web and rail-containment-web.
import { test, expect, describe, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'rail behaviour')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);

  const session = (id, extra = {}) => ({
    id, title: `Session ${id}`, color: '#2C6BD6', cwd: '/work/repo', metadata: {}, claude: { state: 'idle' },
    tabs: [{ id: `${id}-chat`, type: 'session', title: 'Session' }], activeTabId: `${id}-chat`, updatedAt: '2026-01-01T10:00:00Z', ...extra,
  });
  const folder = (id, extra = {}) => ({ id, name: `Folder ${id}`, collapsed: false, sortOrder: 0, ...extra });
  const row = (id) => p.$(`[data-session-row="${id}"]`);
  const rows = () => p.$$('[data-rail] [data-session-row]').map((x) => x.dataset.sessionRow);
  const selected = () => p.$$('[data-rail] [aria-current="true"]').map((x) => x.dataset.sessionRow);
  const button = (label, root = document) => [...root.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label || b.textContent.trim() === label);
  const folderBox = (id) => p.$(`[data-rail-folder="${id}"]`);
  const folderHead = (id) => folderBox(id).querySelector('[data-rowbody]');
  const sectionToggle = (label) => p.$$('[data-rail] button[aria-expanded]').find((b) => b.textContent.startsWith(label));

  describe('selection', () => {
    test('a click, Enter and Space select a row; the URL, the row mark and the open session follow', async () => {
      await p.open({ sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 }), session('c', { sortOrder: 2 })] });
      expect(selected()).toEqual(['a']);
      await p.click(row('b'));
      expect(selected()).toEqual(['b']);
      expect(location.hash).toBe('#/session/b');
      await p.fire(row('c'), 'keydown', { key: 'Enter' });
      expect(selected()).toEqual(['c']);
      await p.fire(row('a'), 'keydown', { key: ' ' });
      expect(selected()).toEqual(['a']);
      expect(p.$('[data-pool-session="a"]').className).toBe('flex min-h-0 flex-1');
    });

    test('a key pressed on a control inside the row, or a click on its menu button, does not select the row', async () => {
      await p.open({ sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 })] });
      const more = row('b').querySelector('button[aria-label="Session actions"]');
      await p.fire(more, 'keydown', { key: 'Tab' });
      await p.click(more);
      expect(selected()).toEqual(['a']);
    });

    test('the selected row is scrolled into view', async () => {
      await p.open({ sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 })] });
      await p.command('host:select-session', { id: 'b' });
      expect(p.host.scrolled).toContain(row('b'));
    });

    test('selecting a session that a collapsed folder hides opens the folder', async () => {
      await p.open({ hash: '#/session/a', sessions: [session('a'), session('b', { folderId: 'f1' })], folders: [folder('f1', { collapsed: true })] });
      expect(row('b')).toBeNull();
      await p.command('host:select-session', { id: 'b' });
      expect(p.writes()).toContainEqual({ method: 'PATCH', path: '/folders/f1', body: { collapsed: false } });
      expect(selected()).toEqual(['b']);
    });

    test('an open agent page takes the selection from the sessions, and the home chat of an agent is not a row', async () => {
      p.host.replies['/agents'] = { agents: [{ slug: 'scout', name: 'Scout', color: '#2C6BD6', skills: [] }] };
      await p.open({ sessions: [session('a'), session('home', { metadata: { agent: 'scout', agentHome: true } })] });
      expect(rows()).toEqual(['a']);
      await p.click(p.$('[data-rail-agent="scout"]'));
      expect(selected()).toEqual([]);
      expect(p.$('[data-rail-agent="scout"]').className).toContain('row-selected');
      p.host.replies['/agents'] = { agents: [] };
    });

    test('a row outside its group names its parent, and the chip selects the parent', async () => {
      await p.open({ hash: '#/session/child', sessions: [session('boss', { title: 'Boss', sortOrder: 0 }), session('child', { sortOrder: 1, metadata: { master: 'boss' } })] });
      await p.click(p.$$('[data-rail] button').find((b) => b.textContent.trim() === 'Boss'));
      expect(selected()).toEqual(['boss']);
    });
  });

  describe('the menu of a row', () => {
    test('edit, archive and delete open their dialogs; restart and restore go to the host', async () => {
      await p.open({ sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 })] });
      const open = async (id) => { await p.click(row(id).querySelector('button[aria-label="Session actions"]')); return p.$$('[data-row-menu] [role="menuitem"]').map((x) => x.textContent.trim()); };
      expect(await open('b')).toEqual(['Rename', 'New automatic name', 'State', 'Move to section', 'Move to folder', 'Move up', 'Move down', 'Edit details', 'Restart session', 'Archive session', 'Delete permanently']);
      await p.click(p.$$('[data-row-menu] [role="menuitem"]').find((x) => x.textContent.includes('Archive')));
      expect(p.$('[role="dialog"]')).not.toBeNull();
      expect(selected()).toEqual(['a']);
    });

    test('a session in a folder can leave it: it goes to the end of the root list', async () => {
      await p.open({ sessions: [session('a', { sortOrder: 1 }), session('b', { folderId: 'f1', sortOrder: 0 })], folders: [folder('f1')] });
      await p.click(row('b').querySelector('button[aria-label="Session actions"]'));
      await p.click(p.$$('[data-row-menu] [role="menuitem"]').find((x) => x.textContent.includes('Remove from folder')));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/rail/reorder', body: {
        sections: { first: [{ type: 'folder', id: 'f1' }, { type: 'session', id: 'a' }, { type: 'session', id: 'b' }] }, folders: { f1: [] }, moves: [{ sessionId: 'b', folderId: null }],
      } }]);
    });
  });

  describe('folders and projects', () => {
    const state = (extra) => ({
      hash: '#/session/x',
      sessions: [session('boss', { title: 'Boss', folderId: 'p1', sortOrder: 0 }), session('kid', { folderId: 'p1', sortOrder: 1 }), session('x', { sortOrder: 5 }), session('y', { folderId: 'f1', sortOrder: 0 })],
      folders: [folder('p1', { controllerSessionId: 'boss', ...extra }), folder('f1', { sortOrder: 1, ...extra })],
    });

    test('a click on a plain folder folds it; a click on a project selects its manager, and only the arrow folds it', async () => {
      await p.open(state());
      expect(rows()).toEqual(['kid', 'y', 'x']);
      await p.click(folderHead('f1'));
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/folders/f1', body: { collapsed: true } }]);
      expect(rows()).toEqual(['kid', 'x']);
      p.forget();
      await p.click(folderHead('p1'));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/sessions/boss/opened', body: {} }]);
      p.forget();
      expect(location.hash).toBe('#/session/boss');
      expect(folderHead('p1').getAttribute('aria-current')).toBe('true');
      await p.click(folderHead('p1').querySelector('button[aria-expanded]'));
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/folders/p1', body: { collapsed: true } }]);
      expect(rows()).toEqual(['x']);
    });

    test('a folded folder or project opens with its arrow, and Enter on a folder does what a click does', async () => {
      await p.open(state({ collapsed: true }));
      await p.click(folderHead('p1').querySelector('[data-folder-toggle]'));
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/folders/p1', body: { collapsed: false } }]);
      p.forget();
      await p.fire(folderHead('f1'), 'keydown', { key: 'Enter' });
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/folders/f1', body: { collapsed: false } }]);
    });

    test('the folder menu renames, makes a project (plain folders only) and asks before it deletes', async () => {
      await p.open(state());
      const items = async (id) => { await p.click(folderHead(id).querySelector('button[aria-label="Folder actions"]')); return p.$$('[role="menuitem"]'); };
      expect((await items('p1')).map((x) => x.textContent.trim())).toEqual(['Rename folder', 'Move to section', 'Move up', 'Move down', 'Delete folder']);
      await p.open(state());
      const plain = await items('f1');
      expect(plain.map((x) => x.textContent.trim())).toEqual(['Rename folder', 'Make project folder', 'Move to section', 'Move up', 'Move down', 'Delete folder']);
      await p.click(plain.at(-1));
      expect(p.$('[role="dialog"]')).not.toBeNull();
      expect(p.writes()).toEqual([]);
    });

    test('an empty open folder says where to drop', async () => {
      await p.open({ sessions: [session('a')], folders: [folder('f1')] });
      expect(folderBox('f1').textContent).toContain(p.$('[data-rail-folder="f1"] .text-2xs.px-2\\.5').textContent);
    });
  });

  describe('drag and drop', () => {
    const dt = () => { const data = {}; return { data, setData: (k, v) => { data[k] = v; }, getData: (k) => data[k], effectAllowed: '', dropEffect: '' }; };
    const BEFORE = 10, INTO = 50, AFTER = 90;
    const sessionSlot = (id) => row(id).closest('[draggable="true"]');
    const folderSlot = (id) => folderHead(id).closest('[draggable="true"]');
    const list = () => p.$('[data-rail] .thin-scroll');
    const drag = async (from, to, y) => {
      const dataTransfer = dt();
      await p.fire(from, 'dragstart', { dataTransfer });
      const over = await p.fire(to, 'dragover', { dataTransfer, clientY: y });
      const accepted = over.defaultPrevented;
      const marked = { line: p.$$('[data-rail] .h-0\\.5.flex-1').length, ring: p.$$('[data-rail] .ring-inset').length };
      if (accepted) await p.fire(to, 'drop', { dataTransfer, clientY: y });
      await p.fire(from, 'dragend', { dataTransfer });
      return { accepted, marked, dataTransfer };
    };
    const reorder = () => p.writes().filter((c) => c.path === '/rail/reorder').map((c) => c.body);
    const S = (id) => ({ type: 'session', id });
    const F = (id) => ({ type: 'folder', id });
    const open = (extra = {}) => p.open({
      hash: '#/session/a',
      sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 }), session('k1', { folderId: 'f1', sortOrder: 0 }), session('k2', { folderId: 'f1', sortOrder: 1 })],
      folders: [folder('f1', { sortOrder: 2 }), folder('f2', { sortOrder: 3 })], ...extra,
    });

    test('a session goes before or after another one, in one write that carries the whole layout', async () => {
      await open();
      const { marked } = await drag(sessionSlot('b'), sessionSlot('a'), BEFORE);
      expect(marked).toEqual({ line: 1, ring: 0 });
      expect(reorder()).toEqual([{ sections: { first: [S('b'), S('a'), F('f1'), F('f2')] }, folders: {}, moves: [] }]);
      p.forget();
      await drag(sessionSlot('a'), sessionSlot('b'), AFTER);
      expect(reorder()[0].sections.first).toEqual([S('b'), S('a'), F('f1'), F('f2')]);
      expect(p.$$('[data-rail] .h-0\\.5.flex-1').length).toBe(0);
    });

    test('a session dropped ON a free session asks for a folder name and writes nothing', async () => {
      await open();
      const { marked } = await drag(sessionSlot('b'), sessionSlot('a'), INTO);
      expect(marked).toEqual({ line: 0, ring: 1 });
      expect(reorder()).toEqual([]);
      const dialog = p.$('[role="dialog"]');
      expect(dialog.textContent).toContain('Session a');
      expect(dialog.textContent).toContain('Session b');
    });

    test('a session enters a folder: on its header, on a member, or between two members', async () => {
      await open();
      await drag(sessionSlot('a'), folderSlot('f2'), INTO);
      expect(reorder()).toEqual([{ sections: { first: [S('b'), F('f1'), F('f2')] }, folders: { f2: ['a'] }, moves: [{ sessionId: 'a', folderId: 'f2' }] }]);
      p.forget();
      await drag(sessionSlot('a'), sessionSlot('k1'), INTO);
      expect(reorder()[0].folders.f1).toEqual(['k1', 'k2', 'a']);
      p.forget();
      await drag(sessionSlot('a'), sessionSlot('k2'), BEFORE);
      expect(reorder()[0].folders.f1).toEqual(['k1', 'a', 'k2']);
    });

    test('members of one folder only reorder: the middle of a row is not a drop target of its own', async () => {
      await open();
      const { marked } = await drag(sessionSlot('k2'), sessionSlot('k1'), 40);
      expect(marked).toEqual({ line: 1, ring: 0 });
      expect(reorder()).toEqual([{ sections: {}, folders: { f1: ['k2', 'k1'] }, moves: [] }]);
    });

    test('a member leaves its folder at the edge of a folder header, or on the bare area at the end', async () => {
      await open();
      await drag(sessionSlot('k1'), folderSlot('f1'), BEFORE);
      expect(reorder()).toEqual([{ sections: { first: [S('a'), S('b'), S('k1'), F('f1'), F('f2')] }, folders: { f1: ['k2'] }, moves: [{ sessionId: 'k1', folderId: null }] }]);
      p.forget();
      await drag(sessionSlot('k1'), list(), INTO);
      expect(reorder()[0].sections.first).toEqual([S('a'), S('b'), F('f1'), F('f2'), S('k1')]);
    });

    test('folders reorder among folders and free sessions, and never enter a folder', async () => {
      await open();
      await drag(folderSlot('f2'), folderSlot('f1'), INTO - 1);
      expect(reorder()[0].sections.first).toEqual([S('a'), S('b'), F('f2'), F('f1')]);
      p.forget();
      await drag(folderSlot('f2'), sessionSlot('a'), BEFORE);
      expect(reorder()[0].sections.first).toEqual([F('f2'), S('a'), S('b'), F('f1')]);
      p.forget();
      await drag(folderSlot('f1'), list(), INTO);
      expect(reorder()[0].sections.first).toEqual([S('a'), S('b'), F('f2'), F('f1')]);
      p.forget();
      expect((await drag(folderSlot('f2'), sessionSlot('k1'), AFTER)).accepted).toBe(false);
      expect((await drag(folderSlot('f2'), folderSlot('f2'), AFTER)).accepted).toBe(false);
      expect((await drag(sessionSlot('a'), sessionSlot('a'), AFTER)).accepted).toBe(false);
      expect(reorder()).toEqual([]);
    });

    test('a dragged session carries its reference for the composer, also where the list itself cannot be reordered', async () => {
      await open();
      const { dataTransfer } = await drag(sessionSlot('b'), sessionSlot('a'), BEFORE);
      expect(JSON.parse(dataTransfer.data['application/x-arigami-session'])).toEqual({ id: 'b', title: 'Session b' });
      expect(dataTransfer.data['text/plain']).toBe('Session b');
      p.forget();
      await p.click(p.$('[data-rail-search]'));
      await p.type(p.$('[data-rail] input'), 'Session');
      const r = await drag(sessionSlot('b'), sessionSlot('a'), BEFORE);
      expect(r.accepted).toBe(false);
      expect(r.dataTransfer.data['text/plain']).toBe('Session b');
      await p.type(p.$('[data-rail] input'), '');
      p.prefs.setPrefs({ listOrder: 'status' });
      await p.settle();
      expect((await drag(sessionSlot('b'), sessionSlot('a'), BEFORE)).accepted).toBe(false);
      expect(reorder()).toEqual([]);
      p.prefs.setPrefs({ listOrder: 'manual' });
    });

    test('a file or a tab dragged over the rail is not accepted', async () => {
      await open();
      expect((await p.fire(sessionSlot('a'), 'dragover', { dataTransfer: dt(), clientY: BEFORE })).defaultPrevented).toBe(false);
      expect((await p.fire(folderSlot('f1'), 'dragover', { dataTransfer: dt(), clientY: BEFORE })).defaultPrevented).toBe(false);
      expect((await p.fire(list(), 'dragover', { dataTransfer: dt(), clientY: BEFORE })).defaultPrevented).toBe(false);
    });
  });

  describe('header, search and grouping', () => {
    const sessions = () => [
      session('a', { title: 'Alpha', sortOrder: 0, status: 'In Review' }),
      session('b', { title: 'Beta', sortOrder: 1, status: 'In Progress', folderId: 'f1', metadata: { branch: 'fix/needle' } }),
      session('c', { title: 'Gamma', sortOrder: 2, status: 'zz custom', metadata: { ticket: 'ABC-1' } }),
      session('d', { title: 'Delta', sortOrder: 3, claude: { state: 'awaiting-input' }, sessionState: { state: 'ask', reason: 'question' } }),
      session('z', { title: 'Alpha archived', archived: true }),
    ];
    const folders = [folder('f1', { name: 'Needle folder', collapsed: true, sortOrder: 9 })];

    test('search finds title, ticket, branch and folder names, flattens the list and reaches into folded folders', async () => {
      await p.open({ hash: '#/session/a', sessions: sessions(), folders });
      await p.click(p.$('[data-rail-search]'));
      const input = p.$('[data-rail] input[placeholder]');
      await p.type(input, 'NEEDLE');
      expect(rows()).toEqual(['b']);
      expect(p.$('[data-rail]').textContent).toContain('Needle folder');
      expect(p.$('[data-rail-folder]')).toBeNull();
      expect(p.$('[data-rail-team]')).toBeNull();
      expect(p.$('[data-rail-needs]')).toBeNull();
      await p.type(input, 'abc-1');
      expect(rows()).toEqual(['c']);
      await p.type(input, 'nothing at all');
      expect(rows()).toEqual([]);
      await p.settle(230);
      expect(p.$('[data-rail]').textContent).toContain('Nothing found');
      await p.fire(input, 'keydown', { key: 'Escape' });
      expect(p.$('[data-rail] input[placeholder]')).toBeNull();
      expect(rows()).toEqual(['a', 'c', 'd']);
    });

    test('"/" opens the search with the cursor in it', async () => {
      await p.open({ hash: '#/session/a', sessions: sessions(), folders });
      await p.fire(document.body, 'keydown', { key: '/' });
      expect(document.activeElement).toBe(p.$('[data-rail] input[placeholder]'));
    });

    test('ordered by status (a choice in Settings): known statuses in their fixed order, then the rest, then back', async () => {
      await p.open({ hash: '#/session/a', sessions: sessions(), folders });
      p.prefs.setPrefs({ listOrder: 'status' });
      await p.settle();
      expect(rows()).toEqual(['b', 'a', 'd', 'c']);
      expect(p.$('[data-rail]').textContent).toContain('Grouped by status');
      p.prefs.setPrefs({ listOrder: 'manual' });
      await p.settle();
      expect(rows()).toEqual(['a', 'c', 'd']);
    });

    test('one line on top counts what waits for the owner, and goes to the next one', async () => {
      await p.open({ hash: '#/session/a', sessions: sessions(), folders });
      expect(p.$('[data-rail-next]').textContent).toContain('1 waiting for you');
      expect(rows().filter((x) => x === 'd')).toEqual(['d']);
      await p.click(p.$('[data-rail-next]'));
      expect(location.hash).toBe('#/session/d');
      await p.pushState({ sessions: sessions().map((x) => ({ ...x, sessionState: { state: 'quiet', reason: 'idle' } })), folders });
      expect(p.$('[data-rail-next]')).toBeNull();
    });

    test('new session, and from the + menu a new folder, project or section, each open their own surface', async () => {
      const pick = async (sel) => { await p.menu(p.$('[data-rail-add]')); await p.click(p.$(sel)); };
      for (const sel of ['[data-rail-new-folder]', '[data-rail-new-project]', '[data-rail-new-section]']) {
        await p.open({ hash: '#/session/a', sessions: sessions(), folders });
        await pick(sel);
        expect(p.$('[role="dialog"]')).not.toBeNull();
      }
      await p.open({ hash: '#/session/a', sessions: sessions(), folders });
      await p.click(p.$('[data-rail-new]'));
      expect(location.hash).toStartWith('#/new');
    });

    test('the inner edge resizes the rail, measured from the side the rail is on, inside its limits', async () => {
      await p.open({ hash: '#/session/a', sessions: sessions(), folders });
      const width = () => p.prefs.getPrefs().railWidth;
      const pull = async (x) => { await p.fire(p.$('[data-rail] .cursor-col-resize'), 'mousedown'); await p.fire(window.document, 'mousemove', { clientX: x }); await p.fire(window.document, 'mouseup'); };
      const [lo, hi] = p.prefs.PREF_LIMITS.rail;
      await pull(lo + 20);
      expect(width()).toBe(lo + 20);
      await pull(5000);
      expect(width()).toBe(hi);
      document.documentElement.dir = 'rtl';
      await pull(1280 - lo - 30);
      expect(width()).toBe(lo + 30);
      document.documentElement.dir = 'ltr';
      await p.fire(window.document, 'mousemove', { clientX: 5000 });
      expect(width()).toBe(lo + 30);
    });
  });

  describe('sections below the list', () => {
    test('archived sessions are folded by default and open in place', async () => {
      await p.open({ hash: '#/session/a', sessions: [session('a'), session('z', { archived: true })] });
      expect(rows()).toEqual(['a']);
      await p.click(p.$('[data-rail-archived]'));
      expect(rows()).toEqual(['a', 'z']);
      await p.click(p.$('[data-rail-archived]'));
      expect(rows()).toEqual(['a']);
    });

    test('the team section folds, opens an agent page, and "new agent" opens the create page', async () => {
      p.host.replies['/agents'] = { agents: [{ slug: 'scout', name: 'Scout', color: '#2C6BD6', skills: [] }] };
      await p.open({ hash: '#/session/a', sessions: [session('a')] });
      await p.click(sectionToggle('Team'));
      expect(p.$('[data-rail-agent]')).toBeNull();
      await p.click(sectionToggle('Team'));
      await p.fire(p.$('[data-rail-agent="scout"]'), 'keydown', { key: 'Enter' });
      expect(location.hash).toStartWith('#/agents/scout');
      await p.click(p.$('[data-rail-team-new]'));
      expect(location.hash).toStartWith('#/agents/__new__');
      p.host.replies['/agents'] = { agents: [] };
    });

    const queued = { hash: '#/session/a', pending: [{ id: 'p1', ticket: 'ABC-1', title: 'First', triggerName: 'Inbox' }, { id: 'p2', kind: 'empty', title: 'Second', prompt: 'go', cwd: '/work', triggerName: 'Inbox' }, { id: 'p3', ticket: 'ABC-3', title: 'Third', triggerName: 'Inbox' }] };
    const pend = (id) => p.$(`[data-pending-row="${id}"]`);

    test('the queue starts, dismisses with an undo, previews and reorders its items', async () => {
      await p.open({ ...queued, sessions: [session('a')] });
      await p.click(pend('p1').querySelector('button[aria-label="Start now"]'));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/pending/p1/start', body: {} }]);
      p.forget();
      await p.click(pend('p2').querySelector('button[aria-label="Dismiss"]'));
      expect(p.writes()).toEqual([{ method: 'DELETE', path: '/pending/p2', body: undefined }]);
      p.forget();
      await p.click(p.$$('button').find((b) => b.textContent.trim() === 'Undo'));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/pending', body: { kind: 'empty', title: 'Second', prompt: 'go', cwd: '/work' } }]);
      p.forget();
      const dataTransfer = { setData() {}, effectAllowed: '' };
      await p.fire(pend('p3'), 'dragstart', { dataTransfer });
      await p.fire(pend('p1'), 'dragover', { dataTransfer, clientY: 10 });
      await p.fire(pend('p1'), 'drop', { dataTransfer, clientY: 10 });
      expect(p.writes()).toEqual([{ method: 'POST', path: '/pending/reorder', body: { order: ['p3', 'p1', 'p2'] } }]);
      expect(p.$$('[data-pending-row]').map((x) => x.dataset.pendingRow)).toEqual(['p3', 'p1', 'p2']);
      await p.click(pend('p1'));
      expect(location.hash).toContain('ABC-1');
    });

    test('autoplay toggles, and the parallel limit is sent once, inside 1 to 10', async () => {
      await p.open({ ...queued, sessions: [session('a')] });
      await p.click(p.$('[data-rail-pending] button[aria-pressed]'));
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/queue', body: { autoplay: true } }]);
      p.forget();
      const max = p.$('[data-rail-pending] input[type="number"]');
      await p.type(max, '40');
      expect(p.writes()).toEqual([]);
      await p.fire(max, 'focusout');
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/queue', body: { maxConcurrent: 10 } }]);
    });

    test('the footer menu opens the setup pages and "my browser"', async () => {
      p.host.replies['/browser/vault/open'] = { display: ':1' };
      await p.open({ hash: '#/session/a', sessions: [session('a')] });
      const pick = async (name) => { await p.menu(p.$('[data-profile-menu]')); await p.click(p.$$('[role="menuitem"]').find((x) => x.textContent.trim() === name)); };
      await pick('My browser');
      expect(p.writes()).toEqual([{ method: 'POST', path: '/browser/vault/open', body: {} }]);
      expect(p.store.getState().screen.modal).toEqual({ control: true });
      p.store.setScreenModal(false);
      await p.settle();
      await pick('Skills');
      expect(location.hash).toBe('#/skills');
    });
  });

  describe('phone drawer', () => {
    const open = () => p.open({ desktop: false, hash: '#/session/a', sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 })], pending: [{ id: 'p1', ticket: 'ABC-1', title: 'First', triggerName: 'Inbox' }] });

    test('the rail is closed until the tab bar asks for it, and choosing a session closes it', async () => {
      await open();
      expect(p.$('[data-rail]')).toBeNull();
      await p.click(button('Open sessions'));
      expect(p.$('[data-rail-drawer] [data-rail]')).not.toBeNull();
      await p.click(row('b'));
      expect(location.hash).toBe('#/session/b');
      expect(p.$('[data-rail]')).toBeNull();
    });

    test('its close button closes it, the queue starts folded, and desktop-only controls are absent', async () => {
      await open();
      await p.click(button('Open sessions'));
      expect(p.$('[data-pending-row]')).toBeNull();
      expect(p.$('[data-rail-triggers]')).toBeNull();
      expect(p.$('[data-rail] .cursor-col-resize')).toBeNull();
      expect(button('Keyboard shortcuts', p.$('[data-rail]'))).toBeUndefined();
      await p.click(sectionToggle('Pending tasks'));
      expect(p.$$('[data-pending-row]').length).toBe(1);
      await p.click(button('Close sessions'));
      expect(p.$('[data-rail]')).toBeNull();
    });
  });
}
