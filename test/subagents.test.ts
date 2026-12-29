// Sub-agents (helpers) of a session, unit level:
//   1. lib/subagents.ts: which session a host-run helper belongs to, its state, the order, the permission cap;
//   2. session-state.ts: a helper that asks makes its session show `approve` with the helper's name;
//   3. the three engine mappings, run in a fresh child (state.ts binds ARIGAMI_DIR at import), with events shaped like
//      what each CLI sends: the helper's own steps go to its log, the session's chat gets one `agents` line.
import { test, expect, describe } from 'bun:test';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';
import { capPermission, fromHostRun, hostRunState, masterOf, MAX_NATIVE, sortHelpers, stopAll, upsertNative, withAsking, type Subagent } from '../server/lib/subagents.ts';
import { sessionState, type SessionState } from '../server/session-state.ts';
import { DEFAULT_THRESHOLDS } from '../server/supervisor.ts';

const T = (min: number) => new Date(Date.UTC(2030, 0, 1, 10, min)).toISOString();
const st = (state: SessionState['state']): SessionState => ({ state, reason: 'none', since: T(0), sourceEvent: 'none' }) as SessionState;
const sub = (id: string, state: Subagent['state'], min = 0): Subagent => ({ id, title: id, state, engine: 'claude', model: null, native: true, now: '', startedAt: T(min), endedAt: null });

describe('lib/subagents', () => {
  const live = new Set(['m']);
  const exists = (id: string) => live.has(id);
  test('masterOf: only a thin kind with a living session is a helper', () => {
    expect(masterOf({ id: 'c', metadata: { master: 'm', kind: 'readonly' } }, exists)).toBe('m');
    expect(masterOf({ id: 'c', metadata: { master: 'm', kind: 'mutating' } }, exists)).toBe('m');
    expect(masterOf({ id: 'c', metadata: { master: 'm', kind: 'full' } }, exists)).toBeNull();
    expect(masterOf({ id: 'c', metadata: { master: 'm' } }, exists)).toBeNull();
    expect(masterOf({ id: 'c', metadata: { master: 'gone', kind: 'readonly' } }, exists)).toBeNull(); // an orphan is a list session again
    expect(masterOf({ id: 'm', metadata: { master: 'm', kind: 'readonly' } }, exists)).toBeNull();
  });

  test('hostRunState: asks → approve, runs → work, reported → done/fail, archived → stopped', () => {
    expect(hostRunState({ id: 'c' }, st('approve'))).toBe('approve');
    expect(hostRunState({ id: 'c' }, st('screen'))).toBe('approve');
    expect(hostRunState({ id: 'c', metadata: { result: { state: 'done' } } }, { ...st('approve'), reason: 'merge-pending' })).toBe('done'); // its merge is not an answer that it waits for
    expect(hostRunState({ id: 'c' }, st('work'))).toBe('work');
    expect(hostRunState({ id: 'c' }, st('wait'))).toBe('work');
    expect(hostRunState({ id: 'c', metadata: { result: { state: 'done' } } }, st('done'))).toBe('done');
    expect(hostRunState({ id: 'c', metadata: { result: { state: 'blocked' } } }, st('done'))).toBe('fail');
    expect(hostRunState({ id: 'c' }, st('fail'))).toBe('fail');
    expect(hostRunState({ id: 'c', archived: true }, st('quiet'))).toBe('stopped');
    expect(hostRunState({ id: 'c', archived: true }, st('approve'))).toBe('stopped');
    expect(hostRunState({ id: 'c', archived: true, metadata: { result: { state: 'done' } } }, st('quiet'))).toBe('done');
  });

  test('fromHostRun: the wire shape, with what it does now', () => {
    const h = fromHostRun({ id: 'c', title: 'Read the tests', engine: 'codex', createdAt: T(1), progress: { steps: [{ state: 'active', label: 'Reading' }] } }, st('work'));
    expect(h).toEqual({ id: 'c', title: 'Read the tests', state: 'work', engine: 'codex', model: null, native: false, now: 'Reading', startedAt: T(1), endedAt: null });
  });

  test('sortHelpers: approve, work, fail, done, stopped; newest first in each', () => {
    const out = sortHelpers([sub('d', 'done', 1), sub('w1', 'work', 1), sub('s', 'stopped'), sub('a', 'approve'), sub('w2', 'work', 2), sub('f', 'fail')]);
    expect(out.map((x) => x.id)).toEqual(['a', 'w2', 'w1', 'f', 'd', 's']);
  });

  test('withAsking marks only a working helper that asks', () => {
    expect(withAsking([sub('a', 'work'), sub('b', 'work')], 'b').map((x) => x.state)).toEqual(['work', 'approve']);
    expect(withAsking([sub('a', 'done')], 'a')[0].state).toBe('done');
    expect(withAsking([sub('a', 'work')], null)[0].state).toBe('work');
  });

  test('upsertNative adds, changes, and drops the oldest ended one past the limit', () => {
    const base = { title: 't', state: 'work' as const, engine: 'claude', model: null, native: true, now: '', startedAt: T(0), endedAt: null };
    let list = upsertNative([], 'a', {}, base);
    expect(upsertNative(list, 'x', { now: 'n' })).toBe(list); // unknown id without a base: nothing changes
    list = upsertNative(list, 'a', { state: 'done' });
    expect(list[0].state).toBe('done');
    for (let i = 0; i < MAX_NATIVE; i++) list = upsertNative(list, `w${i}`, {}, base);
    expect(list.length).toBe(MAX_NATIVE);
    expect(list.some((x) => x.id === 'a')).toBe(false);
  });

  test('stopAll stops what runs and keeps what ended', () => {
    const out = stopAll([sub('a', 'work'), sub('b', 'approve'), sub('c', 'done')], T(9));
    expect(out.map((x) => [x.state, x.endedAt])).toEqual([['stopped', T(9)], ['stopped', T(9)], ['done', null]]);
    const ended = [sub('c', 'done')];
    expect(stopAll(ended, T(9))).toBe(ended);
  });

  test('capPermission: a helper never gets more than its session', () => {
    expect(capPermission('bypassPermissions', 'default')).toBe('default');
    expect(capPermission(null, 'acceptEdits')).toBe('acceptEdits');
    expect(capPermission('plan', 'bypassPermissions')).toBe('plan');
    expect(capPermission(undefined, 'bypassPermissions')).toBe('bypassPermissions');
    expect(capPermission('bypassPermissions', 'plan')).toBe('plan');
    expect(capPermission('bypassPermissions', undefined)).toBe('default'); // a session with no mode asks the owner
  });
});

describe('session-state: a helper that asks', () => {
  const th = { now: Date.parse(T(30)), ...DEFAULT_THRESHOLDS };
  test('a host-run helper that asks → the session shows approve with its name', () => {
    const s = sessionState({ updatedAt: T(0), view: { id: 's', claudeState: 'idle' }, helpers: [{ state: 'approve', reason: 'permission', since: T(4), subagent: { id: 'c', title: 'Fix the test' } }] }, th);
    expect(s).toMatchObject({ state: 'approve', reason: 'permission', since: T(4), sourceEvent: 'subagent', subagent: { id: 'c', title: 'Fix the test' } });
  });
  test("the engine's helper that asks → the permission carries its name", () => {
    const s = sessionState({ updatedAt: T(0), view: { id: 's', claudeState: 'awaiting-input' }, permission: { tool: 'Bash', at: T(5), subagent: { id: 'h', title: 'Count files' } } }, th);
    expect(s).toMatchObject({ state: 'approve', reason: 'permission', sourceEvent: 'permission-request', subagent: { id: 'h', title: 'Count files' } });
  });
  test('the session itself asks → no helper name', () => {
    const s = sessionState({ updatedAt: T(0), view: { id: 's', claudeState: 'awaiting-input' }, permission: { tool: 'Bash', at: T(5) } }, th);
    expect(s.subagent).toBeUndefined();
  });
});

// ---- the engine mappings, in a fresh child per case ----
const env = (dir: string) => ({
  ARIGAMI_DIR: dir,
  ARIGAMI_FUNNEL_QUIET: '1',
  ARIGAMI_PORT: '',
  ARIGAMI_STATE_FILE: path.join(dir, 'state.json'),
  ARIGAMI_CHAT_DIR: path.join(dir, 'chat'),
  HOME: path.join(dir, 'home'),
});
const PRELUDE =
  "const st=await import('./server/state.ts');const sa=await import('./server/subagents.ts');" +
  "const chat=[];const append=(sid,ev)=>chat.push(ev);const s=st.createSession({title:'main'});const sid=s.id;" +
  'const helpers=()=>(st.getSession(sid).engineHelpers||[]).map(h=>({id:h.id,title:h.title,state:h.state,now:h.now,engine:h.engine,native:h.native}));' +
  'const log=(h)=>sa.helperLog(sid,h).map(e=>({kind:e.kind,text:e.text,name:e.name,isError:e.isError}));';
const run = (body: string) => {
  const r = runInChild(PRELUDE + body, env(tmpDir('arigami-subagents-')));
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('claude: two helpers in parallel — task_* and parent_tool_use_id go to the helpers, the chat gets two agents lines', () => {
  // The order and the fields are the ones Claude CLI 2.1 sends (system task_*, parent_tool_use_id).
  const out = run(
    "const c=await import('./server/claude-subagents.ts');" +
      "for(const [id,d] of [['toolu_A','Count the files'],['toolu_B','Read the readme']]) c.onAgentCall(sid,{id,name:'Agent',input:{description:d,prompt:d+' and report.',subagent_type:'general-purpose'}},'haiku',append);" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_started',task_id:'t1',tool_use_id:'toolu_A',description:'Count the files',prompt:'Count the files and report.'});" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_started',task_id:'t2',tool_use_id:'toolu_B',description:'Read the readme',prompt:'Read the readme and report.'});" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_progress',task_id:'t1',tool_use_id:'toolu_A',description:'Running ls',last_tool_name:'Bash'});" +
      "c.onHelperMessage(sid,{type:'assistant',parent_tool_use_id:'toolu_A',message:{content:[{type:'tool_use',id:'toolu_x',name:'Bash',input:{command:'ls',description:'List files'}}]}});" +
      "c.onHelperMessage(sid,{type:'user',parent_tool_use_id:'toolu_A',message:{content:[{type:'tool_result',tool_use_id:'toolu_x',content:'a\\nb'}]}});" +
      "c.onHelperMessage(sid,{type:'assistant',parent_tool_use_id:'toolu_B',message:{content:[{type:'tool_use',id:'toolu_h',name:'mcp__arigami__set_status',input:{}}]}});" +
      "c.onHelperMessage(sid,{type:'user',parent_tool_use_id:'toolu_B',message:{content:[{type:'tool_result',tool_use_id:'toolu_h',content:'ok'}]}});" +
      "const mid=helpers();" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_updated',task_id:'t1',patch:{status:'completed'}});" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_notification',task_id:'t1',tool_use_id:'toolu_A',status:'completed',summary:'Two files.'});" +
      "const handled=c.onAgentResult(sid,{tool_use_id:'toolu_A',content:[{type:'text',text:'Two files.'}]});" +
      "const other=c.onAgentResult(sid,{tool_use_id:'toolu_main',content:'x'});" +
      "c.onTurnEnd(sid,false,st.getSession(sid).engineHelpers);" +
      "emit({chat,mid,end:helpers(),handled,other,logA:log('toolu_A'),logB:log('toolu_B'),tool:sa.helperOfTool(sid,'toolu_x')?.id});",
  );
  expect(out.chat).toEqual([
    { kind: 'agents', ids: ['toolu_A'], titles: ['Count the files'] },
    { kind: 'agents', ids: ['toolu_B'], titles: ['Read the readme'] },
  ]);
  expect(out.mid).toEqual([
    { id: 'toolu_A', title: 'Count the files', state: 'work', now: 'List files', engine: 'claude', native: true },
    { id: 'toolu_B', title: 'Read the readme', state: 'work', now: '', engine: 'claude', native: true },
  ]);
  expect(out.end.map((h: any) => [h.id, h.state, h.now])).toEqual([['toolu_A', 'done', 'Two files.'], ['toolu_B', 'done', '']]);
  expect(out.handled).toBe(true);
  expect(out.other).toBe(false); // a tool result of the session itself stays in its chat
  expect(out.logA.map((e: any) => e.kind)).toEqual(['task', 'tool-use', 'tool-result', 'report']); // the report once only
  expect(out.logA[3].text).toBe('Two files.');
  expect(out.logB.map((e: any) => e.kind)).toEqual(['task']); // the host's own tools show as cards, not as steps
  expect(out.tool).toBe('toolu_A'); // a permission request for this call names its helper
});

test('claude: a helper in the background goes on after the turn; stopping the session stops it', () => {
  const out = run(
    "const c=await import('./server/claude-subagents.ts');" +
      "c.onAgentCall(sid,{id:'toolu_A',name:'Agent',input:{description:'Watch the build',prompt:'p',run_in_background:true}},null,append);" +
      "c.onAgentResult(sid,{tool_use_id:'toolu_A',content:'started in the background'});" +
      "c.onTurnEnd(sid,false,st.getSession(sid).engineHelpers);const after=helpers()[0].state;" +
      "sa.stopHelpers(sid);const stopped=helpers()[0].state;" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_progress',tool_use_id:'toolu_A',description:'late'});const late=helpers()[0].state;" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_notification',tool_use_id:'toolu_A',status:'completed',summary:'Green.'});" +
      "emit({after,stopped,late,end:helpers()[0].state});",
  );
  expect(out).toEqual({ after: 'work', stopped: 'stopped', late: 'stopped', end: 'done' });
});

test('codex: subAgentActivity starts and ends a helper; its thread fills its log, not the chat', () => {
  // Item and notification shapes of codex app-server v2 (codex-cli 0.174).
  const out = run(
    "const c=await import('./server/codex-subagents.ts');" +
      "c.onMainItem(sid,{type:'subAgentActivity',id:'i1',kind:'started',agentThreadId:'th_1',agentPath:'/root/counter',model:'gpt-5.5'},append);" +
      "c.onMainItem(sid,{type:'subAgentActivity',id:'i1',kind:'started',agentThreadId:'th_1',agentPath:'/root/counter'},append);" +
      "const unknown=c.onHelperThread(sid,{method:'turn/started',params:{threadId:'th_other'}});" +
      "c.onHelperThread(sid,{method:'turn/started',params:{threadId:'th_1',turn:{id:'u'}}});" +
      "c.onHelperThread(sid,{method:'item/started',params:{threadId:'th_1',item:{type:'commandExecution',id:'cmd1',command:'ls'}}});" +
      "c.onHelperThread(sid,{method:'item/completed',params:{threadId:'th_1',item:{type:'commandExecution',id:'cmd1',command:'ls',aggregatedOutput:'a b',status:'completed'}}});" +
      "c.onHelperThread(sid,{method:'item/completed',params:{threadId:'th_1',item:{type:'agentMessage',id:'m1',text:'Two files.',phase:'final_answer'}}});" +
      "const mid=helpers();" +
      "c.onHelperThread(sid,{method:'turn/completed',params:{threadId:'th_1',turn:{status:'completed'}}});" +
      "c.onMainItem(sid,{type:'subAgentActivity',kind:'completed',agentThreadId:'th_1',agentPath:'/root/counter'},append);" +
      "emit({chat,unknown,mid,end:helpers(),log:log('th_1'),tool:sa.helperOfTool(sid,'cmd1')?.id});",
  );
  expect(out.chat).toEqual([{ kind: 'agents', ids: ['th_1'], titles: ['counter'] }]);
  expect(out.unknown).toBe(false);
  expect(out.mid).toEqual([{ id: 'th_1', title: 'counter', state: 'work', now: 'Two files.', engine: 'codex', native: true }]);
  expect(out.end[0].state).toBe('done');
  expect(out.log.map((e: any) => [e.kind, e.name || e.text || ''])).toEqual([['tool-use', 'Bash'], ['tool-result', ''], ['report', 'Two files.']]);
  expect(out.tool).toBe('th_1');
});

test('gemini: invoke_subagent starts a helper; its prefixed tool calls are its own; it ends with the turn', () => {
  // agy 1.5.30 over ACP: the call completes at once; the helper's calls come in the same session as "<agent uuid>:<call>".
  const out = run(
    "const g=await import('./server/gemini-subagents.ts');" +
      "const not=g.onHelperCall(sid,'call_0','read_file',{},append);" +
      "g.onHelperCall(sid,'call_1','invoke_subagent',{Prompt:'Count the files.',Role:'Counter',TypeName:'general'},append);" +
      "const mine=g.helperOfCall(sid,'0b5c2f3e-1a2b-4c3d-8e9f-0a1b2c3d4e5f:call_x');" +
      "const again=g.helperOfCall(sid,'0b5c2f3e-1a2b-4c3d-8e9f-0a1b2c3d4e5f:call_y');" +
      "const session=g.helperOfCall(sid,'call_2');" +
      "const mid=helpers()[0].state;g.onGeminiTurnEnd(sid,false);" +
      "emit({not,chat,mine,again,session,mid,end:helpers(),log:log('call_1')});",
  );
  expect(out.not).toBe(false);
  expect(out.chat).toEqual([{ kind: 'agents', ids: ['call_1'], titles: ['Counter'] }]);
  expect([out.mine, out.again, out.session]).toEqual(['call_1', 'call_1', null]);
  expect(out.mid).toBe('work');
  expect(out.end[0]).toMatchObject({ id: 'call_1', title: 'Counter', state: 'done', engine: 'gemini' });
  expect(out.log).toEqual([{ kind: 'task', text: 'Count the files.' }]);
});

test('host-run helpers: on the wire under their session, out of the list; an orphan is a list session again', () => {
  const out = run(
    "const h=st.createSession({title:'Fix the test',metadata:{master:sid,kind:'mutating'}});" +
      "const full=st.createSession({title:'Child',metadata:{master:sid,kind:'full'}});" +
      "const w=st.toWireSession(st.getSession(sid));const hw=st.toWireSession(st.getSession(h.id));const fw=st.toWireSession(st.getSession(full.id));" +
      "sa.helperStarted(sid,{id:'n1',title:'Native',engine:'claude'});const raw=st.getSession(sid);const both=st.toWireSession(raw).subagents.length;" +
      "st.deleteSession(sid);const orphan=st.toWireSession(st.getSession(h.id));" +
      "emit({subs:w.subagents.map(x=>[x.id===h.id,x.native,x.title]),of:hw.subagentOf===sid,fullOf:'subagentOf' in fw,orphan:orphan.subagentOf,rawSubs:'subagents' in raw,both,wireStored:'engineHelpers' in st.toWireSession(raw)});",
  );
  expect(out.subs).toEqual([[true, false, 'Fix the test']]); // the full child is a project session, not a helper
  expect(out.of).toBe(true);
  expect(out.fullOf).toBe(false);
  expect(out.orphan).toBeNull();
  // A raw record on the socket (a tab broadcast) must not replace the full list in the cockpit: the stored key is another one.
  expect([out.rawSubs, out.both, out.wireStored]).toEqual([false, 2, false]);
});

test("aftermath: the engine's helpers are named from the chat line, and what they did comes from their log", () => {
  const out = run(
    "const c=await import('./server/claude-subagents.ts');const am=await import('./server/aftermath.ts');" +
      "c.onAgentCall(sid,{id:'toolu_A',name:'Agent',input:{description:'Push the fix',prompt:'p'}},null,append);" +
      "c.onHelperMessage(sid,{type:'assistant',parent_tool_use_id:'toolu_A',message:{content:[{type:'tool_use',id:'toolu_p',name:'Bash',input:{command:'git push origin fix'}}]}});" +
      "c.onHelperMessage(sid,{type:'user',parent_tool_use_id:'toolu_A',message:{content:[{type:'tool_result',tool_use_id:'toolu_p',content:'ok'}]}});" +
      "const said=am.fromChat(chat);" +
      "const a=await am.aftermath(st.getSession(sid),{seq:0,ts:0});" +
      "emit({said:said.helpers,outside:a.outside});",
  );
  expect(out.said).toEqual(['Push the fix']);
  expect(out.outside).toEqual(['git push origin fix']);
});

test('a command or a watch in the background is not a helper', () => {
  const out = run(
    "const c=await import('./server/claude-subagents.ts');" +
      "for(const [i,x] of [['b',{task_type:'local_bash'}],['m',{task_type:'mcp_task'}],['n',{}]]){" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_started',task_id:'t'+i,tool_use_id:'toolu_'+i,description:'Run the tests',...x});" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_progress',task_id:'t'+i,tool_use_id:'toolu_'+i,description:'Running'});" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_notification',task_id:'t'+i,tool_use_id:'toolu_'+i,status:'completed',summary:'ok'});}" +
      "const none=helpers().length;" +
      "c.onTaskEvent(sid,{type:'system',subtype:'task_started',task_id:'ta',tool_use_id:'toolu_a',description:'Read',task_type:'local_agent'});" +
      "emit({none,agents:helpers().map((h)=>h.id),log:log('toolu_b')});",
  );
  expect(out.none).toBe(0);
  expect(out.agents).toEqual(['toolu_a']);
  expect(out.log.length).toBe(0);
});
