// A host with a stub GitHub: a token GitHub refuses is saved nowhere, and one connection serves the agents and the repositories.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
const BAD = 'ghp_BAD0123456789abcdefghijklmnop', GOOD = 'ghp_GOOD123456789abcdefghijklmnop';
let dir: string, base: string, host: ChildProcess, github: ReturnType<typeof Bun.serve>;

const post = async (p: string, body: unknown) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as any };
};
const saved = () => { try { return fs.readFileSync(path.join(dir, 'home', '.git-credentials'), 'utf8'); } catch { return ''; } };
const capability = async (id: string) => ((await (await fetch(`${base}/__api/setup/capabilities`)).json()) as any).capabilities.find((c: any) => c.id === id);

beforeAll(async () => {
  dir = tmpDir('arigami-gh-');
  for (const d of ['home', 'bin']) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(path.join(dir, 'bin', 'gh'), `#!/bin/sh
[ "$1 $2" = "auth login" ] || exit 1
case "$*" in *--skip-ssh-key*) printf 'unknown flag: --skip-ssh-key\\n\\nUsage:  gh auth login [flags]\\n'; exit 1;; esac
printf '? Authenticate Git with your GitHub credentials? (Y/n) \\033[6n'; read a; case "$a" in *'[1;1R'*) ;; *) sleep 30;; esac
echo '? How would you like to proceed?  [Use arrows to move, type to filter]'; read a
echo '! One-time code (ABCD-1234) copied to clipboard'; echo 'Press Enter to open github.com in your browser...'; read b
sleep 30
`, { mode: 0o755 });
  github = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (q) => (q.headers.get('authorization')?.includes('GOOD') ? Response.json({ login: 'octo' }) : new Response('{}', { status: 401 })) });
  const port = await new Promise<number>((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
  base = `http://127.0.0.1:${port}`;
  host = spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: ROOT, stdio: 'ignore', env: { PATH: `${dir}/bin:${process.env.PATH}`, HOME: path.join(dir, 'home'), TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: path.join(ROOT, 'test', 'fixtures', 'claude-mcp-stub.sh'), ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_GITHUB_API: `http://127.0.0.1:${github.port}` } });
  for (let i = 0; i < 300 && !(await fetch(`${base}/__health`).catch(() => null))?.ok; i++) await Bun.sleep(100);
}, 40_000);
afterAll(() => { host?.kill('SIGTERM'); github?.stop(true); });

test('a token GitHub refuses is not connected, for the repositories and for the agents', async () => {
  for (const id of ['git', 'mcp:github']) {
    const r = await post(`/__api/setup/${id}`, { token: BAD });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('GitHub refused this token');
    expect((await capability(id)).ok).toBe(false);
  }
  expect(saved()).toBe('');
});

test('GitHub connected for the agents also serves the repositories', async () => {
  expect((await post('/__api/setup/mcp:github', { token: GOOD })).status).toBe(200);
  expect(saved()).toContain(GOOD);
  expect((await capability('mcp:github')).ok).toBe(true);
  expect((await capability('git')).ok).toBe(true);
  expect((await post('/__api/setup/git', { token: GOOD })).json).toMatchObject({ ok: true, login: 'octo' });
});

test('the browser sign-in passes the questions of gh and shows the code', async () => {
  await post('/__api/setup/git', { action: 'device' });
  let device: any;
  for (let i = 0; i < 100 && !device?.code && !device?.error; i++) {
    await Bun.sleep(100);
    device = (await post('/__api/setup/git', { action: 'poll' })).json.device;
  }
  await post('/__api/setup/git', { action: 'cancel' });
  expect(device).toMatchObject({ code: 'ABCD-1234', url: 'https://github.com/login/device', error: null });
});

test('after GitHub is disconnected no copy of the token stays for git', async () => {
  await post('/__api/setup/mcp:github', { token: GOOD });
  expect(saved()).toContain(GOOD);
  expect((await fetch(`${base}/__api/setup/mcp:github`, { method: 'DELETE' })).status).toBe(200);
  expect(saved()).not.toContain(GOOD);
  expect((await capability('git')).ok).toBe(false);
});
