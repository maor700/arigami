// Where a session stands, end to end on an isolated host: the events of every engine, turn_outcome over MCP, "seen", the
// owner's own states, and who may do what.
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';
import { startHost } from './_host-port.ts';

const ROOT = path.resolve(import.meta.dir, '..');
let host: ChildProcess;
let base = '';
let dir = '';

const call = async (m: string, p: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> => {
  const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, json: JSON.parse(text) }; } catch { return { status: r.status, json: JSON.parse(/^data: (.*)$/m.exec(text)?.[1] || 'null') }; }
};
const until = async <T>(fn: () => Promise<T> | T, ms = 15_000): Promise<T> => {
  for (const end = Date.now() + ms; ; await Bun.sleep(50)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
  }
};
const get = async (id: string) => (await call('GET', `/__api/sessions/${id}`)).json;
const stateOf = async (id: string) => (await get(id)).sessionState;
const tokenOf = (id: string) => until(() => { try { return fs.readFileSync(path.join(dir, `tok-${id}`), 'utf8'); } catch { return ''; } });

beforeAll(async () => {
  dir = tmpDir('arigami-standing-');
  const stub = path.join(dir, 'claude-stub.js');
  // "slow" keeps the turn open, "fail" ends it with an error
  fs.writeFileSync(stub, `#!${process.execPath}
const fs=require('node:fs');const argv=process.argv.slice(2);const out=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');
if(!argv.includes('--input-format')){out({result:JSON.stringify({goalChanged:true,title:'Auto name',now:'n',tldr:'t',goal:'g',done:['d'],decided:[],open:[],next:'x'})});process.exit(0);}
fs.writeFileSync(${JSON.stringify(dir)}+'/tok-'+process.env.ARIGAMI_SESSION_ID,process.env.ARIGAMI_TOKEN||'');
let buf='';process.stdin.on('data',(d)=>{buf+=d;let i;while((i=buf.indexOf('\\n'))>=0){let j={};try{j=JSON.parse(buf.slice(0,i));}catch{}buf=buf.slice(i+1);if(j.type!=='user')continue;const t=JSON.stringify(j.message);
if(t.includes('slow'))continue;if(t.includes('fail')){out({type:'result',subtype:'error',session_id:'x',is_error:true,result:'boom',num_turns:1});continue;}
out({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'ok'}]}});out({type:'result',subtype:'success',session_id:'x',is_error:false,result:'ok',num_turns:1});}});setInterval(()=>{},1e6);
`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'home'));
  const up = await startHost((port) => spawn('bun', ['--no-env-file', 'server/index.ts'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: path.join(dir, 'home'), ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_BIND: '127.0.0.1', ARIGAMI_AUTH: 'off', ARIGAMI_BRIEF: '1', ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_FUNNEL_QUIET: '1', ARIGAMI_DEFAULT_CWD: dir, DISPLAY: '' },
  }));
  host = up.host;
  base = `http://127.0.0.1:${up.port}`;
}, 60_000);
afterAll(() => { try { host?.kill('SIGKILL'); } catch { /* gone */ } });

const session = async (o: Record<string, unknown> = {}) => (await call('POST', '/__api/sessions', { cwd: dir, engine: 'claude', ...o })).json.id as string;
const say = async (id: string, text: string) => { await call('POST', `/__api/sessions/${id}/message`, { text }); };
const tool = async (id: string, name: string, args: Record<string, unknown>) =>
  (await call('POST', '/__mcp/s/arigami', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, await tokenOf(id))).json;
const declare = (id: string, args: Record<string, unknown>) => tool(id, 'turn_outcome', args);

test('a turn: work, done without a declaration, quiet after the owner opened it', async () => {
  const id = await session();
  expect((await stateOf(id)).state).toBe('quiet');
  await say(id, 'slow please');
  expect(await stateOf(id)).toMatchObject({ state: 'work', sourceEvent: 'turn-start' });
  await say(id, 'go');
  expect(await until(async () => { const s = await stateOf(id); return s.state === 'done' && s; })).toMatchObject({ reason: 'turn-ended' });
  await Bun.sleep(5);
  expect((await call('POST', `/__api/sessions/${id}/seen`)).status).toBe(200);
  expect((await stateOf(id)).state).toBe('quiet');
  const s = await until(async () => { const x = await get(id); return x.brief && x; });
  expect([s.title, s.titleSource, s.brief.done]).toEqual(['Auto name', 'auto', ['d']]);
  const row = (await call('GET', '/__api/sessions')).json.find((x: any) => x.id === id);
  expect(Object.keys(row.brief).sort()).toEqual(['at', 'atSeq', 'now', 'tldr']);
  expect(row.sessionState.state).toBe('quiet');
  expect((await call('GET', `/__api/sessions/${id}?fields=brief`)).json.brief.goal).toBe('g');
}, 30_000);

test('turn_outcome: counts when the turn ends, and a new turn clears it', async () => {
  const id = await session();
  await say(id, 'slow');
  expect(JSON.stringify(await declare(id, { outcome: 'needs_answer', ask: 'Which\n one?' }))).toContain('Now write your final message');
  expect((await stateOf(id)).state).toBe('work');
  await call('POST', `/__api/sessions/${id}/interrupt`);
  expect(await stateOf(id)).toMatchObject({ state: 'ask', reason: 'needs-answer' });
  expect((await get(id)).outcome.ask).toBe('Which one?');
  await say(id, 'the second');
  expect((await get(id)).outcome).toBeNull();
  await until(async () => (await stateOf(id)).state === 'done');
  await say(id, 'fail');
  expect(await until(async () => { const s = await stateOf(id); return s.state === 'fail' && s; })).toMatchObject({ reason: 'turn-failed' });
}, 30_000);

// The engine always gives the model one more step after a tool result. If one of the three texts says "end the turn now" or "the call is the
// last thing", the model hides its answer in its thinking or in `ask`, or adds a line such as "." after it. All three give one order.
test('turn_outcome: the description, the result and the block give the same order: the call first, then the full answer last', async () => {
  const id = await session();
  await say(id, 'go');
  await until(async () => (await stateOf(id)).state === 'done');
  const tools = (await call('POST', '/__mcp/s/arigami', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, await tokenOf(id))).json.result.tools;
  const texts = {
    description: tools.find((t: any) => t.name === 'turn_outcome').description as string,
    result: JSON.parse((await declare(id, { outcome: 'finished' })).result.content[0].text).note as string,
    block: (await call('GET', '/__api/prompts')).json.blocks.find((b: any) => b.id === 'turn-outcome').defaultText as string,
  };
  for (const [name, text] of Object.entries(texts)) {
    expect([name, text]).toEqual([name, expect.stringContaining('the full answer')]);
    expect([name, text]).toEqual([name, expect.stringMatching(/The owner sees only your text in the chat, not your thinking and not "?ask"?/)]);
    for (const old of [/end the turn now/i, /do not write another message/i, /together with your final message/i, /at the end of a turn, call/i])
      expect([name, text]).toEqual([name, expect.not.stringMatching(old)]);
  }
  for (const name of ['description', 'block'] as const) {
    const t = texts[name];
    expect([name, t.indexOf('as the last thing in the turn') > t.search(/call (turn_outcome|it) once/i)]).toEqual([name, true]);
  }
  expect(texts.result).toContain('do not repeat it');
}, 30_000);

test("the owner's own states: made, declared, set by hand, refused, deleted", async () => {
  const made = await call('POST', '/__api/states', { name: 'At the client', group: 'progress', when: 'a draft was sent', icon: 'send', color: 'merge' });
  expect(made.status).toBe(201);
  const st = made.json.state;
  const id = await session();
  await say(id, 'go');
  await until(async () => (await stateOf(id)).state === 'done');
  const tools = (await call('POST', '/__mcp/s/arigami', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, await tokenOf(id))).json.result.tools;
  expect(JSON.stringify(tools.find((t: any) => t.name === 'turn_outcome'))).toContain(`${st.id} = \\"At the client\\" (a draft was sent)`);
  await declare(id, { outcome: 'finished', state_id: st.id });
  expect(await stateOf(id)).toMatchObject({ state: 'wait', stateId: st.id });
  expect(JSON.stringify(await declare(id, { outcome: 'finished', state_id: 'own_nope' }))).toContain('no such state');
  // by hand, on another session, until its next turn
  const other = await session();
  expect((await call('PUT', `/__api/sessions/${other}/state`, { stateId: st.id })).json.sessionState).toMatchObject({ state: 'wait', reason: 'owner', stateId: st.id });
  expect((await call('PUT', `/__api/sessions/${other}/state`, { stateId: 'work' })).status).toBe(400);
  await call('PATCH', `/__api/states/${st.id}`, { group: 'need' });
  expect((await stateOf(other)).state).toBe('ask');
  await say(other, 'slow');
  expect((await get(other)).ownerState).toBeNull();
  expect((await call('DELETE', `/__api/states/${st.id}`)).status).toBe(200);
  expect(await stateOf(id)).toMatchObject({ state: 'wait' });
  expect((await stateOf(id)).stateId).toBeUndefined();
}, 30_000);

test('looks: a state that waits for the owner cannot be hidden, and a reset brings the first look back', async () => {
  const st = async (id: string) => (await call('GET', '/__api/states')).json.states.find((s: any) => s.id === id);
  expect((await call('GET', '/__api/states')).json.states.map((s: any) => s.id)).toEqual(['screen', 'ask', 'approve', 'merge', 'fail', 'work', 'wait', 'done']);
  for (const id of ['screen', 'ask', 'approve', 'merge', 'fail']) expect((await call('PATCH', `/__api/states/${id}`, { hidden: true })).status).toBe(400);
  for (const [id, patch] of [['work', { hidden: true }], ['fail', { name: 'Broken', color: 'merge', group: 'done' }]] as const) expect((await call('PATCH', `/__api/states/${id}`, patch)).status).toBe(200);
  expect([(await st('work')).hidden, await st('fail')]).toEqual([true, { id: 'fail', name: 'Broken', icon: 'fail', color: 'merge', group: 'need' }]);
  for (const bad of [{ icon: 'skull' }, { color: '#fff' }]) expect((await call('PATCH', '/__api/states/done', bad)).status).toBe(400);
  expect((await call('POST', '/__api/states', { name: ' ' })).status).toBe(400);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'states.json'), 'utf8')).states).toHaveLength(2);
  await call('DELETE', '/__api/states/work');
  await call('DELETE', '/__api/states');
  expect([(await st('work')).hidden, (await st('fail')).name]).toEqual([undefined, '']);
});

test('a session may declare its own outcome, and nothing that is the owner’s', async () => {
  const id = await session({ title: 'My name' });
  const tok = await tokenOf(id);
  const other = await session();
  expect((await call('POST', `/__api/sessions/${other}/outcome`, { kind: 'finished' }, tok)).status).toBe(403);
  for (const [m, p] of [['POST', `/__api/sessions/${id}/seen`], ['POST', `/__api/sessions/${id}/opened`], ['POST', `/__api/sessions/${id}/title/auto`], ['PUT', `/__api/sessions/${id}/state`], ['POST', '/__api/states'], ['DELETE', '/__api/states/work']])
    expect((await call(m, p, { name: 'x' }, tok)).status).toBe(403);
  // the name the owner wrote is locked for the agent, until they release it
  expect((await get(id)).titleSource).toBe('owner');
  await call('PATCH', `/__api/sessions/${id}`, { title: 'Agent name', titleSource: 'auto' }, tok);
  expect([(await get(id)).title, (await get(id)).titleSource]).toEqual(['My name', 'owner']);
  await say(id, 'go');
  await call('POST', `/__api/sessions/${id}/title/auto`);
  await until(async () => (await get(id)).title === 'Auto name');
  await call('PATCH', `/__api/sessions/${id}`, { title: 'Agent name' }, tok);
  expect([(await get(id)).title, (await get(id)).titleSource]).toEqual(['Agent name', 'agent']);
}, 30_000);

test('the summary routes: language, switch, and turning it off', async () => {
  const id = await session();
  await say(id, 'go');
  await until(async () => (await get(id)).brief);
  expect((await call('PATCH', `/__api/sessions/${id}/summary`, { lang: 'he' })).status).toBe(200);
  expect((await get(id)).briefPrefs.lang).toBe('he');
  await call('POST', `/__api/sessions/${id}/summary`, { lang: 'he', autoUpdate: true });
  expect((await until(async () => { const s = (await get(id)).statusSummary; return s?.text && s; }))).toMatchObject({ lang: 'he', autoUpdate: true, tldr: 't' });
  await call('DELETE', `/__api/sessions/${id}/summary`);
  expect([(await get(id)).brief, (await get(id)).statusSummary, (await get(id)).briefPrefs.off]).toEqual([null, null, true]);
}, 30_000);

describe('every engine writes the same events', () => {
  for (const engine of ['claude', 'codex', 'gemini'])
    test(engine, () => {
      const r = runInChild(
        "const st=await import('./server/state.ts');const c=await import('./server/claude.js');const {cfg}=await import('./server/lib/config.ts');cfg.supervisor.enabled=false;" +
          `const s=st.createSession({engine:'${engine}'});const id=s.id;const at=()=>st.toWireSession(st.getSession(id)).sessionState;const ev=(kind,text,x)=>c.appendChat(id,{kind,text,...x});const seen=[];const log=()=>{const a=at();seen.push(a.state+':'+a.reason);};` +
          "ev('user','q');st.setClaude(id,{state:'working'});log();ev('assistant-text','a');st.setStanding(id,{outcome:{kind:'waiting',atSeq:c.chatSeq(id)}});log();st.setClaude(id,{state:'idle'});ev('result','');log();" +
          // a turn the engine starts by itself: what the turn before it declared is old
          "ev('assistant-text','more');ev('result','');log();" +
          "ev('user','q2');st.setClaude(id,{state:'working'});st.setClaude(id,{state:'idle'});ev('system','interrupted');log();" +
          `ev('user','q3');ev('error','${{ claude: 'You have hit your usage limit', codex: 'usage limit reached', gemini: 'RESOURCE_EXHAUSTED: quota exceeded' }[engine]}',{isError:true});log();ev('user','q4');ev('error','x',{isError:true});log();ev('engine-switch');log();emit(seen);`,
        { ARIGAMI_DIR: tmpDir('arigami-standing-e-'), ARIGAMI_PORT: '', ARIGAMI_FUNNEL_QUIET: '1' }
      );
      if (!r.ok) throw new Error(r.error);
      expect(r.out[0]).toEqual(['work:turn', 'work:turn', 'wait:declared', 'done:turn-ended', 'quiet:idle', 'fail:limit', 'fail:turn-failed', 'quiet:idle']);
    });
});

test('a manager waits while its sessions are open, and its list entry is sent again when one reports', () => {
  const r = runInChild(
    "const st=await import('./server/state.ts');const bus=await import('./server/bus.js');const m=st.createSession({title:'m'});const sent=[];bus.subscribe(x=>x.type==='session-updated'&&x.session.id===m.id&&sent.push(x.session.sessionState.state));" +
      "const a=st.createSession({metadata:{master:m.id}}),b=st.createSession({metadata:{master:m.id}});st.patchSession(a.id,{metadata:{result:{state:'done'}}});st.deleteSession(b.id);emit(sent);",
    { ARIGAMI_DIR: tmpDir('arigami-standing-m-'), ARIGAMI_PORT: '', ARIGAMI_FUNNEL_QUIET: '1' }
  );
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual(['wait', 'wait', 'wait', 'quiet']);
});

test('a spent quota: waits while its reset is ahead, moves to another account when there is one, and needs the owner after the reset', () => {
  const r = runInChild(
    "const st=await import('./server/state.ts');const c=await import('./server/claude.js');const acc=await import('./server/accounts.js');const turns=await import('./server/session-turn.ts');const {cfg}=await import('./server/lib/config.ts');" +
      "const a=acc.addTokenAccount({label:'a',token:'sk-ant-oat01-'+'a'.repeat(40),trusted:true});const s=st.createSession({});const id=s.id;const out=[];const log=()=>{const x=st.sessionStateOf(st.getSession(id));out.push(x.state+':'+x.reason);};" +
      "const inMs=(n)=>new Date(Date.now()+n).toISOString();c.appendChat(id,{kind:'user',text:'q'});acc.quarantine(a.id,inMs(400));c.appendChat(id,{kind:'error',text:'You have hit your usage limit',isError:true});log();" +
      "c.appendChat(id,{kind:'error',text:'All accounts have hit their limit',isError:true});log();turns.noteSweep(id,{});const sent=[];(await import('./server/bus.js')).subscribe(m=>m.type==='session-updated'&&sent.push(m.session.sessionState.state));" +
      "await Bun.sleep(450);turns.noteSweep(id,{});turns.noteSweep(id,{});log();acc.quarantine(a.id,inMs(60000));acc.addTokenAccount({label:'b',token:'sk-ant-oat01-'+'b'.repeat(40),trusted:true});log();emit({out,sent});",
    { ARIGAMI_DIR: tmpDir('arigami-standing-q-'), ARIGAMI_PORT: '', ARIGAMI_FUNNEL_QUIET: '1', HOME: tmpDir('arigami-standing-qh-') }
  );
  if (!r.ok) throw new Error(r.error);
  // the sweep sends the session again once, when time alone changed its state
  expect(r.out[0]).toEqual({ out: ['wait:limit', 'wait:limit', 'fail:limit', 'work:recovering'], sent: ['fail'] });
});

test('after an approval: only the merge is left, or the reviewers are; never for somebody else’s pull request or an approval that is out of date', () => {
  const r = runInChild(
    "const st=await import('./server/state.ts');const f=await import('./server/session-facts.ts');const url='https://github.com/acme/widgets/pull/7';const at='2030-01-01T00:00:00.000Z';" +
      "const of=(metadata,approval)=>{const s=st.createSession({title:'x',metadata});if(approval)f.noteFacts(s.id,{approval});const x=st.sessionStateOf(s);return x.state+':'+x.reason;};const review={state:'approved',at};const ok={current:true,open:true,reviewers:false};" +
      "emit([of({branch:'b',review}),of({pr:url,review},ok),of({pr:url,review},{...ok,reviewers:true}),of({pr:url,review},{...ok,current:false}),of({pr:url,review},{...ok,open:false}),of({pr:url,review:{...review,target:'github'}}),of({branch:'b',review,merged:{at}}),of({branch:'b',review:{state:'changes-requested',at}})]);",
    { ARIGAMI_DIR: tmpDir('arigami-standing-a-'), ARIGAMI_PORT: '', ARIGAMI_FUNNEL_QUIET: '1' }
  );
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual(['merge:merge-pending', 'merge:merge-pending', 'wait:reviewers', 'quiet:idle', 'quiet:idle', 'quiet:idle', 'quiet:idle', 'quiet:idle']);
});

test('every card and request the host raises for the owner counts, as the record holds it; the Inbox does not', () => {
  const r = runInChild(
    "const st=await import('./server/state.ts');const at=new Date().toISOString();const of=(patch,claude)=>{const s=st.createSession({});Object.assign(st.getSession(s.id),patch);if(claude)st.setClaude(s.id,claude);const x=st.sessionStateOf(st.getSession(s.id));return x.state+':'+x.reason;};" +
      "const card=(kind)=>of({action:{id:'a',at,prompt:'p',buttons:[],...(kind?{kind}:{})}});" +
      "const cred=(x)=>({requestId:'r',at,origin:'https://a.example',host:'a.example',fields:['password'],pref:'ask',...x});" +
      "const item=(x)=>({id:'i',createdAt:at,source:{provider:'github',kind:'review-comment',ref:'1'},body:'b',context:{kind:'none'},signal:true,...x});" +
      "emit({cards:[null,'call-question','review','outbound','login','login-save','sso','share','pr-link','restricted-shared-desktop','send-email'].map((k)=>card(k))," +
      "cred:[of({credentialRequest:cred({})}),of({credentialRequest:cred({kind:'form'})}),of({credentialRequest:cred({kind:'field',target:'shared'})})]," +
      "inbox:[of({inbox:{items:[item({})]}}),of({inbox:{items:[item({signal:false})]}}),of({inbox:{items:[item({settled:{at,decision:'reply'}})]}})]," +
      "requests:[of({},{state:'awaiting-input',screenRequest:{requestId:'s',at}}),of({},{state:'awaiting-input',setupRequest:{id:'x',capability:'git',at}})]});",
    { ARIGAMI_DIR: tmpDir('arigami-standing-c-'), ARIGAMI_PORT: '', ARIGAMI_FUNNEL_QUIET: '1' }
  );
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({
    cards: ['ask:card', 'ask:card', 'approve:review', ...Array(8).fill('approve:card')],
    cred: ['approve:sign-in', 'approve:vault', 'approve:vault'],
    // what people wrote often needs no decision, or got one on the service itself: the chat says when the owner is needed
    inbox: ['quiet:idle', 'quiet:idle', 'quiet:idle'],
    requests: ['screen:screen-request', 'approve:setup'],
  });
});

test('a card beside the chat: shown over MCP, light on the list, closed for good by the owner, and nobody else writes it', async () => {
  const [id, other] = [await session(), await session()];
  await say(id, 'go');
  const ui = 'root = Stack([s])\ns = Stat("Orders", "12")';
  const cards = `/__api/sessions/${id}/panel-cards`;
  expect(JSON.stringify(await tool(id, 'panel_card', { id: 'orders', title: 'Orders today', ui }))).not.toContain('error');
  expect((await call('GET', `/__api/sessions/${id}/overview`)).json.cards).toMatchObject([{ id: 'orders', title: 'Orders today', ui }]);
  const row = async () => (await call('GET', '/__api/sessions')).json.find((x: any) => x.id === id);
  expect(Object.keys((await row()).panelCards[0]).sort()).toEqual(['at', 'id', 'title']);

  await say(other, 'go');
  expect((await call('PUT', `${cards}/x`, { title: 'X', ui }, await tokenOf(other))).status).toBe(403);
  expect((await call('PUT', `${cards}/x`, { title: 'X', ui: 'nothing' })).status).toBe(400);
  expect((await call('PUT', `${cards}/x`, { ui })).json.error).toContain('title');

  expect((await call('DELETE', `${cards}/orders`)).status).toBe(200);
  expect((await row()).panelCards).toEqual([]);
  expect(JSON.stringify(await tool(id, 'panel_card', { id: 'orders', title: 'Orders today', ui }))).toContain('closed the card');
}, 30_000);
