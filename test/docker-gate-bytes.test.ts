// The docker gate (docker/sandbox/docker-gate.ts): the daemon gets what was checked, not the bytes that came in. Go's JSON decoder matches
// keys without case and merges duplicates, its HTTP parser takes line ends the gate's does not, and a path is not where it seems. A real
// gate on a unix socket, in front of a stub daemon that keeps the bytes it was sent.
import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import * as g from '../docker/sandbox/docker-gate.ts';
import { tmpDir } from './_tmp.js';

const D = fs.realpathSync(tmpDir('gb-')), P = 'arigami-sbx-abcd1234', INST = path.join(D, 'inst'), OUT = path.join(D, 'outside'), repo = path.join(INST, 'repo');
for (const d of [repo, OUT, path.join(D, 'inst-other')]) fs.mkdirSync(d, { recursive: true });
fs.symlinkSync(OUT, path.join(INST, 'leads-out'));
fs.symlinkSync(path.join(D, 'nowhere'), path.join(INST, 'dangling'));
fs.symlinkSync(repo, path.join(INST, 'leads-in'));
fs.symlinkSync(INST, path.join(D, 'prefix-link'));
const C: g.GateConfig = { socket: path.join(D, 'gate.sock'), upstream: path.join(D, 'daemon.sock'), tag: 'abcd1234', prefix: P, image: 'arigami-sandbox:latest', outsideNetwork: 'bench-net', bindPrefixes: [INST, path.join(D, 'prefix-link')], user: '1000:1000' };

/** What docker's own client (29.1) sends for a session's `docker run`, every default included. */
const cli = (): any => ({
  Hostname: 'sandbox', Domainname: '', User: '1000:1000', AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false, OpenStdin: true, StdinOnce: true, Env: ['A=b'], Cmd: ['a', 'b'],
  Image: 'arigami-sandbox:latest', Volumes: {}, WorkingDir: '/x', Entrypoint: ['bun'], Labels: { 'arigami.sandbox': '1', 'arigami.sandbox.instance': 'abcd1234' },
  HostConfig: {
    Binds: null, ContainerIDFile: '/run/cid', LogConfig: { Type: '', Config: {} }, NetworkMode: `${P}-int`, PortBindings: {}, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, AutoRemove: true, VolumeDriver: '', VolumesFrom: null,
    ConsoleSize: [0, 0], CapAdd: null, CapDrop: ['ALL'], CgroupnsMode: '', Dns: ['1.1.1.1'], DnsOptions: [], DnsSearch: [], ExtraHosts: null, GroupAdd: null, IpcMode: '', Cgroup: '', Links: null, OomScoreAdj: 0, PidMode: '', Privileged: false,
    PublishAllPorts: false, ReadonlyRootfs: false, SecurityOpt: ['no-new-privileges'], Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=1g' }, UTSMode: '', UsernsMode: '', ShmSize: 0, Isolation: '', CpuShares: 0, Memory: 1073741824, NanoCpus: 2000000000,
    CgroupParent: '', BlkioWeight: 0, BlkioWeightDevice: [], BlkioDeviceReadBps: [], BlkioDeviceWriteBps: [], BlkioDeviceReadIOps: [], BlkioDeviceWriteIOps: [], CpuPeriod: 0, CpuQuota: 0, CpuRealtimePeriod: 0, CpuRealtimeRuntime: 0,
    CpusetCpus: '', CpusetMems: '', Devices: [], DeviceCgroupRules: null, DeviceRequests: null, MemoryReservation: 0, MemorySwap: 0, MemorySwappiness: -1, OomKillDisable: false, PidsLimit: 512, Ulimits: [], CpuCount: 0, CpuPercent: 0,
    IOMaximumIOps: 0, IOMaximumBandwidth: 0, Mounts: [{ Type: 'bind', Source: repo, Target: '/x', ReadOnly: true }], MaskedPaths: null, ReadonlyPaths: null, Init: true,
  },
  NetworkingConfig: { EndpointsConfig: {} },
});

let daemon: net.Server, gate: net.Server, seen: string[] = [], answer: (head: string) => string;
const json = (status: number, o: unknown) => { const b = JSON.stringify(o); return `HTTP/1.1 ${status} X\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(b)}\r\nConnection: close\r\n\r\n${b}`; };
const mine = (mounts: unknown[] = []) => json(200, { Config: { Labels: { 'arigami.sandbox.instance': 'abcd1234' } }, HostConfig: { Mounts: mounts } });
beforeAll(async () => {
  daemon = net.createServer({ allowHalfOpen: true }, (s) => {
    let buf = '', done = false;
    const at = seen.push('') - 1;
    s.on('error', () => {});
    s.on('data', (d) => {
      buf += d.toString('latin1'); seen[at] = buf;
      const e = buf.indexOf('\r\n\r\n');
      if (done || e < 0 || buf.length < e + 4 + Number(/content-length: (\d+)/i.exec(buf)?.[1] || 0)) return;
      done = true;
      const a = answer(buf); s.write(a);
      if (!/^HTTP\/1\.1 101|keep-alive/.test(a)) s.end();
    });
  }).listen(C.upstream!);
  gate = g.serve(C);
  for (let i = 0; i < 100 && !fs.existsSync(C.socket); i++) await Bun.sleep(20);
});
afterAll(() => { gate?.close(); daemon?.close(); });
beforeEach(() => { seen = []; answer = () => json(201, { Id: 'x' }); });

/** Raw bytes to the gate; its answer, until it closes (or `ms`). `later`: bytes sent after the first answer. */
const raw = (bytes: string, later = '', ms = 1500) => new Promise<string>((res) => {
  const s = net.connect(C.socket); let out = '';
  const t = setTimeout(() => s.destroy(), ms);
  s.on('connect', () => s.write(Buffer.from(bytes, 'latin1')));
  s.on('data', (d) => { const first = !out; out += d.toString('latin1'); if (first && later) s.write(later); });
  s.on('error', () => {}); s.on('close', () => { clearTimeout(t); res(out); });
});
const send = (m: string, p: string, body = '', headers: string[] = []) => raw(`${m} ${p} HTTP/1.1\r\nHost: d\r\n${headers.map((h) => `${h}\r\n`).join('')}${body ? `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` : ''}\r\n${Buffer.from(body).toString('latin1')}`);
const CREATE = `/v1.52/containers/create?name=${P}-sess_1`;
const refused = async (body: string) => { const r = await send('POST', CREATE, body); return [/^HTTP\/1\.1 403/.test(r), seen.length]; };
const sentBody = () => seen[0].slice(seen[0].indexOf('\r\n\r\n') + 4);

test('what docker\'s client sends for the sandbox passes; the daemon gets the checked object, with its own length', async () => {
  const odd = JSON.stringify(cli(), null, 3).replace('"a"', '"\\u0061 é"');
  expect(await send('POST', CREATE, odd)).toMatch(/^HTTP\/1\.1 201/);
  expect(Buffer.from(sentBody(), 'latin1').toString()).toBe(JSON.stringify(JSON.parse(odd)));
  expect(seen[0]).toContain(`\r\nContent-Length: ${sentBody().length}\r\n`);
  for (const net of ['none', `${P}-out`, 'bench-net']) { const b = cli(); b.HostConfig.NetworkMode = net; expect([net, g.checkContainer(b, C)]).toEqual([net, null]); }
  for (const src of [INST, path.join(INST, 'leads-in'), path.join(D, 'prefix-link', 'repo'), path.join(INST, 'not-there-yet')]) { const b = cli(); b.HostConfig.Mounts[0].Source = src; expect([src, g.checkContainer(b, C)]).toEqual([src, null]); }
});

describe('a container body the daemon would read otherwise, or that is not the sandbox\'s: refused, and nothing is sent', () => {
  const text = (f: (b: any) => void) => { const b = cli(); f(b); return JSON.stringify(b); };
  const H = (f: (h: any) => void) => text((b) => f(b.HostConfig));
  const src = (s: unknown) => H((h) => { h.Mounts[0].Source = s; });
  const cases: [string, string][] = [
    ['a source with ..', src(`${INST}/../outside`)], ['a source that is a link leading out', src(`${INST}/leads-out`)], ['a source through one', src(`${INST}/leads-out/x`)], ['a dangling link', src(`${INST}/dangling`)],
    ['a source beside the prefix', src(`${D}/inst-other`)], ['no source', src('')], ['a source that is no string', src([repo])],
    ['privileged in lower case', H((h) => { h.privileged = true; })], ['mounts in lower case', H((h) => { h.mounts = [{ Type: 'bind', Source: '/', Target: '/h' }]; })], ['a long s (Go folds it)', H((h) => { h['Bindſ'] = ['/:/h']; })],
    ['a second hostconfig', text((b) => { b.hostconfig = { Privileged: true }; })],
    ['HostConfig twice', JSON.stringify(cli()).replace('"HostConfig":', '"HostConfig":{"Privileged":true},"HostConfig":')], ['HostConfig twice, one escaped', JSON.stringify(cli()).replace('"HostConfig":', '"Host\\u0043onfig":{"Privileged":true},"HostConfig":')],
    ['Privileged twice', JSON.stringify(cli()).replace('"Privileged":false', '"Privileged":true,"Privileged":false')], ['a mount\'s Source twice', JSON.stringify(cli()).replace('"Source":', '"source":"/","Source":')],
    ['another group', text((b) => { b.User = '1000:0'; })], ['another user', text((b) => { b.User = '1001:1000'; })], ['no group', text((b) => { b.User = '1000'; })], ['user 00', text((b) => { b.User = '00'; })], ['user +0', text((b) => { b.User = '+0'; })], ['no User', text((b) => { delete b.User; })],
    ['an allow-all seccomp profile', H((h) => h.SecurityOpt.push('seccomp={"defaultAction":"SCMP_ACT_ALLOW"}'))], ['no-new-privileges=false', H((h) => { h.SecurityOpt = ['no-new-privileges=false']; })], ['…twice', H((h) => { h.SecurityOpt = ['no-new-privileges', 'no-new-privileges:false']; })],
    ['a log driver', H((h) => { h.LogConfig = { Type: 'syslog', Config: { 'syslog-address': 'tcp://192.0.2.1:1' } }; })], ['a log option', H((h) => { h.LogConfig.Config = { mode: 'x' }; })],
    ['a key nobody knows', H((h) => { h.Newer = 1; })], ['a top key nobody knows', text((b) => { b.Newer = {}; })], ['__proto__', JSON.stringify(cli()).replace('"HostConfig":{', '"HostConfig":{"__proto__":{"Privileged":true},')],
    ['a bind', H((h) => { h.Binds = [`${repo}:/x`]; })], ['an anonymous volume', text((b) => { b.Volumes = { '/v': {} }; })], ['a health check', text((b) => { b.Healthcheck = { Test: ['CMD', 'x'] }; })], ['exposed ports', text((b) => { b.ExposedPorts = { '1/tcp': {} }; })],
    ['a port, empty list', H((h) => { h.PortBindings = { '22/tcp': [] }; })], ['unmasked /proc', H((h) => { h.MaskedPaths = []; })], ['a restart policy', H((h) => { h.RestartPolicy.Name = 'always'; })], ['a runtime', H((h) => { h.Runtime = 'x'; })], ['a cgroup parent', H((h) => { h.CgroupParent = '/x'; })],
    ['an init that is no boolean', H((h) => { h.Init = 'x'; })], ['a created mountpoint', H((h) => { h.Mounts[0].BindOptions = { CreateMountpoint: true }; })], ['shared propagation', H((h) => { h.Mounts[0].BindOptions = { Propagation: 'rshared' }; })], ['a tmpfs with a source', H((h) => h.Mounts.push({ Type: 'tmpfs', Source: '/', Target: '/t' }))], ['Type in other case', H((h) => { h.Mounts[0].Type = 'BIND'; })],
    ['a network\'s driver option', text((b) => { b.NetworkingConfig.EndpointsConfig = { [`${P}-int`]: { DriverOpts: { a: 'b' } } }; })], ['no HostConfig', text((b) => { delete b.HostConfig; })], ['HostConfig as a list', text((b) => { b.HostConfig = []; })], ['no network', H((h) => { delete h.NetworkMode; })], ['not JSON', '{"Image"'],
  ];
  for (const [why, body] of cases) test(why, async () => expect(await refused(body)).toEqual([true, 0]));
  test('every deny and allow rule names a key as docker writes it: each of the client\'s own keys, and no other case of it', async () => {
    for (const k of Object.keys(cli().HostConfig)) for (const other of [k.toLowerCase(), k.toUpperCase()]) if (other !== k) expect([k, g.checkContainer(JSON.parse(H((h) => { h[other] = h[k]; delete h[k]; })), C) !== null]).toEqual([k, true]);
  });
});

describe('networks and connect: the same', () => {
  const N = { Name: `${P}-int`, Driver: 'bridge', Scope: '', IPAM: { Driver: 'default', Options: {}, Config: [{ Subnet: '192.0.2.0/24', IPRange: '', Gateway: '' }] }, Internal: true, Attachable: false, Ingress: false, ConfigOnly: false, ConfigFrom: null, Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' }, Labels: { 'arigami.sandbox.instance': 'abcd1234' } };
  const E = { Container: `${P}-egress`, EndpointConfig: { IPAMConfig: { IPv4Address: '', IPv6Address: '' }, Links: null, Aliases: ['a', 'b'], DriverOpts: {}, GwPriority: 0, NetworkID: '', EndpointID: '', Gateway: '', IPAddress: '', MacAddress: '', IPPrefixLen: 0, IPv6Gateway: '', GlobalIPv6Address: '', GlobalIPv6PrefixLen: 0, DNSNames: null } };
  test('what docker\'s client sends passes, re-written', async () => {
    expect(await send('POST', '/v1.52/networks/create', JSON.stringify(N, null, 1))).toMatch(/ 201 /);
    expect(sentBody()).toBe(JSON.stringify(N));
    seen = []; answer = (h) => (h.startsWith('GET') ? mine() : json(200, {}));
    expect(await send('POST', `/v1.52/networks/${P}-int/connect`, JSON.stringify(E, null, 1))).toMatch(/ 200 /);
    expect(seen.at(-1)!.endsWith(`\r\n\r\n${JSON.stringify(E)}`)).toBe(true);
  });
  test('refused: another case, twice, another plugin, not internal said twice, a path as the container', async () => {
    const t = JSON.stringify(N);
    for (const b of [t.replace('"Internal":true', '"Internal":true,"internal":false'), t.replace('"Internal":true', '"Internal":false,"Internal":true'), JSON.stringify({ ...N, IPAM: { Driver: 'evil' } }), JSON.stringify({ ...N, ConfigFrom: { Network: 'host' } }), JSON.stringify({ ...N, Labels: { 'ARIGAMI.SANDBOX.INSTANCE': 'abcd1234' } })])
      expect([await send('POST', '/v1.52/networks/create', b).then((r) => r.slice(9, 12)), seen.length]).toEqual(['403', 0]);
    answer = (h) => (h.startsWith('GET') ? mine() : json(200, {}));
    for (const b of [JSON.stringify({ ...E, container: 'other' }), JSON.stringify({ ...E, Container: 'x/../y' }), JSON.stringify({ ...E, EndpointConfig: { DriverOpts: { a: 'b' } } }), 'null'])
      expect([await send('POST', `/v1.52/networks/${P}-int/connect`, b).then((r) => r.slice(9, 12)), seen.length]).toEqual(['403', 0]);
  });
});

describe('the request itself', () => {
  test('one reading: line ends, duplicate or odd lengths, folded headers, paths that read two ways, bodies where there are none', async () => {
    const body = JSON.stringify(cli()), n = body.length, post = `POST ${CREATE} HTTP/1.1\r\nHost: d\r\n`;
    for (const r of [`${post}X: a\nTransfer-Encoding: chunked\r\nContent-Length: ${n}\r\n\r\n${body}`, `${post}Transfer-Encoding: chunked\r\nContent-Length: ${n}\r\n\r\n${body}`, `${post}Content-Length: ${n}\r\nContent-Length: ${n}\r\n\r\n${body}`, `${post}Content-Length: ${n}\r\ncontent-length: 0\r\n\r\n${body}`, `${post}Content-Length: 0x10\r\n\r\n${body}`, `${post}Content-Length: +${n}\r\n\r\n${body}`, `${post} Content-Length: ${n}\r\n\r\n${body}`,
      ...['/build/../_ping', '/build/%2e%2e/_ping', '/build\\..\\..\\_ping', 'http://d/_ping', '/./_ping'].map((p) => `GET ${p} HTTP/1.1\r\nHost: d\r\n\r\n`), 'GET /_ping HTTP/1.0\r\n\r\n', 'GET /_ping  HTTP/1.1\r\n\r\n', `POST /v1.23/containers/x/start HTTP/1.1\r\nHost: d\r\nContent-Length: 2\r\n\r\n{}`])
      expect([r.slice(0, 90), (await raw(r)).slice(9, 12), seen.length]).toEqual([r.slice(0, 90), '403', 0]);
  });
  test('headers are the gate\'s own', async () => {
    answer = () => json(200, {});
    await send('GET', '/v1.52/version', '', ['Connection: keep-alive', 'X-Anything: 1', 'Expect: 100-continue']);
    expect(seen).toHaveLength(1);
    expect(seen[0].split('\r\n').map((l) => l.split(':')[0]).filter(Boolean)).toEqual(['GET /v1.52/version HTTP/1.1', 'Host', 'User-Agent', 'Connection']);
    expect(seen[0]).toContain('Connection: close');
  });
  test('upgrade: only attach, and client bytes only after the daemon switched — never a second request', async () => {
    const up = ['Connection: Upgrade', 'Upgrade: tcp'], second = 'POST /containers/create HTTP/1.1\r\nHost: d\r\nContent-Length: 2\r\n\r\n{}';
    expect((await send('GET', '/_ping', '', up)).slice(9, 12)).toBe('403');
    expect(seen).toEqual([]);
    expect((await raw(`POST /v1.52/containers/x/attach?stream=1 HTTP/1.1\r\nHost: d\r\n${up.join('\r\n')}\r\n\r\n${second}`)).slice(9, 12)).toBe('403');
    expect(seen).toEqual([]);
    const attach = `POST /v1.52/containers/x/attach?stream=1 HTTP/1.1\r\nHost: d\r\n${up.join('\r\n')}\r\n\r\n`;
    // it did not switch, and keeps the connection
    answer = (h) => (h.startsWith('GET') ? mine() : 'HTTP/1.1 409 X\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\n{}');
    expect(await raw(attach, second)).toMatch(/^HTTP\/1\.1 409/);
    expect(seen.join('\n')).not.toContain('containers/create');
    // it did: the stream goes through, both ways
    seen = []; answer = (h) => (h.startsWith('GET') ? mine() : 'HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nOUT');
    expect(await raw(attach, 'IN', 500)).toMatch(/^HTTP\/1\.1 101 [\s\S]*OUT$/);
    expect(seen.at(-1)!.endsWith('\r\n\r\nIN')).toBe(true);
  });
});

describe('whose container it is', () => {
  const kill = `/v1.52/containers/x/kill?signal=TERM`;
  test('passes when the daemon says it is ours, or 404; refused when it says anything else, or nothing', async () => {
    const other = json(200, { Config: { Labels: {} } });
    const rows: [string, string, boolean][] = [['ours', mine(), true], ['404', json(404, { message: 'no' }), true], ['another\'s', other, false], ['500', json(500, {}), false], ['403', json(403, {}), false], ['200, not JSON', 'HTTP/1.1 200 X\r\nConnection: close\r\n\r\n{"Config":', false], ['200, null', json(200, null), false], ['nothing', '', false]];
    for (const [why, inspect, passes] of rows) {
      seen = []; answer = (h) => (h.startsWith('GET') ? inspect : json(204, {}));
      const r = await send('POST', kill);
      expect([why, r.slice(9, 12), seen.length]).toEqual([why, passes ? '204' : '403', passes ? 2 : 1]);
    }
    seen = []; answer = (h) => (h.startsWith('GET') ? `HTTP/1.1 200 X\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${(() => { const b = mine().split('\r\n\r\n')[1]; return `${(7).toString(16)}\r\n${b.slice(0, 7)}\r\n${(b.length - 7).toString(16)}\r\n${b.slice(7)}\r\n0\r\n\r\n`; })()}` : json(204, {}));
    expect((await send('POST', kill)).slice(9, 12)).toBe('204');
  });
  test('start asks again where each bind leads: a folder swapped for a link after the create is refused', async () => {
    const at = path.join(INST, 'swapped'), start = async () => { seen = []; return (await send('POST', '/v1.52/containers/x/start')).slice(9, 12); };
    answer = (h) => (h.startsWith('GET') ? mine([{ Type: 'bind', Source: at, Target: '/x' }, { Type: 'tmpfs', Target: '/t' }]) : json(204, {}));
    fs.mkdirSync(at);
    expect([await start(), seen.length]).toEqual(['204', 2]);
    fs.rmdirSync(at); fs.symlinkSync(OUT, at);
    expect([await start(), seen.length]).toEqual(['403', 1]);
  });
});

test('the user is the configured one, and never root', () => {
  const b = cli(); b.User = '501:20';
  expect(g.checkContainer(b, { ...C, user: '501:20' })).toBeNull();
  expect(g.checkContainer(b, C)).toMatch(/User is not allowed/);
  for (const user of ['0:0', '1000:0', '0:1000', '1000', 'root', '+1:1', '00:1']) expect(() => g.serve({ ...C, socket: path.join(D, 'never.sock'), user })).toThrow(/user must be/);
  expect(fs.existsSync(path.join(D, 'never.sock'))).toBe(false);
});
