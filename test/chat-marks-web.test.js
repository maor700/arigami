// The marks beside the chat (one for each message of the owner) and marked text as a quote in the message being written.
import { test, expect, describe, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';
import { insertQuote, itemAt, markCount, markOf, promptItems, promptText, quotable } from '../web/src/lib/chatMarks.js';

if (inFreshProcess(import.meta.url, 'chat marks')) {
  describe('which messages get a mark', () => {
    const user = (seq, text, more) => ({ kind: 'user', seq, ts: seq, text, ...more });
    test('the owner\'s own words, not what the host or another session wrote', () => {
      expect(promptText(user(1, 'fix\n  the form'))).toBe('fix the form');
      expect(promptText(user(1, '[Queued prompt — auto-played now]\n\nlater'))).toBe('later');
      expect(promptText(user(1, 'v1', { label: 'Yes, go on' }))).toBe('Yes, go on');
      expect(promptText(user(1, '', { attachments: [{ name: 'shot.png' }] }))).toBe('shot.png');
      for (const text of ['[host] restarted', '[Message from x]\n\nhi', '[Cron: daily] go', '']) expect(promptText(user(1, text))).toBeNull();
      expect(promptText({ kind: 'assistant-text', seq: 2, text: 'hi' })).toBeNull();
    });
    test('the host\'s list fills in only what the page has not loaded', () => {
      const older = [{ seq: 1, text: 'a' }, { seq: 5, text: 'b' }, { seq: 9, text: 'left by an edit' }];
      expect(promptItems(older, [{ kind: 'assistant-text', seq: 8, text: '' }, user(10, 'c')]).map((p) => p.text)).toEqual(['a', 'b', 'c']);
      expect(promptItems(null, [])).toEqual([]);
    });
    test('many messages share the marks that fit; each message can still be reached', () => {
      expect(markCount(10, 400)).toBe(10);
      expect(markCount(500, 350)).toBe(50);
      expect([0, 250, 499].map((i) => markOf(i, 500, 50))).toEqual([0, 25, 49]);
      expect([-0.1, 0, 0.5, 1].map((r) => itemAt(r, 500))).toEqual([0, 0, 250, 499]);
    });
  });

  describe('a quote in the draft', () => {
    test('empty draft: the quote, and the caret under it', () => expect(insertQuote('', 0, ' one\ntwo ')).toEqual({ text: '> one\n> two\n\n', caret: 13 }));
    test('after the line of the caret, never inside it', () => {
      const r = insertQuote('hello there\nbye', 3, 'q');
      expect(r.text).toBe('hello there\n\n> q\n\n\nbye');
      expect(r.text.slice(0, r.caret)).toBe('hello there\n\n> q\n\n');
    });
    test('two quotes, each with its answer', () => {
      const a = insertQuote('', 0, 'first');
      const draft = `${a.text}yes`;
      expect(insertQuote(draft, draft.length, 'second').text).toBe('> first\n\nyes\n\n> second\n\n');
    });
    test('no direction marks; nothing marked changes nothing', () => {
      expect(quotable('\u2067שלום\u2069\u200f')).toBe('שלום');
      expect(insertQuote('x', 1, ' \n ')).toEqual({ text: 'x', caret: 1 });
    });
  });

  describe('in the chat', () => {
    let p;
    const S = { id: 's', title: 'S', cwd: '/w', metadata: {}, claude: { state: 'idle' }, tabs: [] };
    const say = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ id: `e${from + i}`, seq: from + i, ts: 1, kind: (from + i) % 2 ? 'user' : 'assistant-text', text: `text ${from + i}` }));
    beforeAll(async () => { p = await cockpit(); }, 30_000);
    const open = async (id, chat, prompts) => {
      p.host.replies[`/sessions/${id}/chat`] = chat;
      p.host.replies[`/sessions/${id}/prompts`] = { prompts };
      await p.open({ hash: `#/session/${id}`, sessions: [{ ...S, id }] });
      await p.settle(60);
    };
    const strip = () => p.$('[data-chat-marks]');

    test('a short chat has none; a longer one has one for each message', async () => {
      await open('short', { events: say(4), hasMore: false, oldestSeq: 1 }, []);
      expect(strip()).toBeNull();
      await open('all', { events: say(10), hasMore: false, oldestSeq: 1 }, []);
      expect(strip().getAttribute('aria-valuemax')).toBe('5');
      expect(p.host.calls.some((c) => c.path === '/sessions/all/prompts')).toBe(false); // all of it is here
    });

    test('messages that are not loaded have a mark too, and the keys choose and open one', async () => {
      await open('long', { events: say(10, 21), hasMore: true, oldestSeq: 21 }, [{ seq: 1, ts: 1, text: 'the very first' }, { seq: 11, ts: 1, text: 'eleven' }, { seq: 21, ts: 1, text: 'text 21' }]);
      expect(strip().getAttribute('aria-valuemax')).toBe('7');
      await p.fire(strip(), 'keydown', { key: 'Home' });
      expect(p.$('[data-mark-preview]').textContent).toContain('the very first');
      p.host.replies['/sessions/long/chat'] = { events: say(20), hasMore: false, oldestSeq: 1 };
      await p.fire(strip(), 'keydown', { key: 'Enter' });
      await p.settle(60);
      expect(p.$('[data-user-msg="1"]')).toBeTruthy();
      expect(p.$('[data-mark-preview]')).toBeNull();
    });

    test('marked text goes into the message with the button', async () => {
      await open('q', { events: say(4), hasMore: false, oldestSeq: 1 }, []);
      const node = p.$('[data-user-msg="3"] [dir]').firstChild;
      const box = { left: 10, right: 90, top: 50, bottom: 70, width: 80, height: 20 };
      const sel = { isCollapsed: false, rangeCount: 1, anchorNode: node, focusNode: node, toString: () => 'text 3', getRangeAt: () => ({ getClientRects: () => [box] }), removeAllRanges() { this.isCollapsed = true; } };
      window.getSelection = () => sel;
      await p.fire(document, 'selectionchange', {});
      await p.settle(200);
      await p.click(p.$('[data-quote-selection]'));
      await p.settle(20);
      expect(p.$('[data-composer]').value).toBe('> text 3\n\n');
      expect(p.$('[data-quote-selection]')).toBeNull();
      // Marked text outside the chat gets no button.
      Object.assign(sel, { isCollapsed: false, anchorNode: document.body, focusNode: document.body });
      await p.fire(document, 'selectionchange', {});
      await p.settle(200);
      expect(p.$('[data-quote-selection]')).toBeNull();
    });
  });
}
