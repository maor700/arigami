// What POST /__api/sessions does with a folder of its own and with an engine that does not start — isolated host.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { until } from './_engine-host.js';
import { tmpDir } from './_tmp.js';
import { startHost, stopHost } from './_host-port.ts';

const ROOT = path.resolve(import.meta.dir, '..');
let host: ChildProcess, base = '', repo = '', dir = '';

const api = async (method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> => {
  const r = await fetch(`${base}/__api${p}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=a@b', '-c', 'user.name=x', ...a], { encoding: 'utf8' }).trim();
const chat = async (id: string): Promise<any[]> => { const j = (await api('GET', `/sessions/${id}/chat`)).json; return Array.isArray(j) ? j : j.events; };

beforeAll(async () => {
  dir = tmpDir('new-session-');
  repo = path.join(dir, 'code', 'shop');
  for (const d of [repo, path.join(dir, 'home'), path.join(dir, 'plain'), path.join(dir, 'repos')]) fs.mkdirSync(d, { recursive: true });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'cart.js'), 'v1\n');
  git('add', '-A'); git('commit', '-qm', 'first');
  const stub = path.join(dir, 'claude.sh');
  fs.writeFileSync(stub, '#!/bin/sh\nexec sleep 3600\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ reposDir: path.join(dir, 'repos') }));
  const up = await startHost((port) => spawn('bun', ['--no-env-file', 'server/index.ts'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: path.join(dir, 'home'), TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off', ARIGAMI_SCREEN_ENABLED: '0',
      ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_CODEX_BIN: path.join(dir, 'no-codex'), ARIGAMI_AGY_BIN: path.join(dir, 'no-agy'), ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa') },
  }));
  host = up.host; base = `http://127.0.0.1:${up.port}`;
}, 60_000);
afterAll(async () => { if (host) await stopHost(host); }, 30_000);

test('worktree: true starts the session in a copy of the repo, on a branch of its own that Merge and delete know', async () => {
  const s = (await api('POST', '/sessions', { title: 'Fix the cart', cwd: repo, worktree: true })).json;
  const md = s.metadata;
  expect([md.base, md.branch.replace(/-[a-z0-9]{4}$/, ''), s.cwd]).toEqual(['main', 'session/fix-the-cart', md.worktree]);
  expect(fs.readFileSync(path.join(md.worktree, 'cart.js'), 'utf8')).toBe('v1\n');
  expect(path.resolve(md.worktree)).not.toBe(repo);
  expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  expect((await api('GET', `/sessions/${s.id}/merge/status`)).json).toMatchObject({ branch: md.branch, base: 'main' });
  const second = (await api('POST', '/sessions', { title: 'תיקון', cwd: repo, worktree: true })).json;
  expect(second.metadata.worktree).not.toBe(md.worktree);
  await api('DELETE', `/sessions/${s.id}?worktree=1`);
  for (let i = 0; i < 100 && fs.existsSync(md.worktree); i++) await Bun.sleep(100);
  expect(fs.existsSync(md.worktree)).toBe(false);
}, 30_000);

test('without the flag the session works in the folder itself', async () => {
  const s = (await api('POST', '/sessions', { title: 'here', cwd: repo })).json;
  expect([s.cwd, s.metadata.worktree]).toEqual([repo, undefined]);
});

test('a folder that is not a repo gives the reason and makes no session', async () => {
  const count = async () => (await api('GET', '/sessions')).json.length;
  const before = await count();
  const r = await api('POST', '/sessions', { title: 'x', cwd: path.join(dir, 'plain'), worktree: true });
  expect([r.status, r.json.error]).toEqual([409, expect.stringContaining('not a git repository')]);
  expect(await count()).toBe(before);
});

test('an engine that does not start keeps the first message in the chat, in front of the error', async () => {
  const s = (await api('POST', '/sessions', { title: 'x', engine: 'gemini', prompt: 'write the report', cwd: path.join(dir, 'plain') })).json;
  const said = (await chat(s.id)).filter((e) => e.kind === 'user' || e.kind === 'error');
  expect(said.map((e) => [e.kind, e.kind === 'user' ? e.text : /failed to start/.test(e.text)])).toEqual([['user', 'write the report'], ['error', true]]);
});

test('an engine without a sign-in keeps the first message in the chat, in front of the sign-in card', async () => {
  const s = (await api('POST', '/sessions', { title: 'x', engine: 'codex', prompt: 'write the report', cwd: path.join(dir, 'plain') })).json;
  const said = await until('the card', async () => { const evs = await chat(s.id); return evs.some((e) => e.kind === 'setup') && evs; });
  expect(said.map((e) => [e.kind, e.text || e.capability])).toEqual([['user', 'write the report'], ['setup', 'codex']]);
});

test("a card's answer shows the button's words, and the agent gets the value", async () => {
  const s = (await api('POST', '/sessions', { title: 'card', cwd: path.join(dir, 'plain') })).json;
  const card = (await api('POST', `/sessions/${s.id}/action`, { prompt: 'Send it?', buttons: [{ label: 'Send the mail', value: 'send' }, { label: 'no', value: 'no' }] })).json;
  const actionId = card.id || (await api('GET', `/sessions/${s.id}`)).json.action.id;
  expect((await api('POST', `/sessions/${s.id}/action/answer`, { actionId, value: 'send' })).status).toBe(200);
  expect((await chat(s.id)).filter((e) => e.kind === 'user').map((e) => [e.text, e.label])).toEqual([['send', 'Send the mail']]);
});

test('detect-local names the folder with ~ resolved', async () => {
  fs.mkdirSync(path.join(dir, 'home', 'x'), { recursive: true });
  expect((await api('POST', '/onboarding/detect-local', { path: '~/x/' })).json).toMatchObject({ exists: true, isGit: false, path: path.join(dir, 'home', 'x') });
});
