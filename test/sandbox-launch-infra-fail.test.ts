// A restricted launch (docker mode) whose networks or egress container cannot be created is refused, and no session
// container is created: the egress proxy is the only way out, so without it there is nothing to run in. The REAL launch
// path runs (wrapSpawn → the sandbox-launch process) against a stub `docker` (sandbox.docker) that records every call
// and fails one chosen step — no daemon, no real network. The host relay's address is already on disk, so the infra
// failure is the only thing that can stop the launch; the control shows the same launch reaching `docker run`.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

/** Launch one restricted session with a stub docker that fails at `failAt`; what it was asked to do, and how it ended. */
function launch(failAt: string): { code: number | null; err: string; calls: string[][]; specLeft: number } {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
    const D = process.env.ARIGAMI_DIR, log = path.join(D, 'docker-calls.jsonl'), stub = path.join(D, 'docker-stub.js');
    fs.writeFileSync(stub, '#!' + process.execPath + '\\n' + \`
      const a = process.argv.slice(2), fs = require('node:fs');
      fs.appendFileSync(\${JSON.stringify(log)}, JSON.stringify(a) + '\\\\n');
      const step = a[0] === 'network' && a[1] === 'create' ? (a.at(-1).endsWith('-int') ? 'internal' : 'outside')
        : a[0] === 'run' && a.includes('-d') ? 'egress' : a[0] === 'network' && a[1] === 'connect' ? 'connect' : '';
      if (step && step === \${JSON.stringify(${JSON.stringify(failAt)})}) { process.stderr.write('stub: all predefined address pools have been fully subnetted'); process.exit(1); }
      if (a[1] === 'inspect') process.exit(1); // nothing exists yet
    \`, { mode: 0o755 });
    const { cfg } = await import('./server/lib/config.ts');
    cfg.sandbox = { mode: 'docker', image: 'stub-image', docker: stub };
    const sbx = await import('./server/lib/sandbox.ts');
    const cwd = path.join(D, 'workspace', 'job'); fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(sbx.egressDir(), { recursive: true });
    fs.writeFileSync(path.join(sbx.egressDir(), 'config.json'), JSON.stringify({ hostTarget: '127.0.0.1:1' }));
    const b = sbx.wrapSpawn({ id: 'sess_infra', profile: { name: 'p' }, cwd }, { bin: 'claude', args: [], cwd, env: { PATH: '/usr/bin:/bin', ARIGAMI_SESSION_ID: 'sess_infra' } }, 'claude');
    const p = spawnSync(b.bin, b.args, { cwd: b.cwd, env: b.env, encoding: 'utf8', timeout: 20000 });
    emit({ code: p.status, err: p.stderr, specLeft: fs.readdirSync(path.join(D, 'sandbox', 'run')).length,
      calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map((l) => JSON.parse(l)) : [] });
  `, { ARIGAMI_DIR: tmpDir('infrafail-'), ARIGAMI_PORT: '3505', HOME: tmpDir('infrafail-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
}
/** The calls that create a session's container (any `run`/`create` that is not the egress). */
const sessionRuns = (calls: string[][]) => calls.filter((a) => (a[0] === 'run' || a[0] === 'create') && !a.includes('arigami.sandbox.role=egress'));

test('control: with the networks and the egress up, the same launch does create the session container', () => {
  const o = launch('none');
  expect(o.err).toBe('');
  expect(o.code).toBe(0);
  expect(sessionRuns(o.calls).length).toBe(1);
  expect(sessionRuns(o.calls)[0]).toContain('arigami.sandbox.role=session');
});

for (const [failAt, says] of [
  ['internal', /cannot create network .*-int/],
  ['outside', /cannot create network .*-out/],
  ['egress', /cannot start the egress container/],
  ['connect', /cannot attach the egress container/],
] as const) {
  test(`refused, and no session container is created, when this step fails: ${failAt}`, () => {
    const o = launch(failAt);
    expect(o.code).toBe(1);
    expect(o.err).toMatch(says);
    expect(sessionRuns(o.calls)).toEqual([]);
    expect(o.specLeft).toBe(0); // the launch spec (it holds the session's env) does not stay behind
  });
}
