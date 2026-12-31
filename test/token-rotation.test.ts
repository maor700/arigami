// An access token is replaced while sessions run on it: the stub engine refuses every token but the one in `valid`, as the API does after a refresh.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

let dir: string;
const REVOKED = 'Failed to authenticate: OAuth token revoked. Set CLAUDE_CODE_OAUTH_TOKEN to a new token from `claude setup-token`, or unset it and run `claude auth login`.';

beforeAll(() => {
  dir = tmpDir('token-rotation-');
  fs.writeFileSync(
    path.join(dir, 'claude'),
    `#!/usr/bin/env bun
import fs from 'node:fs';
const short = (t) => String(t).replace('sk-ant-oat01-', '');
let token = short(process.env.CLAUDE_CODE_OAUTH_TOKEN);
fs.appendFileSync(process.env.STUB_DIR + '/spawns', token + '\\n');
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const valid = () => fs.readFileSync(process.env.STUB_DIR + '/valid', 'utf8');
async function turn(text) {
  if (text.includes('slow')) await Bun.sleep(600);
  for (let i = 0; i < 2 && token !== valid(); i++) await Bun.sleep(150);
  const ok = token === valid();
  const result = ok ? 'answered with ' + token : ${JSON.stringify(REVOKED)};
  say({ type: 'assistant', message: { model: ok ? 'claude-haiku-4-5' : '<synthetic>', content: [{ type: 'text', text: result }] } });
  say({ type: 'result', is_error: !ok, result });
}
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\\n')) >= 0; buf = buf.slice(i + 1)) {
    const j = JSON.parse(buf.slice(0, i));
    if (j.type === 'update_environment_variables' && !process.env.STUB_OLD) token = short(j.variables.CLAUDE_CODE_OAUTH_TOKEN);
    if (j.type === 'user') turn(JSON.stringify(j.message.content));
  }
});
`,
    { mode: 0o755 }
  );
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(body: string, extra: Record<string, string> = {}) {
  const stubDir = tmpDir('token-rotation-stub-');
  const r = runInChild(
    "const fs=await import('node:fs');const st=await import('./server/state.ts');const cl=await import('./server/claude.js');const ac=await import('./server/accounts.js');const oauth=await import('./server/oauth-login.js');" +
      'const D=process.env.STUB_DIR;const later=new Date(Date.now()+8*3600000).toISOString();' +
      "const add=(name)=>ac.addTokenAccount({label:name,token:'sk-ant-oat01-'+name+'-1',trusted:true,refreshToken:'refresh-'+name,expiresAt:later}).id;" +
      "const valid=(t)=>fs.writeFileSync(D+'/valid',t);const spawns=()=>fs.readFileSync(D+'/spawns','utf8').trim().split('\\n');" +
      "let refreshes=0;let refuse=false;globalThis.fetch=async()=>{refreshes++;if(refuse)return{ok:false,status:400};valid('main-2');return{ok:true,status:200,json:async()=>({access_token:'sk-ant-oat01-main-2',refresh_token:'r2',expires_in:28800})}};" +
      "const main=add('main');ac.setActive(main);valid('main-1');" +
      "const open=()=>st.createSession({engine:'claude',model:'haiku',cwd:process.cwd()}).id;" +
      'const chat=(id)=>cl.getChat(id,0).filter((e)=>e.kind!=="user").map((e)=>e.text);' +
      'const until=async(f)=>{const t=Date.now();while(!f()){if(Date.now()-t>12000)throw new Error("timeout "+JSON.stringify(st.listSessions().map((s)=>chat(s.id))));await Bun.sleep(25);}};' +
      'const answered=(id,t,n=1)=>until(()=>cl.getChat(id,0).filter((e)=>e.kind==="result"&&e.text==="answered with "+t).length>=n);' +
      `${body};cl.killAll();setTimeout(()=>process.exit(0),300);`,
    { ARIGAMI_DIR: tmpDir('token-rotation-host-'), ARIGAMI_PORT: '', ARIGAMI_FUNNEL_QUIET: '1', ARIGAMI_SUPERVISOR: '0', ARIGAMI_CLAUDE_BIN: path.join(dir, 'claude'), CLAUDE_CONFIG_DIR: path.join(dir, 'none'), STUB_DIR: stubDir, ...extra }
  );
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
}

test('a refresh reaches an idle session: its next turn works, with no restart and no error', () => {
  const out = run("const id=open();cl.sendMessage(id,'one');await answered(id,'main-1');await oauth.refreshOne(main);cl.sendMessage(id,'two');await answered(id,'main-2');emit({chat:chat(id),spawns:spawns()})");
  expect(out.spawns).toEqual(['main-1']);
  expect(out.chat.join('\n')).not.toMatch(/revoked|expired|restarted/);
}, 30_000);

test('a refresh in the middle of a turn does not break the turn', () => {
  const out = run("const id=open();cl.sendMessage(id,'slow');await until(()=>fs.existsSync(D+'/spawns'));await Bun.sleep(100);await oauth.refreshOne(main);await answered(id,'main-2');emit({chat:chat(id),spawns:spawns()})");
  expect(out.spawns).toEqual(['main-1']);
  expect(out.chat.join('\n')).not.toMatch(/revoked|expired|restarted/);
}, 30_000);

test('a session on another account keeps its own token', () => {
  const out = run("const other=add('other');const id=open();st.setClaude(id,{accountId:other});valid('other-1');cl.sendMessage(id,'one');await answered(id,'other-1');await oauth.refreshOne(main);valid('other-1');cl.sendMessage(id,'two');await answered(id,'other-1',2);emit(spawns())");
  expect(out).toEqual(['other-1']);
}, 30_000);

test('an engine that does not take the token is restarted once, and the chat does not show its error', () => {
  const out = run("const id=open();cl.sendMessage(id,'one');await answered(id,'main-1');await oauth.refreshOne(main);cl.sendMessage(id,'two');await answered(id,'main-2');emit({chat:chat(id),spawns:spawns(),refreshes})", { STUB_OLD: '1' });
  expect(out.spawns).toEqual(['main-1', 'main-2']);
  expect(out.refreshes).toBe(1);
  expect(out.chat.join('\n')).not.toContain('OAuth token revoked');
  expect(out.chat.join('\n')).toContain('restarted the session with the current token');
}, 30_000);

const ASKED = "await until(()=>st.getSession(id).claude.setupRequest);const card=cl.getChat(id,0).find((e)=>e.kind==='setup');emit({capability:card.capability,label:card.signIn.label,renewable:card.signIn.renewable,errors:cl.getChat(id,0).filter((e)=>e.kind==='error').length})";

test('when the refresh itself fails, the chat asks for a new sign-in', () => {
  const out = run("refuse=true;const id=open();valid('nobody');cl.sendMessage(id,'one');" + ASKED);
  expect(out).toEqual({ capability: 'claude', label: 'main', renewable: true, errors: 0 });
}, 30_000);

test('an account that cannot be refreshed asks for a new sign-in too', () => {
  const out = run("ac.removeAccount(main);const fixed=ac.addTokenAccount({label:'fixed',token:'sk-ant-oat01-fixed-1',trusted:true}).id;ac.setActive(fixed);const id=open();valid('nobody');cl.sendMessage(id,'one');" + ASKED);
  expect(out).toEqual({ capability: 'claude', label: 'fixed', renewable: true, errors: 0 });
}, 30_000);
