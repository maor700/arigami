// An internal network or an egress container that merely has the right NAME is not ours. One that is not --internal
// would let a restricted session out around the egress proxy; one of somebody else is refused, with the reason, and never
// removed. A stub `docker` answers the inspects and records every call — no daemon.
import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import * as infra from '../server/lib/sandbox-infra.ts';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const TAG = 'abcd1234', P = `arigami-sbx-${TAG}`;
const lab = (role: string, tag = TAG) => ({ 'arigami.sandbox': '1', 'arigami.sandbox.instance': tag, 'arigami.sandbox.role': role });
const net = (o: object = {}) => ({ Name: `${P}-int`, Id: 'i'.repeat(64), Internal: true, Labels: lab('net-internal'), ...o });
const egress = (o: { running?: boolean; labels?: object | null; nets?: Record<string, object> } = {}) => ({
  State: { Running: o.running ?? true }, Config: { Labels: o.labels === undefined ? lab('egress') : o.labels },
  NetworkSettings: { Networks: o.nets ?? { [`${P}-out`]: { NetworkID: 'o'.repeat(64) }, [`${P}-int`]: { NetworkID: 'i'.repeat(64) } } },
});

/** A stub docker: what inspects answer (null = does not exist), and whether `network create` finds the name taken. */
function stub(world: { int?: object | null; out?: object | null; egress?: object | null; taken?: object }) {
  const d = tmpDir('owned-'), log = path.join(d, 'calls'), bin = path.join(d, 'docker');
  fs.writeFileSync(path.join(d, 'world.json'), JSON.stringify({ int: null, out: {}, egress: null, ...world }));
  fs.writeFileSync(bin, `#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');
const W=${JSON.stringify(path.join(d, 'world.json'))},w=JSON.parse(fs.readFileSync(W,'utf8'));
if(a[0]==='network'&&a[1]==='create'&&a.at(-1).endsWith('-int')&&w.taken){w.int=w.taken;delete w.taken;fs.writeFileSync(W,JSON.stringify(w));process.stderr.write('network with name x already exists');process.exit(1);}
if(a[1]==='inspect'){const n=a.at(-1),o=n.endsWith('-int')?w.int:n.endsWith('-egress')?w.egress:w.out;if(!o)process.exit(1);
 const f=a[a.indexOf('-f')+1];console.log(a.includes('-f')&&f==='{{.State.Running}}'?o.State.Running:JSON.stringify(a.includes('-f')?o:[o]));}
`, { mode: 0o755 });
  const spec = { docker: bin, prefix: P, tag: TAG, image: 'img', internal: `${P}-int`, outside: `${P}-out`, outsideExternal: false, egress: `${P}-egress`, egressDir: d, egressDirSource: d, codeDirSource: d, user: '1:1' } as infra.InfraSpec;
  const calls = (): string[][] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const did = (...w: string[]) => calls().some((a) => w.every((x, i) => a[i] === x));
  const run = (f: (s: infra.InfraSpec) => void, over: object = {}): string => { try { f({ ...spec, ...over }); return ''; } catch (e) { return (e as Error).message; } };
  return { run, did, removed: () => calls().some((a) => a.includes('rm')), created: () => did('network', 'create') };
}

describe('the internal network', () => {
  test('absent: created --internal; ours and internal: used as it is', () => {
    const a = stub({ int: null });
    expect(a.run(infra.ensureNetworks)).toBe('');
    expect(a.created()).toBe(true);
    const b = stub({ int: net() });
    expect(b.run(infra.ensureNetworks)).toBe('');
    expect(b.created()).toBe(false);
  });
  const foreign: [string, object, RegExp][] = [
    ['not internal', net({ Internal: false }), /not internal/],
    ['no Internal field', net({ Internal: undefined }), /not internal/],
    ['no labels', net({ Labels: null }), /not this host's/],
    ["another instance's", net({ Labels: lab('net-internal', 'ffff0000') }), /not this host's/],
    ['another role', net({ Labels: lab('net-outside') }), /not this host's/],
  ];
  for (const [what, n, why] of foreign) {
    test(`existing, ${what}: refused with the reason, left alone`, () => {
      const s = stub({ int: n });
      const e = s.run(infra.ensureNetworks);
      expect(e).toMatch(why);
      expect(e).toContain(`${P}-int`);
      expect([s.created(), s.removed()]).toEqual([false, false]);
    });
  }
  test('taken between the look and the create: judged the same way', () => {
    expect(stub({ taken: net({ Internal: false }) }).run(infra.ensureNetworks)).toMatch(/not internal/);
    expect(stub({ taken: net() }).run(infra.ensureNetworks)).toBe('');
  });
});

describe('the egress container', () => {
  test('ours, running, on both networks: used as it is — the outside one given by name or by id', () => {
    const s = stub({ int: net(), egress: egress() });
    expect(s.run(infra.ensureEgress)).toBe('');
    expect([s.did('run'), s.removed()]).toEqual([false, false]);
    const byId = stub({ int: net(), egress: egress({ nets: { corp: { NetworkID: 'c'.repeat(64) }, [`${P}-int`]: {} } }) });
    expect(byId.run(infra.ensureEgress, { outside: 'c'.repeat(12), outsideExternal: true })).toBe('');
    expect(byId.did('run')).toBe(false);
  });
  for (const [what, e] of [['stopped', egress({ running: false })], ['not on the internal network', egress({ nets: { [`${P}-out`]: {} } })], ['not on the outside network', egress({ nets: { [`${P}-int`]: {} } })]] as const) {
    test(`ours but ${what}: replaced`, () => {
      const s = stub({ int: net(), egress: e });
      expect(s.run(infra.ensureEgress)).toBe('');
      expect([s.did('rm', '-f', `${P}-egress`), s.did('run', '-d')]).toEqual([true, true]);
    });
  }
  for (const [what, e] of [['no labels', egress({ labels: null })], ["another instance's", egress({ labels: lab('egress', 'ffff0000') })], ['another role', egress({ labels: lab('session') })], ['stopped, no labels', egress({ labels: {}, running: false })]] as const) {
    test(`not ours (${what}): refused with the reason, never removed or started`, () => {
      const s = stub({ int: net(), egress: e });
      expect(s.run(infra.ensureEgress)).toMatch(/not this host's/);
      expect([s.did('run'), s.removed()]).toEqual([false, false]);
    });
  }
});

test('a restricted launch on a pre-existing network that is not internal: refused, no session container', () => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
    const D = process.env.ARIGAMI_DIR, log = path.join(D, 'calls'), stub = path.join(D, 'docker');
    const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'i', docker: stub };
    const sbx = await import('./server/lib/sandbox.ts'), tag = sbx.instanceTag();
    fs.writeFileSync(stub, '#!' + process.execPath + '\\nconst a=process.argv.slice(2);require("fs").appendFileSync(' + JSON.stringify(log) + ',JSON.stringify(a)+"\\\\n");if(a[0]==="network"&&a[1]==="inspect")console.log(JSON.stringify({Internal:a.at(-1).endsWith("-int")?false:undefined,Labels:{"arigami.sandbox":"1","arigami.sandbox.instance":' + JSON.stringify(tag) + ',"arigami.sandbox.role":"net-internal"}}));else if(a[1]==="inspect")process.exit(1);', { mode: 0o755 });
    const cwd = path.join(D, 'workspace', 'job'); fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(sbx.egressDir(), { recursive: true });
    fs.writeFileSync(path.join(sbx.egressDir(), 'config.json'), JSON.stringify({ hostTarget: '127.0.0.1:1' }));
    const b = sbx.wrapSpawn({ id: 'sess_x', profile: { name: 'p' }, cwd }, { bin: 'claude', args: [], cwd, env: { PATH: '/usr/bin:/bin' } }, 'claude');
    const p = spawnSync(b.bin, b.args, { cwd: b.cwd, env: b.env, encoding: 'utf8', timeout: 20000 });
    emit({ code: p.status, err: p.stderr, runs: fs.readFileSync(log, 'utf8').split('\\n').filter((l) => l.startsWith('["run"')).length });
  `, { ARIGAMI_DIR: tmpDir('owned-l-'), ARIGAMI_PORT: '3515', HOME: tmpDir('owned-lh-') });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toMatchObject({ code: 1, runs: 0 });
  expect(r.out[0].err).toMatch(/not internal/);
});
