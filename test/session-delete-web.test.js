// Which session is on screen after a delete, on the whole cockpit. A delete of another session changes nothing. A delete of
// the session on screen opens the session that was on screen before it, or else the first session of the list.
import { test, expect, describe, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'session delete')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);

  const session = (id, extra = {}) => ({
    id, title: `Session ${id}`, color: '#2C6BD6', cwd: '/work/repo', metadata: {}, claude: { state: 'idle' }, updatedAt: '2026-01-01T10:00:00Z',
    tabs: [{ id: `${id}-chat`, type: 'session', title: 'Session' }, { id: 'notes', type: 'content', title: 'Notes', format: 'markdown', body: 'Hello' }],
    activeTabId: `${id}-chat`, ...extra,
  });
  const four = (extra = {}) => ['a', 'b', 'c', 'd'].map((id, i) => session(id, { sortOrder: i, ...extra[id] }));
  const onScreen = () => /^#\/session\/([^/]+)/.exec(location.hash)?.[1] ?? null;
  const pool = (id) => p.$(`[data-pool-session="${id}"]`);
  const row = (id) => p.$(`[data-session-row="${id}"]`);
  const hostDelete = (...ids) => ids.reduce((done, id) => done.then(() => p.push({ type: 'session-deleted', id })), Promise.resolve());
  // The fake host answers the DELETE at once. The `session-deleted` event comes only when the test pushes it.
  async function menuDelete(id) {
    await p.click(row(id).querySelector('button[aria-label="Session actions"]'));
    await p.click(p.$$('[data-row-menu] [role="menuitem"]').find((x) => x.textContent.includes('Delete permanently')));
    await p.click(p.$$('[role="dialog"] button').find((b) => b.textContent.trim() === 'Delete'));
    expect(p.writes()).toContainEqual({ method: 'DELETE', path: `/sessions/${id}`, body: undefined });
  }
  // Visit d, then c, on the tab Notes of c. The session before c is d, and the first session of the list is a.
  async function onC({ desktop = true, sessions = four(), ...state } = {}) {
    await p.open({ hash: '#/session/d', sessions, desktop, ...state });
    await p.hash('#/session/c/tab/notes');
    expect(location.hash).toBe('#/session/c/tab/notes');
  }

  describe('a delete of a session that is not on screen changes nothing', () => {
    for (const desktop of [true, false]) {
      test(`from the host (${desktop ? 'desktop' : 'phone'}): the same session, its tab and its view`, async () => {
        await onC({ desktop });
        const view = pool('c');
        await hostDelete('d');
        await hostDelete('a');
        expect(location.hash).toBe('#/session/c/tab/notes');
        expect(pool('c')).toBe(view);
      });
    }

    test('from the menu of its row, before and after the host says it is gone', async () => {
      await onC();
      const view = pool('c');
      await menuDelete('b');
      expect(location.hash).toBe('#/session/c/tab/notes');
      await hostDelete('b');
      expect(location.hash).toBe('#/session/c/tab/notes');
      expect(pool('c')).toBe(view);
    });

    test('many at once, and a project folder with its sessions', async () => {
      await onC({
        sessions: [...four(), session('k1', { folderId: 'p1', sortOrder: 0 }), session('k2', { folderId: 'p1', sortOrder: 1 })],
        folders: [{ id: 'p1', name: 'Project', sortOrder: 9, collapsed: false }],
      });
      const view = pool('c');
      await hostDelete('a', 'd', 'k1', 'k2');
      await p.push({ type: 'folder-deleted', id: 'p1' });
      expect(location.hash).toBe('#/session/c/tab/notes');
      expect(pool('c')).toBe(view);
    });
  });

  describe('a delete of the session on screen opens the session before it', () => {
    for (const desktop of [true, false]) {
      test(`from the host (${desktop ? 'desktop' : 'phone'})`, async () => {
        await onC({ desktop });
        await hostDelete('c');
        expect(onScreen()).toBe('d');
      });
    }

    test('from the menu of its row, also when the host answers before its event', async () => {
      await onC();
      await menuDelete('c');
      expect(onScreen()).toBe('d');
      await hostDelete('c');
      expect(onScreen()).toBe('d');
    });

    test('in a project folder that is deleted with its sessions', async () => {
      await onC({
        sessions: [...four(), session('k1', { folderId: 'p1', sortOrder: 0 }), session('k2', { folderId: 'p1', sortOrder: 1 })],
        folders: [{ id: 'p1', name: 'Project', sortOrder: 9, collapsed: false }],
      });
      await p.hash('#/session/k1');
      await hostDelete('k1', 'k2');
      await p.push({ type: 'folder-deleted', id: 'p1' });
      expect(onScreen()).toBe('c');
    });

    test('a session that is gone or archived is not opened: the first session of the list is', async () => {
      await onC();
      await hostDelete('d', 'c');
      expect(onScreen()).toBe('a');
      await onC();
      await p.pushSession({ ...session('d', { sortOrder: 3 }), archived: true });
      await hostDelete('c');
      expect(onScreen()).toBe('a');
    });

    test('with no session before it, the first session of the list opens, as before', async () => {
      await p.open({ hash: '#/session/c', sessions: four() });
      await hostDelete('c');
      expect(onScreen()).toBe('a');
    });
  });
}
