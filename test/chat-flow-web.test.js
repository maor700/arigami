// The chat on the whole cockpit: a card does not take the keyboard from someone who types, the chat stays on its end, a
// message during an answer does not cut it, and a stopped answer says so.
import { test, expect, describe, beforeAll, beforeEach } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'chat flow')) {
  let p;
  let observers;
  beforeAll(async () => {
    p = await cockpit();
    observers = new Set();
    globalThis.ResizeObserver = class { constructor(fn) { this.fn = fn; } observe() { observers.add(this); } unobserve() {} disconnect() { observers.delete(this); } };
  }, 30_000);

  let seq = 0;
  const session = (extra = {}) => ({
    id: 'a', title: 'Session a', color: '#2C6BD6', cwd: '/work/repo', metadata: { chatMode: 'simple' }, claude: { state: 'idle' }, updatedAt: '2026-01-01T10:00:00Z',
    tabs: [{ id: 'a-chat', type: 'session', title: 'Session' }], activeTabId: 'a-chat', ...extra,
  });
  const row = (kind, extra) => ({ id: `e${++seq}`, seq, ts: seq, kind, ...extra });
  const chat = (event) => p.push({ type: 'chat', sessionId: 'a', event });
  const state = (s) => p.pushSession(session({ claude: { state: s } }));
  const composer = () => p.$('textarea[data-composer]');
  const pane = () => p.$('[data-chat-mode]');
  const texts = (part) => pane().textContent.split(part).length - 1;
  const answers = () => p.writes().filter((c) => /answer/.test(c.path));
  const key = (k, extra = {}) => p.fire(document.activeElement, 'keydown', { key: k, ...extra });
  const open = async (...events) => {
    p.host.replies['/sessions/a/chat'] = { events, hasMore: false, oldestSeq: 1 };
    p.store.clearDraft('a');
    p.store.getState().chats = {};
    p.store.getState().chatLoaded = {};
    await p.open({ hash: '#/session/a', sessions: [session()] });
    await p.settle(20);
  };
  const permission = () => row('permission-request', { requestId: `perm${seq}`, toolName: 'Bash', input: { command: 'touch x' } });
  const question = () => row('tool-use', { name: 'AskUserQuestion', toolUseId: `tu${seq}`, input: { questions: [{ question: 'Delete it?', options: [{ label: 'Yes, delete' }, { label: 'No' }] }] } });

  describe('a card that arrives while someone writes', () => {
    // happy-dom has no layout: `front` says what a person sees at each point.
    let front;
    beforeEach(() => {
      front = () => document.querySelector('[data-permission-card] button, [data-question-card] button[data-opt], button[data-opt]');
      document.elementFromPoint = () => front();
    });

    test('a card that a panel covers, or that is out of view, gets no key from the composer', async () => {
      for (const card of [permission, question]) {
        await open(row('user', { text: 'go' }));
        composer().focus();
        await state('awaiting-input');
        await chat(card());
        front = () => document.body;
        await key('Enter');
        expect((await key('Escape')).defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(composer());
        expect(answers()).toEqual([]);
        expect(p.$('[data-undo]')).toBeNull();
      }
    });

    for (const [name, card] of [['permission', permission], ['question', question]]) {
      test(`${name}: the focus stays in the composer and no key answers`, async () => {
        await open(row('user', { text: 'go' }));
        composer().focus();
        await p.type(composer(), 'please also');
        await state('awaiting-input');
        await chat(card());
        expect(document.activeElement).toBe(composer());
        for (const k of [' ', 'y', '1', 'Escape']) await key(k);
        expect(answers()).toEqual([]);
        expect(p.$('[data-undo]')).toBeNull();
        expect(p.$('[data-key-hint]')).toBeNull();
      });
    }

    test('permission: from an empty composer Enter allows, and letters are only text', async () => {
      await open(row('user', { text: 'go' }));
      composer().focus();
      await state('awaiting-input');
      await chat(permission());
      expect(document.activeElement).toBe(composer());
      expect(p.$('[data-key-hint]').textContent).toBe('Enter · Esc');
      for (const k of [' ', 'y', 'n']) await key(k);
      await key('Enter', { repeat: true });
      expect(answers()).toEqual([]);
      await key('Enter');
      expect(answers().map((c) => c.body.behavior)).toEqual(['allow']);
    });

    test('permission: from an empty composer Esc denies, with Undo', async () => {
      await open(row('user', { text: 'go' }));
      composer().focus();
      await state('awaiting-input');
      await chat(permission());
      await key('Escape');
      await p.click(p.$('[data-undo]'));
      expect(answers()).toEqual([]);
    });

    test('question: from an empty composer Enter goes to the options and picks nothing', async () => {
      await open(row('user', { text: 'go' }));
      composer().focus();
      await state('awaiting-input');
      await chat(question());
      await key('Enter');
      expect(document.activeElement.textContent).toContain('Yes, delete');
      expect(answers()).toEqual([]);
      await key('2');
      expect(answers().map((c) => c.body.answers[0].answer)).toEqual(['No']);
    });

    test('with the focus elsewhere the card still takes it', async () => {
      await open(row('user', { text: 'go' }));
      document.activeElement?.blur?.();
      await state('awaiting-input');
      await chat(permission());
      expect(document.activeElement.textContent).toBe('Allow');
    });
  });

  test('a message sent during an answer does not cut the answer', async () => {
    await open(row('user', { text: 'first' }));
    await state('working');
    await chat({ kind: 'assistant-text', partial: true, text: 'The answer ' });
    await chat(row('user', { text: 'second' }));
    await chat({ kind: 'assistant-text', partial: true, text: 'goes on ' });
    expect(texts('The answer goes on')).toBe(1);
    await chat(row('assistant-text', { text: 'The answer goes on to its end.' }));
    expect(texts('The answer')).toBe(1);
    expect(texts('goes on')).toBe(1);
    expect(pane().textContent.indexOf('to its end')).toBeLessThan(pane().textContent.indexOf('second'));
  });

  test('a stopped answer says so, without a spinner, and the next answer does not join it', async () => {
    await open(row('user', { text: 'first' }));
    await state('working');
    await chat({ kind: 'thinking', id: 'th', text: 'hm' });
    await chat({ kind: 'assistant-text', partial: true, text: 'Half of' });
    await chat(row('system', { text: '⏹ interrupted' }));
    await state('idle');
    expect(p.$('[data-stopped]').textContent).toContain('Answer stopped');
    expect(p.$('[data-behind-scenes] .host-spinner')).toBeNull();
    await chat(row('user', { text: 'again' }));
    await chat({ kind: 'assistant-text', partial: true, text: 'New text' });
    expect(texts('Half ofNew')).toBe(0);
  });

  describe('the end of the chat', () => {
    // happy-dom has no layout: the sizes are set here, and grow() is what a browser does when rows get their real height.
    const size = (h) => { for (const [k, v] of [['scrollHeight', h], ['clientHeight', 500]]) Object.defineProperty(pane(), k, { value: v, configurable: true }); };
    const grow = async (h, { scrollEvent = true } = {}) => {
      size(h);
      if (scrollEvent) await p.fire(pane(), 'scroll');
      await p.act(async () => { for (const o of observers) o.fn([]); });
      await p.fire(pane(), 'scroll');
    };
    const jump = () => p.$('[aria-label="Jump to latest"]');
    const scrollTo = async (top) => { pane().scrollTop = top; await p.fire(pane(), 'scroll'); };
    const at = async () => { await open(row('user', { text: 'q' }), row('assistant-text', { text: 'a' })); size(1000); await scrollTo(500); };

    test('stays under the reader when the rows get their real height', async () => {
      await at();
      await grow(6000);
      expect(pane().scrollTop).toBe(6000);
      expect(jump()).toBeNull();
    });

    test('is left by a move up, with the button to come back, and a sent message returns to it', async () => {
      await at();
      await grow(6000);
      await scrollTo(3000);
      await grow(7000, { scrollEvent: false });
      expect(pane().scrollTop).toBe(3000);
      expect(jump()).not.toBeNull();
      await p.type(composer(), 'next');
      composer().focus();
      await key('Enter');
      expect(pane().scrollTop).toBe(7000);
      expect(jump()).toBeNull();
    });

    test('a row that the reader opens stays where it is', async () => {
      await at();
      const row = pane().firstElementChild.appendChild(document.createElement('button'));
      row.setAttribute('aria-expanded', 'false');
      await p.click(row);
      await grow(3000, { scrollEvent: false });
      expect(pane().scrollTop).toBe(500);
      row.remove();
    });

    test('a click on anything else keeps the end in view', async () => {
      await at();
      await p.click(pane().firstElementChild);
      await grow(3000, { scrollEvent: false });
      expect(pane().scrollTop).toBe(3000);
    });
  });

  test('on a touch keyboard Enter is a new line, and the button sends', async () => {
    const real = globalThis.matchMedia;
    globalThis.matchMedia = (q) => (/pointer: coarse/.test(q) ? { matches: true, addEventListener() {}, removeEventListener() {} } : real(q));
    try {
      await open(row('user', { text: 'go' }));
      await p.type(composer(), 'one line');
      composer().focus();
      expect((await key('Enter')).defaultPrevented).toBe(false);
      expect(p.writes()).toEqual([]);
      await p.click(p.$('[data-composer-send]'));
      expect(p.writes().map((c) => c.body.text)).toEqual(['one line']);
    } finally { globalThis.matchMedia = real; }
  });
}
