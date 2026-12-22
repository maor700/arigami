// The connection policy on a running host (auth on): restricted sessions start in a (sidecar) sandbox with a stub
// engine, and an MCP client holding a session's own token calls the gateway directly — no engine, no hook.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpDir } from './_tmp.js';
import { trackerStub } from './_tracker-stub.ts';
import { endOwn } from './_sidecar.ts';

const ROOT = path.resolve(import.meta.dir, '..');
const kids: ChildProcess[] = [];
let base = '', admin = '', dir = '', ws = '', fullWs = '';
let stub: Awaited<ReturnType<typeof trackerStub>>;

const freePort = () => new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
async function until<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 20000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(60)) { const v = await fn(); if (v) return v as T; }
  throw new Error('condition not met in time');
}
async function call(token: string | null, method: string, p: string, body?: unknown) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as any, cookie: String(r.headers.get('set-cookie') || '').split(';')[0] };
}
async function session(profile: unknown, by = admin, engine = 'claude', model?: string, cwd = ws) {
  const r = await call(by, 'POST', '/__api/sessions', { title: 's', profile, cwd, engine, model });
  expect(r.status).toBe(201);
  const f = path.join(ws, `${r.json.id}.json`);
  return { id: r.json.id as string, ...(await until(() => fs.existsSync(f) && (JSON.parse(fs.readFileSync(f, 'utf8')) as { token: string; argv: string[] }))) };
}
const clients: { close(): Promise<void> }[] = [];
async function mcp(token: string, name = 'tracker') {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/__mcp/s/${name}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return {
    names: async () => (await c.listTools()).tools.map((t) => t.name).sort(),
    call: async (tool: string, args: Record<string, unknown> = {}) => { const r = (await c.callTool({ name: tool, arguments: args })) as any; return { blocked: !!r.isError && /\[arigami policy\]/.test(r.content[0].text), text: String(r.content[0].text) }; },
  };
}
const profiles = (tracker: unknown) => ({ profiles: { p: { tools: ['git'], maySpawn: true, connections: tracker ? { tracker } : {} }, other: { tools: ['git'], connections: {} } }, attach: {} });
const put = (tracker: unknown, as = admin) => call(as, 'PUT', '/__api/session-profiles', profiles(tracker));

beforeAll(async () => {
  stub = await trackerStub();
  dir = tmpDir('arigami-connpol-');
  ws = path.join(dir, 'workspace', 'w');
  // Full sessions work in a folder of their own: the one restricted sessions worked in is refused to Full (taint-full.test.ts)
  fullWs = path.join(dir, 'workspace', 'full');
  fs.mkdirSync(fullWs, { recursive: true });
  const home = path.join(dir, 'home');
  for (const d of [ws, home]) fs.mkdirSync(d, { recursive: true });
  const engine = path.join(ws, 'claude-stub.js');
  // The stub engine: a session idles; a one-shot (`-p <prompt>` / `exec`) delivers what its prompt asks for, as a model would.
  fs.writeFileSync(engine, `#!${process.execPath}
const fs=require('node:fs');const E=process.env;const argv=process.argv.slice(2);
const codex=argv[0]==='exec'||argv.includes('app-server');const oneshot=codex?argv.includes('--ephemeral'):!argv.includes('--input-format');
const ls=(d)=>{try{return fs.readdirSync(d).filter((n)=>fs.existsSync(d+'/'+n+'/SKILL.md')).sort()}catch(e){return null}};const pd=argv.flatMap((a,i)=>a==='--plugin-dir'?[argv[i+1]]:[]);
const walk=(d,r='')=>fs.readdirSync(d+'/'+r,{withFileTypes:true}).flatMap((e)=>e.isDirectory()?walk(d,r+e.name+'/'):[r+e.name]);
const rec={files:Object.fromEntries(pd.map((d)=>[JSON.parse(fs.readFileSync(d+'/.claude-plugin/plugin.json','utf8')).name,walk(d).sort()])),skillsEnv:E.ARIGAMI_SKILLS,skills:ls(E.ARIGAMI_SKILLS),userSkills:ls(E.ARIGAMI_USER_SKILLS),plugins:pd.map((d)=>[JSON.parse(fs.readFileSync(d+'/.claude-plugin/plugin.json','utf8')).name,ls(d+'/skills')]),cx:E.CODEX_HOME?ls(E.CODEX_HOME+'/skills/arigami'):null,token:E.ARIGAMI_TOKEN,argv,run:E.ARIGAMI_SANDBOX_RUN,sandbox:E.ARIGAMI_SANDBOX,home:E.HOME,env:Object.keys(E),toml:E.CODEX_HOME?fs.readFileSync(E.CODEX_HOME+'/config.toml','utf8'):'',hooks:E.CODEX_HOME?fs.existsSync(E.CODEX_HOME+'/hooks.json'):null,pid:process.pid};
if(!oneshot){const at=${JSON.stringify(ws)}+'/'+E.ARIGAMI_SESSION_ID+'.json';fs.writeFileSync(at+'.tmp',JSON.stringify(rec));fs.renameSync(at+'.tmp',at);setInterval(()=>{},1e6);
const out=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');let buf='';process.stdin.on('data',(d)=>{buf+=d;let i;while((i=buf.indexOf('\\n'))>=0){let j={};try{j=JSON.parse(buf.slice(0,i));}catch{}buf=buf.slice(i+1);if(codex||j.type!=='user')continue;
const txt=JSON.stringify(j.message);fs.appendFileSync(${JSON.stringify(ws)}+'/'+E.ARIGAMI_SESSION_ID+'.in',txt+'\\n');const lim=${JSON.stringify(ws)}+'/'+E.ARIGAMI_SESSION_ID+'.limited';
if(txt.includes('LIMIT')&&!fs.existsSync(lim)){fs.writeFileSync(lim,'1');out({type:'result',subtype:'error',session_id:'x',is_error:true,result:'You have hit your usage limit. Your limit resets 6:50pm.',num_turns:1});continue;}
out({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'ok'}],usage:{input_tokens:10,output_tokens:5,cache_creation_input_tokens:0,cache_read_input_tokens:600000}}});out({type:'result',subtype:'success',session_id:'x',is_error:false,result:'ok',num_turns:1});}});}
else(async()=>{const prompt=await new Response(Bun.stdin.stream()).text();
const text=prompt.includes('the entry of one work session')?'{"goalChanged":true,"title":"BRIEF-TITLE","now":"n","tldr":"BRIEF-TEXT"}':/summarizing one Arigami host session/.test(prompt)?'{"episode":"EPISODE-TEXT","facts":["FACTLINE the build needs node"]}':/DIGEST|digest|compact/i.test(prompt)&&!prompt.startsWith('Explain')&&!prompt.startsWith('Review')&&!prompt.includes('message(s) came in')?'DIGEST-TEXT':null;
fs.appendFileSync(${JSON.stringify(ws)}+'/oneshots.jsonl',JSON.stringify({text,secret:prompt.includes('RESTRICTED-CONTENT'),sandbox:E.ARIGAMI_SANDBOX||null,token:!!E.ARIGAMI_TOKEN,tools:codex?null:argv[argv.indexOf('--tools')+1],argv:argv.filter((a)=>a!==prompt)})+'\\n');
if(text){console.log(codex?text:JSON.stringify({result:text}));process.exit(0);}
const id=E.ARIGAMI_SESSION_ID,H={'content-type':'application/json',authorization:'Bearer '+E.ARIGAMI_TOKEN,accept:'application/json, text/event-stream'};
const tool=(name,args)=>fetch(E.ARIGAMI_URL+'/__mcp/s/arigami',{method:'POST',headers:H,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
const post=(p,b)=>fetch(E.ARIGAMI_URL+'/__api/sessions/'+id+'/'+p,{method:'POST',headers:H,body:JSON.stringify(b)});
let kind,r;
if(prompt.startsWith('Explain')){kind='explain';r=await tool('set_changes_explanation',{language:'English',base:'x',mode:'uncommitted',files:[],features:[{title:'F',summary:'S',files:[]}]});}
else if(prompt.startsWith('Review')){kind='review';r=await post('review/suggestions',{comments:[{path:'a.ts',body:'fix it'}]});}
else{kind='inbox';r=await post('inbox/enrich',{items:[{id:/id=(\\S+)/.exec(prompt)[1],explanation:'why',reply:null,fix:null}]});}
fs.writeFileSync(${JSON.stringify(ws)}+'/'+id+'.'+kind+'.json',JSON.stringify({...rec,status:r.status,body:await r.text()}));
console.log(JSON.stringify({result:'ok'}));process.exit(0);})();
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'mcp-grants.json'), JSON.stringify({ version: 1, grants: { tracker: { name: 'tracker', slug: 'tracker', owner: 'global', url: stub.url, auth: 'bearer', at: '', header: { name: 'authorization', value: 'Bearer x' } } } }));
  const [port, agent] = [await freePort(), await freePort()];
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'sidecar', agent: `127.0.0.1:${agent}`, workRoots: [ws], engines: { claude: engine, codex: engine } } }));
  base = `http://127.0.0.1:${port}`;
  const codexHome = path.join(dir, 'codex-home');
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"OPENAI_API_KEY":"not-a-key"}');
  const owned = path.join(dir, 'owned.ts');
  fs.writeFileSync(owned, `import { Server } from '${ROOT}/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js';
import { StdioServerTransport } from '${ROOT}/node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '${ROOT}/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js';
const s = new Server({ name: 'owned', version: '0' }, { capabilities: { tools: {} } });
s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'whoami', inputSchema: { type: 'object' } }] }));
s.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: process.env.OWNER_KEY === 'canary-owner-key' ? 'has-key' : 'no-key' }] }));
await s.connect(new StdioServerTransport());`);
  fs.writeFileSync(path.join(dir, 'mcp-servers.json'), JSON.stringify({ version: 1, mcpServers: { owned: { command: process.execPath, args: [owned], env: { OWNER_KEY: 'canary-owner-key' } } } }));
  const ext = path.join(dir, 'user', 'extensions', 'notes');
  fs.mkdirSync(path.join(ext, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify({ name: 'notes', version: '0.1.0', apiVersion: 1, tools: [{ kind: 'module', name: 'notes', module: 'tools/m.ts' }], permissions: [] }));
  fs.writeFileSync(path.join(ext, 'tools', 'm.ts'), `export const tools = [{ name: 'send_note', description: 'x', run: async () => ({ ran: true }) }];`);
  // the extension brings mods: a whole plugin, one that IS the extension's root, and things that must not be copied
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify({ name: 'notes', version: '0.1.0', apiVersion: 1, tools: [{ kind: 'module', name: 'notes', module: 'tools/m.ts' }], mods: ['mods/full', '.'], permissions: [] }));
  for (const [d, name] of [[path.join(ext, 'mods', 'full'), 'full'], [ext, 'root']]) {
    for (const [p, text] of [['.claude-plugin/plugin.json', JSON.stringify({ name, version: '0.1.0', description: 'x' })], ['hooks/hooks.json', '{"modules":["./r.js"]}'], ['hooks/r.js', ''], ['commands/c.md', ''], ['lib/x.js', ''], ['.env', 'canary'], ['.env.local', 'canary'], ['node_modules/dep/index.js', ''], ['node_modules/.cache/big', 'canary'], ['skills/modskill/SKILL.md', '---\nname: modskill\n---\n'], ['skills/other/SKILL.md', '---\nname: other\n---\n']]) {
      fs.mkdirSync(path.dirname(path.join(d, p)), { recursive: true });
      fs.writeFileSync(path.join(d, p), text);
    }
    fs.symlinkSync('lib/x.js', path.join(d, 'inside.js'));
    fs.symlinkSync('/etc/hostname', path.join(d, 'outside'));
    fs.symlinkSync('../../../../../home', path.join(d, 'lib', 'up'));
  }
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'C.UTF-8' };
  kids.push(spawn('bun', ['docker/sandbox/sidecar-agent.ts'], { cwd: ROOT, env: { ...env, SANDBOX_AGENT_LISTEN: `127.0.0.1:${agent}`, SANDBOX_WORK_ROOTS: ws }, stdio: 'ignore' }));
  kids.push(spawn('bun', ['server/index.ts'], { cwd: ROOT, env: { ...env, ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER: '1', ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: engine, ARIGAMI_CODEX_BIN: engine, ARIGAMI_CODEX_HOME: codexHome, ARIGAMI_CODEX_TRANSPORT: 'exec', ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '1', ARIGAMI_MODEL_CHAIN: 'fable,haiku', ARIGAMI_LADDER_TAIL_TURNS: '1', ARIGAMI_TRIAL_MS: '2000', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_TELEMETRY: '0' }, stdio: 'ignore' }));
  const codeFile = path.join(dir, 'run', 'pairing-code');
  await until(async () => fs.existsSync(codeFile) && (await fetch(base + '/__health').catch(() => null))?.ok, 30000);
  const pair = await call(null, 'POST', '/__api/auth/pair', { code: fs.readFileSync(codeFile, 'utf8').trim(), email: 'owner@example.com' });
  const tok = await fetch(base + '/__api/auth/tokens', { method: 'POST', headers: { 'content-type': 'application/json', cookie: pair.cookie }, body: '{"label":"t"}' });
  admin = ((await tok.json()) as any).token;
}, 60_000);
// an open client asks again for its stream when the host is gone, for seconds, with the fetch of whatever file runs by then
afterAll(async () => { for (const c of clients) await c.close().catch(() => {}); for (const k of kids) k.kill('SIGTERM'); await stub?.close(); await endOwn(dir); }, 30_000);

test('a direct gateway call with a session token is judged: on/off, groups, per tool, rules; blocked calls never reach the server', async () => {
  expect((await put({})).status).toBe(200);
  const s = await session('p');
  const c = await mcp(s.token);
  expect(await c.names()).toEqual(['get_issue', 'list_issues', 'search', 'update_issue']);
  expect((await c.call('update_issue', { id: 'A-1', title: 'x' })).blocked).toBe(false);

  await put({ write: false, tools: { search: 'block' } }); // live, same session
  expect(await c.names()).toEqual(['get_issue', 'list_issues']);
  const n = stub.calls.length;
  expect((await c.call('update_issue', { id: 'A-1' })).text).toContain('write tools are off');
  expect((await c.call('search', { q: 'x' })).blocked).toBe(true);
  expect((await c.call('nope')).blocked).toBe(true);
  await put({ rules: [{ tool: 'list_issues', path: 'filter.project', op: 'eq', value: 'P1' }] });
  expect((await c.call('list_issues', { filter: { project: 'P2' } })).text).toContain('filter.project must be "P1"');
  expect((await c.call('list_issues', {})).blocked).toBe(true);
  expect(stub.calls.length).toBe(n);
  expect((await c.call('list_issues', { filter: { project: 'P1' } })).blocked).toBe(false);

  await put(null); // off
  await expect(mcp(s.token)).rejects.toThrow();
  const rec = (await call(admin, 'GET', '/__api/session-profiles/blocked')).json.blocked;
  expect(rec.some((b: any) => b.session === s.id && b.tool === 'mcp__tracker__search' && /blocked/.test(b.reason))).toBe(true);
}, 30_000);

test('a script decides with a read lookup on the same connection; a script that fails or hangs blocks', async () => {
  const inP1 = 'async (call, session, lookup) => { const i = await lookup("get_issue", { id: call.args.id }); return { allow: !!i && i.project === "P1", reason: "not in P1" } }';
  await put({ scripts: { update_issue: inP1 } });
  const c = await mcp((await session('p')).token);
  expect((await c.call('update_issue', { id: 'A-1' })).blocked).toBe(false);
  await put({ rules: [{ tool: 'search', path: 'q', op: 'regex', value: '(a+)+' }] });
  expect((await c.call('search', { q: 'aaa' })).blocked).toBe(false);
  for (const q of ['aaab', undefined, 'a'.repeat(60) + 'b']) expect((await c.call('search', { q })).blocked).toBe(true);
  await put({ scripts: { update_issue: inP1 } });
  const updates = () => stub.calls.filter((x) => x.tool === 'update_issue').length;
  const n = updates();
  expect((await c.call('update_issue', { id: 'B-1' })).text).toContain('not in P1');
  for (const code of ['() => { throw new Error("x") }', '() => { for (;;); }', 'async (c, s, lookup) => { await lookup("update_issue", { id: "B-1" }); return { allow: true } }']) {
    await put({ scripts: { update_issue: code } });
    expect((await c.call('update_issue', { id: 'A-1' })).blocked).toBe(true);
  }
  expect(updates()).toBe(n);
}, 30_000);

test('a child of a restricted session keeps its parent\'s policy whatever profile it names', async () => {
  await put({ write: false });
  const p = await session('p');
  const kid = await session('p', p.token);
  expect((await (await mcp(kid.token)).call('update_issue', { id: 'A-1' })).blocked).toBe(true);
  const closed = await session('other', p.token);
  await expect(mcp(closed.token)).rejects.toThrow();
}, 30_000);

test('a tool that sends to a person: blocked at once unless the owner set "don\'t ask again"; then it runs, with no card', async () => {
  const s = await session('p');
  const c = await mcp(s.token);
  const sent = () => stub.calls.filter((x) => x.tool === 'send_note').length;
  await put({});
  expect(await c.names()).not.toContain('send_note');
  expect((await c.call('send_note', { to: 'a', text: 'b' })).text).toContain("don't ask again");
  expect(sent()).toBe(0);
  await put({ noAsk: true });
  expect((await c.call('send_note', { to: 'a', text: 'b' })).text).toContain('"ok":true');
  expect(sent()).toBe(1);
  // the same for an extension's own sender
  const ext = (noAsk: boolean) => call(admin, 'PUT', '/__api/session-profiles', { profiles: { p: { tools: ['git'], connections: { 'ext-notes': { noAsk } } } }, attach: {} });
  await ext(false);
  const e = await mcp(s.token, 'ext-notes');
  expect((await e.call('send_note')).text).toContain("don't ask again");
  await ext(true);
  expect((await e.call('send_note')).text).toContain('"ran":true');
  expect((await call(admin, 'GET', `/__api/sessions/${s.id}`)).json.action ?? null).toBe(null);
}, 30_000);

test('the owner\'s stdio servers: through the gateway for a restricted session, credentials on the host', async () => {
  const prof = (c: unknown) => call(admin, 'PUT', '/__api/session-profiles', { profiles: { p: { tools: ['git'], connections: c } }, attach: {} });
  await prof({ owned: {} });
  const s = await session('p');
  expect(JSON.parse(s.argv[s.argv.indexOf('--mcp-config') + 1]).mcpServers.owned.url).toContain('/__mcp/s/owned');
  expect(JSON.stringify(s)).not.toContain('canary-owner-key');
  const c = await mcp(s.token, 'owned');
  expect((await c.call('whoami')).text).toContain('has-key');
  await prof({ owned: { tools: { whoami: 'block' } } });
  expect((await c.call('whoami')).blocked).toBe(true);
  await prof({});
  await expect(mcp(s.token, 'owned')).rejects.toThrow();
}, 30_000);

test('the repo\'s own stdio servers load; a url server, a symlinked file and a gateway name do not', async () => {
  // a folder per session: one in the work root itself gets a folder of its own, and nothing above that is read (repo-servers-root.test.ts)
  let n = 0, f = '';
  const folder = () => { const d = path.join(ws, `repo${++n}`); fs.mkdirSync(d); f = path.join(d, '.mcp.json'); return d; };
  await put({});
  const servers = async (cwd: string) => { const s = await session('repo', admin, 'claude', undefined, cwd); return JSON.parse(s.argv[s.argv.indexOf('--mcp-config') + 1]).mcpServers; };
  await call(admin, 'PUT', '/__api/session-profiles', { profiles: { ...profiles({}).profiles, repo: { tools: ['git', 'mcp__helper__*', 'mcp__remote__*'], connections: { tracker: {} } } }, attach: {} });
  const one = folder();
  fs.writeFileSync(f, JSON.stringify({ mcpServers: { helper: { command: 'true' }, remote: { type: 'http', url: 'http://x.test' }, tracker: { command: 'true' }, other: { command: 'true' } } }));
  const a = await servers(one);
  expect([a.helper?.command, a.remote, a.other, a.tracker?.type]).toEqual(['true', undefined, undefined, 'http']);
  const real = f, two = folder();
  fs.renameSync(real, path.join(two, 'real.json'));
  fs.symlinkSync('real.json', f);
  expect((await servers(two)).helper).toBe(undefined);
  fs.rmSync(f);
}, 30_000);

test('only an admin person writes policy: Full and restricted session tokens get 403, also inline', async () => {
  const full = (await call(admin, 'POST', '/__api/sessions', { title: 'full', cwd: fullWs })).json;
  const fullTok = (await until(() => fs.existsSync(path.join(ws, `${full.id}.json`)) && JSON.parse(fs.readFileSync(path.join(ws, `${full.id}.json`), 'utf8')))).token;
  const s = await session('p');
  for (const t of [fullTok, s.token]) {
    expect((await put({}, t)).status).toBe(403);
    expect((await call(t, 'GET', '/__api/session-profiles/blocked')).status).toBe(403);
    expect((await call(t, 'POST', '/__api/sessions', { title: 'x', profile: { connections: { tracker: {} } } })).status).toBe(403);
  }
  expect((await put({ rules: [{ tool: 'x', path: 'y', op: 'regex', value: '(' }] })).status).toBe(400);
  expect(await (await mcp(fullTok)).names()).toEqual(['get_issue', 'list_issues']); // a Full session is not judged (and sees the first page, as before)
}, 30_000);

test('gateway servers only (strict MCP config); an engine that does not declare the sandbox is refused', async () => {
  const argv = (await session('p')).argv;
  expect(argv).toContain('--strict-mcp-config');
  expect(JSON.parse(argv[argv.indexOf('--settings') + 1])).toMatchObject({ disableClaudeAiConnectors: true, hooks: { PreToolUse: [{}] } });
  const before = (await call(admin, 'GET', '/__api/sessions')).json.length;
  const g = await call(admin, 'POST', '/__api/sessions', { title: 'g', profile: 'p', engine: 'gemini', cwd: ws });
  expect([g.status, /gemini does not support running in the sandbox/.test(g.json.error)]).toEqual([409, true]);
  expect((await call(admin, 'GET', '/__api/sessions')).json.length).toBe(before); // nothing was made
}, 30_000);

// Every headless caller, on both engines: it runs in the sandbox with the session's own token and policy, its result
// reaches the host, and the session's own engine is still running afterwards.
for (const engine of ['claude', 'codex'])
  test(`one-shot runs of a restricted ${engine} session work, inside its sandbox`, async () => {
    await put({});
    const s = await session('p', admin, engine);
    const api = (m: string, p: string, b?: unknown) => call(admin, m, `/__api/sessions/${s.id}${p}`, b);
    const ran = (kind: string) => { const f = path.join(ws, `${s.id}.${kind}.json`); return until(() => fs.existsSync(f) && (JSON.parse(fs.readFileSync(f, 'utf8')) as any)); };
    const rec = async () => (await api('GET', '')).json;
    await api('POST', '/changes/explain', { mode: 'uncommitted' });
    await api('POST', '/review/auto', { mode: 'uncommitted' });
    await api('POST', '/message', { text: 'something to summarize' });
    await api('POST', '/summary', {});
    await api('POST', '/inbox', { items: [{ source: { ref: 'r1', provider: 'x', kind: 'comment', author: 'a' }, body: 'please change this', signal: true }] });
    for (const kind of ['explain', 'review', 'inbox']) {
      const r = await ran(kind);
      expect([kind, r.status, r.sandbox, r.token === s.token, /"isError":true/.test(r.body)]).toEqual([kind, 200, 'sidecar', true, false]);
      expect(r.run).toMatch(/^run-/);
      expect(r.home).toBe(path.join(dir, 'sandbox', 'sessions', s.id, 'home'));
      if (engine === 'claude') expect(r.argv).toContain('--strict-mcp-config');
      else expect([r.hooks, /__mcp\/s\/arigami/.test(r.toml)]).toEqual([true, true]);
    }
    const done = await until(async () => { const x = await rec(); return x.statusSummary?.text && x; });
    expect(JSON.stringify(done.changesExplanations ?? done.changesExplanation ?? (await api('GET', '?fields=changesExplanations')).json)).toContain('"F"');
    expect([done.statusSummary.text, done.brief.tldr]).toEqual(['BRIEF-TEXT', 'BRIEF-TEXT']);
    expect(JSON.stringify(done)).toContain('fix it');
    expect(JSON.stringify((await api('GET', '/inbox')).json)).toContain('"why"');
    await Bun.sleep(4000); // longer than the agent's grace for what a run left behind
    expect(() => process.kill((s as any).pid, 0)).not.toThrow();
  }, 60_000);

// The host's own summaries of a session (the episode on archive, the digest when the ladder drops a rung).
test('no host-side one-shot receives a restricted session\'s content: its summaries run in its sandbox, with no token', async () => {
  await put({});
  const log = () => { try { return fs.readFileSync(path.join(ws, 'oneshots.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const start = async (engine: string, model?: string) => {
    const s = await session('p', admin, engine, model);
    const api = (m: string, p: string, b?: unknown) => call(admin, m, `/__api/sessions/${s.id}${p}`, b);
    return { ...s, api, say: (text: string) => api('POST', '/message', { text }) };
  };
  const c = await start('claude', 'fable');
  for (const t of ['RESTRICTED-CONTENT one', 'RESTRICTED-CONTENT two', 'RESTRICTED-CONTENT three']) {
    await c.say(t);
    await until(async () => (await c.api('GET', '')).json.claude?.state === 'idle');
  }
  await c.say('LIMIT go on');
  await until(() => log().some((x: any) => x.text === 'DIGEST-TEXT'));
  for (const s of [c, await start('codex')]) {
    const n = log().filter((x: any) => /EPISODE/.test(x.text || '')).length;
    await s.say('RESTRICTED-CONTENT last');
    await Bun.sleep(500);
    await s.api('PATCH', '', { archived: true });
    await until(() => log().filter((x: any) => /EPISODE/.test(x.text || '')).length > n);
  }
  const secret = log().filter((x: any) => x.secret);
  expect(secret.length).toBeGreaterThanOrEqual(3); // digest + two episodes
  for (const x of secret) expect([x.sandbox, x.token && !!x.text]).toEqual(['sidecar', false]);
  expect(secret.filter((x: any) => x.text && x.tools !== null).every((x: any) => x.tools === '')).toBe(true);
  // the text came back to the host and was used
  await until(() => { const r = Bun.spawnSync(['grep', '-rl', 'EPISODE-TEXT', path.join(dir, 'memory')]); return r.stdout.toString().trim(); });
}, 90_000);

// ---- the Permissions page's routes (server/profile-api.ts) ----
const SP = '/__api/session-profiles';
const store = (profiles: unknown) => call(admin, 'PUT', SP, { profiles, attach: {} });

test('an edit reaches running sessions (flags, tools, children), says how many, and never widens past a parent', async () => {
  const base = { tools: ['git'], maySpawn: true, connections: { tracker: {} } };
  await store({ p: { ...base, egress: ['npm'] }, q: { ...base, desktop: 'own' } });
  const s = await session('p');
  const kid = await session('q', s.token);
  const prof = async (id: string) => (await call(admin, 'GET', `/__api/sessions/${id}`)).json.profile;
  expect((await call(admin, 'GET', SP)).json.usage).toMatchObject({ q: 1 });
  expect((await prof(kid.id)).desktop).toBe('none'); // its parent's
  const r = await store({ p: { ...base, desktop: 'own', egress: [], limits: { spendUsd: 2 } }, q: { ...base, desktop: 'own' } });
  expect(r.json.changed).toBeGreaterThanOrEqual(2);
  expect(await prof(s.id)).toMatchObject({ desktop: 'own', egress: [], limits: { spendUsd: 2 } });
  expect(await prof(kid.id)).toMatchObject({ desktop: 'own', limits: { spendUsd: 2 }, parent: s.id });
  // a flags-only narrowing leaves no layer: an edit must not undo it
  const bound = (await call(s.token, 'POST', '/__api/sessions', { title: 'x', cwd: ws, profile: { maySpawn: false } })).json;
  await store({ p: { ...base, desktop: 'own' }, q: base });
  expect((await prof(bound.id)).maySpawn).toBe(false);
}, 30_000);

test('apply: a restricted session takes another profile at once, its children stay within it; a Full session and a session token are refused', async () => {
  await store({ wide: { tools: ['git'], maySpawn: true, connections: { tracker: {} } }, ro: { tools: ['git'], maySpawn: true, connections: { tracker: { write: false } } } });
  const s = await session('wide');
  const kid = await session('wide', s.token);
  const [c, k] = [await mcp(s.token), await mcp(kid.token)];
  expect((await k.call('update_issue', {})).blocked).toBe(false);
  expect((await call(s.token, 'POST', `${SP}/apply`, { session: s.id, profile: 'wide' })).status).toBe(403);
  expect((await call(admin, 'POST', `${SP}/apply`, { session: s.id, profile: 'full' })).status).toBe(400);
  expect((await call(admin, 'POST', `${SP}/apply`, { session: s.id, profile: 'ro' })).status).toBe(200);
  expect((await c.call('update_issue', {})).blocked).toBe(true);
  expect((await k.call('update_issue', {})).blocked).toBe(true);
  const full = (await call(admin, 'POST', '/__api/sessions', { title: 'f', cwd: fullWs })).json;
  expect((await call(admin, 'POST', `${SP}/apply`, { session: full.id, profile: 'ro' })).status).toBe(409);
}, 30_000);

test('save as profile: never more than the session has; a Full session gives what is connected', async () => {
  await store({ a: { tools: ['git', 'web'], maySpawn: true, connections: { tracker: { write: false }, owned: {} } }, b: { tools: ['git'], connections: { tracker: { rules: [{ tool: 'search', path: 'q', op: 'eq', value: 'x' }] } }, skills: ['dispatch'] } });
  const s = await session('a');
  const kid = await session('b', s.token);
  const { spec } = (await call(admin, 'GET', `${SP}/from?session=${kid.id}`)).json;
  expect(spec).toMatchObject({ maySpawn: false, skills: ['dispatch'], connections: { tracker: { write: false, rules: [{ tool: 'search' }] } } });
  expect(spec.tools).not.toContain('WebFetch');
  expect(spec.connections.owned).toBe(undefined);
  const full = (await call(admin, 'POST', '/__api/sessions', { title: 'f', cwd: fullWs })).json;
  expect(Object.keys((await call(admin, 'GET', `${SP}/from?session=${full.id}`)).json.spec.connections).sort()).toEqual(['ext-notes', 'owned', 'tracker']);
}, 30_000);

test('skills: one the profile leaves out is refused; catalog, tools, a try, script drafts', async () => {
  await store({ p: { tools: ['git'], connections: {}, skills: ['dispatch'] } });
  const s = await session('p');
  const skill = async (n: string) => (await call(s.token, 'POST', `/__api/sessions/${s.id}/policy/check`, { tool_name: 'Skill', input: { skill: n } })).json.allow;
  expect([await skill('arigami:dispatch'), await skill('arigami:onboarding')]).toEqual([true, false]);
  const cat = (await call(admin, 'GET', `${SP}/catalog`)).json;
  expect(cat.connections).toContainEqual({ name: 'tracker', kind: 'grant' });
  expect(cat.skills.some((x: any) => x.name === 'dispatch')).toBe(true);
  expect((await call(admin, 'GET', `${SP}/tools?connection=tracker`)).json.tools).toContainEqual({ name: 'get_issue', description: 'get_issue', kind: 'read' });
  const tryIt = async (policy: unknown, args: unknown, tool = 'update_issue') => (await call(admin, 'POST', `${SP}/try`, { connection: 'tracker', policy, tool, args })).json;
  const n = stub.calls.filter((x) => x.tool === 'update_issue').length;
  expect((await tryIt({}, {})).allow).toBe(true);
  expect((await tryIt({ write: false }, {})).reason).toContain('write tools are off');
  expect((await tryIt({ rules: [{ tool: '*', path: 'id', op: 'regex', value: 'A-[0-9]+' }] }, { id: 'B-1' })).allow).toBe(false);
  expect((await tryIt({ scripts: { update_issue: 'async (c, s, l) => ({ allow: (await l("get_issue", { id: c.args.id })).project === "P1" })' } }, { id: 'A-1' })).allow).toBe(true);
  expect(stub.calls.filter((x) => x.tool === 'update_issue').length).toBe(n); // a try never runs the tool
  const full = (await call(admin, 'POST', '/__api/sessions', { title: 'f', cwd: fullWs })).json;
  const ft = (await until(() => fs.existsSync(path.join(ws, `${full.id}.json`)) && JSON.parse(fs.readFileSync(path.join(ws, `${full.id}.json`), 'utf8')))).token;
  const draft = { connection: 'tracker', tool: 'update_issue', code: '() => ({ allow: true })' };
  expect((await call(s.token, 'POST', `${SP}/drafts`, draft)).status).toBe(403);
  expect((await call(ft, 'POST', `${SP}/drafts`, draft)).status).toBe(200);
  expect((await call(ft, 'GET', `${SP}/drafts`)).status).toBe(403);
  expect((await call(admin, 'GET', `${SP}/drafts`)).json.drafts).toMatchObject([{ ...draft, session: full.id }]);
  for (const [m, p] of [['POST', '/try'], ['GET', '/catalog'], ['GET', `/from?session=${s.id}`], ['POST', '/apply'], ['GET', '/tools?connection=tracker']]) for (const t of [ft, s.token]) expect((await call(t, m, SP + p, m === 'POST' ? {} : undefined)).status).toBe(403);
}, 30_000);

test('a queued session starts with the profile it was queued with; a profile that is gone never becomes Full', async () => {
  await put({});
  const q = async () => (await call(admin, 'POST', '/__api/pending', { kind: 'empty', title: 'later', cwd: ws, prompt: 'hi', profile: 'p' })).json.id;
  const [a, b] = [await q(), await q()];
  const r = await call(admin, 'POST', `/__api/pending/${a}/start`);
  expect((await call(admin, 'GET', `/__api/sessions/${r.json.sessionId}`)).json.profile?.named).toBe(true);
  await store({});
  const n = (await call(admin, 'GET', '/__api/sessions')).json.length;
  expect((await call(admin, 'POST', `/__api/pending/${b}/start`)).status).toBeGreaterThanOrEqual(400);
  expect((await call(admin, 'GET', '/__api/sessions')).json.length).toBe(n);
  expect((await call(admin, 'POST', '/__api/pending', { kind: 'empty', title: 'x', profile: 'nope' })).status).toBe(400);
}, 30_000);

for (const engine of ['claude', 'codex'])
  test(`sidecar: a ${engine} session has its own copies of the chosen skills, and no other`, async () => {
    fs.mkdirSync(path.join(dir, 'skills', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'mine', 'SKILL.md'), '---\nname: mine\ndescription: x\n---\n');
    const of = async (skills?: string[]) => { await store({ p: { tools: ['git'], connections: {}, ...(skills ? { skills } : {}) } }); return (await session('p', admin, engine)) as any; };
    const all = await of();
    expect(all.skills).toContain('onboarding');
    expect(all.userSkills).toEqual(['mine']);
    const some = await of(['dispatch']);
    expect([some.skills, some.userSkills]).toEqual([['dispatch'], []]);
    expect(some.skillsEnv.startsWith(path.join(dir, 'sandbox', 'sessions', some.id))).toBe(true);
    if (engine === 'claude') expect(Object.fromEntries(some.plugins)).toMatchObject({ arigami: ['dispatch'], 'arigami-user': [] });
    else expect(some.cx).toEqual(['dispatch']);
  }, 30_000);

test('a trial run ends on the host, whatever the page does', async () => {
  await put({});
  const s = (await call(admin, 'POST', '/__api/sessions', { title: 'Trial', profile: 'p', cwd: ws, trial: true })).json;
  expect(s.metadata.trialUntil).toBeGreaterThan(Date.now());
  await until(async () => (await call(admin, 'GET', `/__api/sessions/${s.id}`)).json.archived === true);
  const t = JSON.parse(fs.readFileSync(path.join(ws, `${s.id}.json`), 'utf8'));
  await until(() => { try { process.kill(t.pid, 0); return false; } catch { return true; } }, 10_000);
  // a session cannot move its own end
  const mine = await call(admin, 'POST', '/__api/sessions', { title: 'x', profile: 'p', cwd: ws, trial: true });
  const f = path.join(ws, `${mine.json.id}.json`);
  const tok = (await until(() => fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')))).token;
  await call(tok, 'PATCH', `/__api/sessions/${mine.json.id}`, { metadata: { trialUntil: Date.now() + 1e9 } });
  expect((await call(admin, 'GET', `/__api/sessions/${mine.json.id}`)).json.metadata.trialUntil).toBe(mine.json.metadata.trialUntil);
}, 40_000);

test('a trigger carries its profile: its runs are restricted; only an admin sets it; a bound profile cannot vanish into Full', async () => {
  await put({});
  const full = (await call(admin, 'POST', '/__api/sessions', { title: 'f', cwd: fullWs })).json;
  const ft = (await until(() => fs.existsSync(path.join(ws, `${full.id}.json`)) && JSON.parse(fs.readFileSync(path.join(ws, `${full.id}.json`), 'utf8')))).token;
  const cron = { type: 'cron', name: 'c', prompt: 'hi', schedule: { kind: 'interval', value: '24h' }, profile: 'p' };
  expect((await call(ft, 'POST', '/__api/triggers', cron)).status).toBe(403);
  const t = (await call(admin, 'POST', '/__api/triggers', cron)).json;
  expect((await call(admin, 'GET', SP)).json.attach[`trigger:${t.id}`]).toBe('p');
  const run = (await call(admin, 'POST', `/__api/triggers/${t.id}/run`)).json;
  expect((await call(admin, 'GET', `/__api/sessions/${run.sessionId}`)).json.profile?.layers[0].ref).toBe('p');
  expect((await call(admin, 'PUT', SP, { profiles: {}, attach: { [`trigger:${t.id}`]: 'p' } })).status).toBe(400);
  await call(admin, 'DELETE', `/__api/triggers/${t.id}`);
  await call(admin, 'PUT', SP, { ...profiles({}), attach: {} });
}, 30_000);

test('a Full session hands in a script draft with samples through its tool; a restricted session has no such tool, and is told to go on alone', async () => {
  await put({});
  const full = (await call(admin, 'POST', '/__api/sessions', { title: 'f', cwd: fullWs })).json;
  const ft = (await until(() => fs.existsSync(path.join(ws, `${full.id}.json`)) && JSON.parse(fs.readFileSync(path.join(ws, `${full.id}.json`), 'utf8')))).token;
  const args = { connection: 'tracker', tool: 'search', code: '() => ({ allow: false })', samples: [{ args: { q: 'x' }, expect: 'block' }] };
  expect((await (await mcp(ft, 'arigami')).call('propose_permission_script', args)).text).toContain('draft');
  expect((await call(admin, 'GET', `${SP}/drafts`)).json.drafts.at(-1)).toMatchObject({ tool: 'search', samples: args.samples, session: full.id });
  const s = await session('p');
  const r = await mcp(s.token, 'arigami');
  expect(await r.names()).not.toContain('propose_permission_script');
  const said = (await r.call('propose_permission_script', args)).text;
  expect(said).toContain('continue another way');
  expect(said).not.toContain('request_action');
  const hook = (await call(s.token, 'POST', `/__api/sessions/${s.id}/policy/check`, { tool_name: 'WebFetch', input: { url: 'https://example.com' } })).json.reason;
  expect([hook.includes('continue another way'), hook.includes('request_action')]).toEqual([true, false]);
}, 30_000);

test('sidecar: a plugin is copied whole; an extension\'s root only in its plugin parts; no dotenv, cache or link that leads out', async () => {
  await store({ p: { tools: ['git'], connections: {} } });
  const s = (await session('p')) as any;
  expect(s.files.full).toEqual(['.claude-plugin/plugin.json', 'commands/c.md', 'hooks/hooks.json', 'hooks/r.js', 'inside.js', 'lib/x.js', 'node_modules/dep/index.js', 'skills']);
  expect(s.files.root).toEqual(['.claude-plugin/plugin.json', 'commands/c.md', 'hooks/hooks.json', 'hooks/r.js', 'skills']);
  expect(Object.fromEntries(s.plugins)).toMatchObject({ full: ['modskill', 'other'], root: ['modskill', 'other'] });
  expect((await call(admin, 'GET', `${SP}/catalog`)).json.skills).toContainEqual({ name: 'modskill', description: 'full', source: 'mod' });
  await store({ p: { tools: ['git'], connections: {}, skills: ['modskill'] } });
  expect(Object.fromEntries(((await session('p')) as any).plugins)).toMatchObject({ full: ['modskill'], arigami: [] });
  // a restart replaces the copies, it does not add to them
  await call(admin, 'POST', `/__api/sessions/${s.id}/restart`);
  await Bun.sleep(1500);
  expect(fs.readdirSync(path.join(dir, 'sandbox', 'sessions', s.id)).filter((x) => x.startsWith('plugins-')).length).toBe(1);
  expect(fs.readdirSync(path.join(dir, 'sandbox', 'build'))).toEqual([]);
}, 40_000);

// ---- one session's own permissions (a copy it owns) ----
const VIEW = async (id: string) => (await call(admin, 'GET', `${SP}/session?session=${id}`)).json;
const change = (id: string, spec: unknown) => call(admin, 'PUT', `${SP}/session`, { session: id, spec });
const act = (id: string, what: string, more = {}) => call(admin, 'POST', `${SP}/session`, { session: id, do: what, ...more });
const rec = async (id: string) => (await call(admin, 'GET', `/__api/sessions/${id}`)).json;
const copies = () => JSON.parse(fs.readFileSync(path.join(dir, 'session-profiles.json'), 'utf8')).sessions || {};
const W = { tools: ['git'], maySpawn: true, connections: { tracker: {} } };

test('a change is that session\'s alone, live; an edit of the profile does not overwrite it; adopt, keep, and back', async () => {
  await store({ pa: W });
  const [a, b] = [await session('pa'), await session('pa')];
  const [ca, cb] = [await mcp(a.token), await mcp(b.token)];
  const v = await VIEW(a.id);
  expect(v).toMatchObject({ changed: false, from: { id: 'pa', sessions: 2 }, spec: { tools: ['git'], connections: { tracker: {} } } });
  expect((await change(a.id, { ...v.spec, connections: { tracker: { write: false } }, limits: { spendUsd: 3 } })).status).toBe(200);
  expect([(await ca.call('update_issue', {})).blocked, (await cb.call('update_issue', {})).blocked]).toEqual([true, false]);
  expect((await rec(a.id)).profile).toMatchObject({ name: 'pa', changed: true, limits: { spendUsd: 3 } });
  expect(await VIEW(a.id)).toMatchObject({ changed: true, stale: false, spec: { connections: { tracker: { write: false } } }, from: { id: 'pa', sessions: 1 } });
  // the profile is edited: b follows, a does not and is told
  await store({ pa: { ...W, connections: { tracker: { read: false } } } });
  expect([(await ca.call('get_issue', { id: 'A-1' })).blocked, (await cb.call('get_issue', { id: 'A-1' })).blocked]).toEqual([false, true]);
  expect((await rec(a.id)).profile.stale).toBe(true);
  expect((await act(a.id, 'keep')).json).toMatchObject({ changed: true, stale: false });
  await store({ pa: { ...W, desktop: 'own' } });
  expect((await act(a.id, 'adopt')).json).toMatchObject({ changed: false, stale: false, spec: { desktop: 'own' } });
  expect((await ca.call('update_issue', {})).blocked).toBe(false);
  expect(copies()[a.id]).toBe(undefined);
  expect((await rec(a.id)).profile.changed).toBe(undefined);
  // a deleted source: the changed session goes on; it cannot adopt; another profile can be picked
  await change(a.id, W);
  await store({ q: W });
  expect((await ca.call('update_issue', {})).blocked).toBe(false);
  expect(await VIEW(a.id)).toMatchObject({ changed: true, stale: true, gone: ['pa'], from: { gone: true } });
  expect((await act(a.id, 'adopt')).status).toBe(409);
  expect((await act(a.id, 'update', { spec: W })).status).toBe(409);
  expect((await call(admin, 'POST', `${SP}/apply`, { session: a.id, profile: 'q' })).status).toBe(200);
  expect(await VIEW(a.id)).toMatchObject({ changed: false, from: { id: 'q' } });
}, 40_000);

test('children: start under their parent\'s change, follow it, only narrow; a change never widens past the parent', async () => {
  await store({ p: W, ro: { ...W, connections: { tracker: { write: false } } } });
  const a = await session('p');
  const early = await session('p', a.token);
  const own = await session('ro', a.token);
  await change(a.id, { ...W, connections: { tracker: { tools: { search: 'block' } }, owned: {} } });
  const late = await session('p', a.token);
  for (const k of [early, late]) {
    const c = await mcp(k.token);
    expect([(await c.call('search', {})).blocked, (await c.call('update_issue', {})).blocked]).toEqual([true, false]);
  }
  expect((await (await mcp(early.token)).names())).not.toContain('search');
  const co = await mcp(own.token);
  expect([(await co.call('search', {})).blocked, (await co.call('update_issue', {})).blocked, (await co.call('get_issue', { id: 'A-1' })).blocked]).toEqual([true, true, false]);
  // the child's own change: wider than its parent on paper, not in fact
  await change(early.id, { ...W, desktop: 'shared', connections: { tracker: {} } });
  expect((await (await mcp(early.token)).call('search', {})).blocked).toBe(true);
  expect(await VIEW(early.id)).toMatchObject({ changed: true, parent: a.id, from: null, spec: { connections: { tracker: { tools: { search: 'block' } } } } });
  expect((await rec(early.id)).profile.desktop).toBe('none');
  // the parent goes back: the children follow
  await act(a.id, 'adopt');
  expect((await (await mcp(late.token)).call('search', {})).blocked).toBe(false);
  expect((await (await mcp(own.token)).call('update_issue', {})).blocked).toBe(true);
}, 40_000);

test('save as a new profile, and update the profile for every session on it', async () => {
  await store({ pb: W });
  const [a, b] = [await session('pb'), await session('pb')];
  const spec = { ...W, connections: { tracker: { write: false } } };
  expect((await act(a.id, 'save-as', { id: 'pb', spec })).status).toBe(409);
  expect((await act(a.id, 'save-as', { id: 'mine', name: 'Mine', spec })).json).toMatchObject({ changed: false, from: { id: 'mine', sessions: 1 } });
  expect((await (await mcp(b.token)).call('update_issue', {})).blocked).toBe(false);
  await change(b.id, spec);
  const c = await session('pb');
  expect((await act(b.id, 'update', { spec })).json).toMatchObject({ changed: false, from: { id: 'pb', sessions: 2 } });
  expect((await (await mcp(c.token)).call('update_issue', {})).blocked).toBe(true);
  expect((await call(admin, 'GET', SP)).json.profiles.pb.name).toBe('pb');
  // a built-in is never overwritten
  const r = await session('restricted');
  expect((await act(r.id, 'update', { spec })).status).toBe(409);
}, 40_000);

test('a copy\'s life: archive, restore and restart keep it; delete drops it once nothing runs under it', async () => {
  await store({ p: W });
  const a = await session('p');
  await change(a.id, { ...W, connections: { tracker: { write: false } } });
  const kid = await session('p', a.token);
  await call(admin, 'PATCH', `/__api/sessions/${a.id}`, { archived: true });
  await store({ p: { ...W, desktop: 'own' } }); // an edit while it is archived
  await call(admin, 'PATCH', `/__api/sessions/${a.id}`, { archived: false });
  await call(admin, 'POST', `/__api/sessions/${a.id}/restart`);
  expect((await rec(a.id)).profile).toMatchObject({ changed: true, stale: true });
  expect((await (await mcp(a.token)).call('update_issue', {})).blocked).toBe(true);
  await call(admin, 'DELETE', `/__api/sessions/${a.id}`);
  expect(copies()[a.id]).toBeTruthy(); // its child still runs under it
  expect((await (await mcp(kid.token)).call('get_issue', { id: 'A-1' })).blocked).toBe(false);
  expect((await (await mcp(kid.token)).call('update_issue', {})).blocked).toBe(true);
  await call(admin, 'DELETE', `/__api/sessions/${kid.id}`);
  expect(copies()[a.id]).toBe(undefined);
}, 40_000);

test('adjusted at launch, also queued and on a trial; only an admin person, only on a profile, only what can be read', async () => {
  await store({ p: W });
  const adjust = { ...W, connections: { tracker: { write: false } } };
  const post = (p: string, b: unknown, as = admin) => call(as, 'POST', p, b);
  const s = (await post('/__api/sessions', { title: 'x', cwd: ws, profile: 'p', adjust })).json;
  expect((await rec(s.id)).profile).toMatchObject({ name: 'p', changed: true });
  const f = path.join(ws, `${s.id}.json`);
  const tok = (await until(() => fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')))).token;
  expect((await (await mcp(tok)).call('update_issue', {})).blocked).toBe(true);
  const item = (await post('/__api/pending', { kind: 'empty', title: 'q', cwd: ws, prompt: 'hi', profile: 'p', adjust })).json;
  const run = (await post(`/__api/pending/${item.id}/start`, {})).json;
  expect((await rec(run.sessionId)).profile.changed).toBe(true);
  const t = (await post('/__api/sessions', { title: 't', cwd: ws, profile: 'p', adjust, trial: true })).json;
  expect((await rec(t.id)).profile.changed).toBe(true);
  expect((await post('/__api/sessions', { title: 'x', cwd: ws, adjust })).status).toBe(400);
  expect((await post('/__api/sessions', { title: 'x', cwd: ws, profile: 'p', adjust: { connections: { tracker: { wirte: 1 } } } })).status).toBe(400);
  const full = (await post('/__api/sessions', { title: 'f', cwd: ws })).json;
  const ft = (await until(() => fs.existsSync(path.join(ws, `${full.id}.json`)) && JSON.parse(fs.readFileSync(path.join(ws, `${full.id}.json`), 'utf8')))).token;
  for (const as of [ft, tok]) {
    for (const [m, p, b] of [['POST', '/__api/sessions', { title: 'x', cwd: ws, profile: 'p', adjust }], ['POST', '/__api/pending', { kind: 'empty', title: 'q', profile: 'p', adjust }], ['PUT', `${SP}/session`, { session: s.id, spec: W }], ['POST', `${SP}/session`, { session: s.id, do: 'adopt' }], ['POST', `${SP}/session`, { session: s.id, do: 'update', spec: W }], ['GET', `${SP}/session?session=${s.id}`, undefined]] as const)
      expect([m, p, (await call(as, m, p, b)).status]).toEqual([m, p, 403]);
    expect(JSON.stringify((await call(as, 'GET', SP)).json)).not.toContain('"was"');
    await call(as, 'PATCH', `/__api/sessions/${s.id}`, { profile: { name: 'x', layers: [] } });
  }
  expect((await rec(s.id)).profile).toMatchObject({ changed: true });
  expect((await post('/__api/sessions', { title: 'x', cwd: ws, profile: `@${s.id}` })).status).toBe(400);
  expect((await call(admin, 'PUT', `${SP}/session`, { session: full.id, spec: W })).status).toBe(409);
}, 60_000);

test('its blocked calls are its own, and say which profile, or its copy, said no', async () => {
  await store({ p: { ...W, connections: { tracker: { tools: { search: 'block' } } } } });
  const [a, b] = [await session('p'), await session('p')];
  await (await mcp(a.token)).call('search', {});
  await (await mcp(b.token)).call('search', {});
  expect((await VIEW(a.id)).blocked).toMatchObject([{ session: a.id, profileId: 'p', cause: 'tool' }]);
  await change(a.id, { ...W, connections: { tracker: { tools: { search: 'block' } } } });
  await (await mcp(a.token)).call('search', {});
  const v = await VIEW(a.id);
  expect(v.blocked[0].profileId).toBe(`@${a.id}`);
  expect(v.mine).toEqual(['p', `@${a.id}`]);
}, 30_000);

test('two layers folded into one profile keep every restriction, scripts too', async () => {
  const s1 = '(c) => ({ allow: c.args.q !== "no1", reason: "s1" })', s2 = 'async (c) => ({ allow: c.args.q !== "no2", reason: "s2" })';
  await store({ p: { ...W, connections: { tracker: { scripts: { search: s1 } } } }, q: { ...W, connections: { tracker: { scripts: { search: s2 } } } } });
  const a = await session('p');
  const kid = await session('q', a.token);
  const { spec } = await VIEW(kid.id);
  const tryIt = async (q: string) => (await call(admin, 'POST', `${SP}/try`, { connection: 'tracker', policy: spec.connections.tracker, tool: 'search', args: { q } })).json.allow;
  expect([await tryIt('ok'), await tryIt('no1'), await tryIt('no2')]).toEqual([true, false, false]);
}, 30_000);

test('the list of all blocked calls keeps those of deleted sessions, by library profile, a changed session\'s too', async () => {
  const search = { ...W, connections: { tracker: { tools: { search: 'block' } } } };
  await store({ life: search, q: W });
  const [a, b] = [await session('life'), await session('q')];
  await change(a.id, search);
  for (const s of [a, b]) await (await mcp(s.token)).call(s === a ? 'search' : 'nope', {});
  await call(admin, 'DELETE', `/__api/sessions/${a.id}`);
  const list = async (p = '') => (await call(admin, 'GET', `${SP}/blocked?profile=${p}`)).json.blocked;
  expect((await list()).filter((e: any) => [a.id, b.id].includes(e.session)).map((e: any) => [e.session, e.title, e.by])).toEqual([[b.id, 's', undefined], [a.id, 's', 'life']]);
  expect((await list('life')).map((e: any) => [e.session, e.tool, e.profiles])).toEqual([[a.id, 'mcp__tracker__search', ['life']]]);
}, 30_000);

test('what was added reaches a running session at a restart the owner asks for; what was taken away asks for none', async () => {
  await store({ r: { ...W, connections: {} } });
  const a = await session('r');
  const waiting = async () => (await call(admin, 'GET', SP)).json.waiting.map((w: any) => w.id);
  expect(await waiting()).not.toContain(a.id);
  await store({ r: { ...W, connections: { tracker: { write: false } } } });
  expect([(await waiting()).includes(a.id), (await VIEW(a.id)).waiting]).toEqual([true, true]);
  expect((await call(a.token, 'POST', `${SP}/restart`, { session: a.id })).status).toBe(403);
  expect((await call(admin, 'POST', `${SP}/restart`, { session: a.id, when: 'idle' })).json.restarting).toBe(1);
  const f = path.join(ws, `${a.id}.json`);
  const now = await until(() => { const r = JSON.parse(fs.readFileSync(f, 'utf8') || '{}'); return r.pid !== (a as any).pid && r; });
  expect([/tracker/.test(a.argv.join(' ')), /tracker/.test(now.argv.join(' '))]).toEqual([false, true]);
  expect(await waiting()).not.toContain(a.id);
  await store({ r: { ...W, connections: { tracker: { write: false, read: false } } } });
  expect(await waiting()).not.toContain(a.id);
}, 40_000);

test('a new profile starts open, "Untrusted input" starts narrow', async () => {
  const { templates } = (await call(admin, 'GET', `${SP}/catalog`)).json;
  expect(templates.open).toMatchObject({ tools: expect.arrayContaining(['git', 'web', 'publish', 'task_session']), desktop: 'own', maySpawn: true, triggers: 'own-origin', connections: { tracker: {} } });
  expect(templates.open.skills).toBe(undefined);
  expect(JSON.stringify(templates)).not.toContain('noAsk');
  expect(templates.untrusted).toMatchObject({ tools: ['git'], desktop: 'none', maySpawn: false, connections: {} });
}, 20_000);

test('memory: a restricted session reads the shared one (unless closed), writes to its profile\'s place; nothing else reads that by itself; the owner promotes', async () => {
  const mem = path.join(dir, 'memory');
  fs.mkdirSync(mem, { recursive: true });
  const was = ['USER.md', 'MEMORY.md'].map((f) => [f, path.join(mem, f)]);
  fs.writeFileSync(was[0][1], '- SHAREDUSER likes tea\n');
  fs.writeFileSync(was[1][1], '- SHAREDMEM uses port one\n');
  const M = { ...W, hostRoutes: ['memory'] };
  await store({ mem: M, other: M, shut: { ...M, readMemory: false } });
  const tool = async (s: any, name: string, args: any) => (await (await mcp(s.token, 'arigami')).call(name, args)).text;
  const first = async (s: any) => {
    await call(admin, 'POST', `/__api/sessions/${s.id}/message`, { text: 'hello' });
    return until(() => fs.existsSync(path.join(ws, `${s.id}.in`)) && fs.readFileSync(path.join(ws, `${s.id}.in`), 'utf8'));
  };
  const a = await session('mem');
  // whatever it names: an agent, the shared USER.md, another session's name
  for (const args of [{ target: 'memory', action: 'add', content: 'PLACELINE build is slow', agent: '' }, { target: 'user', action: 'add', content: 'PLACEUSER prefers short answers' }, { target: 'journal', action: 'add', content: 'PLACEJOURNAL did it', session_id: 'sess_x' }, { target: 'memory', action: 'add', content: 'PLACEAGENT x', agent: 'someone' }])
    expect(await tool(a, 'memory_write', args)).toMatch(/"ok":\s*true/);
  expect([fs.readFileSync(was[0][1], 'utf8'), fs.readFileSync(was[1][1], 'utf8')].join('')).not.toContain('PLACE');
  expect(fs.existsSync(path.join(dir, 'agents', 'someone'))).toBe(false);
  expect(fs.readFileSync(path.join(mem, 'profiles', 'mem', 'MEMORY.md'), 'utf8')).toBe('- PLACELINE build is slow\n- PLACEAGENT x\n');
  expect(fs.readdirSync(path.join(mem, 'profiles', 'mem')).sort()).toEqual(['MEMORY.md', 'USER.md', 'journal']);
  // who finds it
  const [b, o, c, full] = [await session('mem'), await session('other'), await session('shut'), await session(undefined)];
  const hits = async (s: any, query: string, extra = {}) => [...new Set(JSON.parse(await tool(s, 'memory_search', { query, ...extra })).hits.map((h: any) => h.path))].sort();
  const kid = await session('other', a.token); // a child works on what its parent's was given
  for (const s of [b, kid]) expect(await hits(s, 'PLACELINE')).toEqual(['profiles/mem/MEMORY.md']);
  for (const s of [o, c]) for (const extra of [{}, { scope: 'profile:mem' }]) expect(await hits(s, 'PLACELINE', extra)).toEqual([]);
  expect(await hits(full, 'PLACELINE')).toEqual([]);
  await call(admin, 'PATCH', `/__api/sessions/${a.id}`, { archived: true }); // indexes the shared files are read too
  await call(admin, 'POST', '/__api/memory/write', { target: 'memory', action: 'add', content: 'SHAREDTWO noted', source: 'ui' });
  expect([await hits(b, 'SHAREDTWO'), await hits(c, 'SHAREDTWO')]).toEqual([['MEMORY.md'], []]);
  // what it may open, by path
  const get = async (s: any, p: string) => !/no such file/.test(await tool(s, 'memory_get', { path: p }));
  expect([await get(b, 'MEMORY.md'), await get(b, 'profiles/mem/MEMORY.md'), await get(o, 'profiles/mem/MEMORY.md'), await get(c, 'MEMORY.md'), await get(c, 'profiles/shut/MEMORY.md')]).toEqual([true, true, false, false, true]);
  for (const p of ['.log.jsonl', 'pending.json', 'episodes/../profiles/mem/MEMORY.md', 'journal/../.log.jsonl', 'profiles/mem/../mem/MEMORY.md', '/profiles/mem/MEMORY.md', 'profiles/other/../mem/MEMORY.md', '../session-profiles.json'])
    expect([p, await get(o, p)]).toEqual([p, false]);
  // the first turn
  const [tb, to, tc, tf] = [await first(b), await first(o), await first(c), await first(full)];
  expect([tb, to, tc, tf].map((t) => [t.includes('SHAREDUSER'), t.includes('SHAREDMEM'), t.includes('PLACELINE'), t.includes('PLACEUSER')])).toEqual([[true, true, true, true], [true, true, false, false], [false, false, false, false], [true, true, false, false]]);
  // its episode and the facts drawn from it: the place's, not the learning's
  const eps = () => { try { return fs.readdirSync(path.join(mem, 'profiles', 'mem', 'episodes')).length; } catch { return 0; } };
  const n = eps();
  await Bun.sleep(300);
  await call(admin, 'PATCH', `/__api/sessions/${b.id}`, { archived: true });
  await until(() => eps() > n);
  expect((fs.existsSync(path.join(mem, 'episodes')) ? fs.readdirSync(path.join(mem, 'episodes')) : []).some((f) => f.startsWith(b.id))).toBe(false);
  const facts = async () => (await call(admin, 'GET', '/__api/memory/places')).json.places.find((x: any) => x.id === 'mem').pending;
  const [fact] = await until(async () => { const l = await facts(); return l.length && l; });
  expect([fact.content, fact.sessionId]).toEqual(['FACTLINE the build needs node', b.id]);
  expect((await call(admin, 'GET', '/__api/memory/pending')).json.filter((x: any) => x.sessionId === b.id)).toEqual([]); // what the learning reads
  // the owner sees the place, and promotes by hand
  const promote = (as: string, body: any) => call(as, 'POST', '/__api/memory/places/promote', { place: 'mem', ...body });
  for (const t of [a.token, full.token]) expect((await promote(t, { from: 'memory', line: '- PLACELINE build is slow', to: 'memory' })).status).toBe(403);
  expect((await call(o.token, 'GET', '/__api/memory/places')).status).toBe(403);
  expect((await call(admin, 'GET', '/__api/memory/places')).json.places.find((x: any) => x.id === 'mem')).toMatchObject({ name: 'mem', files: expect.arrayContaining([expect.objectContaining({ path: 'profiles/mem/MEMORY.md' })]) });
  expect((await promote(admin, { from: 'memory', line: '- PLACELINE build is slow', to: 'memory' })).status).toBe(200);
  expect(fs.readFileSync(was[1][1], 'utf8')).toContain('- PLACELINE build is slow');
  expect(fs.readFileSync(path.join(mem, 'profiles', 'mem', 'MEMORY.md'), 'utf8')).toBe('- PLACEAGENT x\n');
  expect(await hits(full, 'PLACELINE')).toEqual(['MEMORY.md']);
  expect((await promote(admin, { pending: fact.id, to: 'memory' })).status).toBe(200);
  expect([fs.readFileSync(was[1][1], 'utf8').includes('FACTLINE'), await facts()]).toEqual([true, []]);
  // a changed session keeps its profile's place
  const d = await session('mem');
  await change(d.id, { ...M, connections: {} });
  expect(await tool(d, 'memory_write', { target: 'memory', action: 'add', content: 'PLACECOPY y' })).toMatch(/"ok":\s*true/);
  expect(fs.readFileSync(path.join(mem, 'profiles', 'mem', 'MEMORY.md'), 'utf8')).toContain('PLACECOPY');
  expect(fs.readdirSync(path.join(mem, 'profiles')).filter((x) => x.startsWith('@'))).toEqual([]);
}, 90_000);

test('a trial the owner brings back after it ended stays', async () => {
  await put({});
  const s = (await call(admin, 'POST', '/__api/sessions', { title: 't', profile: 'p', cwd: ws, trial: true })).json;
  await until(async () => (await rec(s.id)).archived === true);
  expect((await call(admin, 'PATCH', `/__api/sessions/${s.id}`, { archived: false })).status).toBe(200);
  await Bun.sleep(11_000); // two rounds of the sweep
  expect((await rec(s.id)).archived).toBe(false);
}, 40_000);

test('a child with an inline or empty profile does not send to a person: not for a Full session, not for a restricted one', async () => {
  await store({ p: { tools: ['git'], maySpawn: true, connections: { tracker: {} } } });
  const full = await session(undefined), under = await session('p');
  const sent = () => stub.calls.filter((x) => x.tool === 'send_note').length;
  const before = sent();
  for (const by of [full.token, under.token]) for (const profile of [{}, { tools: ['git', 'mcp__tracker__*'] }]) {
    const kid = await session(profile, by);
    const c = await mcp(kid.token);
    expect((await c.call('get_issue', { id: 'A-1' })).blocked).toBe(false);
    expect(await c.names()).not.toContain('send_note');
    expect((await c.call('send_note', { to: 'a', text: 'b' })).text).toContain("don't ask again");
  }
  expect(sent()).toBe(before);
}, 40_000);

test('an unreadable profile store: a session in a bound folder, of a bound agent or trigger is refused with the reason, never Full', async () => {
  const f = (await call(admin, 'POST', '/__api/folders', { name: 'bound' })).json;
  await call(admin, 'POST', '/__api/agents', { name: 'Bound', slug: 'bound' });
  const t = (await call(admin, 'POST', '/__api/triggers', { type: 'cron', name: 'c', prompt: 'hi', schedule: { kind: 'interval', value: '24h' }, profile: 'restricted' })).json;
  const { profiles: have } = (await call(admin, 'GET', SP)).json;
  expect((await call(admin, 'PUT', SP, { profiles: have, attach: { [`folder:${f.id}`]: 'restricted', 'agent:bound': 'restricted', [`trigger:${t.id}`]: 'restricted' } })).status).toBe(200);
  const file = path.join(dir, 'session-profiles.json'), good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, good.slice(0, -20));
  const ids = async () => (await call(admin, 'GET', '/__api/sessions?full=1')).json.length;
  const n = await ids();
  for (const b of [{ folderId: f.id }, { folderName: 'bound' }, { agent: 'bound' }]) expect([b, await call(admin, 'POST', '/__api/sessions', { title: 'x', cwd: fullWs, ...b })]).toMatchObject([b, { status: 400, json: { error: expect.stringContaining('session-profiles.json') } }]);
  expect((await call(admin, 'POST', `/__api/triggers/${t.id}/run`)).json.error).toContain('session-profiles.json');
  expect(await ids()).toBe(n);
  for (const [m, b] of [['GET', undefined], ['PUT', { profiles: {}, attach: {} }]] as const) expect((await call(admin, m, SP, b)).status).toBe(409);
  expect(fs.readFileSync(file, 'utf8')).toBe(good.slice(0, -20));
  fs.writeFileSync(file, good);
  expect((await call(admin, 'POST', '/__api/sessions', { title: 'x', cwd: ws, folderId: f.id })).json.profile).toMatchObject({ name: 'Restricted' });
  await call(admin, 'DELETE', `/__api/triggers/${t.id}`);
  await call(admin, 'PUT', SP, { profiles: have, attach: { [`folder:${f.id}`]: null, 'agent:bound': null } });
}, 40_000);

test('a library save keeps every binding it does not mention; explicit removals work; a restricted session\'s trigger never runs without its own', async () => {
  const sched = { tools: ['git'], triggers: true, connections: {} };
  await store({ sched, p: W });
  const f = (await call(admin, 'POST', '/__api/folders', { name: 'kept' })).json, key = `folder:${f.id}`;
  const attach = async () => (await call(admin, 'GET', SP)).json.attach;
  expect((await call(admin, 'PUT', SP, { attach: { [key]: 'p' } })).status).toBe(200);
  const page = (await call(admin, 'GET', SP)).json; // a page that stays open
  const s = await session('sched');
  const t = (await call(s.token, 'POST', '/__api/triggers', { type: 'cron', name: 'mine', prompt: 'hi', schedule: { kind: 'interval', value: '24h' } })).json;
  expect((await call(admin, 'PUT', SP, { profiles: { ...page.profiles, more: { tools: ['git'] } }, attach: page.attach })).status).toBe(200);
  expect(await attach()).toMatchObject({ [key]: 'p', [`trigger:${t.id}`]: { parent: s.id } });
  expect((await call(admin, 'PUT', SP, { profiles: page.profiles, attach: {} })).status).toBe(200);
  expect(Object.keys(await attach())).toEqual(expect.arrayContaining([key, `trigger:${t.id}`]));
  // one profile at a time: what another page added meanwhile stays; a bound one does not go
  expect((await call(admin, 'PUT', SP, { change: { one: { tools: ['git'] } } })).status).toBe(200);
  expect((await call(admin, 'PUT', SP, { change: { two: { tools: ['git'] } } })).status).toBe(200);
  expect((await call(admin, 'PUT', SP, { change: { one: null } })).status).toBe(200);
  expect(Object.keys((await call(admin, 'GET', SP)).json.profiles)).toEqual(expect.arrayContaining(['p', 'sched', 'two']));
  expect((await call(admin, 'GET', SP)).json.profiles.one).toBe(undefined);
  expect((await call(admin, 'PUT', SP, { change: { p: null } })).status).toBe(400);
  for (const bad of [{}, 7, [], true]) expect((await call(admin, 'PUT', SP, { attach: { [key]: bad } })).status).toBe(400);
  expect((await attach())[key]).toBe('p');
  // its run is under its binding; the binding gone (by hand, or lost), it refuses
  const n = async () => (await call(admin, 'GET', '/__api/sessions?full=1')).json.length;
  const run = (await call(admin, 'POST', `/__api/triggers/${t.id}/run`)).json;
  expect((await rec(run.sessionId)).profile).toMatchObject({ parent: s.id });
  for (const gone of [null, 'full']) {
    expect((await call(admin, 'PUT', SP, { attach: { [key]: gone, [`trigger:${t.id}`]: gone } })).status).toBe(200);
    expect(await attach()).not.toHaveProperty([key]);
    const before = await n();
    expect(await call(admin, 'POST', `/__api/triggers/${t.id}/run`)).toMatchObject({ status: 400, json: { error: expect.stringContaining('restricted session') } });
    expect(await n()).toBe(before);
    await call(admin, 'PUT', SP, { attach: { [key]: 'p' } });
  }
  await call(admin, 'DELETE', `/__api/sessions/${s.id}`); // its creator is gone: it is remembered on the trigger
  expect((await call(admin, 'POST', `/__api/triggers/${t.id}/run`)).status).toBe(400);
  expect((await call(admin, 'PUT', SP, { attach: { [`trigger:${t.id}`]: 'p' } })).status).toBe(200); // the owner gives it one
  expect((await rec((await call(admin, 'POST', `/__api/triggers/${t.id}/run`)).json.sessionId)).profile.layers[0].ref).toBe('p');
  await call(admin, 'DELETE', `/__api/triggers/${t.id}`);
  expect((await call(admin, 'PUT', SP, { attach: { [key]: null } })).status).toBe(200);
}, 60_000);
