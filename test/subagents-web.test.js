// The helpers of a session on the whole cockpit: the card of the overview, the one line of the chat, one helper's
// conversation beside the chat, and a helper the host runs that stays out of the list.
import { test, expect, describe, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'the sub-agents of a session')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);

  const T = (min) => new Date(Date.UTC(2030, 0, 1, 10, min)).toISOString();
  const helper = (id, state, extra = {}) => ({ id, title: `Helper ${id}`, state, engine: 'claude', model: null, native: true, now: `now ${id}`, startedAt: T(1), endedAt: null, ...extra });
  // In the order the host sends them (lib/subagents.ts sortHelpers).
  const HELPERS = [
    helper('h1', 'approve'), helper('h2', 'work', { native: false, engine: 'codex' }), helper('h3', 'work'),
    helper('h4', 'fail'), helper('h5', 'done'), helper('h6', 'done'), helper('h7', 'stopped'),
  ];
  const session = (id, extra = {}) => ({
    id, title: `Session ${id}`, titleSource: 'auto', cwd: '/work/repo', metadata: {}, claude: { state: 'idle' }, updatedAt: T(0),
    sessionState: { state: 'quiet', reason: 'x', since: T(0) }, brief: null, subagents: [],
    tabs: [{ id: 'chat', type: 'session', title: 'Session' }], activeTabId: 'chat', sortOrder: 0, ...extra,
  });
  const open = (extra = {}) => p.open({ hash: '#/session/a', sessions: [session('a', { subagents: HELPERS })], ...extra });
  const card = () => p.$('[data-subagents="a"]');
  const rows = () => [...card().querySelectorAll('[data-sub]')].map((x) => x.dataset.sub);

  describe('the card of the overview', () => {
    test('the count by state, the first five, and the rest behind "N more"', async () => {
      await open();
      expect(card().querySelector('p').textContent).toBe('One needs you · 2 working · One failed · 2 finished · One stopped');
      expect(rows()).toEqual(['h1', 'h2', 'h3', 'h4', 'h5']);
      const more = card().querySelector('[data-sub-more]');
      expect(more.textContent).toBe('2 more');
      await p.click(more);
      expect(rows()).toEqual(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7']);
      expect(card().querySelector('[data-sub-more]').getAttribute('aria-expanded')).toBe('true');
    });

    test('only a working helper of the host has a stop; it asks the host to stop that helper', async () => {
      await open();
      expect([...card().querySelectorAll('[data-sub-stop]')].map((x) => x.dataset.subStop)).toEqual(['h2']);
      await p.click(card().querySelector('[data-sub-stop="h2"]'));
      expect(p.writes().map((c) => [c.method, c.path])).toEqual([['POST', '/sessions/a/subagents/h2/stop']]);
    });

    test('in Hebrew', async () => {
      await open();
      await p.act(async () => p.prefs.setPrefs({ language: 'he' }));
      await p.settle();
      try {
        expect(card().querySelector('p').textContent).toBe('אחד מחכה לך · 2 עובדים · אחד נכשל · 2 סיימו · אחד נעצר');
        expect(card().querySelector('[data-sub-more]').textContent).toBe('עוד 2');
      } finally {
        await p.act(async () => p.prefs.setPrefs({ language: 'en' }));
      }
    });

    test('a session without helpers has no card', async () => {
      await p.open({ hash: '#/session/a', sessions: [session('a')] });
      expect(card()).toBeNull();
    });
  });

  test('the chat says once that helpers started; the line opens the card', async () => {
    p.host.replies['/sessions/b/chat'] = {
      events: [
        { seq: 1, ts: T(0), kind: 'user', text: 'Start two helpers.' },
        { seq: 2, ts: T(1), kind: 'agents', ids: ['h3'], titles: ['Helper h3'] },
        { seq: 3, ts: T(1), kind: 'agents', ids: ['h5'], titles: ['Helper h5'] },
        { seq: 4, ts: T(2), kind: 'assistant-text', text: 'ok' },
      ],
      hasMore: false,
      oldestSeq: 1,
    };
    try {
      // Its own session: the store keeps a chat that an earlier test loaded.
      await p.open({ hash: '#/session/b', sessions: [session('b', { subagents: HELPERS })] });
      await p.settle(30);
      const lines = p.$$('[data-agents-line]');
      expect(lines.map((x) => x.dataset.agentsLine)).toEqual(['2']);
      expect(lines[0].textContent).toBe('2 sub-agents startedOne working · One finished');
      await p.click(lines[0].querySelector('button'));
      expect(p.$('[data-beside] [data-subagents="b"]')).not.toBeNull();
    } finally {
      delete p.host.replies['/sessions/b/chat'];
    }
  });

  test("a click opens the helper's conversation beside the chat: its task, its steps, its report, and why it cannot be written to", async () => {
    p.host.replies['/sessions/a/tabs'] = { id: 'tab_h3', type: 'subagent', sub: 'h3', title: 'Helper h3' };
    p.host.replies['/sessions/a/subagents/h3'] = {
      subagent: HELPERS[2],
      events: [
        { seq: 1, sub: 'h3', kind: 'task', text: 'Count the files.' },
        { seq: 2, sub: 'h3', kind: 'tool-use', name: 'Bash', input: { command: 'ls' }, toolUseId: 't1' },
        { seq: 3, sub: 'h3', kind: 'tool-result', toolUseId: 't1', content: 'a b' },
        { seq: 4, sub: 'h3', kind: 'report', text: 'Two files.' },
      ],
    };
    try {
      await open();
      await p.click(card().querySelector('[data-sub="h3"] button'));
      expect(p.writes().map((c) => [c.method, c.path, c.body])).toEqual([['POST', '/sessions/a/tabs', { type: 'subagent', sub: 'h3' }]]);
      // The host broadcasts the new tab; the cockpit then shows it beside the chat.
      await p.pushSession(session('a', { subagents: HELPERS, tabs: [{ id: 'chat', type: 'session', title: 'Session' }, { id: 'tab_h3', type: 'subagent', sub: 'h3', title: 'Helper h3' }] }));
      await p.settle(30);
      // Tab bodies stay in the session's pool; the one beside the chat is marked so.
      const body = p.$('[data-pool-session="a"] [data-tab-body="tab_h3"]');
      expect(body.dataset.place).toBe('side');
      const view = body.querySelector('[data-sub-view="h3"]');
      expect(view.querySelector('[data-sub-task]').textContent).toContain('Count the files.');
      expect(view.querySelector('[data-sub-tool="Bash"]').textContent).toContain('ls');
      expect(view.querySelector('[data-sub-said="report"]').textContent).toContain('Two files.');
      expect(view.querySelector('[data-sub-readonly]').textContent).toBe('It runs inside Claude Code, so you can only watch it. To steer it, write to the session.');
    } finally {
      delete p.host.replies['/sessions/a/tabs'];
      delete p.host.replies['/sessions/a/subagents/h3'];
    }
  });

  test('a session with workers of the host is not a project, but the plan of its dispatch is still a tab', async () => {
    await p.open({ hash: '#/session/a', sessions: [session('a', { subagents: [helper('c1', 'work', { native: false })] })] });
    expect(p.$('[data-pool-session="a"] [data-tab-body="__orchestration"]')).not.toBeNull();
    expect(p.$('[data-overview="a"]')).not.toBeNull(); // the overview, with the card, is still the first view beside the chat
    await p.open({ hash: '#/session/a', sessions: [session('a', { subagents: [helper('n1', 'work')] })] });
    expect(p.$('[data-pool-session="a"] [data-tab-body="__orchestration"]')).toBeNull(); // the engine's own helpers have no plan
  });

  test('a helper the host runs is not a row of the list; an orphan is', async () => {
    await p.open({
      hash: '#/session/a',
      sessions: [
        session('a', { subagents: [helper('c1', 'work', { native: false })] }),
        session('c1', { sortOrder: 1, subagentOf: 'a', metadata: { master: 'a', kind: 'readonly' } }),
        session('c2', { sortOrder: 2, subagentOf: null, metadata: { master: 'gone', kind: 'readonly' } }),
      ],
    });
    const listed = p.$$('[data-rail] [data-session-row]').map((x) => x.dataset.sessionRow);
    expect(listed).toContain('a');
    expect(listed).toContain('c2');
    expect(listed).not.toContain('c1');
  });
}
