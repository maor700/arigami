// A restricted session's one-shot keeps THE RULE of lib/oneshot.ts (a text job: no token, no tools) and what is its own:
// its folder (the one its sandbox has), its policy hook, no connectors of the signed-in account.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');

function codex(tools: string | null) {
  const d = tmpDir('oneshot-restr-'), out = path.join(d, 'rec');
  fs.mkdirSync(path.join(d, 'codex-accounts/cx_1'), { recursive: true });
  fs.writeFileSync(path.join(d, 'codex-accounts/cx_1/auth.json'), '{}');
  fs.writeFileSync(path.join(d, 'accounts.json'), JSON.stringify({ activeIds: { codex: 'cx_1' }, accounts: [{ id: 'cx_1', label: 'x', provider: 'codex', type: 'chatgpt', pool: true, addedAt: new Date().toISOString() }] }));
  const r = runInChild(
    "const acc=await import('./server/accounts.js');acc.initAccounts();const {runOneShot}=await import('./server/lib/oneshot.ts');" +
      'const seen={};const launch=(b)=>{Object.assign(seen,{cwd:b.cwd,hooks:require("node:fs").readFileSync(b.env.CODEX_HOME+"/hooks.json","utf8")});return {...b,args:[...b.args,"-o",process.env.ARIGAMI_DIR+"/last"]};};' + // the stub engine writes to -o; a sandboxed run answers on stdout
      `await runOneShot('x',{engine:'codex',cwd:${JSON.stringify(d)},env:{ARIGAMI_TOKEN:'caller'},tools:${tools ? JSON.stringify(tools) : 'undefined'},sandboxed:{launch,claudeArgs:[],codexHooks:'THE-HOOK'}});emit(seen);`,
    { ARIGAMI_PORT: '', HOME: d, ARIGAMI_DIR: d, ARIGAMI_CODEX_BIN: path.join(ROOT, 'test/_fake-codex.sh'), FAKE_CODEX_RECORD: out, ARIGAMI_TOKEN: 'inherited' }
  );
  if (!r.ok) throw new Error(r.error);
  const toml = fs.readFileSync(out + '.toml', 'utf8'), argv = fs.readFileSync(out + '.argv', 'utf8');
  const off = (f: string) => toml.includes(`\n${f} = false\n`);
  return {
    parses: Object.keys((Bun as any).TOML.parse(toml).features).length > 0, ownFolder: r.out[0].cwd === d, hook: r.out[0].hooks === 'THE-HOOK' && !off('hooks') && argv.includes('--dangerously-bypass-hook-trust'),
    token: /^ARIGAMI_TOKEN=(.*)$/m.exec(fs.readFileSync(out + '.env', 'utf8'))?.[1] ?? null,
    connectors: ['apps', 'plugins', 'remote_plugin'].filter((f) => !off(f)), shell: !off('shell_tool') || !off('unified_exec'), web: !toml.includes('web_search = "disabled"'),
    trust: /trust_level = "(\w+)"/.exec(toml)![1], readOnly: argv.includes('read-only') && !argv.includes('--dangerously-bypass-approvals-and-sandbox'),
  };
}

test('codex: a text job has no shell, web or token, in the session\'s own folder, its hook on; its own run keeps all of these; no connectors in either', () => {
  const own = { parses: true, ownFolder: true, hook: true, connectors: [] };
  expect(codex(null)).toEqual({ ...own, token: null, shell: false, web: false, trust: 'untrusted', readOnly: true });
  expect(codex('all')).toEqual({ ...own, token: 'caller', shell: true, web: true, trust: 'trusted', readOnly: false });
}, 30_000);

test('claude: a text job gets no tools, MCP or token, in the session\'s own folder; its own run its token and its policy arguments', () => {
  const d = tmpDir('oneshot-restr-'), bin = path.join(d, 'claude');
  fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({result:JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),token:process.env.ARIGAMI_TOKEN||null})}));`, { mode: 0o755 });
  const r = runInChild(
    "const {runOneShot}=await import('./server/lib/oneshot.ts');const o={engine:'claude',cwd:" + JSON.stringify(d) + ",env:{ARIGAMI_TOKEN:'caller'},sandboxed:{launch:(b)=>b,claudeArgs:['--its-policy'],codexHooks:''}};" +
      "emit(JSON.parse(await runOneShot('x',o)));emit(JSON.parse(await runOneShot('x',{...o,tools:'all'})));",
    { ARIGAMI_PORT: '', HOME: d, ARIGAMI_DIR: d, ARIGAMI_CLAUDE_BIN: bin, ARIGAMI_TOKEN: 'inherited' }
  );
  if (!r.ok) throw new Error(r.error);
  const [text, all] = r.out;
  expect(text).toEqual({ argv: ['-p', 'x', '--permission-mode', 'dontAsk', '--output-format', 'json', '--model', 'sonnet', '--strict-mcp-config', '--tools', '', '--its-policy'], cwd: fs.realpathSync(d), token: null });
  expect(all).toEqual({ argv: ['-p', 'x', '--permission-mode', 'bypassPermissions', '--output-format', 'json', '--model', 'sonnet', '--its-policy'], cwd: fs.realpathSync(d), token: 'caller' });
}, 30_000);
