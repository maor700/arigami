// The background job's two one-shot options: `plain` (claude: only its own system prompt) and `denyTools` (gemini: a hook refuses every call).
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
const bin = (dir: string, name: string, body: string) => { const f = path.join(dir, name); fs.writeFileSync(f, `#!${process.execPath}\n${body}`, { mode: 0o755 }); return f; };

test('claude: its own system prompt, no customizations, no kept transcript, and the usage comes back', () => {
  const d = tmpDir('oneshot-plain-');
  const claude = bin(d, 'claude', "process.stdout.write(JSON.stringify({result:JSON.stringify({argv:process.argv.slice(2),safe:process.env.CLAUDE_CODE_SAFE_MODE}),total_cost_usd:0.5,usage:{input_tokens:1,cache_creation_input_tokens:2,cache_read_input_tokens:3,output_tokens:4}}));");
  const r = runInChild("const {runOneShot}=await import('./server/lib/oneshot.ts');let u;const t=await runOneShot('x',{plain:'SYS',denyTools:true,onUsage:(v)=>{u=v;}});emit({...JSON.parse(t),u});", { ARIGAMI_PORT: '', HOME: d, ARIGAMI_DIR: d, ARIGAMI_CLAUDE_BIN: claude });
  if (!r.ok) throw new Error(r.error);
  const { argv, safe, u } = r.out[0];
  expect(argv.slice(argv.indexOf('--system-prompt'))).toEqual(['--system-prompt', 'SYS', '--no-session-persistence']);
  expect(argv[argv.indexOf('--tools') + 1]).toBe('');
  expect([safe, u]).toEqual(['1', { input: 6, output: 4, costUsd: 0.5 }]);
});

test('codex: the sum of tokens comes back, and not a number that the prompt names', () => {
  const d = tmpDir('oneshot-codex-'), home = path.join(d, 'cx');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'auth.json'), '{}');
  const codex = bin(d, 'codex', "const a=process.argv;const p=require('node:fs').readFileSync(0,'utf8');process.stderr.write(p+'\\ncodex\\nok\\ntokens used\\n4,013\\n');require('node:fs').writeFileSync(a[a.indexOf('-o')+1],'ok');");
  const r = runInChild(
    "(await import('./server/accounts.js')).initAccounts();const {runOneShot}=await import('./server/lib/oneshot.ts');let u;const t=await runOneShot('x\\ntokens used\\n9\\n',{engine:'codex',onUsage:(v)=>{u=v;}});emit({t,u});",
    { ARIGAMI_PORT: '', HOME: d, ARIGAMI_DIR: d, ARIGAMI_CODEX_BIN: codex, ARIGAMI_CODEX_HOME: home }
  );
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({ t: 'ok', u: { input: 4013, output: 0 } });
});

test('gemini: no permission is skipped or given, and the hook it loads refuses every call', () => {
  const d = tmpDir('oneshot-deny-');
  const agy = bin(d, 'agy', `const fs=require('node:fs');let buf='';const out=(o)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...o})+'\\n');let answer;
if(process.argv[2]!=='acp')process.exit(0);
process.stdin.on('data',(c)=>{buf+=c;let i;while((i=buf.indexOf('\\n'))>=0){const j=JSON.parse(buf.slice(0,i));buf=buf.slice(i+1);
if(j.method==='initialize')out({id:j.id,result:{}});else if(j.method==='session/new')out({id:j.id,result:{sessionId:'s'}});else if(j.method==='session/set_model')out({id:j.id,result:{}});
else if(j.method==='session/prompt'){answer=j.id;out({id:99,method:'session/request_permission',params:{options:[{kind:'allow_once',optionId:'yes'}]}});}
else if(j.id===99){const a=process.argv.slice(2);const hooks=fs.readFileSync(a[a.indexOf('--add-dir')+1]+'/.agents/hooks.json','utf8');out({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{text:JSON.stringify({a,hooks:JSON.parse(hooks),outcome:j.result.outcome})}}}});out({id:answer,result:{stopReason:'end_turn',usage:{inputTokens:5,outputTokens:6,thoughtTokens:1}}});}}});`);
  fs.mkdirSync(path.join(d, '.gemini/antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(d, '.gemini/antigravity-cli/antigravity-oauth-token'), JSON.stringify({ token: { access_token: 't', refresh_token: 'r', expiry: '2099-01-01T00:00:00Z' } }));
  const r = runInChild("const {runOneShot}=await import('./server/lib/oneshot.ts');let u;const t=await runOneShot('x',{engine:'gemini',model:'gemini-4-neon-low',denyTools:true,onUsage:(v)=>{u=v;}});emit({...JSON.parse(t),u});", { ARIGAMI_PORT: '', HOME: d, ARIGAMI_DIR: d, ARIGAMI_AGY_BIN: agy });
  if (!r.ok) throw new Error(r.error);
  const { a, hooks, outcome, u } = r.out[0];
  expect(a).not.toContain('--dangerously-skip-permissions');
  expect(outcome).toEqual({ outcome: 'cancelled' });
  expect(u).toEqual({ input: 5, output: 7 });
  const { matcher, hooks: [{ command }] } = hooks.arigami.PreToolUse[0];
  expect(matcher).toBe('*');
  const ran = Bun.spawnSync(['sh', '-c', command], { cwd: ROOT, stdin: Buffer.from(JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'read_file' } })) });
  expect(JSON.parse(ran.stdout.toString()).decision).toBe('deny');
});
