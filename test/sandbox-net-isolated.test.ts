// The sessions' internal network isolates its gateway — without it a session reaches whatever the
// machine listens on with every address. Ours without it is made anew when only our egress is on it, refused (and left alone)
// with anything else on it; a docker too old for it starts, with a warning. (Session to session is not covered here.)
import { test, expect, describe } from 'bun:test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as infra from '../server/lib/sandbox-infra.ts';
import * as gate from '../docker/sandbox/docker-gate.ts';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const TAG = 'abcd1234', P = `arigami-sbx-${TAG}`, EG = `${P}-egress`;
const lab = (role: string) => ({ 'arigami.sandbox': '1', 'arigami.sandbox.instance': TAG, 'arigami.sandbox.role': role });
const iso = (v = '4') => ({ [`com.docker.network.bridge.gateway_mode_ipv${v}`]: 'isolated' });
const netw = (o: object = {}) => ({ Internal: true, Labels: lab('net-internal'), Options: {}, EnableIPv6: false, Containers: {}, ...o });
const on = (...names: string[]) => ({ Containers: Object.fromEntries(names.map((Name, i) => [`id${i}`, { Name }])) });

function stub(w: { int?: object | null; version?: string; egress?: object | null; rm?: string; taken?: object }) {
  const d = tmpDir('iso-'), log = path.join(d, 'calls'), bin = path.join(d, 'docker'), W = path.join(d, 'world.json');
  fs.writeFileSync(W, JSON.stringify({ int: null, version: '29.1.3', egress: { Config: { Labels: lab('egress') } }, ...w }));
  fs.writeFileSync(bin, `#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2),w=JSON.parse(fs.readFileSync(${JSON.stringify(W)},'utf8')),save=()=>fs.writeFileSync(${JSON.stringify(W)},JSON.stringify(w)),no=(m)=>{process.stderr.write(m);process.exit(1);};
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');
if(a[0]==='version')console.log(w.version);
else if(a[1]==='inspect'){const n=a.at(-1),o=n.endsWith('-int')?w.int:n.endsWith('-egress')?w.egress:{};if(!o)no('no such');console.log(JSON.stringify(o));}
else if(a[0]==='network'&&a[1]==='rm'){if(w.rm)no(w.rm);w.int=null;save();}
else if(a[0]==='network'&&a[1]==='create'&&w.taken){w.int=w.taken;delete w.taken;save();no('network already exists');}
`, { mode: 0o755 });
  const spec = { docker: bin, prefix: P, tag: TAG, image: 'i', internal: `${P}-int`, outside: `${P}-out`, outsideExternal: false, egress: EG, egressDir: d, egressDirSource: d, codeDirSource: d, user: '1:1' } as infra.InfraSpec;
  let warn = '', err = '';
  try { warn = infra.ensureNetworks(spec); } catch (e) { err = (e as Error).message; }
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  const create = calls.find((a) => a[0] === 'network' && a[1] === 'create' && a.at(-1) === spec.internal);
  return { warn, err, spec, create: !!create, withIso: ['4', '6'].every((v) => !!create?.includes(`com.docker.network.bridge.gateway_mode_ipv${v}=isolated`)), removed: calls.filter((a) => a[0] === 'rm' || a[1] === 'rm').map((a) => a.at(-1)) };
}

describe('the internal network', () => {
  test('made with it; one that has it is used as it is', () => {
    expect(stub({})).toMatchObject({ err: '', warn: '', create: true, withIso: true });
    expect(stub({ int: netw({ Options: iso(), ...on(EG, 'x') }) })).toMatchObject({ err: '', warn: '', create: false, removed: [] });
    expect(stub({ int: netw({ Options: { ...iso(), ...iso('6') }, EnableIPv6: true }) })).toMatchObject({ err: '', create: false });
  });
  for (const [what, o] of [['nothing on it', {}], ['only our egress on it', on(EG)], ['IPv6 on and not isolated', { Options: iso(), EnableIPv6: true, ...on(EG) }]] as const) {
    test(`ours without it, ${what}: made anew`, () => {
      const s = stub({ int: netw(o) });
      expect(s).toMatchObject({ err: '', warn: '', create: true, withIso: true });
      expect(s.removed).toEqual('Containers' in o ? [EG, `${P}-int`] : [`${P}-int`]);
    });
  }
  test('ours without it and something else on it (or an egress that is not ours): refused with the reason, nothing removed', () => {
    for (const s of [stub({ int: netw(on(EG, 'their-db')) }), stub({ int: netw(on('their-db')) })]) { expect(s).toMatchObject({ create: false, removed: [] }); expect(s.err).toMatch(/their-db is on it.*restricted sessions are not started/); }
    const e = stub({ int: netw(on(EG)), egress: { Config: { Labels: {} } } });
    expect(e).toMatchObject({ create: false, removed: [] });
    expect(e.err).toMatch(/not this host's/);
    // joined between the look and the removal: docker refuses, and so do we
    expect(stub({ int: netw(), rm: 'network has active endpoints' })).toMatchObject({ create: false, err: expect.stringMatching(/active endpoints/) });
    expect(stub({ taken: netw() }).err).toMatch(/made meanwhile/);
  });
  test('somebody else\'s is refused as before, never removed', () => {
    expect(stub({ int: netw({ Labels: {} }) })).toMatchObject({ create: false, removed: [], err: expect.stringMatching(/not this host's/) });
  });
  for (const version of ['26.1.4', '27.0.3', '', 'podman']) {
    test(`a docker that cannot (${version || 'no version'}): as before, with a warning`, () => {
      expect(stub({ version })).toMatchObject({ err: '', warn: infra.NOT_ISOLATED, create: true, withIso: false });
      expect(stub({ version, int: netw(on(EG, 'x')) })).toMatchObject({ err: '', warn: infra.NOT_ISOLATED, create: false, removed: [] });
    });
  }
  for (const version of ['27.1.0', '28.0.0-rc.1', '29.1.3']) test(`docker ${version} can`, () => { expect(stub({ version })).toMatchObject({ err: '', warn: '', withIso: true }); });
});

test('the docker gate lets exactly that option through, and the removal of the internal network only', () => {
  const C = { prefix: P, tag: TAG, image: 'i' } as any, n = (Name: string, Options: object) => gate.checkNetwork({ Name, Internal: true, Labels: { 'arigami.sandbox.instance': TAG }, Options }, C);
  expect(n(`${P}-int`, { ...iso(), ...iso('6') })).toBe(null);
  expect(n(`${P}-out`, iso())).toBe('driver options');
  for (const o of [{ 'com.docker.network.bridge.gateway_mode_ipv4': 'routed' }, { 'com.docker.network.bridge.name': 'br0' }, { ...iso(), 'com.docker.network.bridge.enable_icc': 'true' }]) expect(n(`${P}-int`, o)).toBe('driver options');
  for (const [net, ok] of [[`${P}-int`, true], [`${P}-out`, false], ['bridge', false], [`${P}-int/connect`, false]] as const) expect([net, gate.route('DELETE', `/v1.52/networks/${net}`, C).ok]).toEqual([net, ok]);
});

test('the status says the warning', () => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), D = process.env.ARIGAMI_DIR, stub = path.join(D, 'docker'), v = path.join(D, 'v');
    fs.writeFileSync(stub, '#!' + process.execPath + '\\nconst a=process.argv.slice(2);if(a[0]==="version")console.log(require("fs").readFileSync(' + JSON.stringify(v) + ',"utf8"));else if(a.join(" ").includes("Gateway"))console.log("127.0.0.1");else if(a[0]==="image")console.log("sha");else if(a[1]==="inspect")process.exit(1);', { mode: 0o755 });
    const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'i', docker: stub, hostListen: '127.0.0.1:0' };
    const sbx = await import('./server/lib/sandbox.ts'), logs = [], out = [];
    for (const x of ['26.0.0', '29.0.0']) { fs.writeFileSync(v, x); const s = await sbx.startSandbox({ sessionOf: () => null, getSession: () => null, handle() {} }, (m) => logs.push(m)); out.push([s.ready, s.error, s.warning]); }
    emit({ out, logged: logs.filter((l) => /WARNING/.test(l)).length }); process.stdout.write(JSON.stringify({ ok: true, out: [{ out, logged: logs.filter((l) => /WARNING/.test(l)).length }] })); process.exit(0);
  `, { ARIGAMI_DIR: tmpDir('iso-s-'), HOME: tmpDir('iso-h-'), ARIGAMI_PORT: '3528' });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({ out: [[true, null, infra.NOT_ISOLATED], [true, null, null]], logged: 1 });
});

const img = 'arigami-sandbox:latest';
const d = (...a: string[]) => spawnSync('docker', a, { encoding: 'utf8', timeout: 60_000 });
const canReal = () => d('image', 'inspect', img).status === 0 && /^(2[89]|[3-9]\d)\./.test(d('version', '--format', '{{.Server.Version}}').stdout || '');
test.skipIf(!canReal())('real docker: an old network is made anew; from the new one a service of the machine is out of reach, from the old one it is not', async () => {
  const tag = crypto.randomBytes(4).toString('hex'), p = `arigami-sbx-${tag}`, dir = tmpDir('iso-r-');
  const spec = { docker: 'docker', prefix: p, tag, image: img, internal: `${p}-int`, outside: 'bridge', outsideExternal: true, egress: `${p}-egress`, egressDir: dir, egressDirSource: dir, codeDirSource: dir, user: '1000:1000' } as infra.InfraSpec;
  const srv = net.createServer((c) => c.end('hello\n'));
  await new Promise<void>((res) => srv.listen(0, '0.0.0.0', () => res()));
  const port = (srv.address() as any).port;
  // the machine's addresses a session on the network could try: the bridge's own, and (control that the probe works) none else
  const reach = async () => {
    const gw = JSON.parse(d('network', 'inspect', '-f', '{{json .IPAM.Config}}', spec.internal).stdout)[0], first = String(gw.Subnet).replace(/\.0\/\d+$/, '.1');
    const name = `${p}-probe`, ips = [...new Set([gw.Gateway, first, ...Object.values(os.networkInterfaces()).flat().filter((x: any) => x.family === 'IPv4' && !x.internal && String(x.address).startsWith(first.replace(/\.1$/, '.'))).map((x: any) => x.address)])].filter(Boolean);
    const k = Bun.spawn(['docker', 'run', '--rm', '--name', name, '--network', spec.internal, '--ip', first.replace(/\.1$/, '.50'), '--entrypoint', 'bun', img, '-e',
      `const net=require('net');let hit=0;for(const h of ${JSON.stringify(ips)})await new Promise(r=>{const c=net.connect(${port},h);c.on('data',()=>{hit=1;c.destroy();r()});c.on('error',r);c.on('close',r);setTimeout(()=>{c.destroy();r()},2000)});console.log('hit='+hit)`], { stdout: 'pipe', stderr: 'pipe' });
    const t = setTimeout(() => { k.kill(); d('rm', '-f', name); }, 30_000);
    const out = await new Response(k.stdout).text(); clearTimeout(t);
    return out.trim() || (await new Response(k.stderr).text()).trim();
  };
  try {
    const sub = `10.${200 + (parseInt(tag.slice(0, 2), 16) % 50)}.${parseInt(tag.slice(2, 4), 16)}.0/24`;
    const mk = d('network', 'create', '--internal', '--subnet', sub, '--label', 'arigami.sandbox=1', '--label', `arigami.sandbox.instance=${tag}`, '--label', 'arigami.sandbox.role=net-internal', spec.internal);
    expect(mk.stderr).toBe('');
    expect(await reach()).toBe('hit=1');
    expect(infra.ensureNetworks({ ...spec, subnet: sub })).toBe('');
    expect(JSON.parse(d('network', 'inspect', '-f', '{{json .Options}}', spec.internal).stdout)).toMatchObject(iso());
    expect(await reach()).toBe('hit=0');
    const id = () => d('network', 'inspect', '-f', '{{.Id}}', spec.internal).stdout, was = id();
    expect(infra.ensureNetworks({ ...spec, subnet: sub })).toBe('');
    expect(id()).toBe(was);
  } finally {
    srv.close();
    d('rm', '-f', `${p}-probe`);
    d('network', 'rm', spec.internal);
  }
}, 120_000);
