// The parts of an edit that test/rewind-contract.test.ts does not reach: the log as a tree, the history text, what is listed as done.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';
import { before, leftAt, ownWords, pathTo, stillLive, versionOf, type Rewind } from '../server/lib/chat-versions.ts';
import { historyText } from '../server/lib/chat-history.ts';
import type { ChatEventLike } from '../server/lib/ladder-replay.ts';

// 1 hi · 2 a · 3 EDITED · 4 b · 5 rewind→2 · 6 v2 · 7 c · 8 rewind→4 (v1) · 9 more · 10 rewind→7 (v2) · 11 on
const R: Rewind[] = [{ seq: 5, toSeq: 2, of: 3, version: 2, said: 6 }, { seq: 8, toSeq: 4, of: 3, version: 1, said: 9 }, { seq: 10, toSeq: 7, of: 3, version: 2, said: 11 }];

test('the live chat is the path to the newest event, whatever the order in the file', () => {
  expect(pathTo([], 4).ranges).toEqual([[1, 4]]);
  expect(pathTo(R, 4).ranges).toEqual([[1, 4]]);
  expect(pathTo(R, 7).ranges).toEqual([[1, 2], [6, 7]]);
  expect(pathTo(R, 9).ranges).toEqual([[1, 4], [9, 9]]);
  expect(pathTo(R, 11).ranges).toEqual([[1, 2], [6, 7], [11, 11]]);
  expect(pathTo(R, 8).ranges).toEqual([[1, 4]]); // right after the flip, nothing said yet
  expect(pathTo([{ seq: 3, toSeq: 0, of: 1, version: 2 }], 4).ranges).toEqual([[4, 4]]); // the first message of the chat
});

test('versions: which one a message is, and where another one was left', () => {
  expect(versionOf(R, 3)).toEqual({ of: 3, version: 1, count: 2 });
  expect(versionOf(R, 6)).toEqual({ of: 3, version: 2, count: 2 });
  for (const seq of [1, 9, 11]) expect(versionOf(R, seq)).toBeNull(); // 9 and 11 came after a flip, not after an edit
  expect(leftAt(R, 3, 1, 11)?.seq).toBe(10);
  expect(leftAt(R, 3, 2, 11)).toBeNull(); // the live one
  expect(leftAt(R.slice(0, 2), 3, 2, 9)?.seq).toBe(8);
  expect(leftAt(R, 3, 3, 11)).toBeNull();
  expect([before(R, 3), before(R, 6), before(R, 11), before([], 1)]).toEqual([2, 2, 7, 0]);
});

test('what covered the chat up to a point is still true only when all of it is live', () => {
  const live = pathTo(R, 11);
  expect([2, 4, 7, 9, 11].map((seq) => stillLive(R, live, seq))).toEqual([true, false, true, false, true]);
  expect(stillLive(R, live, 0)).toBe(true);
});

test('the owner\'s own words: without the wrapper of the queue, and not the messages of others', () => {
  expect(ownWords('plain')).toBe('plain');
  expect(ownWords('[Queued prompt — auto-played now that your previous turn finished]\n\nround it\n\n(2 more queued prompts are waiting after this one.)\n\nIf the conversation state makes starting this unwise right now — e.g. x')).toBe('round it');
  for (const t of ['[host] SENT on Slack', '[host — x] y', '[Message from A (s)]\n\nhi', '[Task from A]', '[Cron: daily]']) expect(ownWords(t)).toBeNull();
});

test('the history: attachments by path, tool output before messages, and the owner\'s messages when nothing else fits', () => {
  const said: ChatEventLike[] = [{ kind: 'user', text: 'look', attachments: [{ name: 'cart.png', isImage: true, path: '/u/1-cart.png' }] as any }, { kind: 'assistant-text', text: 'I see a cart' }];
  const text = historyText(said, { maxChars: 10_000, whole: true });
  expect(text).toContain('USER: look\n[attached: cart.png → /u/1-cart.png]');
  expect(text).toContain('ASSISTANT: I see a cart');
  expect(historyText([{ kind: 'system', text: 'restarted' }], { maxChars: 100, whole: false })).toBe('');
  expect(historyText([], { maxChars: 100, whole: false, filesMoved: true })).toMatch(/^\[host\] The files in the working folder may be newer/);

  const long = Array.from({ length: 60 }, (_, n) => [{ kind: 'user', text: `ask ${n}.` }, { kind: 'tool-result', content: 'x'.repeat(1500) }, { kind: 'assistant-text', text: `answer ${n}. ${'y'.repeat(60)}` }]).flat();
  const cut = historyText(long, { maxChars: 8_000, whole: true });
  expect(cut).not.toContain('xxxx');
  for (let n = 0; n < 60; n++) expect(cut).toContain(`ask ${n}.`);
  const tight = historyText(long, { maxChars: 4_000, whole: true });
  for (let n = 0; n < 60; n++) expect(tight).toContain(`ask ${n}.`);
  expect(tight.length).toBeLessThan(5_000);
});

let dir: string;
beforeAll(() => { dir = tmpDir('rewind-'); fs.writeFileSync(path.join(dir, 'idle.sh'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 }); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(body: string, extra: Record<string, string> = {}) {
  const r = runInChild(
    "const st=await import('./server/state.ts');const cl=await import('./server/claude.js');await import('./server/codex-app.ts');await import('./server/gemini-acp.ts');" +
      "const rw=await import('./server/rewind.ts');const am=await import('./server/aftermath.ts');const ac=await import('./server/accounts.js');ac.initAccounts();" +
      `const say=(id,kind,o)=>cl.appendChat(id,{kind,...o});${body};cl.killAll();`,
    {
      ARIGAMI_DIR: tmpDir('rewind-host-'), ARIGAMI_PORT: '', ARIGAMI_FUNNEL_QUIET: '1', ARIGAMI_CODEX_HOME: path.join(dir, 'codex-home'), ARIGAMI_CODEX_TRANSPORT: '',
      ARIGAMI_CLAUDE_BIN: path.join(dir, 'idle.sh'), ARIGAMI_CODEX_BIN: path.join(dir, 'idle.sh'), CLAUDE_CONFIG_DIR: path.join(dir, 'none'), ...extra,
    }
  );
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
}

test('what was done since the message: from the chat, from git, from the session list', () => {
  const ws = path.join(dir, 'ws');
  const out = run(
    `const $=(...a)=>Bun.spawnSync(['git','-C',${JSON.stringify(ws)},'-c','user.name=Dana Levi','-c','user.email=dana@example.com',...a]);` +
      `const fs=await import('node:fs');fs.mkdirSync(${JSON.stringify(ws)});Bun.spawnSync(['git','init','-q',${JSON.stringify(ws)}]);fs.writeFileSync(${JSON.stringify(ws)}+'/old.txt','1');fs.writeFileSync(${JSON.stringify(ws)}+'/before.txt','1');$('add','old.txt');$('commit','-qm','earlier');` +
      `await Bun.sleep(2100);const s=st.createSession({engine:'claude',cwd:${JSON.stringify(ws)}});const m=say(s.id,'user',{text:'go'});` +
      `fs.writeFileSync(${JSON.stringify(ws)}+'/old.txt','2');$('commit','-qam','quiet commit');fs.writeFileSync(${JSON.stringify(ws)}+'/new file.txt','x');` +
      "const use=(id,name,input,o={})=>{say(s.id,'tool-use',{toolUseId:id,name,input});say(s.id,'tool-result',{toolUseId:id,content:'',...o});};" +
      "use('1','Edit',{file_path:'/elsewhere/a.txt'});use('2','Write',{file_path:'/elsewhere/refused.txt'},{isError:true});use('3','Bash',{command:'git push origin feat/x'});use('4','Task',{description:'check the tests'});" +
      "use('5','mcp__linear__save_comment',{});use('6','mcp__linear__get_issue',{});" +
      "say(s.id,'user',{text:'[host] SENT on slack to Dana, exactly as the owner approved it.'});say(s.id,'user',{text:'[host] The owner approved 1 of 2 messages: 1 sent exactly as approved, 0 failed.\\n1. WhatsApp to Dana — SENT\\n2. SMS to Noa — NOT SENT (the owner unticked it — do not send it another way)'});" +
      "st.createSession({title:'child',metadata:{master:s.id}});st.setBg(s.id,[{id:'b',command:'npm run dev',status:'running'},{id:'c',command:'old',status:'exited'}]);" +
      "emit(await am.aftermath(s,m))"
  );
  expect(out).toEqual({
    files: ['new file.txt', '/elsewhere/a.txt'],
    commits: [expect.stringMatching(/^[0-9a-f]{7} quiet commit$/)],
    sent: ['slack to Dana', '1. WhatsApp to Dana'],
    outside: ['git push origin feat/x', 'linear · save_comment'],
    sessions: [{ id: expect.any(String), title: 'child' }],
    helpers: ['check the tests'],
    processes: [],
    stops: ['npm run dev'],
  });
});

test('a file that git already tracks is listed by its whole path, and a change from before the message is not listed', () => {
  const ws = path.join(dir, 'tracked');
  const out = run(
    `const $=(...a)=>Bun.spawnSync(['git','-C',${JSON.stringify(ws)},'-c','user.name=Dana Levi','-c','user.email=dana@example.com',...a]);const fs=await import('node:fs');const put=(f,v)=>fs.writeFileSync(${JSON.stringify(ws)}+'/'+f,v);` +
      `fs.mkdirSync(${JSON.stringify(ws)}+'/src',{recursive:true});$('init','-q');put('src/money.ts','1');put('src/total.ts','1');$('add','.');$('commit','-qm','earlier');` +
      `put('src/money.ts','2');await Bun.sleep(20);const s=st.createSession({engine:'claude',cwd:${JSON.stringify(ws)}});const m=say(s.id,'user',{text:'go'});const old=(await am.aftermath(s,m)).files;` +
      "await Bun.sleep(20);put('src/money.ts','3');const first=(await am.aftermath(s,m)).files;put('src/total.ts','2');emit([old,first,(await am.aftermath(s,m)).files])"
  );
  expect(out).toEqual([[], ['src/money.ts'], ['src/money.ts', 'src/total.ts']]);
});

test('codex exec cannot go back in its own thread: it gets the history', () => {
  const body =
    "const s=st.createSession({engine:'codex',cwd:process.cwd()});say(s.id,'user',{text:'one'});say(s.id,'assistant-text',{text:'1'});" +
    "const m=say(s.id,'user',{text:'two',at:{engine:'codex',conversation:'t',point:'turn'}});st.setClaude(s.id,{sessionId:'t',state:'idle'});" +
    "const n=await rw.forkSession(s.id,{seq:m.seq});emit([n.claude.startsFrom,cl.getChat(n.id).map((e)=>e.kind)])";
  expect(run(body, { ARIGAMI_CODEX_TRANSPORT: 'exec' })).toEqual([{ uptoSeq: 0 }, ['user', 'assistant-text', 'user', 'forked']]);
  expect(run(body)[0]).toEqual({ uptoSeq: 0 }); // app-server, but the thread file is gone
});

test('the parked conversation of the model ladder stays only when it knows nothing of what was cut off', () => {
  const body = (editLast: boolean) =>
    "const s=st.createSession({engine:'claude',cwd:process.cwd()});const a=say(s.id,'user',{text:'one'});say(s.id,'assistant-text',{text:'1'});await Bun.sleep(5);const at=new Date().toISOString();await Bun.sleep(5);" +
    "const b=say(s.id,'user',{text:'two'});say(s.id,'assistant-text',{text:'2'});st.setClaude(s.id,{sessionId:'digest',modelDowngradedFrom:'fable',ladderReplay:{mode:'compact',at,from:'fable',to:'haiku',estTokens:1,targetWindow:1,originalSessionId:'full'}});" +
    `await rw.editMessage(s.id,{seq:${editLast ? 'b' : 'a'}.seq,text:'x'});emit(s.claude.ladderReplay?.originalSessionId??null)`;
  expect(run(body(true))).toBe('full');
  expect(run(body(false))).toBeNull();
});

test('a message gets the point before it only when the log knows every turn up to there', () => {
  const body = (turns: number) =>
    "const s=st.createSession({engine:'claude',cwd:process.cwd()});st.setClaude(s.id,{sessionId:'c'});say(s.id,'user',{text:'one'});say(s.id,'assistant-text',{text:'1',at:{engine:'claude',conversation:'c',point:'p'}});say(s.id,'result',{});" +
    `for(let i=0;i<${turns};i++){say(s.id,'user',{text:'old host'});say(s.id,'assistant-text',{text:'x'});say(s.id,'result',{});}` +
    "cl.sendMessage(s.id,'two');emit(cl.getChat(s.id).at(-1).at??null)";
  expect(run(body(0))).toEqual({ engine: 'claude', conversation: 'c', point: 'p' });
  expect(run(body(1))).toBeNull();
});

test('what covered the cut-off messages is known to be out of date, and the last message is the live one', () => {
  const out = run(
    "const s=st.createSession({engine:'claude',cwd:process.cwd()});const a=say(s.id,'user',{text:'one'});say(s.id,'assistant-text',{text:'1'});const b=say(s.id,'user',{text:'two'});const c=say(s.id,'assistant-text',{text:'2'});" +
      "await rw.editMessage(s.id,{seq:b.seq,text:'other'});emit([cl.stillSaid(s.id,c.seq),cl.stillSaid(s.id,a.seq),cl.lastUserMessage(s.id)])"
  );
  expect(out).toEqual([false, true, 'other']);
});

test('an engine that does not start leaves the conversation as it was', () => {
  const out = run(
    "const s=st.createSession({engine:'claude',cwd:process.cwd()});say(s.id,'user',{text:'one'});const m=say(s.id,'user',{text:'two'});st.setClaude(s.id,{sessionId:'own'});s.cwd='/no/such/folder';" +
      "let e;try{await rw.editMessage(s.id,{seq:m.seq,text:'x'});}catch(x){e=x.status;}emit([e,s.claude.sessionId,cl.getChat(s.id).filter((x)=>x.kind==='user').map((x)=>x.text)])"
  );
  expect(out).toEqual([409, 'own', ['one', 'two']]);
});
