// Where a restricted session's permissions (session-profile.ts) meet its own repo or folder (lib/restricted-repo.ts).
import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');

test('a restricted session never sets where its own repo or folder is: the host mounts, fetches from and deletes what these name', () => {
  const r = runInChild(`
    const sp = await import('./server/session-profile.ts');
    const given = { fork: { path: '/x', objectsRo: '/etc' }, forkPending: { branch: 'b' }, ownFolder: { path: '/y' }, note: 'mine' };
    const create = { ...given };
    for (const k of sp.PROTECTED_METADATA) delete create[k];
    emit({ patch: sp.sanitizeOwnPatch({ metadata: given }).metadata, create });
  `, { ARIGAMI_DIR: tmpDir('seam-'), HOME: tmpDir('seam-h-') });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({ patch: { note: 'mine' }, create: { note: 'mine' } });
});

test('"use this folder anyway" for a profile goes by its id, whatever its display name; a changed session counts as ALL the profiles its copy was made from', () => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path');
    const D = process.env.ARIGAMI_DIR;
    const { cfg } = await import('./server/lib/config.ts');
    cfg.sandbox = { mode: 'docker', image: 'x' };
    const sp = await import('./server/session-profile.ts'), rr = await import('./server/lib/restricted-repo.ts');
    rr.wire({ getSession: () => null, patchSession() {}, setCwd() {}, routeRun: async () => null, sidecar: false, workRoots: [], untildify: (p) => p, libraryOf: sp.libraryOf });
    const ws = path.join(D, 'workspace'); fs.mkdirSync(ws, { recursive: true });
    sp.writeStore({ profiles: { 'my-jobs': { name: 'My jobs' }, b: { name: 'B' }, decoy: { name: 'my-jobs' } }, attach: {} });
    const a = sp.namedProfile('my-jobs'), ab = sp.narrow(a, sp.namedProfile('b'));
    const copy = (id, was) => { const st = sp.readStore(); sp.writeStore({ profiles: st.profiles, attach: st.attach, sessions: { ...st.sessions, [id]: { spec: { name: was.name }, was, base: {} } } }); return sp.namedProfile('@' + id); };
    const free = (profile) => rr.ownFolderReason({ id: 's', profile, cwd: ws, metadata: {} }) === null;
    const one = copy('sess_one', a), two = copy('sess_two', ab), gone = { ...one, layers: [{ name: 'my-jobs', tools: null, domains: null, ref: '@sess_gone' }] };
    rr.setProfileAnyway('my-jobs', true, 'owner');
    const only = { named: free(a), decoy: free(sp.namedProfile('decoy')), twoLayers: free(ab), one: free(one), two: free(two), gone: free(gone) };
    rr.setProfileAnyway('b', true, 'owner');
    emit({ only, both: { twoLayers: free(ab), two: free(two) } });
  `, { ARIGAMI_DIR: tmpDir('seam-'), HOME: tmpDir('seam-h-') });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({ only: { named: true, decoy: false, twoLayers: false, one: true, two: false, gone: false }, both: { twoLayers: true, two: true } });
});

test('a Full session is refused on a written folder however the folder is spelled (~)', () => {
  const home = tmpDir('seam-h-');
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path');
    const taint = await import('./server/lib/taint.ts'), sbx = await import('./server/lib/sandbox.ts');
    const w = path.join(process.env.HOME, 'written'); fs.mkdirSync(w); taint.record([w], 'sess_gone', 'test');
    emit([w, '~/written', '~/other'].map((cwd) => !!sbx.launchRefusal({ cwd }, { id: 'claude', sandbox: true })));
  `, { ARIGAMI_DIR: tmpDir('seam-'), HOME: home });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual([true, true, false]);
});

const kids: ChildProcess[] = [];
let tag = ''; // this host's own instance tag (lib/sandbox.ts instanceTag): its egress container outlives the host by design
afterAll(async () => {
  for (const k of kids) { const gone = new Promise((r) => k.once('exit', r)); k.kill('SIGTERM'); await Promise.race([gone, Bun.sleep(5000)]); }
  if (!tag) return;
  const own = String(spawnSync('docker', ['ps', '-aq', '--filter', `label=arigami.sandbox.instance=${tag}`], { encoding: 'utf8' }).stdout || '').split('\n').filter(Boolean);
  if (own.length) spawnSync('docker', ['rm', '-f', ...own]);
  spawnSync('docker', ['network', 'rm', `arigami-sbx-${tag}-int`, `arigami-sbx-${tag}-out`]);
}, 30_000);

test('a child of a Full session that names the profile "full" is Full: it gets its worktree as ever', async () => {
  const dir = tmpDir('seam-host-'), home = path.join(dir, 'home'), repo = path.join(dir, 'repos', 'app');
  for (const d of [home, repo]) fs.mkdirSync(d, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: home } });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 'a@b'); g('config', 'user.name', 'x'); g('commit', '-q', '--allow-empty', '-m', 'i');
  const engine = path.join(dir, 'stub.js');
  fs.writeFileSync(engine, `#!${process.execPath}\nsetInterval(()=>{},1e6);\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ reposDir: path.join(dir, 'repos'), sandbox: { mode: 'docker', image: 'arigami-sandbox:latest' } }));
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  tag = crypto.createHash('sha256').update(`${dir}:${port}`).digest('hex').slice(0, 8);
  kids.push(spawn('bun', ['server/index.ts'], { cwd: ROOT, env: { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'C.UTF-8', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: engine, ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_TELEMETRY: '0' }, stdio: 'ignore' }));
  const codeFile = path.join(dir, 'run', 'pairing-code');
  for (let i = 0; i < 400 && !(fs.existsSync(codeFile) && (await fetch(base + '/__health').catch(() => null))?.ok); i++) await Bun.sleep(60);
  const post = async (p: string, body: unknown, headers: Record<string, string>) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any, cookie: String(r.headers.get('set-cookie') || '').split(';')[0] }; };
  const { cookie } = await post('/__api/auth/pair', { code: fs.readFileSync(codeFile, 'utf8').trim(), email: 'owner@example.com' }, {});
  const pm = (await post('/__api/sessions', { title: 'pm', cwd: repo }, { cookie })).json;
  const full = (await post('/__api/sessions', { master: pm.id, kind: 'full', subtask: 'plain', profile: 'full' }, { cookie })).json;
  expect([full.profile ?? null, full.metadata.forkPending ?? null, fs.existsSync(path.join(full.metadata.worktree || '/none', '.git'))]).toEqual([null, null, true]);
  const kept = (await post('/__api/sessions', { master: pm.id, kind: 'full', subtask: 'narrow', profile: 'restricted' }, { cookie })).json;
  // why it was refused, for the card in the cockpit: nothing here
  const why = await (await fetch(`${base}/__api/taint?session=${full.id}`, { headers: { cookie } })).json() as any;
  expect(why).toMatchObject({ refused: null, repo: true, lost: false, wrote: [] });
  // a restricted one gets no linked worktree of the owner's repo (its own repo is made, or is still being made)
  expect([kept.profile?.name, !!(kept.metadata.forkPending || kept.metadata.fork), g('worktree', 'list').trim().split('\n').length]).toEqual(['Restricted', true, 2]);
}, 60_000);
