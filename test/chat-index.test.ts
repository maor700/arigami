// server/chat-index.ts on its own: what it takes from a chat file, how it catches up, and what it does when its file is bad.
import { test, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { createChatIndex, plain, snippet } from '../server/chat-index.ts';
import { tmpDir } from './_tmp.js';

const open: { close(): void }[] = [];
afterEach(() => { for (const x of open.splice(0)) x.close(); });

function place() {
  const dir = tmpDir('arigami-chat-index-');
  const chatDir = path.join(dir, 'chat');
  const file = path.join(dir, 'chat-index', 'chats.sqlite');
  fs.mkdirSync(chatDir);
  const seqs: Record<string, number> = {};
  const logged: string[] = [];
  const at = {
    dir, chatDir, file, logged,
    ids: [] as string[],
    say(id: string, kind: string, more: Record<string, unknown>) {
      if (!at.ids.includes(id)) at.ids.push(id);
      const seq = (seqs[id] = (seqs[id] || 0) + 1);
      fs.appendFileSync(path.join(chatDir, `${id}.jsonl`), JSON.stringify({ id: `e${seq}`, seq, ts: 1000 + seq, kind, ...more }) + '\n');
      return seq;
    },
    async index() {
      const x = createChatIndex({ file, chatDir, sessions: () => [...at.ids], log: (m) => logged.push(m) });
      open.push(x);
      await ready(x);
      return x;
    },
  };
  return at;
}
async function ready(x: { idle(): boolean }) {
  for (let i = 0; i < 2000; i++) { if (x.idle()) return; await Bun.sleep(5); }
  throw new Error('the index did not settle');
}
const all = () => true;
const ids = (r: { groups: { sessionId: string }[] }) => r.groups.map((g) => g.sessionId);

test('takes what the owner and the agent said, and nothing else', async () => {
  const p = place();
  p.say('a', 'user', { text: 'please repair the lantern' });
  p.say('a', 'assistant-text', { text: 'The lantern works again' });
  p.say('a', 'tool-result', { content: 'lantern from a tool' });
  p.say('a', 'tool-use', { name: 'Bash', input: { kind: 'user', text: 'lantern in a call' } });
  p.say('a', 'thinking', { text: 'lantern in a thought' });
  p.say('a', 'user', { text: '[host] lantern notice' });
  p.say('a', 'user', { text: '[Task from your project controller (Main)]\n\nlantern task' });
  p.say('a', 'user', { text: '[Queued prompt — auto-played now that your previous turn finished]\n\nqueued words' });
  const x = await p.index();
  const g = x.search('lantern', all).groups[0];
  expect(g.count).toBe(3);
  expect(g.hits.map((h) => [h.seq, h.by])).toEqual([[7, 'agent'], [2, 'agent'], [1, 'owner']]);
  expect(x.search('auto-played', all).groups).toEqual([]);
  expect(x.search('queued words', all).groups[0].hits[0].by).toBe('owner');
});

test('finds a Hebrew word inside a longer one, in any case, across marks and line breaks', async () => {
  const p = place();
  p.say('he', 'user', { text: 'תתקן את החישוב ‏בטופס' });
  p.say('en', 'assistant-text', { text: '## Result\nThe **Checkout\npage** is ready' });
  const x = await p.index();
  expect(x.search('חישוב', all).groups[0].hits[0]).toMatchObject({ before: 'תתקן את ה', match: 'חישוב', after: ' בטופס' });
  expect(x.search('checkout PAGE', all).groups[0].hits[0]).toMatchObject({ match: 'Checkout page' });
});

test('a query is plain text: the operators of the index mean nothing', async () => {
  const p = place();
  p.say('a', 'user', { text: 'the "quoted" word AND C++ (beta) 100%' });
  const x = await p.index();
  for (const q of ['"quoted"', 'word AND C++', 'C++ (beta)', '100%']) expect(ids(x.search(q, all))).toEqual(['a']);
  for (const q of ['quoted OR zebra', 'quo*zzz', 'text:quoted', 'NEAR(quoted word)', '"""', "'; DROP TABLE said; --"]) expect(x.search(q, all)).toEqual({ groups: [], more: 0, building: false });
  expect(p.logged).toEqual([]);
});

test('fewer than three characters is no search of the chats', async () => {
  const p = place();
  p.say('a', 'user', { text: 'ab אב' });
  const x = await p.index();
  for (const q of ['', 'ab', 'אב', ' a ', '**a**']) expect(x.search(q, all)).toEqual({ groups: [], more: 0, building: false, short: true });
});

test('three hits of a chat at most, the newest chat first, twenty chats at most, and the rest as numbers', async () => {
  const p = place();
  for (let i = 0; i < 23; i++) p.say(`s${i}`, 'user', { text: 'walnut', ts: 5000 + i });
  for (let i = 0; i < 5; i++) p.say('s3', 'assistant-text', { text: `walnut ${i}`, ts: 9000 + i });
  const x = await p.index();
  const r = x.search('walnut', all);
  expect(r.groups.length).toBe(20);
  expect(r.more).toBe(3);
  expect(r.groups[0]).toMatchObject({ sessionId: 's3', count: 6 });
  expect(r.groups[0].hits.map((h) => h.after)).toEqual([' 4', ' 3', ' 2']);
  expect(r.groups[1].sessionId).toBe('s22');
});

test('a chat that is not visible is not counted anywhere', async () => {
  const p = place();
  for (let i = 0; i < 22; i++) p.say(`s${i}`, 'user', { text: 'walnut' });
  const x = await p.index();
  expect(x.search('walnut', (id) => id === 's5')).toMatchObject({ groups: [{ sessionId: 's5', count: 1 }], more: 0 });
  expect(x.search('walnut', () => false)).toEqual({ groups: [], more: 0, building: false });
});

test('follows new messages, also the ones written while the host was down, and waits for half a line', async () => {
  const p = place();
  p.say('a', 'user', { text: 'first walnut' });
  const x = await p.index();
  p.say('a', 'user', { text: 'second walnut' });
  x.changed('a');
  await ready(x);
  expect(x.search('walnut', all).groups[0].count).toBe(2);
  const log = path.join(p.chatDir, 'a.jsonl');
  const line = JSON.stringify({ id: 'e3', seq: 3, ts: 3, kind: 'user', text: 'third walnut' }) + '\n';
  fs.appendFileSync(log, line.slice(0, 40));
  x.changed('a');
  await ready(x);
  expect(x.search('walnut', all).groups[0].count).toBe(2);
  x.close();
  fs.appendFileSync(log, line.slice(40));
  const y = await p.index();
  expect(y.search('walnut', all).groups[0].count).toBe(3);
});

test('one message that is larger than a read, and a broken line between good ones', async () => {
  const p = place();
  p.say('a', 'tool-result', { content: 'x'.repeat(1_500_000) });
  fs.appendFileSync(path.join(p.chatDir, 'a.jsonl'), '{"kind":"user","text":"walnut\n');
  p.say('a', 'user', { text: 'walnut after' });
  const x = await p.index();
  expect(x.search('walnut', all).groups[0].hits.map((h) => h.seq)).toEqual([2]);
});

test('what was rewound is left out, and what was said instead is in', async () => {
  const p = place();
  p.say('a', 'user', { text: 'walnut one' });
  p.say('a', 'user', { text: 'walnut two' });
  p.say('a', 'assistant-text', { text: 'walnut answer' });
  p.say('a', 'rewind', { toSeq: 1, version: 1 });
  p.say('a', 'user', { text: 'walnut edited' });
  const x = await p.index();
  const g = x.search('walnut', all).groups[0];
  expect(g.count).toBe(2);
  expect(g.hits.map((h) => h.seq)).toEqual([5, 1]);
});

test('after a return to an earlier version only that one is found, also when it goes on and when the index is built later', async () => {
  const p = place();
  p.say('a', 'user', { text: 'walnut start' }); // 1
  p.say('a', 'user', { text: 'walnut first' }); // 2
  p.say('a', 'rewind', { toSeq: 1, of: 2, version: 2 }); // 3
  p.say('a', 'user', { text: 'walnut second' }); // 4
  const x = await p.index();
  const found = (i = x) => i.search('walnut', all).groups[0].hits.map((h) => h.seq);
  expect(found()).toEqual([4, 1]);
  p.say('a', 'rewind', { toSeq: 2, of: 2, version: 1 }); // 5
  x.changed('a');
  await ready(x);
  expect(found()).toEqual([2, 1]);
  p.say('a', 'user', { text: 'walnut first goes on' }); // 6
  p.say('a', 'rewind', { toSeq: 4, of: 2, version: 2 }); // 7
  p.say('a', 'user', { text: 'walnut second goes on' }); // 8
  x.changed('a');
  await ready(x);
  expect(found()).toEqual([8, 4, 1]);
  x.close();
  fs.rmSync(p.file);
  expect(found(await p.index())).toEqual([8, 4, 1]);
});

test('a deleted session leaves the results at once, and its words leave the file', async () => {
  const p = place();
  for (let i = 0; i < 900; i++) p.say('a', 'user', { text: `persimmon number ${i}` });
  p.say('b', 'user', { text: 'persimmon stays' });
  const x = await p.index();
  expect(x.search('persimmon', all).groups.length).toBe(2);
  x.forget('a');
  expect(ids(x.search('persimmon', all))).toEqual(['b']);
  await ready(x);
  expect(ids(x.search('persimmon', all))).toEqual(['b']);
  x.close();
  expect(fs.readFileSync(p.file).includes('persimmon number')).toBe(false);
  const d = new Database(p.file, { readonly: true });
  expect(d.query('SELECT count(*) c FROM said').get()).toEqual({ c: 1 });
  d.close();
}, 20_000);

test('a session that was deleted while the host was down leaves at the next start', async () => {
  const p = place();
  p.say('a', 'user', { text: 'walnut' });
  (await p.index()).close();
  p.ids.length = 0;
  const x = await p.index();
  expect(x.search('walnut', all).groups).toEqual([]);
});

test('a missing, broken or older index is built again from the chat files', async () => {
  const p = place();
  p.say('a', 'user', { text: 'walnut' });
  const damage: Record<string, () => void> = {
    missing: () => fs.rmSync(path.dirname(p.file), { recursive: true }),
    'not a database': () => { fs.rmSync(`${p.file}-wal`, { force: true }); fs.writeFileSync(p.file, 'x'.repeat(9000)); },
    'another version': () => { const d = new Database(p.file); d.run('PRAGMA user_version = 99'); d.close(); },
    'no tables': () => { const d = new Database(p.file); d.run('DROP TABLE files'); d.close(); },
  };
  (await p.index()).close();
  for (const [name, harm] of Object.entries(damage)) {
    harm();
    const x = await p.index();
    expect([name, ids(x.search('walnut', all))]).toEqual([name, ['a']]);
    x.close();
  }
});

test('an index that breaks while the host runs is built again, and gives up after the third time', async () => {
  const p = place();
  p.say('a', 'user', { text: 'walnut' });
  const x = await p.index();
  for (let i = 0; i < 2; i++) {
    const d = new Database(p.file);
    d.run('DROP TABLE said');
    d.close();
    expect(x.search('walnut', all)).toMatchObject({ groups: [], failed: true });
    await ready(x);
    expect(ids(x.search('walnut', all))).toEqual(['a']);
  }
  const d = new Database(p.file);
  d.run('DROP TABLE said');
  d.close();
  for (let i = 0; i < 3; i++) expect(x.search('walnut', all)).toMatchObject({ groups: [], failed: true });
  x.changed('a');
  x.forget('a');
  expect(p.logged.length).toBe(3);
  expect(p.logged[2]).toContain('off until the host restarts');
});

test('a place where no index can be made breaks nothing', () => {
  const p = place();
  p.say('a', 'user', { text: 'walnut' });
  fs.writeFileSync(path.dirname(p.file), 'a file where the directory should be');
  const x = createChatIndex({ file: p.file, chatDir: p.chatDir, sessions: () => p.ids, log: (m) => p.logged.push(m) });
  x.changed('a');
  x.forget('a');
  expect(x.search('walnut', all)).toMatchObject({ groups: [], failed: true });
  x.close();
});

test('a chat that was replaced by a shorter one is read again', async () => {
  const p = place();
  p.say('a', 'user', { text: 'walnut and a long tail of other words' });
  (await p.index()).close();
  fs.writeFileSync(path.join(p.chatDir, 'a.jsonl'), '{"id":"e1","seq":1,"ts":1,"kind":"user","text":"acorn"}\n');
  const x = await p.index();
  expect(x.search('walnut', all).groups).toEqual([]);
  expect(ids(x.search('acorn', all))).toEqual(['a']);
});

test('snippet keeps the text as text, cuts at a word and never splits a character', () => {
  expect(snippet('<b>hi</b> <img src=x>', 'img')).toEqual({ before: '<b>hi</b> <', match: 'img', after: ' src=x>' });
  const s = snippet(`${'lorem '.repeat(20)}target ${'😀'.repeat(200)}`, 'target');
  expect(s.before.startsWith('…lorem')).toBe(true);
  expect(s.before.length).toBeLessThan(40);
  expect((s.before + s.after).isWellFormed()).toBe(true);
  expect(snippet('a C++ (beta) [x] a/b-c', 'C++ (beta) [x] a/b-c').match).toBe('C++ (beta) [x] a/b-c');
});

test('plain strips marks that a reader does not see', () => {
  expect(plain('# Title\n\n**bold** `code`\t⁧עברית⁩  #42 snake_case')).toBe('Title bold code עברית #42 snake_case');
});

test('prompts: every live message of the owner in one chat, also after an edit, and none of another chat', async () => {
  const p = place();
  p.say('a', 'user', { text: 'first **thing**' });
  p.say('a', 'assistant-text', { text: 'done' });
  p.say('a', 'user', { text: 'a typo' });
  p.say('a', 'assistant-text', { text: 'what?' });
  p.say('a', 'rewind', { toSeq: 2 });
  p.say('a', 'user', { text: 'the same without a typo' });
  p.say('a', 'user', { text: '[host] a notice' });
  p.say('a', 'user', { text: '[Message from session x]\n\nhello' });
  p.say('a', 'user', { text: 'x'.repeat(500) });
  p.say('b', 'user', { text: 'elsewhere' });
  const x = await p.index();
  const got = x.prompts('a')!;
  expect(got.slice(0, 2)).toEqual([{ seq: 1, ts: 1001, text: 'first thing' }, { seq: 6, ts: 1006, text: 'the same without a typo' }]);
  expect(got.map((g) => g.seq)).toEqual([1, 6, 9]);
  expect(got[2].text).toHaveLength(201);
  expect(x.prompts('nope')).toBeNull();
});
