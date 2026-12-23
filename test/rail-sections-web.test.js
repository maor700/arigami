// The sections of the list and the menu of a row, on the whole cockpit: headings, open and closed on this device, moves from
// the menu, the keyboard and a long press, the state set by hand, the names, and Settings › Customization.
import { test, expect, describe, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'rail sections')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);

  const session = (id, extra = {}) => ({
    id, title: `Session ${id}`, color: '#2C6BD6', cwd: '/work/repo', metadata: {}, claude: { state: 'idle' },
    tabs: [{ id: `${id}-chat`, type: 'session', title: 'Session' }], activeTabId: `${id}-chat`, updatedAt: '2026-01-01T10:00:00Z', ...extra,
  });
  const SECTIONS = [
    { id: 'first', name: 'This week', order: 0, openBy: 'last' },
    { id: 'sec_b', name: 'Later', order: 1, openBy: 'closed' },
    { id: 'team', name: '', order: 2, openBy: 'open', system: 'team' },
    { id: 'archive', name: '', order: 3, openBy: 'closed', system: 'archive' },
    { id: 'queue', name: '', order: 4, openBy: 'last', system: 'queue' },
  ];
  const state = (extra = {}) => ({
    hash: '#/session/a',
    sections: SECTIONS,
    sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 }), session('c', { sectionId: 'sec_b', sortOrder: 0, sessionState: { state: 'ask', reason: 'needs-answer' }, outcome: { ask: 'Which one?' } })],
    ...extra,
  });
  const S = (id) => ({ type: 'session', id });
  const row = (id) => p.$(`[data-session-row="${id}"]`);
  const rows = () => p.$$('[data-rail] [data-session-row]').map((x) => x.dataset.sessionRow);
  const head = (id) => p.$(`[data-section="${id}"] button[aria-expanded]`);
  const items = () => p.$$('[data-row-menu] [role="menuitem"]');
  const item = (text) => items().find((x) => x.textContent.trim() === text);
  const reorders = () => p.writes().filter((c) => c.path === '/rail/reorder').map((c) => c.body);
  const openMenu = (id) => p.click(row(id).querySelector('button[aria-label="Session actions"]'));
  const sub = async (text) => { await p.fire(item(text), 'keydown', { key: 'ArrowRight' }); return p.$$('[data-row-submenu] [role="menuitem"]'); };

  describe('sections', () => {
    test('a heading per section; a closed one counts what it hides, and what waits there for the owner', async () => {
      await p.open(state());
      expect(rows()).toEqual(['a', 'b']);
      expect(head('first').textContent).toBe('This week');
      expect(p.$('[data-section="sec_b"]').textContent).toContain('1 waiting for you');
      await p.click(head('sec_b'));
      expect(rows()).toEqual(['a', 'b', 'c']);
      expect(row('c').textContent).toContain('Which one?');
      // open or closed belongs to this device
      expect(JSON.parse(localStorage.getItem('arigami-sections-open'))).toEqual({ sec_b: true });
      expect(p.writes()).toEqual([]);
    });

    test('one section that nobody named has no heading, like the list before sections', async () => {
      await p.open(state({ sections: [{ id: 'first', name: '', order: 0, openBy: 'last' }, ...SECTIONS.slice(2)], sessions: [session('a'), session('b')] }));
      expect(p.$('[data-section="first"] button[aria-expanded]')).toBeNull();
      expect(rows()).toEqual(['a', 'b']);
    });

    test('Team is hidden while there is no agent, and its "new agent" is in the + menu', async () => {
      await p.open(state());
      expect(p.$('[data-rail-team]')).toBeNull();
      await p.menu(p.$('[data-rail-add]'));
      await p.click(p.$('[data-rail-new-agent]'));
      expect(location.hash).toStartWith('#/agents/__new__');
    });

    test('a section moves with its menu and with Alt+arrow; an item dropped on a heading goes to its start', async () => {
      await p.open(state());
      await p.fire(head('sec_b'), 'contextmenu', { clientX: 10, clientY: 10 });
      await p.click(item('Move up'));
      expect(reorders()).toEqual([{ sectionOrder: ['sec_b', 'first', 'team', 'archive', 'queue'] }]);
      p.forget();
      await p.fire(head('first'), 'keydown', { key: 'ArrowDown', altKey: true });
      expect(reorders()).toEqual([{ sectionOrder: ['sec_b', 'first', 'team', 'archive', 'queue'] }]);
      p.forget();
      const dataTransfer = { data: {}, setData(k, v) { this.data[k] = v; }, effectAllowed: '', dropEffect: '' };
      await p.fire(row('a').closest('[draggable="true"]'), 'dragstart', { dataTransfer });
      const heading = head('sec_b').parentElement;
      expect((await p.fire(heading, 'dragover', { dataTransfer, clientY: 10 })).defaultPrevented).toBe(true);
      await p.fire(heading, 'drop', { dataTransfer, clientY: 10 });
      expect(reorders()).toEqual([{ sections: { first: [S('b')], sec_b: [S('a'), S('c')] }, folders: {}, moves: [] }]);
    });

    test('rename, how it opens, and delete with an undo that puts the content back', async () => {
      p.host.replies['/sections/sec_b'] = { ok: true, moved: [S('c')] };
      await p.open(state());
      const menuOf = () => p.fire(head('sec_b'), 'contextmenu', { clientX: 10, clientY: 10 });
      await menuOf();
      await p.click(p.$$('[data-row-menu] [role="menuitemradio"]').find((x) => x.textContent.includes('Open')));
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/sections/sec_b', body: { openBy: 'open' } }]);
      p.forget();
      await menuOf();
      await p.click(item('Rename'));
      await p.type(p.$('[role="dialog"] input'), 'Someday');
      await p.click([...p.$$('[role="dialog"] button')].find((b) => b.textContent === 'Rename'));
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/sections/sec_b', body: { name: 'Someday' } }]);
      p.forget();
      await menuOf();
      await p.click(item('Delete section'));
      expect(p.writes()).toEqual([{ method: 'DELETE', path: '/sections/sec_b', body: undefined }]);
      p.forget();
      await p.click(p.$$('button').find((b) => b.textContent.trim() === 'Undo'));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/sections', body: { name: 'Later', openBy: 'closed', index: 1, items: [S('c')] } }]);
      delete p.host.replies['/sections/sec_b'];
    });
  });

  describe('the menu of a session', () => {
    test('move to another section, or into a new one that takes it along', async () => {
      await p.open(state());
      await openMenu('b');
      const list = await sub('Move to section');
      expect(list.map((x) => x.textContent.trim())).toEqual(['This week', 'Later', 'New section']);
      await p.click(list[1]);
      expect(reorders()).toEqual([{ sections: { first: [S('a')], sec_b: [S('c'), S('b')] }, folders: {}, moves: [] }]);
      p.forget();
      await openMenu('b');
      await p.click((await sub('Move to section')).at(-1));
      await p.type(p.$('[role="dialog"] input'), 'Customers');
      await p.click([...p.$$('[role="dialog"] button')].find((b) => b.textContent === 'Create'));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/sections', body: { name: 'Customers', items: [S('b')] } }]);
    });

    test('move into a folder, and a step down; Alt+arrow does the same', async () => {
      await p.open(state({ folders: [{ id: 'f1', name: 'Project', collapsed: false, sortOrder: 5 }] }));
      await openMenu('a');
      await p.click((await sub('Move to folder'))[0]);
      expect(reorders()).toEqual([{ sections: { first: [S('b'), { type: 'folder', id: 'f1' }] }, folders: { f1: ['a'] }, moves: [{ sessionId: 'a', folderId: 'f1' }] }]);
      p.forget();
      await openMenu('a');
      await p.click(item('Move down'));
      const down = { sections: { first: [S('b'), S('a'), { type: 'folder', id: 'f1' }] }, folders: {}, moves: [] };
      expect(reorders()).toEqual([down]);
      p.forget();
      await p.fire(row('a'), 'keydown', { key: 'ArrowDown', altKey: true });
      expect(reorders()).toEqual([down]);
    });

    test('rename locks the name; a new automatic name asks the host', async () => {
      await p.open(state({ sessions: [session('a', { title: 'scratch-3', titleSource: 'placeholder' })] }));
      expect(row('a').textContent).toContain('New session');
      await openMenu('a');
      await p.click(item('Rename'));
      const input = p.$('[role="dialog"] input');
      expect(input.value).toBe('');
      await p.type(input, 'Fix the cart');
      await p.fire(input, 'keydown', { key: 'Enter' });
      expect(p.writes()).toEqual([{ method: 'PATCH', path: '/sessions/a', body: { title: 'Fix the cart' } }]);
      p.forget();
      await openMenu('a');
      await p.click(item('New automatic name'));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/sessions/a/title/auto', body: {} }]);
    });

    test("a state of the owner's own, set by hand until the next turn, and back to the system", async () => {
      await p.open(state({ states: [{ id: 'ask', name: '', icon: 'ask', color: 'ask', group: 'need' }, { id: 'own_1', name: 'With the client', icon: 'send', color: 'merge', group: 'progress' }] }));
      await openMenu('a');
      const list = await sub('State');
      expect(list.map((x) => x.textContent.trim())).toEqual(['By the system', 'With the client', 'New state…']);
      await p.click(list[1]);
      expect(p.writes()).toEqual([{ method: 'PUT', path: '/sessions/a/state', body: { stateId: 'own_1' } }]);
      p.forget();
      await p.pushSession(session('a', { sortOrder: 0, ownerState: { stateId: 'own_1' }, sessionState: { state: 'wait', reason: 'owner', stateId: 'own_1' } }));
      expect(row('a').querySelector('[data-state="wait"]').textContent).toContain('With the client');
      await openMenu('a');
      await p.click((await sub('State'))[0]);
      expect(p.writes()).toEqual([{ method: 'PUT', path: '/sessions/a/state', body: { stateId: null } }]);
    });

    test('a long press opens the menu with the summary on top, and the finger that lifts does not open the session', async () => {
      await p.open(state({ sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1, brief: { now: 'n', tldr: 'Found the gap.' } })] }));
      const target = row('b');
      await p.fire(target, 'pointerdown', { pointerType: 'touch', clientX: 20, clientY: 20 });
      await p.settle(520);
      expect(p.$('[data-row-menu]').textContent).toContain('Found the gap.');
      await p.fire(target, 'pointerup', { pointerType: 'touch' });
      expect((await p.fire(target, 'touchend')).defaultPrevented).toBe(true); // no click on the item that came up under the finger
      await p.click(target);
      expect(location.hash).toBe('#/session/a');
      // a finger that moves is a scroll
      await p.fire(document.body, 'keydown', { key: 'Escape' });
      await p.open(state());
      await p.fire(row('b'), 'pointerdown', { pointerType: 'touch', clientX: 20, clientY: 20 });
      await p.fire(row('b'), 'pointermove', { pointerType: 'touch', clientX: 20, clientY: 60 });
      await p.settle(520);
      expect(p.$('[data-row-menu]')).toBeNull();
    });
  });

  test('"done" goes when the owner opens the session', async () => {
    await p.open(state({ sessions: [session('a'), session('d', { sessionState: { state: 'done', reason: 'turn-ended', since: '2026-01-01T10:00:00Z' } })] }));
    expect(p.writes()).toEqual([]);
    await p.click(row('d'));
    expect(p.writes().filter((c) => !c.path.endsWith('/opened'))).toEqual([{ method: 'POST', path: '/sessions/d/seen', body: {} }]);
  });

  test('"finished" is bold until the owner opens the session, and its word stays', async () => {
    const ended = { sessionState: { state: 'finished', reason: 'finished', since: '2026-01-01T10:00:00Z' }, finishedAt: '2026-01-01T10:00:00Z' };
    const bold = () => row('d').querySelector('[data-row-title]').className.includes('font-semibold');
    await p.open(state({ sessions: [session('a'), session('d', ended)] }));
    expect([bold(), row('d').textContent.includes('Finished')]).toEqual([true, true]);
    await p.click(row('d'));
    const seen = () => p.writes().filter((c) => c.path === '/sessions/d/seen').length;
    expect(seen()).toBe(1);
    await p.pushSession(session('d', { ...ended, seenAt: '2026-01-01T10:05:00Z' }));
    expect([bold(), row('d').textContent.includes('Finished'), seen()]).toEqual([false, true, 1]);
  });

  test('the host hears that the owner opened a session', async () => {
    await p.open(state({ sessions: [session('a'), session('b')] }));
    for (const id of ['b', 'a', 'b']) await p.click(row(id));
    expect(p.writes().map((c) => c.path)).toEqual(['/sessions/b/opened', '/sessions/a/opened', '/sessions/b/opened']);
  });

  test('the home chat of an agent that is "done" counts as read on the page of the agent, and only in its home tab', async () => {
    const scout = { slug: 'scout', name: 'Scout', color: '#2C6BD6', skills: [], homeSessionId: 'h' };
    const home = session('h', { metadata: { agent: 'scout', agentHome: true }, sessionState: { state: 'done', reason: 'turn-ended', since: '2026-01-01T10:00:00Z' } });
    p.host.replies['/agents'] = { agents: [scout] };
    p.host.replies['/agents/scout'] = scout;
    p.host.replies['/agents/scout/home'] = { session: home };
    await p.open(state({ sessions: [session('a'), home] }));
    const seen = () => p.writes().filter((c) => c.path === '/sessions/h/seen').length;
    await p.hash('#/agents/scout/persona');
    await p.settle(50);
    expect(seen()).toBe(0);
    await p.hash('#/agents/scout');
    await p.settle(50);
    expect(seen()).toBe(1);
    await p.pushSession({ ...home, sessionState: { state: 'quiet', reason: 'idle', since: '2026-01-01T10:00:00Z' } });
    expect(seen()).toBe(1);
    p.host.replies['/agents'] = { agents: [] };
    delete p.host.replies['/agents/scout'];
    delete p.host.replies['/agents/scout/home'];
  });

  test('⌘J goes to the next session that waits, in the order of the list', async () => {
    await p.open(state({ sessions: [session('a', { sortOrder: 0 }), session('w2', { sortOrder: 1, sectionId: 'sec_b', sessionState: { state: 'approve', reason: 'merge-pending' } }), session('w1', { sortOrder: 9, sessionState: { state: 'fail', reason: 'turn-failed' } })] }));
    await p.fire(document.body, 'keydown', { key: 'j', ctrlKey: true });
    expect(location.hash).toBe('#/session/w1');
    await p.fire(document.body, 'keydown', { key: 'j', ctrlKey: true });
    expect(location.hash).toBe('#/session/w2');
  });

  describe('Settings › Customization', () => {
    const open = async () => { await p.open(state({ hash: '#/settings/customization' })); await p.settle(50); };
    test('the order of the list and the fields of the full summary are prefs of this device', async () => {
      await open();
      await p.click(p.$$('#settings-session-rows [role="radio"]').find((b) => b.textContent === 'By status'));
      expect(p.prefs.getPrefs().listOrder).toBe('status');
      await p.click(p.$('[data-brief-field="decided"]'));
      expect(p.prefs.getPrefs().briefFields.decided).toBe(false);
      p.prefs.setPrefs({ listOrder: 'manual', briefFields: {} });
      expect(p.writes()).toEqual([]);
    });

    test("a state gets another name on leaving the field; the cockpit's own word is not saved", async () => {
      p.host.replies['/states'] = { ok: true, state: { id: 'own_new' } };
      await open();
      await p.push({ type: 'states', states: [{ id: 'work', name: '', icon: 'work', color: 'work', group: 'progress' }, { id: 'ask', name: '', icon: 'ask', color: 'ask', group: 'need' }] });
      const name = p.$('[data-state-name="work"]');
      expect(name.value).toBe('Working');
      await p.type(name, 'Busy');
      expect(p.writes()).toEqual([]);
      await p.fire(name, 'focusout');
      await p.push({ type: 'states', states: [{ id: 'work', name: 'Busy', icon: 'work', color: 'work', group: 'progress' }, { id: 'ask', name: '', icon: 'ask', color: 'ask', group: 'need' }] });
      expect(name.value).toBe('Busy');
      await p.type(name, 'Working');
      await p.fire(name, 'focusout');
      await p.click(p.$('[data-state-row="work"] [role="switch"]'));
      expect(p.$('[data-state-row="ask"] [role="switch"]')).toBeNull();
      await p.click(p.$('[data-add-state]'));
      expect(p.writes()).toEqual([
        { method: 'PATCH', path: '/states/work', body: { name: 'Busy' } },
        { method: 'PATCH', path: '/states/work', body: { name: '' } },
        { method: 'PATCH', path: '/states/work', body: { hidden: true } },
        { method: 'POST', path: '/states', body: { name: 'New state' } },
      ]);
      delete p.host.replies['/states'];
    });

    test('the background call: off switch and engine; a prompt is tried on a session with the text in the editor', async () => {
      p.host.replies['/config/brief'] = { brief: { enabled: true, engine: null, model: null } };
      p.host.replies['/prompts'] = { blocks: [{ id: 'session-title', title: 'Session name', description: '', when: 'background', builtin: true, enabled: true, edited: false, vars: [], text: 'Name it.', defaultText: 'Name it.' }, { id: 'links', title: 'Links', description: '', when: 'first-turn', builtin: true, enabled: true, edited: false, vars: [], text: 'x', defaultText: 'x' }] };
      p.host.replies['/prompts/try'] = { title: 'Fix the cart', engine: 'claude', model: 'haiku', ms: 1200 };
      await open();
      await p.click(p.$('[data-brief-enabled]'));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/config/brief', body: { enabled: false, engine: null, model: null } }]);
      p.forget();
      expect(p.$('[data-instruction-block="session-title"]').textContent).toContain('Session name');
      await p.click(p.$('[data-instruction-block="session-title"] button[aria-expanded]'));
      await p.type(p.$('[data-instruction-block="session-title"] textarea'), 'Name it well.');
      await p.click(p.$('[data-try="session-title"]'));
      expect(p.writes()).toEqual([{ method: 'POST', path: '/prompts/try', body: { session: 'a', texts: { 'session-title': 'Name it well.' } } }]);
      expect(p.$('[data-try-result]').textContent).toContain('Fix the cart');
      p.host.replies['/prompts/try'] = { skipped: 'no-quota' };
      await p.click(p.$('[data-try="session-title"]'));
      expect(p.$('[data-instruction-block="session-title"]').textContent).toContain('The engine has no quota now.');
      // the expert list leaves out what this page edits
      await p.click(p.$('[data-settings-instructions] summary'));
      expect(p.$$('[data-settings-instructions] [data-instruction-block]').map((x) => x.dataset.instructionBlock)).toEqual(['links']);
      for (const k of ['/config/brief', '/prompts', '/prompts/try']) delete p.host.replies[k];
    });
  });
}
