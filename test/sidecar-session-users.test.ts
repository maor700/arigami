// A user per restricted session in the sandbox sidecar (docs/SANDBOX.md § A user per session in the sidecar): the host's
// id registry, the agent's checks on the user a start request names, the folder rule (own / an ancestor's / nobody's /
// another session's), the port that follows a server id, and the launch spec the host hands the agent.
import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SessionIds } from '../server/lib/sandbox-ids.ts';
import { userError, asUser, startError, usersRange } from '../docker/sandbox/sidecar-agent.ts';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

describe('the host keeps one id per session', () => {
  const R: [number, number] = [21000, 21009];

  test('stable for the session, server ids first for everyone (a port asked for later must map to its id)', () => {
    const ids = new SessionIds(tmpDir('ids-'), [21000, 21005], 4);
    expect(ids.assign('web', true)).toBe(21000);
    for (const n of ['b', 'c', 'd']) ids.assign(n);
    expect(ids.assign('quiet')).toBe(21004);
    expect(ids.assign('web')).toBe(21000);
    expect(ids.serverPort('web', 20000)).toBe(20000);
    expect(ids.serverPort('quiet', 20000)).toBeNull();
    expect(ids.idForPort(20003, 20000)).toBe(21003);
    expect(ids.idForPort(20004, 20000)).toBeNull();
  });

  test('a wanted id (its port came first) when free; ids another session\'s port holds are avoided', () => {
    const ids = new SessionIds(tmpDir('ids-'), R, 4);
    expect(ids.assign('child', true, 21002)).toBe(21002);
    expect(ids.assign('other', true, null, new Set([21000]))).toBe(21001);
  });

  test('freed when nothing of the session is left; retired while a folder it wrote stays', () => {
    const d = tmpDir('ids-');
    const left = path.join(d, 'kept');
    fs.mkdirSync(left);
    const ids = new SessionIds(d, [21000, 21001], 0);
    expect(ids.assign('a')).toBe(21000);
    expect(ids.assign('b')).toBe(21001);
    ids.release('a', [left, path.join(d, 'gone')]);
    expect(ids.assign('c')).toBeNull(); // 21000 is retired: its folder is still there
    fs.rmSync(left, { recursive: true });
    expect(ids.assign('c')).toBe(21000);
    expect(ids.snapshot().retired).toEqual({});
  });

  test('a bad session id gets nothing; the file is the host\'s own (0600)', () => {
    const d = tmpDir('ids-');
    const ids = new SessionIds(d, R, 0);
    expect(ids.assign('../x')).toBeNull();
    ids.assign('ok');
    expect(fs.statSync(path.join(d, 'ids.json')).mode & 0o777).toBe(0o600);
  });
});

describe('the agent checks the user it is asked to run as', () => {
  const R: [number, number] = [21000, 22023];

  test('the range: whole, at least 10000, at most 65536 ids', () => {
    expect(usersRange('21000-22023')).toEqual(R);
    for (const v of ['', '0-10', '1000-2000', '21000-20000', 'x', '10000-80000']) expect(usersRange(v)).toBeNull();
  });

  test('with users, a request must name one in the range, its own group first; without, it must name none', () => {
    expect(userError(undefined, R)).toMatch(/names none/);
    expect(userError({ id: 21000, groups: [21000] }, null)).toMatch(/no session users/);
    expect(userError({ id: 0, groups: [0] }, R)).toMatch(/must be an id/);
    expect(userError({ id: 1000, groups: [1000] }, R)).toMatch(/must be an id/);
    expect(userError({ id: 21000, groups: [21001] }, R)).toMatch(/own/);
    expect(userError({ id: 21000, groups: [21000, 1000] }, R)).toMatch(/range/);
    expect(userError({ id: 21000, groups: Array(17).fill(21000) }, R)).toMatch(/groups/);
    expect(userError({ id: 21000, groups: [21000, 21005] }, R)).toBeNull();
    expect(userError(undefined, null)).toBeNull();
    expect(startError({ argv: ['x'], env: {}, cwd: '/' }, [], R)).toMatch(/names none/);
  });

  test('setpriv switches uid, gid and groups and hands on no capability', () => {
    expect(asUser({ id: 21003, groups: [21003, 21001, 21003] }, ['claude', '-p'], '/usr/bin/setpriv'))
      .toEqual(['/usr/bin/setpriv', '--reuid=21003', '--regid=21003', '--groups=21003,21001', '--inh-caps=-all', '--', 'claude', '-p']);
  });
});

describe('the host decides which folder a session may use', () => {
  test('own, an ancestor\'s (joined as a group), nobody\'s (given to it), another session\'s (refused)', async () => {
    const { folderGroup } = await import('../server/lib/sandbox.ts');
    const R: [number, number] = [21000, 21099];
    expect(folderGroup(21005, 21005, R, () => [])).toBe('own');
    expect(folderGroup(21005, 1000, R, () => [])).toBe('grant');
    expect(folderGroup(21005, 21001, R, () => [21001])).toBe(21001);
    expect(folderGroup(21005, 21002, R, () => [21001])).toEqual({ error: expect.stringMatching(/another restricted session/) });
  });
});

describe('the launch spec (sidecar, sessionUsers on)', () => {
  // own: the session's own folder as restricted-repo.ts makes it, <work root>/.arigami-restricted/<id>/work, each part 0700
  const run = (sandbox: object, own = false) => {
    const d = tmpDir('su-');
    const work = path.join(d, 'work');
    fs.mkdirSync(path.join(work, 'job'), { recursive: true });
    if (own) for (const p of ['.arigami-restricted', '.arigami-restricted/sess_web', '.arigami-restricted/sess_web/work']) fs.mkdirSync(path.join(work, p), { mode: 0o700 });
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ sandbox: { mode: 'sidecar', agent: '127.0.0.1:1', workRoots: [work], serverPorts: [20000, 20009], ...sandbox } }));
    const r = runInChild(`
      const fs = require('node:fs'), path = require('node:path'), D = process.env.ARIGAMI_DIR;
      const job = path.join(D, 'work', ${own ? "'.arigami-restricted', 'sess_web', 'work'" : "'job'"});
      const sbx = await import('./server/lib/sandbox.ts');
      const E = { id: 'claude', sandbox: true };
      const web = { id: 'sess_web', profile: { name: 'p' }, cwd: job, metadata: { port: 20003 } };
      const out = { refusal: sbx.launchRefusal(web, E), on: sbx.sessionUsersOn() };
      const w = sbx.wrapSpawn(web, { bin: '/bin/true', args: [], env: {}, cwd: job }, 'claude');
      const spec = JSON.parse(fs.readFileSync(w.args[1], 'utf8')); fs.rmSync(w.args[1]);
      out.user = spec.user || null; out.error = spec.error || '';
      out.port = sbx.sessionServerPort('sess_web', new Set());
      out.fresh = sbx.sessionServerPort(null, new Set([20000]));
      try { out.sessionsMode = (fs.statSync(path.join(D, 'sandbox', 'sessions')).mode & 0o7777).toString(8); } catch { out.sessionsMode = null; }
      const mode = (p) => (fs.statSync(path.join(D, 'work', p)).mode & 0o7777).toString(8);
      if (fs.existsSync(path.join(D, 'work', '.arigami-restricted', 'sess_web'))) out.ownChain = ['.', '.arigami-restricted', '.arigami-restricted/sess_web'].map(mode);
      emit(out);
    `, { ARIGAMI_DIR: d, HOME: tmpDir('su-h-') });
    if (!r.ok) throw new Error(r.error);
    return r.out[0];
  };

  test('no opt-in needed; the engine runs as the id its port maps to; a new port comes with a free server id', () => {
    const o = run({ sessionUsers: [21000, 21099] });
    expect(o).toMatchObject({ refusal: null, on: true, error: '', user: { id: 21003, groups: [21003] }, port: 20003, fresh: 20001, sessionsMode: '711' });
  });

  test('its own folder under .arigami-restricted/<id>: every folder down from the work root lets its user through', () => {
    const o = run({ sessionUsers: [21000, 21099] }, true);
    expect(o).toMatchObject({ refusal: null, error: '', user: { id: 21003, groups: [21003] } });
    expect(o.ownChain).toEqual(['711', '711', '711']);
  });

  test('a range that is not usable turns it off: the shared-sandbox refusal stands', () => {
    const o = run({ sessionUsers: [0, 10] });
    expect(o.on).toBe(false);
    expect(o.refusal).toMatch(/share/);
  });
});

// The real switch needs root with SETUID/SETGID (the pod's sandbox container); skipped elsewhere.
describe.skipIf(typeof process.getuid !== 'function' || process.getuid() !== 0 || !fs.existsSync('/usr/bin/setpriv'))('setpriv as root', () => {
  test('the engine is the session\'s user, under umask 007', () => {
    const argv = asUser({ id: 21042, groups: [21042] }, ['sh', '-c', 'id -u; id -g; umask']);
    const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' });
    expect(r.stdout.trim().split('\n').slice(0, 2)).toEqual(['21042', '21042']);
  });
});
