// One contract for every engine: what its driver declares, and that a session moves to it and back.
// A real host (own port, own $ARIGAMI_DIR) runs against the recorded engines of test/_replay-engine.ts.
import { test, expect, beforeAll, afterAll, describe } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { hostDiag } from './_host-diag.js';
import { tmpDir } from './_tmp.js';
import { restrictedHost } from './_restricted-host.ts';

const ROOT = path.resolve(import.meta.dir, '..');
const ENGINES = ['claude', 'codex', 'gemini'] as const;
type Engine = (typeof ENGINES)[number];
const PAIRS = ENGINES.flatMap((from) => ENGINES.filter((to) => to !== from).map((to) => [from, to] as [Engine, Engine]));
// The last prose of each recorded turn.
const ANSWER: Record<Engine, RegExp> = { claude: /^ok$/, codex: /^ok$/, gemini: /\S/ };

let host: ChildProcess;
let dir: string;
let base: string;
let replayLog: string;

/** The three replay engines as binaries. `home` gets a sign-in for Codex and for Gemini. */
function engineEnv(at: string, home: string): Record<string, string> {
  const bin = (e: Engine) => {
    const f = path.join(at, `${e}-replay`);
    fs.writeFileSync(f, `#!/bin/sh\nexec ${process.execPath} --no-env-file ${path.join(ROOT, 'test/_replay-engine.ts')} ${e} "$@"\n`, { mode: 0o755 });
    return f;
  };
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"auth_mode":"chatgpt"}');
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'x');
  return {
    ARIGAMI_CLAUDE_BIN: bin('claude'), ARIGAMI_CODEX_BIN: bin('codex'), ARIGAMI_AGY_BIN: bin('gemini'),
    ARIGAMI_CODEX_HOME: path.join(home, '.codex'), ANTHROPIC_API_KEY: 'test', ARIGAMI_ENGINE_AUTOPICK: '1',
  };
}

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`${base}/__api${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 10_000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(40)) {
    const v = await fn();
    if (v) return v as T;
  }
  throw new Error(`not in time: ${what}`);
}

const get = async (id: string) => (await api('GET', `/sessions/${id}`)).json;
const chat = async (id: string): Promise<any[]> => (await api('GET', `/sessions/${id}/chat`)).json;
const logged = (kind: string): any[] => fs.readFileSync(replayLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === kind);
const log = (id: string, kind: string): any[] => logged(kind).filter((e) => e.session === id);
const results = (evs: any[]) => evs.filter((e) => e.kind === 'result' && !e.isError).length;

async function say(id: string, text: string): Promise<void> {
  const before = results(await chat(id));
  expect((await api('POST', `/sessions/${id}/message`, { text })).status).toBe(200);
  await until(`an answer to "${text}"`, async () => results(await chat(id)) > before && (await get(id)).claude.state === 'idle');
}
const start = async (engine: Engine, o: Record<string, unknown> = {}): Promise<string> =>
  (await api('POST', '/sessions', { title: `on ${engine}`, engine, cwd: path.join(dir, 'workspace'), ...o })).json.id;
/** Switches and waits for the opening turn. */
async function move(id: string, engine: Engine, model?: string) {
  const before = results(await chat(id));
  const r = await api('POST', `/sessions/${id}/engine`, { engine, ...(model ? { model } : {}) });
  if (r.status === 200) await until(`${engine} opens`, async () => results(await chat(id)) > before && (await get(id)).claude.state === 'idle');
  return r;
}

beforeAll(async () => {
  dir = tmpDir('arigami-engine-contract-');
  replayLog = path.join(dir, 'replay.jsonl');
  fs.writeFileSync(replayLog, '');
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'workspace'), { recursive: true });
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
  base = `http://127.0.0.1:${port}`;
  host = spawn('bun', ['--no-env-file', 'server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env, ...engineEnv(dir, path.join(dir, 'home')), REPLAY_LOG: replayLog, HOME: path.join(dir, 'home'), ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off',
      ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_DEFAULT_CWD: path.join(dir, 'workspace'),
      COMPOSIO_API_KEY: '', GH_TOKEN: '', GITHUB_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let said = '';
  host.stdout!.on('data', (d) => (said += d));
  host.stderr!.on('data', (d) => (said += d));
  await until('the host', async () => (await fetch(`${base}/__api/config`).catch(() => null))?.ok, 30_000).catch(() => {
    throw new Error(`host did not come up: ${said.slice(-1500)}${hostDiag(host)}`);
  });
}, 60_000);

afterAll(() => {
  host?.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('every engine declares the same four abilities, and Gemini\'s agree with what its CLI advertises', async () => {
  const id = await start('claude');
  const can = Object.fromEntries((await api('GET', `/sessions/${id}/engine`)).json.engines.map((e: any) => [e.engine, e.can]));
  expect(can).toEqual({
    claude: { resume: true, forkAt: 'message-uuid', replay: true, restrictedProfile: true },
    codex: { resume: true, forkAt: 'turn-id', replay: true, restrictedProfile: true },
    gemini: { resume: true, forkAt: null, replay: true, restrictedProfile: false },
  });
  const advertised = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures/gemini-acp/session-new.jsonl'), 'utf8').split('\n')[0]).result.agentCapabilities;
  expect('resume' in advertised.sessionCapabilities).toBe(can.gemini.resume);
});

describe.each(PAIRS)('%s → %s', (from, to) => {
  test('the conversation, and everything around it, goes on', async () => {
    const id = await start(from, { metadata: { worktree: path.join(dir, 'workspace'), branch: 'feat/x', ticket: 'ACME-1', chatMode: 'full' } });
    await api('POST', `/sessions/${id}/tabs`, { type: 'doc', title: 'Notes', format: 'markdown', body: 'keep me' });
    await api('POST', `/sessions/${id}/prompts`, { text: 'queued for later' });
    for (let n = 1; n <= 8; n++) await say(id, `request number ${n}.`);
    const was = await get(id);

    expect((await move(id, to)).status).toBe(200);
    const now = await get(id);
    expect(now.engine).toBe(to);
    for (const k of ['cwd', 'tabs', 'activeTabId', 'metadata', 'title', 'color', 'folderId', 'status']) expect(now[k]).toEqual(was[k]);
    expect(now.pendingPrompts.map((p: any) => p.text)).toEqual(['queued for later']);
    expect(now.claude.permissionMode).toBe(was.claude.permissionMode);
    expect(now.engineThreads[from]).toEqual({ conversationId: was.claude.sessionId, uptoSeq: expect.any(Number) });

    // the summary is written by the engine it moves to, from the older part only
    const shot = logged('one-shot').at(-1);
    expect(shot.engine).toBe(to);
    expect(shot.text).toContain('request number 2.');
    expect(shot.text).not.toContain('request number 3.');

    const first = log(id, 'message').filter((m) => m.engine === to)[0].text;
    expect(first).toContain(`SUMMARY WRITTEN BY ${to}`);
    expect(first).not.toContain('request number 2.');
    for (let n = 3; n <= 8; n++) expect(first).toContain(`USER: request number ${n}.`);

    const evs = await chat(id);
    const at = evs.findIndex((e) => e.kind === 'engine-switch');
    expect(evs[at]).toMatchObject({ from, to, returns: false, lastTurns: 6, summary: true });
    expect(evs.slice(at).some((e) => e.kind === 'user')).toBe(false); // the host's own request is not shown as the owner's
    expect(evs.slice(at).find((e) => e.kind === 'assistant-text').text).toMatch(ANSWER[to]);
  }, 60_000);

  test('going back resumes the first engine\'s own conversation and adds only what it missed', async () => {
    const id = await start(from);
    await say(id, 'said before the switch.');
    const own = (await get(id)).claude.sessionId;
    await move(id, to);
    await say(id, 'said on the other engine.');
    expect((await api('GET', `/sessions/${id}/engine`)).json.engines.find((e: any) => e.engine === from).returns).toBe(true);

    expect((await move(id, from)).status).toBe(200);
    expect((await get(id)).claude.sessionId).toBe(own);
    expect(log(id, 'conversation').at(-1)).toMatchObject({ engine: from, id: own, resumed: true });
    const back = log(id, 'message').at(-1).text;
    expect(back).toContain('said on the other engine.');
    expect(back).not.toContain('said before the switch.');
    expect((await chat(id)).filter((e) => e.kind === 'engine-switch').at(-1)).toMatchObject({ from: to, to: from, returns: true, summary: false });
  }, 60_000);
});

test('an empty session moves without a turn', async () => {
  const id = await start('claude');
  expect((await api('POST', `/sessions/${id}/engine`, { engine: 'codex' })).status).toBe(200);
  await until('codex is up', () => log(id, 'conversation').some((e) => e.engine === 'codex'));
  expect((await get(id)).claude.state).toBe('idle');
  expect(log(id, 'message')).toEqual([]);
});

test('a return picks up the model the engine ran on, and an explicit model wins', async () => {
  const id = await start('claude', { model: 'haiku' });
  await say(id, 'hello.');
  await move(id, 'codex', 'gpt-5.5');
  expect((await get(id)).claude.modelChoice).toBe('gpt-5.5');
  await move(id, 'claude');
  expect((await get(id)).claude.modelChoice).toBe('haiku');
  await move(id, 'codex');
  expect((await get(id)).claude.modelChoice).toBe('gpt-5.5');
});

test('what the owner writes while the switch is prepared reaches the new engine, with the handoff in front', async () => {
  const id = await start('claude');
  for (let n = 1; n <= 7; n++) await say(id, `step ${n}.`);
  fs.writeFileSync(`${replayLog}.slow`, '');
  try {
    const moving = api('POST', `/sessions/${id}/engine`, { engine: 'codex' });
    await until('the switch is announced', async () => (await get(id)).switchingEngine === 'codex');
    expect((await api('POST', `/sessions/${id}/engine`, { engine: 'gemini' })).json.code).toBe('switching');
    await api('POST', `/sessions/${id}/message`, { text: 'written meanwhile.' });
    fs.rmSync(`${replayLog}.slow`);
    const r = await moving;
    expect(r.json.session).toMatchObject({ engine: 'codex', switchingEngine: null });
  } finally {
    fs.rmSync(`${replayLog}.slow`, { force: true });
  }
  const got = await until('codex gets it', () => log(id, 'message').find((m) => m.engine === 'codex'));
  expect(got.text).toContain('USER: step 7.');
  expect(got.text.trimEnd()).toEndWith('written meanwhile.');
  await until('one answer', async () => (await get(id)).claude.state === 'idle');
  expect(log(id, 'message').filter((m) => m.engine === 'codex')).toHaveLength(1);
  expect((await chat(id)).filter((e) => e.kind === 'user').at(-1).text).toBe('written meanwhile.');
}, 30_000);

test('without a summary the owner\'s own messages go over instead, and the chat says so', async () => {
  const id = await start('claude');
  for (let n = 1; n <= 7; n++) await say(id, `ask ${n}.`);
  fs.writeFileSync(`${replayLog}.no-summary`, '');
  try {
    expect((await move(id, 'gemini')).status).toBe(200);
  } finally {
    fs.rmSync(`${replayLog}.no-summary`);
  }
  expect(log(id, 'message').at(-1).text).toContain('- ask 1.');
  expect((await chat(id)).some((e) => e.kind === 'system' && /could not write a summary/.test(e.text))).toBe(true);
}, 30_000);

test('a former conversation that no longer exists: the engine starts over with the whole handoff', async () => {
  const id = await start('claude');
  await say(id, 'the very first request.');
  await move(id, 'codex');
  fs.writeFileSync(`${replayLog}.lost`, '');
  try {
    expect((await move(id, 'claude')).status).toBe(200);
  } finally {
    fs.rmSync(`${replayLog}.lost`);
  }
  expect(log(id, 'conversation').at(-1)).toMatchObject({ engine: 'claude', resumed: false });
  expect(log(id, 'message').at(-1).text).toContain('the very first request.');
}, 30_000);

test('refused, with the reason and nothing changed: the same engine, an unknown one, a card that waits, one that is not connected', async () => {
  const id = await start('claude');
  await say(id, 'hello.');
  const refuse = async (engine: string) => {
    const r = await api('POST', `/sessions/${id}/engine`, { engine });
    return [r.status, r.json.code];
  };
  expect(await refuse('claude')).toEqual([409, 'same-engine']);
  expect(await refuse('llama')).toEqual([409, 'unknown-engine']);
  await api('POST', `/sessions/${id}/action`, { prompt: 'Which one?', buttons: [{ label: 'A', value: 'a' }] });
  expect(await refuse('codex')).toEqual([409, 'waiting']);
  expect((await api('GET', `/sessions/${id}/engine`)).json.blocked.code).toBe('waiting');
  await api('PATCH', `/sessions/${id}`, { action: null });
  const auth = path.join(dir, 'home', '.codex', 'auth.json');
  fs.renameSync(auth, `${auth}.off`);
  try {
    expect(await refuse('codex')).toEqual([409, 'not-connected']);
    expect((await api('GET', `/sessions/${id}/engine`)).json.engines.find((e: any) => e.engine === 'codex').status).toBe('not-connected');
  } finally {
    fs.renameSync(`${auth}.off`, auth);
  }
  expect((await get(id)).engine).toBe('claude');
  expect((await chat(id)).some((e) => e.kind === 'engine-switch')).toBe(false);
});

test('an engine that does not start leaves the session on the one it had', async () => {
  const id = await start('claude');
  await say(id, 'hello.');
  const own = (await get(id)).claude.sessionId;
  // Codex makes its home for the session here.
  const blocked = path.join(dir, 'codex', id);
  fs.mkdirSync(path.dirname(blocked), { recursive: true });
  fs.writeFileSync(blocked, 'not a folder');
  expect((await api('POST', `/sessions/${id}/engine`, { engine: 'codex' })).status).toBe(409);
  const s = await get(id);
  expect([s.engine, s.claude.sessionId, s.claude.state, s.switchingEngine]).toEqual(['claude', own, 'idle', null]);
  await say(id, 'still here.');
  expect(log(id, 'conversation').at(-1)).toMatchObject({ engine: 'claude', id: own, resumed: true });
});

test('a restricted session does not move to an engine that cannot enforce its profile, and no session switches an engine by itself', async () => {
  const at = tmpDir('arigami-engine-restricted-');
  const { ARIGAMI_AGY_BIN } = engineEnv(at, at);
  const R = await restrictedHost({ ARIGAMI_AGY_BIN, ARIGAMI_GEMINI_HOME: path.join(at, '.gemini'), REPLAY_LOG: path.join(at, 'log') });
  try {
    await R.store({ web: { tools: ['git'] } });
    const s = await R.session('web', { engine: 'claude' });
    const r = await R.call(R.admin, 'POST', `/sessions/${s.id}/engine`, { engine: 'gemini' });
    expect([r.status, r.json.code]).toEqual([409, 'restricted']);
    expect(r.json.error).toContain('gemini does not support running in the sandbox');
    const shown = (await R.call(R.admin, 'GET', `/sessions/${s.id}/engine`)).json.engines.find((e: any) => e.engine === 'gemini');
    expect([shown.status, shown.code, shown.can.restrictedProfile]).toEqual(['refused', 'restricted', false]);
    expect((await R.call(R.admin, 'GET', `/sessions/${s.id}`)).json.engine ?? 'claude').toBe('claude');

    const full = await R.session(undefined, { engine: 'claude' });
    expect((await R.call(R.admin, 'GET', `/sessions/${full.id}/engine`)).json.engines.find((e: any) => e.engine === 'gemini').status).toBe('ready');
    for (const own of [s, full]) expect((await R.call(own.token, 'POST', `/sessions/${own.id}/engine`, { engine: 'codex' })).status).toBe(403);
  } finally {
    await R.stop();
    fs.rmSync(at, { recursive: true, force: true });
  }
}, 90_000);
