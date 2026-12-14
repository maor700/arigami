// The one-shot rule: by default text in, text out — no token, no tools, no MCP, an empty cwd; `tools` asks for more and
// nothing gets the HOST token. Per engine on the runner itself, then per caller on a throwaway host with a stub `claude`.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpDir } from './_tmp.js';
import { hostDiag } from './_host-diag.ts';
import { runInChild } from './_child.js';

const ROOT = path.resolve(import.meta.dir, '..');
let host: ChildProcess;
let base = '';
let dir = '';
let ws = '';
let rec = '';

const api = async (m: string, p: string, body?: unknown) =>
  (await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json() as Promise<any>;
const until = async <T>(fn: () => Promise<T> | T, ms = 15000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
};
const runs = (): any[] => (fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)) : []);
const run = (marker: string) => until(() => runs().find((r) => r.prompt.includes(marker)) || null);

beforeAll(async () => {
  dir = tmpDir('arigami-oneshot-callers-');
  ws = tmpDir('arigami-oneshot-callers-ws-');
  rec = path.join(dir, 'runs.jsonl');
  const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: ws });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-qm', 'x');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'DIFF-MARK\n');
  const stub = path.join(dir, 'claude-stub.js');
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env bun
const fs=require('node:fs');const argv=process.argv.slice(2);
if(argv[0]!=='-p'||argv.includes('--input-format')){if(process.env.ARIGAMI_SESSION_ID)fs.writeFileSync(${JSON.stringify(dir)}+'/tok-'+process.env.ARIGAMI_SESSION_ID,process.env.ARIGAMI_TOKEN||'');setInterval(()=>{},1e6);}else{
fs.appendFileSync(${JSON.stringify(rec)},JSON.stringify({prompt:fs.readFileSync(0,'utf8'),argv,token:process.env.ARIGAMI_TOKEN||null,cwd:process.cwd(),entries:fs.readdirSync('.').length})+'\\n');
process.stdout.write(JSON.stringify({result:JSON.stringify({episode:'ep',facts:[],summaries:{},edges:[],goalChanged:true,title:'t',now:'n',tldr:'d'})}));}
`,
    { mode: 0o755 }
  );
  const port = await new Promise<number>((r) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => r(p)); });
  });
  base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(path.join(dir, 'home'));
  host = spawn('bun', ['--no-env-file', 'server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env, HOME: path.join(dir, 'home'), ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off', ARIGAMI_BRIEF: '1', ARIGAMI_SCREEN_ENABLED: '0',
      ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_TELEMETRY: '0', ARIGAMI_DEFAULT_CWD: ws, ARIGAMI_SUPERVISOR: '0',
      CLAUDE_CODE_OAUTH_TOKEN: '', COMPOSIO_API_KEY: '', GH_TOKEN: '', GITHUB_TOKEN: '', ARIGAMI_TOKEN: 'inherited', ARIGAMI_SESSION_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  host.stdout!.on('data', (d) => (log += d));
  host.stderr!.on('data', (d) => (log += d));
  await until(async () => { try { return (await fetch(base + '/__api/config')).ok; } catch { return false; } }, 30000).catch(() => {
    throw new Error(`host did not come up: ${log.slice(-1500)}${hostDiag(host)}`);
  });
}, 60_000);

afterAll(() => { try { host?.kill('SIGTERM'); } catch {} });

const val = (r: any, f: string) => r.argv[r.argv.indexOf(f) + 1];

test('callers: the jobs that held the host token get none; text jobs have no tools in an empty cwd, skills-analyze only reads', async () => {
  const sid = (await api('POST', '/__api/sessions', { title: 's', cwd: ws, engine: 'claude' })).id;
  await api('POST', `/__api/sessions/${sid}/message`, { text: 'hello' });
  await api('POST', `/__api/sessions/${sid}/report`, { state: 'done', summary: 'x' });
  await api('POST', '/__api/onboarding/health');
  await api('POST', '/__api/skills/analyze');
  for (const marker of ['long-term memory store', 'single word: pong', 'skill system', 'the entry of one work session']) {
    const r = await run(marker);
    const reads = marker === 'skill system';
    expect(r.token).toBeNull();
    expect(val(r, '--permission-mode')).toBe('dontAsk');
    expect(r.argv).toContain('--strict-mcp-config');
    expect(r.argv).not.toContain('--mcp-config');
    expect(val(r, '--tools')).toBe(reads ? 'Read,Grep,Glob' : '');
    if (reads) expect(val(r, '--add-dir')).toBe(path.join(dir, 'skills'));
    else expect([r.cwd, r.entries]).toEqual([fs.realpathSync(path.join(dir, 'oneshot-empty')), 0]);
  }
}, 60_000);

test('callers: a session\'s own runs (explain, review, inbox drafts) are unchanged — its token, MCP and tools', async () => {
  const sid = (await api('POST', '/__api/sessions', { title: 'r', cwd: ws, engine: 'claude' })).id;
  await api('POST', `/__api/sessions/${sid}/message`, { text: 'hello' });
  const token = await until(() => { try { return fs.readFileSync(path.join(dir, `tok-${sid}`), 'utf8'); } catch { return ''; } });
  await api('POST', `/__api/sessions/${sid}/changes/explain`, { mode: 'uncommitted' });
  await api('POST', `/__api/sessions/${sid}/review/auto`, { mode: 'uncommitted' });
  await api('POST', `/__api/sessions/${sid}/inbox`, { items: [{ source: { ref: 'r1', provider: 'x', kind: 'comment', author: 'a' }, body: 'fix it', signal: true }] });
  for (const marker of ['Explain this git worktree', 'Review this git worktree', 'came in from people']) {
    const r = await run(marker);
    expect(r.token).toBe(token);
    expect(val(r, '--permission-mode')).toBe('bypassPermissions');
    expect(val(r, '--mcp-config')).toContain('"arigami"');
    expect(r.argv).toContain('--plugin-dir');
    expect(r.argv).not.toContain('--tools');
    expect(r.cwd).toBe(fs.realpathSync(ws));
  }
}, 60_000);

test('callers: no other caller asks for tools, and the runner never touches the host token', () => {
  const asks: string[] = [];
  for (const f of fs.readdirSync(path.join(ROOT, 'server'), { recursive: true }) as string[]) {
    if (!/\.(ts|js)$/.test(f) || f === path.join('lib', 'oneshot.ts')) continue;
    for (const m of fs.readFileSync(path.join(ROOT, 'server', f), 'utf8').matchAll(/\btools: '(read|all)'/g)) asks.push(`${f} ${m[1]}`);
  }
  expect(asks.sort()).toEqual(['claude.js all', 'skills.ts read']);
  expect(fs.readFileSync(path.join(ROOT, 'server/lib/oneshot.ts'), 'utf8')).not.toContain('hostToken');
});

const child = (body: string, env: Record<string, string>) => {
  const r = runInChild(body, { ARIGAMI_PORT: '', ...env });
  if (!r.ok) throw new Error(r.error);
  return r.out;
};

// A token may come in through the host's own env or a caller's `env`; only tools:'all' passes the caller's on.
test('codex: a text job has no shell, the read-only mode and an untrusted empty cwd; a read job keeps the shell (open), sandboxed where codex can', () => {
  const job = (tools: string | null, sandbox: boolean) => {
    const d = tmpDir('arigami-oneshot-rule-');
    const out = path.join(d, 'rec');
    fs.mkdirSync(path.join(d, 'codex-accounts/cx_1'), { recursive: true });
    fs.writeFileSync(path.join(d, 'codex-accounts/cx_1/auth.json'), '{}');
    fs.writeFileSync(path.join(d, 'accounts.json'), JSON.stringify({ activeIds: { codex: 'cx_1' }, accounts: [{ id: 'cx_1', label: 'x', provider: 'codex', type: 'chatgpt', pool: true, addedAt: new Date().toISOString() }] }));
    fs.writeFileSync(path.join(d, 'codex-sandbox.json'), JSON.stringify({ available: sandbox, detail: '', checkedAt: '' }));
    child(
      "const acc=await import('./server/accounts.js');acc.initAccounts();const {runOneShot}=await import('./server/lib/oneshot.ts');" +
        `await runOneShot('x',{engine:'codex',cwd:${JSON.stringify(d)},env:{ARIGAMI_TOKEN:'caller'},tools:${tools ? JSON.stringify(tools) : 'undefined'}});`,
      { ARIGAMI_DIR: d, ARIGAMI_CODEX_BIN: path.join(ROOT, 'test/_fake-codex.sh'), FAKE_CODEX_RECORD: out, ARIGAMI_TOKEN: 'inherited' }
    );
    const toml = fs.readFileSync(out + '.toml', 'utf8');
    return {
      token: /^ARIGAMI_TOKEN=(.*)$/m.exec(fs.readFileSync(out + '.env', 'utf8'))?.[1] ?? null,
      mode: /--dangerously-bypass/.test(fs.readFileSync(out + '.argv', 'utf8')) ? 'bypass' : 'read-only',
      off: ['shell_tool', 'unified_exec', 'apps'].every((f) => toml.includes(`\n${f} = false\n`)) && toml.includes('web_search = "disabled"'),
      cwd: /\[projects\."(.*)"\]/.exec(toml)![1] === d ? 'caller' : path.basename(/\[projects\."(.*)"\]/.exec(toml)![1]),
      trust: /trust_level = "(\w+)"/.exec(toml)![1],
    };
  };
  expect(job(null, false)).toEqual({ token: null, mode: 'read-only', off: true, cwd: 'oneshot-empty', trust: 'untrusted' });
  expect(job('read', true)).toEqual({ token: null, mode: 'read-only', off: false, cwd: 'caller', trust: 'trusted' });
  expect(job('read', false)).toEqual({ token: null, mode: 'bypass', off: false, cwd: 'caller', trust: 'trusted' });
  expect(job('all', true)).toEqual({ token: 'caller', mode: 'bypass', off: false, cwd: 'caller', trust: 'trusted' });
}, 30_000);

test('gemini: its own way of running is unchanged (tools stay — open), but a text job gets no token and an empty cwd', () => {
  const d = tmpDir('arigami-oneshot-rule-');
  fs.mkdirSync(path.join(d, '.gemini/antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(d, '.gemini/antigravity-cli/antigravity-oauth-token'), '{}');
  fs.mkdirSync(path.join(d, 'oneshot-empty'));
  fs.writeFileSync(path.join(d, 'oneshot-empty/planted'), 'x');
  const bin = path.join(d, 'agy');
  fs.writeFileSync(bin, `#!/usr/bin/env bun
process.stdout.write(JSON.stringify({response:JSON.stringify({token:process.env.ARIGAMI_TOKEN||null,cwd:process.cwd(),entries:require('node:fs').readdirSync('.').length})})+'\\n');`, { mode: 0o755 });
  const [text, all] = child(
    "const {runOneShot}=await import('./server/lib/oneshot.ts');const o={engine:'gemini',env:{ARIGAMI_TOKEN:'caller'}};" +
      `emit(JSON.parse(await runOneShot('x',o)));emit(JSON.parse(await runOneShot('x',{...o,tools:'all',cwd:${JSON.stringify(d)}})));`,
    { HOME: d, ARIGAMI_DIR: d, ARIGAMI_AGY_BIN: bin, ARIGAMI_TOKEN: 'inherited' }
  );
  expect(text).toEqual({ token: null, cwd: fs.realpathSync(path.join(d, 'oneshot-empty')), entries: 0 });
  expect(all).toMatchObject({ token: 'caller', cwd: fs.realpathSync(d) });
}, 30_000);
