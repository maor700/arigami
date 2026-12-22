// A RESTRICTED codex session in docker mode used to get the
// host's own codex home ($ARIGAMI_DIR/codex/<id>) mounted read-write. From inside it, a session could
//   leave a newer `.credentials.json` that the host copies back over the owner's shared codex MCP credential store,
//   replace config.toml / hooks.json with links so the host's per-spawn writes overwrite host files,
//   plant a fifo where the host reads the rollout, freezing the host.
// Each test derives what the session can write from the REAL docker launch spec (every read-write mount), plants the
// attack there, then runs the host's own code. Each runs in a child with its own ARIGAMI_DIR.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

/** Child prelude: a docker-mode host state with one restricted codex session and its host-made codex home. */
const PRELUDE = `
  const fs = require('node:fs'), path = require('node:path');
  const D = process.env.ARIGAMI_DIR, SID = 'sess_r2test';
  const { cfg } = await import('./server/lib/config.ts');
  cfg.sandbox = { mode: 'docker', image: 'arigami-sandbox:latest' };
  const sbx = await import('./server/lib/sandbox.ts');
  const acct = path.join(D, 'acct'); fs.mkdirSync(acct, { recursive: true });
  fs.writeFileSync(path.join(acct, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'not-a-key' }));
  const hostHome = path.join(D, 'codex', SID); fs.mkdirSync(hostHome, { recursive: true });
  fs.writeFileSync(path.join(hostHome, 'config.toml'), '# host-made\\n'); fs.writeFileSync(path.join(hostHome, 'hooks.json'), '{}');
  fs.symlinkSync(path.join(acct, 'auth.json'), path.join(hostHome, 'auth.json'));
  const repo = path.join(D, 'repos', 'w'); fs.mkdirSync(repo, { recursive: true });
  const built = () => ({ bin: 'codex', args: ['exec', '--json'], cwd: repo, env: { PATH: '/usr/bin:/bin', CODEX_HOME: hostHome, ARIGAMI_SESSION_ID: SID } });
  const spec = sbx.launchSpec({ id: SID, profile: { name: 'p' } }, built(), 'codex');
  if (spec.error) throw new Error(spec.error);
  const rw = spec.mounts.filter((m) => !m.ro).map((m) => m.source);
  const sessionWritable = (p) => rw.some((r) => p === r || p.startsWith(r + '/'));
`;

const run = (body: string) => {
  const dir = tmpDir('r2-');
  const r = runInChild(PRELUDE + body, { ARIGAMI_DIR: dir, ARIGAMI_PORT: '3491', HOME: tmpDir('r2-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test("R2a: nothing the session can write is copied back over the owner's codex MCP credentials", () => {
  const out = run(`
    const { linkMcpCredentials } = await import('./server/codex.ts');
    const { codexCredentialsFile } = await import('./server/mcp-connections.ts');
    const shared = codexCredentialsFile(); fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.writeFileSync(shared, 'MARK-OWNER-MCP-TOKEN'); fs.utimesSync(shared, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
    // the session plants a newer real .credentials.json in every dir it can write
    for (const d of rw) { const f = path.join(d, '.credentials.json'); try { fs.rmSync(f, { force: true }); fs.writeFileSync(f, 'MARK-ATTACKER-MCP-TOKEN'); } catch {} }
    linkMcpCredentials(hostHome); // the host's per-spawn step on ITS codex home
    emit({ hostHomeWritable: sessionWritable(hostHome), shared: fs.readFileSync(shared, 'utf8'), codexHome: spec.env.CODEX_HOME, hostHome });
  `);
  expect(out.hostHomeWritable).toBe(false);
  expect(out.shared).toBe('MARK-OWNER-MCP-TOKEN');
  expect(out.codexHome).not.toBe(out.hostHome); // a copy, not the host's codex home
});

test('R2b: links the session plants in its codex home never make the host write a host file', () => {
  const out = run(`
    const victims = ['config.toml', 'hooks.json'].map((n) => { const v = path.join(D, 'victim-' + n); fs.writeFileSync(v, 'VICTIM-ORIGINAL'); return [n, v]; });
    for (const d of rw) for (const [n, v] of victims) { try { fs.rmSync(path.join(d, n), { force: true }); fs.symlinkSync(v, path.join(d, n)); } catch {} }
    // the host rebuilds the session's codex home at its next launch
    const again = sbx.launchSpec({ id: SID, profile: { name: 'p' } }, built(), 'codex');
    if (again.error) throw new Error(again.error);
    const copy = again.env.CODEX_HOME;
    emit({ hostHomeWritable: sessionWritable(hostHome), victims: victims.map(([, v]) => fs.readFileSync(v, 'utf8')),
      copyIsReal: ['config.toml', 'hooks.json'].map((n) => !fs.lstatSync(path.join(copy, n)).isSymbolicLink()) });
  `);
  expect(out.hostHomeWritable).toBe(false);
  expect(out.victims).toEqual(['VICTIM-ORIGINAL', 'VICTIM-ORIGINAL']);
  expect(out.copyIsReal).toEqual([true, true]);
});

test('R2c: a fifo planted where the host reads the rollout never blocks the host', () => {
  const out = run(`
    const { readRolloutFile } = await import('./server/codex.ts');
    const { spawnSync } = require('node:child_process');
    const fifos = [];
    for (const d of rw) { const dir = path.join(d, 'sessions', '2026'); try { fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, 'rollout-x-T1.jsonl'); spawnSync('mkfifo', [f]); fifos.push(f); } catch {} }
    const t0 = Date.now();
    const got = fifos.map((f) => readRolloutFile(f));
    emit({ planted: fifos.length, ms: Date.now() - t0, got });
  `);
  expect(out.planted).toBeGreaterThan(0);
  expect(out.ms).toBeLessThan(2000);
  for (const g of out.got) expect(g).toEqual({ model: null, last: null, window: null });
});

test('the session-writable codex home is a host-made copy with the skills links and a minimal login', () => {
  const out = run(`
    const copy = spec.env.CODEX_HOME;
    emit({ copy, inSandboxDir: copy.startsWith(path.join(D, 'sandbox', 'sessions', SID)), files: fs.readdirSync(copy).sort(),
      auth: JSON.parse(fs.readFileSync(path.join(copy, 'auth.json'), 'utf8')) });
  `);
  expect(out.inSandboxDir).toBe(true);
  expect(out.files).toEqual(expect.arrayContaining(['auth.json', 'config.toml', 'hooks.json']));
  expect(out.auth).toEqual({ OPENAI_API_KEY: 'not-a-key' });
});

test("(f) codex MCP credentials are never copied back from a restricted session's codex home, whatever the mtime; a Full one's refresh still is", () => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path');
    const D = process.env.ARIGAMI_DIR;
    const { linkMcpCredentials } = await import('./server/codex.ts');
    const { codexCredentialsFile } = await import('./server/mcp-connections.ts');
    const shared = codexCredentialsFile(); fs.mkdirSync(path.dirname(shared), { recursive: true }); fs.writeFileSync(shared, 'OWNER');
    fs.utimesSync(shared, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
    const h = path.join(D, 'codex', 'sess_r'); fs.mkdirSync(h, { recursive: true });
    fs.writeFileSync(path.join(h, '.credentials.json'), 'PLANTED'); const future = new Date(Date.now() + 365 * 86400e3); fs.utimesSync(path.join(h, '.credentials.json'), future, future);
    linkMcpCredentials(h, { copyBack: false });
    const afterR = fs.readFileSync(shared, 'utf8'), linked = fs.lstatSync(path.join(h, '.credentials.json')).isSymbolicLink();
    const hf = path.join(D, 'codex', 'sess_f'); fs.mkdirSync(hf, { recursive: true }); fs.writeFileSync(path.join(hf, '.credentials.json'), 'REFRESHED');
    linkMcpCredentials(hf);
    emit({ afterR, linked, afterFull: fs.readFileSync(shared, 'utf8') });
  `, { ARIGAMI_DIR: tmpDir('r2f-'), ARIGAMI_PORT: '3492', HOME: tmpDir('r2f-home-') });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({ afterR: 'OWNER', linked: true, afterFull: 'REFRESHED' });
});
