// Switching a session's engine, the parts test/engine-contract.test.ts does not reach: what fits into a handoff, quota, modes, what is kept.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';
import { LAST_TURNS_CHARS, SUMMARY_SOURCE_CHARS, handoffText, shapeHandoff } from '../server/lib/engine-switch.ts';
import { digestPrompt, type ChatEventLike } from '../server/lib/ladder-replay.ts';
import { localizeSessionsForImport } from '../server/backup.ts';

let dir: string;
beforeAll(() => {
  dir = tmpDir('engine-switch-');
  fs.writeFileSync(path.join(dir, 'idle.sh'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'codex-home'));
  fs.writeFileSync(path.join(dir, 'codex-home', 'auth.json'), '{"auth_mode":"chatgpt"}');
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(body: string, extra: Record<string, string> = {}) {
  const r = runInChild(
    "const st=await import('./server/state.ts');const cl=await import('./server/claude.js');await import('./server/codex-app.ts');await import('./server/gemini-acp.ts');" +
      "const sw=await import('./server/engine-switch.ts');const ac=await import('./server/accounts.js');ac.initAccounts();" +
      "const s=st.createSession({engine:'claude',model:'haiku',cwd:process.cwd()});const why=async(e)=>{try{await sw.switchEngine(s.id,{engine:e});return null;}catch(x){return x.code||x.message;}};" +
      `${body};cl.killAll();`,
    {
      ARIGAMI_DIR: tmpDir('engine-switch-host-'), ARIGAMI_PORT: '', ARIGAMI_FUNNEL_QUIET: '1', ARIGAMI_CODEX_HOME: path.join(dir, 'codex-home'), ARIGAMI_CODEX_TRANSPORT: '',
      ARIGAMI_CLAUDE_BIN: path.join(dir, 'idle.sh'), ARIGAMI_CODEX_BIN: path.join(dir, 'idle.sh'), CLAUDE_CONFIG_DIR: path.join(dir, 'none'), ...extra,
    }
  );
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
}

const turn = (n: number, tool = 10): ChatEventLike[] => [
  { kind: 'user', text: `request ${n}.`, seq: n * 10 },
  { kind: 'tool-use', name: 'Bash', input: { command: 'ls' }, seq: n * 10 + 1 },
  { kind: 'tool-result', content: 'x'.repeat(tool), seq: n * 10 + 2 },
  { kind: 'assistant-text', text: `answer ${n}.`, seq: n * 10 + 3 },
];

test('tool output gives way before any of the last messages does', () => {
  const heavy = [1, 2, 3, 4, 5, 6, 7, 8].flatMap((n) => [...turn(n, 1500), ...Array.from({ length: 40 }, () => ({ kind: 'tool-result', content: 'y'.repeat(1500) }))]);
  const shape = shapeHandoff(heavy)!;
  expect(shape.lastText.length).toBeLessThanOrEqual(LAST_TURNS_CHARS);
  for (let n = 3; n <= 8; n++) expect(shape.lastText).toContain(`USER: request ${n}.`);
  for (let n = 3; n <= 8; n++) expect(shape.lastText).toContain(`ASSISTANT: answer ${n}.`);
  expect(shape.lastTurns).toBe(6);
  expect(shape.summarySource).toContain('request 2.');
  expect(shape.summarySource).not.toContain('request 3.');
});

test('the summary prompt fits in one command-line argument, in Hebrew too', () => {
  const long = Array.from({ length: 200 }, (_, n) => ({ kind: 'user', text: 'ש'.repeat(2000) + n }));
  const { summarySource } = shapeHandoff(long)!;
  expect(summarySource.length).toBeLessThanOrEqual(SUMMARY_SOURCE_CHARS);
  expect(Buffer.byteLength(digestPrompt(summarySource, { from: 'Claude', to: 'Codex', newEngine: true }))).toBeLessThan(128 * 1024);
});

test('old images become placeholders, and a chat where nobody spoke hands nothing over', () => {
  const events = [{ kind: 'user', text: 'look', attachments: [{ name: 'cart.png', isImage: true }] }, ...turn(2)];
  expect(shapeHandoff(events)!.lastText).toContain('cart.png');
  expect(shapeHandoff([{ kind: 'system', text: '⟳ session started' }, { kind: 'error', text: 'boom' }])).toBeNull();
  const text = handoffText({ from: 'Claude', to: 'Codex', returns: false, summary: null, lastText: 'USER: hi' });
  expect(text).not.toContain('SUMMARY');
  expect(text).toContain('USER: hi');
});

test('refused while the agent works; a session that failed or died may move', () => {
  const out = run("const r=[];for(const state of ['working','awaiting-input','restarting','dead']){st.setClaude(s.id,{state});r.push(await why('codex'));}emit(r)");
  expect(out).toEqual(['working', 'waiting', 'working', null]);
});

test('a session that asks before it acts does not move to an engine that cannot ask; the app-server transport can', () => {
  const body = "st.setClaude(s.id,{permissionMode:'acceptEdits'});const refused=await why('codex');emit({refused,mode:s.claude.permissionMode,fork:sw.engineChoices(s.id).engines.find((e)=>e.engine==='codex').can.forkAt})";
  expect(run(body, { ARIGAMI_CODEX_TRANSPORT: 'exec' })).toEqual({ refused: 'asks-first', mode: 'acceptEdits', fork: null });
  expect(run(body)).toEqual({ refused: null, mode: 'default', fork: 'turn-id' });
});

test('an engine out of quota says when it resets, and the owner may still move to it', () => {
  const out = run(
    "const id=ac.listAccounts().accounts.find((a)=>a.provider==='codex').id;const at=new Date(Date.now()+3600e3).toISOString();ac.quarantine(id,at);" +
      "const c=sw.engineChoices(s.id).engines.find((e)=>e.engine==='codex');emit({status:c.status,same:c.resetAt===at,moved:await why('codex')})"
  );
  expect(out).toEqual({ status: 'no-quota', same: true, moved: null });
});

test('after a model-ladder step down, the full conversation is the one kept for the way back', () => {
  const out = run(
    "cl.appendChat(s.id,{kind:'user',text:'one'});const a=cl.appendChat(s.id,{kind:'assistant-text',text:'1'});await Bun.sleep(5);const at=new Date().toISOString();await Bun.sleep(5);" +
      "cl.appendChat(s.id,{kind:'user',text:'two'});cl.appendChat(s.id,{kind:'assistant-text',text:'2'});" +
      "st.setClaude(s.id,{sessionId:'digest',modelDowngradedFrom:'fable',ladderReplay:{mode:'compact',at,from:'fable',to:'haiku',estTokens:600000,targetWindow:200000,originalSessionId:'full'}});" +
      "await why('codex');const e=cl.getChat(s.id,0).find((x)=>x.kind==='engine-switch');emit({kept:s.engineThreads.claude,seq:a.seq,model:e.fromModel,tokens:e.fromTokens,ladder:s.claude.ladderReplay??null})"
  );
  expect(out.kept).toEqual({ conversationId: 'full', uptoSeq: out.seq });
  expect(out).toMatchObject({ model: 'fable', tokens: 600000, ladder: null });
});

test('what was cleared does not come back, on the new engine or on a return', () => {
  const out = run(
    "st.setClaude(s.id,{sessionId:'own'});cl.appendChat(s.id,{kind:'user',text:'forget this'});cl.appendChat(s.id,{kind:'assistant-text',text:'ok'});await why('codex');const kept=Object.keys(s.engineThreads);" +
      "cl.clearConversation(s.id);const after=Object.keys(s.engineThreads);st.setClaude(s.id,{state:'idle'});await why('claude');" +
      "const e=cl.getChat(s.id,0).filter((x)=>x.kind==='engine-switch').at(-1);emit({kept,after,returns:e.returns,lastTurns:e.lastTurns})"
  );
  expect(out).toEqual({ kept: ['claude'], after: [], returns: false, lastTurns: 0 });
});

test('a conversation larger than the picked model\'s window is not resumed', () => {
  const body = (tokens: number) =>
    "st.setClaude(s.id,{sessionId:'own'});cl.appendChat(s.id,{kind:'user',text:'hi'});cl.appendChat(s.id,{kind:'assistant-text',text:'ok'});" +
    `st.setClaude(s.id,{usage:{ctxTokens:${tokens}}});await why('codex');st.setClaude(s.id,{state:'idle'});await why('claude');` +
    "emit(cl.getChat(s.id,0).filter((x)=>x.kind==='engine-switch').at(-1).returns)";
  expect(run(body(50_000))).toBe(true);
  expect(run(body(600_000))).toBe(false); // haiku
});

test('the former engine\'s last message and error do not count against the new one', () => {
  const out = run(
    "cl.appendChat(s.id,{kind:'user',text:'old request'});cl.appendChat(s.id,{kind:'error',text:'You have hit your usage limit',isError:true});" +
      "const before=[cl.lastUserMessage(s.id),cl.lastTurnError(s.id)];cl.appendChat(s.id,{kind:'engine-switch',from:'claude',to:'codex'});emit([before,[cl.lastUserMessage(s.id),cl.lastTurnError(s.id)]])"
  );
  expect(out).toEqual([['old request', 'limit'], [null, null]]);
});

test('a restore on another platform drops the kept conversations, which did not travel', () => {
  const staged = path.join(dir, 'import');
  fs.mkdirSync(staged);
  const file = path.join(staged, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ sessions: [{ id: 's', claude: { sessionId: 'c' }, engineThreads: { codex: { conversationId: 'x', uptoSeq: 4 } } }] }));
  localizeSessionsForImport(staged, process.platform === 'linux' ? 'darwin' : 'linux');
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).sessions[0]).toEqual({ id: 's', claude: { sessionId: null } });
});
