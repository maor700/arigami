// The new-session form and the first chat on the whole cockpit: a written task is kept until a session has it, a folder or an
// engine that cannot work says so in the form, and the small next steps after a card or an approval are on the screen.
import { test, expect, describe, beforeAll, beforeEach } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'new session')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);

  const session = (id, extra = {}) => ({
    id, title: `Session ${id}`, color: '#2C6BD6', cwd: '/work/shop', metadata: {}, claude: { state: 'idle' }, updatedAt: '2026-01-01T10:00:00Z',
    tabs: [{ id: `${id}-chat`, type: 'session', title: 'Session' }], activeTabId: `${id}-chat`, ...extra,
  });
  const engines = (codex) => ({ capabilities: [{ id: 'claude', ok: true, data: { cli: true } }, { id: 'codex', ...codex }, { id: 'gemini', ok: true, data: { cli: true } }] });
  const button = (re, root = document) => [...root.querySelectorAll('button')].filter((b) => re.test(b.textContent)).pop();
  const task = () => p.$('textarea[aria-label="What should this session do?"]');
  const folder = () => p.$('[data-folder-field] select');
  const start = () => button(/^Start/);
  const posted = (path) => p.writes().filter((c) => c.path === path).map((c) => c.body);
  const pick = async (el, value) => {
    await p.act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value); el.dispatchEvent(new Event('change', { bubbles: true })); });
    await p.settle(300);
  };
  const form = async (sessions = [session('a')]) => {
    await p.open({ sessions });
    await p.click(button(/New session/));
    await p.settle(300);
  };

  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem('arigami.wizardDismissed', '1');
    Object.assign(p.host.replies, {
      '/config': { defaultCwd: '/work/space', user: {} },
      '/setup/capabilities': engines({ ok: true, data: { cli: true } }),
      '/onboarding/repos': [{ name: 'site', dir: '/repos/site', present: true }, { name: 'gone', dir: '/repos/gone', present: false }],
      '/onboarding/detect-local': { exists: true, isGit: true },
      '/sessions': session('new'),
    });
  });

  describe('the new-session form', () => {
    test('a written task is still there after another tab of the form', async () => {
      await form();
      await p.type(task(), 'write the summary');
      await p.fire(button(/^Scheduled & triggers/), 'mousedown');
      expect(button(/^Scheduled & triggers/).getAttribute('aria-selected')).toBe('true');
      await p.fire(button(/^Empty session/), 'mousedown');
      expect(task().value).toBe('write the summary');
    });

    test('Do it later: the task names itself, and the form is empty again', async () => {
      await form();
      await p.type(task(), 'write the summary\nwith numbers');
      await p.click(button(/^Do it later/));
      expect(posted('/pending').map((b) => b.title)).toEqual(['write the summary']);
      expect(task().value).toBe('');
    });

    test('a folder that does not exist: the form stays, with the text and the reason', async () => {
      await form();
      p.host.replies['/sessions'] = { needs_setup: 'repo:shpo', why: 'x' };
      p.host.replies['/onboarding/detect-local'] = { exists: false, isGit: false };
      await p.type(task(), 'fix the cart');
      await pick(folder(), '__other');
      await p.type(p.$('[data-folder-field] input'), '/work/shpo');
      await p.settle(300);
      expect(p.$('[data-folder-missing]').textContent).toContain('/work/shpo');
      await p.click(start());
      expect(task().value).toBe('fix the cart');
      expect([...document.querySelectorAll('.text-err, .text-destructive')].some((e) => e.textContent.includes('/work/shpo'))).toBe(true);
    });

    test('an engine that is not installed: said in the form, and Start waits', async () => {
      p.host.replies['/setup/capabilities'] = engines({ ok: false, data: { cli: false } });
      await form();
      await p.type(task(), 'go');
      expect(start().disabled).toBe(false);
      await p.click(button(/^Codex$/));
      expect(p.$('[data-engine-notice]').dataset.engineNotice).toBe('missing');
      expect(start().disabled).toBe(true);
      expect(task().value).toBe('go');
    });

    test('the folder list has the added repositories and the folders of open sessions', async () => {
      await form();
      expect([...folder().options].map((o) => o.value)).toEqual(['/work/space', '/repos/site', '/work/shop', '__other']);
    });

    test('a folder that another open session works in: a warning, and a separate copy on request', async () => {
      await form([session('a'), session('b', { archived: true }), session('c', { metadata: { worktree: '/repos/shop-wt' } })]);
      expect(p.$('[data-folder-shared]')).toBeNull();
      await pick(folder(), '/work/shop');
      expect(p.$('[data-folder-shared]').dataset.folderShared).toBe('1');
      expect(p.$('[data-folder-shared]').textContent).toContain('Session a');
      await p.type(task(), 'fix the cart');
      await p.click(p.$('[data-folder-separate]'));
      expect(p.$('[data-folder-shared]')).toBeNull();
      await p.click(start());
      expect(posted('/sessions')).toMatchObject([{ cwd: '/work/shop', prompt: 'fix the cart', worktree: true }]);
    });

    test('a plain start asks for no separate copy, and the next form is empty', async () => {
      await form();
      await p.type(task(), 'one');
      await p.click(start());
      expect('worktree' in posted('/sessions')[0]).toBe(false);
      await p.click(button(/New session/));
      expect(task().value).toBe('');
      expect(start().disabled).toBe(false);
    });
  });

  test('the first screen keeps the task while an engine is connected', async () => {
    p.host.replies['/setup/capabilities'] = { capabilities: [{ id: 'claude', ok: false, data: { cli: true } }, { id: 'codex', ok: false }, { id: 'gemini', ok: false }] };
    await p.open({});
    await p.settle(20);
    await p.type(p.$('[data-testid="first-run-prompt"]'), 'my first task');
    await p.open({});
    expect(p.$('[data-testid="first-run-prompt"]').value).toBe('my first task');
  });

  describe('the empty chat', () => {
    const open = async (...sessions) => {
      p.host.replies['/sessions/a/chat'] = { events: [], hasMore: false };
      p.store.getState().chats = {};
      p.store.getState().chatLoaded = {};
      p.store.clearDraft('a');
      await p.open({ hash: '#/session/a', sessions });
      await p.settle(20);
    };
    test('of the only session has suggestions, and one of them fills the message field', async () => {
      await open(session('a'));
      expect(p.$$('[data-first-chat] button').length).toBe(3);
      await p.type(p.$('textarea[data-composer]'), 'my own words');
      await p.click(p.$('[data-testid="first-run-chip-mail"]'));
      expect(p.$('textarea[data-composer]').value).toStartWith('my own words\n');
      expect(p.$('textarea[data-composer]').value).toContain('Gmail');
      expect(p.writes().filter((c) => /message/.test(c.path))).toEqual([]);
    });
    test('of one session of many has none', async () => {
      await open(session('a'), session('b'));
      expect(p.$('[data-first-chat]')).toBeNull();
    });
    test('Ctrl+K in the message field opens the quick switcher', async () => {
      await open(session('a'));
      const e = await p.fire(p.$('textarea[data-composer]'), 'keydown', { key: 'k', ctrlKey: true });
      await p.settle(50);
      expect(e.defaultPrevented).toBe(true);
      expect(p.$('[role="dialog"]')).not.toBeNull();
    });
  });

  describe('in the chat', () => {
    const open = async (...events) => {
      p.host.replies['/sessions/a/chat'] = { events: events.map((e, i) => ({ id: `e${i}`, seq: i + 1, ts: i + 1, ...e })), hasMore: false };
      p.store.getState().chats = {};
      p.store.getState().chatLoaded = {};
      await p.open({ hash: '#/session/a', sessions: [session('a')] });
      await p.settle(20);
    };
    test("a card's answer shows the words of the button", async () => {
      await open({ kind: 'user', text: 'send', label: 'Send the mail' });
      expect(p.$('[data-user-msg]').textContent).toContain('Send the mail');
    });
    test('an answered request for the screen no longer says that it needs you', async () => {
      const ask = { kind: 'screen-request', requestId: 'r1', prompt: 'Look here', reason: 'other' };
      await open(ask);
      expect(p.$('[data-screen-request="open"]').dataset.waiting).toBe('');
      await open({ ...ask, answered: true, note: '' });
      expect([p.$('[data-screen-request="answered"]').dataset.waiting, /Needs you/.test(p.$('[data-screen-request="answered"]').textContent)]).toEqual([undefined, false]);
    });
  });

  describe('approved changes without a branch', () => {
    const open = async (status, files) => {
      p.host.replies['/sessions/a/merge/status'] = { kind: 'local', mode: 'local', approved: true, offer: { show: false, reason: null }, ...status };
      p.host.replies['/sessions/a/changes'] = { worktree: '/work/shop', branch: 'main', mode: 'uncommitted', files };
      const tab = { id: 'a-ch', type: 'changes', title: 'Changes' };
      await p.open({ hash: '#/session/a', sessions: [session('a', { tabs: [{ id: 'a-chat', type: 'session', title: 'Session' }, tab], activeTabId: 'a-ch', metadata: { review: { state: 'approved', at: '2026-01-01T10:00:00Z' } } })] });
      await p.settle(100);
    };
    const file = () => ({ path: 'cart.js', status: 'M', additions: 1, deletions: 0, hunks: [] });
    test('files that are not committed: one button asks the agent to commit', async () => {
      await open({}, [file()]);
      await p.click(p.$('[data-commit-step] button'));
      expect(posted('/sessions/a/message')[0].text).toContain('Commit them');
      expect(p.$('[data-commit-step] button').disabled).toBe(true);
    });
    test('nothing to commit, or not approved: no such step', async () => {
      await open({}, []);
      expect(p.$('[data-commit-step]')).toBeNull();
      await open({ approved: false }, [file()]);
      expect(p.$('[data-commit-step]')).toBeNull();
    });
  });
}
