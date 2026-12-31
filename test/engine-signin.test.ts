// A session whose engine lost its sign-in: one card in the chat, no raw error, and the unanswered message is sent again after the sign-in.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { engineEnv, engineHost, ENGINES, until } from './_engine-host.js';
import { tmpDir } from './_tmp.js';
import { codexSignedOut, geminiSignedOut, unansweredMessage } from '../server/engine-signin.js';

function run(body: string, prepare: (home: string) => void = () => {}): any[] {
  const dir = tmpDir('arigami-signin-');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const env = engineEnv(dir, home);
  prepare(home);
  const r = runInChild(
    `console.log=console.error;const fs=await import('node:fs');const st=await import('./server/state.ts');const cl=await import('./server/claude.js');const ac=await import('./server/accounts.js');
     const api=await import('./server/api.ts');const si=await import('./server/engine-signin.ts');await import('./server/codex.ts');await import('./server/codex-app.ts');await import('./server/gemini-acp.ts');ac.initAccounts();await si.watchSignIns();
     const LOG=process.env.REPLAY_LOG;fs.writeFileSync(LOG,'');
     const heard=(id)=>fs.readFileSync(LOG,'utf8').split('\\n').filter(Boolean).map((l)=>JSON.parse(l)).filter((e)=>e.kind==='message'&&e.session===id).map((e)=>e.text);
     const until=async(what,f)=>{const t=Date.now();while(!f()){if(Date.now()-t>12000)throw new Error('timeout '+what+' '+JSON.stringify(st.listSessions().map((s)=>cl.getChat(s.id,0))));await Bun.sleep(25);}};
     const open=(engine)=>st.createSession({engine,cwd:process.env.HOME}).id;
     const chat=(id,kind)=>cl.getChat(id,0).filter((e)=>e.kind===kind);
     const answered=(id)=>chat(id,'result').some((e)=>!e.isError);
     const codexLogin=(name)=>{const d=process.env.HOME+'/pending-'+name;fs.mkdirSync(d);fs.writeFileSync(d+'/auth.json','{"auth_mode":"chatgpt"}');return d;};
     const signedOut=(on)=>on?fs.writeFileSync(LOG+'.signed-out',''):fs.rmSync(LOG+'.signed-out');
     try{${body}}finally{cl.killAll();setTimeout(()=>process.exit(0),200);}`,
    { ...env, HOME: home, ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_SUPERVISOR: '0', ARIGAMI_FUNNEL_QUIET: '1', CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '', REPLAY_LOG: path.join(dir, 'replay.jsonl') },
    { timeout: 30_000 }
  );
  if (!r.ok) throw new Error(r.error);
  return r.out;
}
const RENEW: Record<string, string> = {
  claude: "ac.updateOAuthTokens(account,{access:'sk-ant-oat01-new',refresh:'r2',expiresAt:null})",
  codex: "ac.renewCodexAccount({id:account,pendingDir:codexLogin('again')})",
  gemini: 'ac.noteSignedIn(account)',
};

for (const engine of ENGINES)
  test(`${engine}: an expired sign-in asks in the chat, and the session continues after it`, () => {
    const [before, after] = run(
      `if('${engine}'==='claude')ac.addTokenAccount({label:'main',token:'sk-ant-oat01-old',trusted:true});
       const account=ac.getActiveId('${engine}');signedOut(true);const id=open('${engine}');
       cl.sendMessage(id,'build it');await until('the card',()=>chat(id,'setup').length);await Bun.sleep(300);
       cl.sendMessage(id,'and test it');await until('the second turn',()=>chat(id,'user').length===2&&st.getSession(id).claude.state==='idle');await Bun.sleep(300);
       const s=st.getSession(id).claude;emit({cards:chat(id,'setup').map((e)=>e.signIn),mine:chat(id,'setup')[0].signIn.accountId===account,errors:chat(id,'error').length,asks:s.setupRequest.signIn,state:s.state});
       signedOut(false);${RENEW[engine]};await until('the answer',()=>answered(id));
       emit({users:chat(id,'user').map((e)=>e.text),last:heard(id).at(-1),card:chat(id,'setup-update').at(-1).state,asks:st.getSession(id).claude.setupRequest});`
    );
    expect(before).toEqual({ cards: [expect.objectContaining({ engine, renewable: engine !== 'gemini' })], mine: true, errors: 0, asks: true, state: 'idle' });
    expect(after).toMatchObject({ users: ['build it', 'and test it'], card: 'done', asks: null });
    expect(after.last).toContain('and test it');
  }, 40_000);

test('Codex without any account: the message stays in the chat, and the first sign-in sends it', () => {
  const [before, after] = run(
    `const id=open('codex');cl.sendMessage(id,'hello',[{name:'a.txt',type:'text/plain',dataBase64:'aGk='}]);await until('the card',()=>chat(id,'setup').length);
     emit({user:chat(id,'user').map((e)=>e.text),signIn:chat(id,'setup')[0].signIn,errors:chat(id,'error').length});
     ac.addCodexAccount({type:'chatgpt',pendingDir:codexLogin('first'),email:'user@example.test'});await until('the answer',()=>answered(id));emit({users:chat(id,'user').length,last:heard(id).at(-1)});`,
    (home) => fs.rmSync(path.join(home, '.codex', 'auth.json'))
  );
  expect(before).toEqual({ user: ['hello'], signIn: { engine: 'codex', accountId: null, label: null, renewable: false }, errors: 0 });
  expect(after.users).toBe(1);
  expect(after.last).toContain('hello');
  expect(after.last).toContain('a.txt');
}, 40_000);

test('a new account takes the place of the expired one, and the other sessions that waited continue too', () => {
  const [r] = run(
    `const old=ac.addTokenAccount({label:'old',token:'sk-ant-oat01-old',trusted:true}).id;signedOut(true);const ids=[open('claude'),open('claude')];
     for(const id of ids)cl.sendMessage(id,'go');await until('both cards',()=>ids.every((id)=>chat(id,'setup').length));
     signedOut(false);const now=ac.addTokenAccount({label:'new',token:'sk-ant-oat01-new',trusted:true}).id;await until('both answers',()=>ids.every(answered));
     emit({active:ac.getActiveId()===now,pinned:ids.every((id)=>{const a=st.getSession(id).claude.accountId;return !a||a===now;}),old:!!ac.getAccount(old)});`
  );
  expect(r).toEqual({ active: true, pinned: true, old: true });
}, 40_000);

test('a renewed token of another account leaves the card open', () => {
  const [r] = run(
    `const other=ac.addTokenAccount({label:'other',token:'sk-ant-oat01-other',trusted:true}).id;ac.setActive(ac.addTokenAccount({label:'main',token:'sk-ant-oat01-main',trusted:true}).id);
     await Bun.sleep(20);signedOut(true);const id=open('claude');cl.sendMessage(id,'go');await until('the card',()=>chat(id,'setup').length);
     ac.updateOAuthTokens(other,{access:'sk-ant-oat01-other2'});await Bun.sleep(300);emit(api.openSignInCards().length);`
  );
  expect(r).toBe(1);
}, 40_000);

test('the card of an expired sign-in stays open while a person starts, cancels and mistypes the new one', async () => {
  const H = await engineHost(({ dir, env }) => {
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ activeIds: { claude: 'acc_old' }, accounts: [{ id: 'acc_old', label: 'main', provider: 'claude', type: 'oauth-token', token: { v: 0, t: 'sk-ant-oat01-old' }, addedAt: '2026-01-01T00:00:00.000Z' }] }));
    return { ...env, ANTHROPIC_API_KEY: '' };
  });
  try {
    await H.during('signed-out', async () => {
      const id = await H.start('claude');
      await H.api('POST', `/sessions/${id}/message`, { text: 'go' });
      const card = async () => (await H.chat(id)).filter((e) => e.kind === 'setup' || e.kind === 'setup-update').at(-1);
      await until('the card', card);
      expect((await card()).signIn).toMatchObject({ accountId: 'acc_old', renewable: true });
      const step = async (body: object) => (await H.api('POST', '/setup/claude', { sessionId: id, accountId: 'acc_old', ...body })).json;
      const { id: login, url } = await step({ action: 'start' });
      expect(url).toContain('claude');
      await step({ action: 'poll', id: login });
      expect((await step({ action: 'code', id: login, code: 'x#other-login' })).ok).toBe(false);
      await step({ action: 'cancel', id: login });
      expect((await card()).state).toBe('pending');
    });
  } finally { await H.stop(); }
}, 60_000);

test('a token that renews itself while the card is open sends the message one time', () => {
  const [r] = run(
    `let refuse=true;globalThis.fetch=async()=>{if(refuse)return{ok:false,status:500};signedOut(false);return{ok:true,status:200,json:async()=>({access_token:'sk-ant-oat01-2',refresh_token:'r2',expires_in:28800})};};
     ac.addTokenAccount({label:'main',token:'sk-ant-oat01-1',trusted:true,refreshToken:'r1'});signedOut(true);const id=open('claude');
     cl.sendMessage(id,'one');await until('the card',()=>chat(id,'setup').length);await Bun.sleep(5200);refuse=false;
     cl.sendMessage(id,'two');await until('the answer',()=>answered(id));await Bun.sleep(2500);emit({heard:heard(id).filter((t)=>t.includes('two')).length,card:chat(id,'setup-update').at(-1).state});`
  );
  expect(r).toEqual({ heard: 1, card: 'done' });
}, 40_000);

test('unansweredMessage: only a message without an answer, on the present engine', () => {
  const user = { kind: 'user', text: 'go', attachments: [{ path: '/a' }] };
  expect(unansweredMessage([user, { kind: 'error', text: 'x' }])).toEqual({ text: 'go', attachments: [{ path: '/a' }] });
  expect(unansweredMessage([user, { kind: 'result', isError: true }])).not.toBeNull();
  expect(unansweredMessage([user, { kind: 'result', isError: false }])).toBeNull();
  expect(unansweredMessage([user, { kind: 'engine-switch' }])).toBeNull();
  expect(unansweredMessage([])).toBeNull();
});

test('only a lost sign-in counts as one', () => {
  for (const t of ['unexpected status 401 Unauthorized: Missing bearer', 'Your refresh token was already used. Please log out and sign in again.']) expect(codexSignedOut(t)).toBe(true);
  for (const t of ['stream disconnected before completion', 'model gpt-9 does not exist']) expect(codexSignedOut(t)).toBe(false);
  expect(geminiSignedOut('invalid authentication credentials (UNAUTHENTICATED)')).toBe(true);
  expect(geminiSignedOut('the model is overloaded')).toBe(false);
});
