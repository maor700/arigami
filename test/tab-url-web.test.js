// The URL names the open tab. It must do so after a visit to another session too, or a refresh lands on the chat.
import { test, expect, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'the URL of the open tab')) {
  let p;
  beforeAll(async () => { p = await cockpit(); }, 30_000);
  const session = (id, sortOrder) => ({
    id, sortOrder, title: `Session ${id}`, metadata: {}, claude: { state: 'idle' }, updatedAt: '2026-01-01T10:00:00Z', activeTabId: 'chat',
    tabs: [{ id: 'chat', type: 'session', title: 'Session' }, { id: 'notes', type: 'content', title: 'Notes', body: 'x' }],
  });
  const row = (id) => p.$(`[data-session-row="${id}"]`);
  const shown = (id) => [...p.$(`[data-pool-session="${id}"]`).querySelectorAll('[data-tab-body]')].filter((x) => !x.className.includes('kept-hidden')).map((x) => x.dataset.tabBody);

  test('a session that comes back with a tab open has that tab in the URL', async () => {
    await p.open({ hash: '#/session/a/tab/notes', sessions: [session('a', 0), session('b', 1)] });
    expect(location.hash).toBe('#/session/a/tab/notes');
    await p.click(row('b'));
    expect(location.hash).toBe('#/session/b');
    await p.click(row('a'));
    expect(shown('a')).toEqual(['notes']);
    expect(location.hash).toBe('#/session/a/tab/notes');
  });
}
