// The search of the session list, on the whole cockpit: the row that opens and folds, the conversations as a choice that is
// remembered, the hits as text, and the jump to a message that the cockpit did not load.
import { test, expect, describe, beforeAll, beforeEach } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'rail search')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);

  const session = (id, extra = {}) => ({
    id, title: `Session ${id}`, color: '#2C6BD6', cwd: '/work/repo', metadata: {}, claude: { state: 'idle' },
    tabs: [{ id: `${id}-chat`, type: 'session', title: 'Session' }, { id: `${id}-page`, type: 'content', title: 'Page', format: 'text', body: 'x' }],
    activeTabId: `${id}-chat`, updatedAt: '2026-01-01T10:00:00Z', ...extra,
  });
  const hit = (seq, extra = {}) => ({ seq, eventId: `e${seq}`, by: 'agent', ts: Date.now() - 120_000, before: 'see the ', match: 'lantern', after: ' here', ...extra });
  const answer = (groups = [], extra = {}) => ({ sessions: [], chats: { groups, more: 0, building: false, ...extra } });
  const rows = () => p.$$('[data-rail] [data-session-row]').map((x) => x.dataset.sessionRow);
  const icon = () => p.$('[data-rail-search]');
  const row = () => p.$('[data-rail-search-open]');
  const field = () => p.$('[data-rail-search-open] input');
  const box = () => p.$('[data-search-chats]');
  const text = (sel) => p.$(sel)?.textContent;
  const searches = () => p.host.calls.filter((c) => c.path.startsWith('/search')).map((c) => c.path);
  const search = async (q) => { if (!field()) await p.click(icon()); await p.type(field(), q); await p.settle(230); };
  const open = async (o = {}) => { p.prefs.setPrefs({ searchChats: false, ...o.prefs }); delete o.prefs; await p.open({ sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1 })], ...o }); };
  beforeEach(() => { p.host.replies['/search'] = { sessions: [] }; });

  describe('the row', () => {
    test('is an icon beside "New session" until a click or "/" opens it, and Esc folds it with the query', async () => {
      await open();
      expect(field()).toBe(null);
      await p.click(icon());
      expect(p.$('[data-rail-new]')).toBe(null);
      expect(document.activeElement).toBe(field());
      await p.type(field(), 'session b');
      expect(rows()).toEqual(['b']);
      await p.fire(field(), 'keydown', { key: 'Escape' });
      expect(row()).toBe(null);
      expect(rows()).toEqual(['a', 'b']);
      expect(document.activeElement).toBe(icon());
      await p.fire(document.body, 'keydown', { key: '/' });
      expect(document.activeElement).toBe(field());
      await p.click(p.$('[data-rail-search-close]'));
      expect(row()).toBe(null);
    });

    test('Esc in the field stays there: it does not arm the interrupt of a session that works', async () => {
      await open({ sessions: [session('a', { claude: { state: 'working' } })] });
      await p.click(icon());
      await p.fire(field(), 'keydown', { key: 'Escape' });
      expect(p.$$('[data-sonner-toast], [data-slot="toast"]').length).toBe(0);
      expect(p.writes()).toEqual([]);
    });

    test('on a phone Esc folds the search and leaves the drawer open', async () => {
      await open({ desktop: false });
      await p.command('host:open-rail');
      await p.click(icon());
      await p.fire(field(), 'keydown', { key: 'Escape' });
      expect(p.$('[data-rail-drawer]')).not.toBe(null);
      expect(row()).toBe(null);
    });

    test('an empty field folds when the focus leaves it, not when the checkbox is pressed', async () => {
      await open();
      await p.click(icon());
      expect((await p.fire(box().closest('label'), 'mousedown')).defaultPrevented).toBe(true);
      await p.click(box());
      expect(row()).not.toBe(null);
      expect(box().getAttribute('aria-checked')).toBe('true');
      await p.fire(field(), 'focusout', { relatedTarget: null });
      expect(row()).toBe(null);
    });

    test('the checkbox is off by default and is remembered', async () => {
      await open();
      await p.click(icon());
      expect(box().getAttribute('aria-checked')).toBe('false');
      await p.click(box());
      expect(JSON.parse(localStorage.getItem('arigami-prefs')).searchChats).toBe(true);
    });
  });

  describe('the details', () => {
    test('match at once, with the pull request and what is going on, and the host adds what the list does not carry', async () => {
      await open({ sessions: [
        session('a', { metadata: { prNumber: 4821 } }), session('b', { brief: { now: 'Waiting for the courier', tldr: '' } }),
        session('c'), session('z', { archived: true, title: 'Old courier work' }),
      ] });
      await p.click(icon());
      await p.type(field(), '#4821');
      expect(rows()).toEqual(['a']);
      await p.type(field(), ' COURIER ');
      expect(rows()).toEqual(['b']);
      expect(text('[data-section="archive"]')).toContain('1');
      p.host.replies['/search'] = { sessions: ['c'] };
      await search('ship the parcels');
      expect(rows()).toEqual(['c']);
      expect(searches().at(-1)).toBe('/search?q=ship%20the%20parcels');
    });

    test('a host that does not know the search, or is down, still leaves the list that filters itself', async () => {
      await open();
      p.host.replies['/search'] = null;
      await search('session b');
      expect(rows()).toEqual(['b']);
      expect(p.$('[data-search-empty]')).toBe(null);
    });
  });

  describe('the conversations', () => {
    test('nothing found: one click searches them too, and it stays on', async () => {
      await open();
      await search('lantern');
      expect(text('[data-search-empty]')).toContain('Nothing found.');
      p.host.replies['/search'] = answer([{ sessionId: 'b', count: 1, hits: [hit(1)] }]);
      await p.click(p.$('[data-search-more]'));
      await p.settle(230);
      expect(searches().at(-1)).toBe('/search?q=lantern&chats=1');
      expect(p.$('[data-search-empty]')).toBe(null);
      expect(text('[data-chat-group="b"]')).toContain('Session b');
      expect(p.prefs.getPrefs().searchChats).toBe(true);
      p.host.replies['/search'] = answer();
      await search('nowhere');
      expect(text('[data-search-empty]')).toBe('Nothing found.');
    });

    test('their own group: the name, the match marked, who said it, and how many more', async () => {
      await open({ prefs: { searchChats: true } });
      p.host.replies['/search'] = answer([{ sessionId: 'b', count: 9, hits: [hit(9, { by: 'owner' }), hit(8), hit(7)] }], { more: 4 });
      await search('lantern');
      const hits = p.$$('[data-chat-hit]');
      expect(hits.map((h) => h.dataset.chatHit)).toEqual(['9', '8', '7']);
      expect(hits[0].textContent).toBe('You: see the lantern here2m');
      expect(hits[1].textContent).toBe('see the lantern here2m');
      expect(hits[0].querySelector('mark').textContent).toBe('lantern');
      expect(text('[data-chat-group="b"]')).toContain('and 6 more');
      expect(text('[data-chat-hits]')).toContain('4 more conversations');
    });

    test('a snippet is text, whatever it holds', async () => {
      await open({ prefs: { searchChats: true } });
      p.host.replies['/search'] = answer([{ sessionId: 'b', count: 1, hits: [hit(1, { before: '<img src=x onerror=alert(1)> **', match: '<script>', after: '[x](javascript:alert(1))' })] }]);
      await search('<script>');
      const el = p.$('[data-chat-hit]');
      expect(el.querySelector('img, script, a, strong')).toBe(null);
      expect(el.textContent).toContain('<img src=x onerror=alert(1)> **<script>[x](javascript:alert(1))');
    });

    test('it says when the query is short, the index is being built, or the search failed', async () => {
      await open({ prefs: { searchChats: true } });
      for (const [extra, says] of [[{ short: true }, 'at least 3'], [{ building: true }, 'still being prepared'], [{ failed: true }, 'does not work']]) {
        p.host.replies['/search'] = answer([], extra);
        await search(`q ${says}`);
        expect(text('[data-search-note]')).toContain(says);
      }
    });
  });

  describe('a click on a hit', () => {
    const N = 2000;
    const said = (seq) => ({ id: `e${seq}`, seq, ts: 1000 + seq, kind: seq % 2 ? 'user' : 'assistant-text', text: `message ${seq}` });
    const serveChat = () => {
      const real = globalThis.fetch;
      const asked = [];
      globalThis.fetch = async (url, init) => {
        const m = /\/sessions\/(\w+)\/chat\?(.*)$/.exec(String(url));
        if (!m) return real(url, init);
        const o = new URLSearchParams(m[2]);
        asked.push(o.toString());
        const before = Number(o.get('before')) || N + 1, limit = Number(o.get('limit')), from = Math.max(1, before - limit);
        const body = { events: Array.from({ length: before - from }, (_, i) => said(from + i)), hasMore: from > 1, oldestSeq: from };
        return { ok: true, status: 200, url: String(url), headers: { get: () => 'application/json' }, json: async () => body, text: async () => '' };
      };
      return { asked, stop: () => { globalThis.fetch = real; } };
    };
    const mounted = () => p.$$('[data-pool-session="b"] [data-event-id]').map((x) => Number(x.dataset.eventId.slice(1)));

    test('opens the session on the chat, at a message far older than what was loaded', async () => {
      await open({ prefs: { searchChats: true }, sessions: [session('a', { sortOrder: 0 }), session('b', { sortOrder: 1, activeTabId: 'b-page' })] });
      const chat = serveChat();
      try {
        p.host.replies['/search'] = answer([{ sessionId: 'b', count: 1, hits: [hit(300)] }]);
        await search('lantern');
        await p.click(p.$('[data-chat-hit]'));
        await p.settle(80);
        expect(location.hash).toBe('#/session/b');
        expect(p.host.scrolled.some((el) => el.dataset.eventId === 'e300')).toBe(true);
        const rowsNow = mounted();
        expect(rowsNow[0]).toBeLessThanOrEqual(300);
        expect(rowsNow).toContain(300);
        expect(rowsNow.length).toBeLessThan(400); // a window around it, not everything after it
        expect(chat.asked.length).toBe(2); // the tail, and one page back to the message
        expect(p.store.getState().chatJump).toBe(null);

        // Forward from there, and back to the tail.
        await p.click(p.$('[data-show-later]'));
        expect(mounted().at(-1)).toBe(rowsNow.at(-1) + 300);
        await p.click([...p.$$('button')].find((b) => b.getAttribute('aria-label') === 'Jump to latest'));
        expect(mounted().at(-1)).toBe(N);
        expect(p.$('[data-show-later]')).toBe(null);

        // The same hit a second time goes there again.
        p.host.scrolled.length = 0;
        await p.click(p.$('[data-chat-hit]'));
        await p.settle(40);
        expect(p.host.scrolled.some((el) => el.dataset.eventId === 'e300')).toBe(true);
      } finally { chat.stop(); }
    }, 60_000);

    test('a message that is no longer there opens the chat as usual', async () => {
      await open({ prefs: { searchChats: true } });
      p.host.replies['/search'] = answer([{ sessionId: 'b', count: 1, hits: [hit(99999)] }]);
      await search('lantern');
      await p.click(p.$('[data-chat-hit]'));
      await p.settle(40);
      expect(location.hash).toBe('#/session/b');
      expect(p.store.getState().chatJump).toBe(null);
    });
  });
}
