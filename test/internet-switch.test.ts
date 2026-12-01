// A profile's "Internet": any PUBLIC host on ports 80 and 443. Off unless the owner turned it on; a profile without it has
// exactly the network it had. A child never has more than its parent, by host and by port.
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import * as sp from '../server/session-profile.ts';
import * as egress from '../docker/sandbox/egress-proxy.ts';
import { restrictedHost, until } from './_restricted-host.ts';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
const P = (o: Partial<sp.ProfileSpec>): sp.SessionProfile => sp.fromSpec({ tools: ['git'], maySpawn: true, ...o });
const NET = (p: any) => ({ egress: p.egress, ...(p.egressWeb ? { egressWeb: p.egressWeb } : {}), ...(p.internet ? { internet: true } : {}) });
/** What a network lets through, as the proxy reads it. */
const reaches = (n: any) => ['a', 'b', 'c', 'x'].flatMap((h) => [22, 80, 443].filter((port) => egress.policyAllows(`${h}.example`, port, { allow: (n.egress || []), web: n.egressWeb, internet: n.internet })).map((port) => `${h}:${port}`));

describe('narrowing', () => {
  test('without it on either side nothing changed: the names both list', () => {
    expect(NET(sp.narrow(P({ egress: ['npm', 'a.example'] }), { tools: ['git'], egress: ['a.example', 'github'] }, 'p'))).toEqual({ egress: ['a.example'] });
    expect(NET(P({ egress: ['npm'] }))).toEqual({ egress: ['npm'] });
  });
  test('a parent with Internet: a child that does not ask for it has the names it asked for, on the web ports only', () => {
    const parent = P({ internet: true, egress: ['a.example'] });
    const kid = sp.narrow(parent, { tools: ['git'], egress: ['a.example', 'npm'] }, 'p')!;
    expect(NET(kid)).toEqual({ egress: ['a.example'], egressWeb: ['npm'] });
    expect(NET(sp.narrow(parent, { tools: ['git'], egress: ['npm'], internet: true }, 'p'))).toEqual({ egress: [], internet: true });
    // the grandchild keeps what is left of it, and gets no more
    const grand = sp.narrow(kid, { tools: ['git'], egress: ['npm', 'b.example'], internet: true }, 'k')!;
    expect(NET(grand)).toEqual({ egress: [], egressWeb: expect.arrayContaining(['npm']) });
    expect(sp.isWithin(grand, kid)).toBe(true);
  });
  test('a child of a parent without it that asks for it gets the parent\'s names, on the web ports', () => {
    expect(NET(sp.narrow(P({ egress: ['a.example'] }), { tools: ['git'], internet: true }, 'p'))).toEqual({ egress: [], egressWeb: ['a.example'] });
  });
  test('every pair of networks: the child reaches exactly what BOTH reach, host and port, and is within its parent', () => {
    const names = [[], ['a.example'], ['a.example', 'b.example'], ['b.example', 'c.example']];
    const all = names.flatMap((e) => names.flatMap((w) => [undefined, true].map((internet) => ({ egress: e, egressWeb: w.filter((x) => !e.includes(x)), ...(internet ? { internet } : {}) }))));
    for (const a of all) for (const b of all) {
      const kid = sp.narrow(P(a as any), { tools: ['git'], ...(b as any) }, 'p')!;
      expect([a, b, reaches(NET(kid))]).toEqual([a, b, reaches(a).filter((x) => reaches(b).includes(x))]);
      expect([a, b, sp.isWithin(kid, P(a as any))]).toEqual([a, b, true]);
    }
    expect(sp.isWithin(P({ internet: true }), P({ egress: ['a.example'] }))).toBe(false);
    expect(sp.isWithin(P({ egress: ['b.example'] }), P({ internet: true }))).toBe(false); // any port of b is more than the web
  });
  test('saved and folded as it is; only `true` turns it on', () => {
    expect(sp.cleanSpec({ tools: ['git'], internet: true }, 'x').internet).toBe(true);
    for (const v of [false, 'true', 1, undefined, null]) expect([v, 'internet' in sp.cleanSpec({ tools: ['git'], internet: v as any }, 'x')]).toEqual([v, false]);
    const kid = sp.narrow(P({ internet: true }), { tools: ['git'], egress: ['npm'] }, 'p')!;
    expect(sp.flatten(kid)).toMatchObject({ egress: [], egressWeb: ['npm'] });
  });
  test('the word "internet" in a profile\'s list, which meant nothing, still means nothing', () => {
    const p = P({ egress: ['internet', 'npm'] });
    expect(p.internet).toBe(undefined);
    expect(reaches({ egress: ['internet'] })).toEqual([]);
  });
});

describe('on a host', () => {
  let h: Awaited<ReturnType<typeof restrictedHost>>;
  beforeAll(async () => { h = await restrictedHost(); }, 60_000);
  afterAll(() => h?.stop(), 30_000);
  const pol = (id: string) => JSON.parse(fs.readFileSync(path.join(h.dir, 'sandbox', 'egress', 'policies', `${id}.json`), 'utf8'));

  test('off in both templates and for every profile that does not say so; on and off again live; a child that did not ask has none', async () => {
    const { templates } = (await h.call(h.admin, 'GET', '/session-profiles/catalog')).json;
    expect([templates.open.internet, templates.untrusted.internet, templates.open.egress.length > 0]).toEqual([undefined, undefined, true]);
    const base = { tools: ['git', 'task_session'], maySpawn: true, connections: {}, egress: ['npm'] };
    await h.store({ old: { ...base, egress: ['internet', 'npm'] }, net: base, plain: base });
    const old = await h.session('old'), s = await h.session('net');
    expect([pol(old.id).internet, pol(old.id).allow.includes('registry.npmjs.org'), pol(s.id).internet]).toEqual([undefined, true, undefined]);
    await h.store({ old: { ...base, egress: ['internet', 'npm'] }, net: { ...base, internet: true }, plain: base });
    expect([pol(s.id).internet, pol(old.id).internet, (await h.call(h.admin, 'GET', `/sessions/${s.id}`)).json.profile.internet]).toEqual([true, undefined, true]);
    const kid = (await h.call(s.token, 'POST', '/sessions', { title: 'k', profile: 'plain', cwd: s.cwd })).json.id;
    const rec = (await h.call(h.admin, 'GET', `/sessions/${kid}`)).json.profile;
    expect([rec.internet, rec.egress]).toEqual([undefined, ['npm']]);
    await h.store({ old: base, net: base, plain: base });
    expect(pol(s.id).internet).toBe(undefined);
    // a session cannot turn it on
    expect((await h.call(s.token, 'PUT', '/session-profiles', { profiles: { net: { ...base, internet: true } }, attach: {} })).status).toBe(403);
    const asked = (await h.call(s.token, 'POST', '/sessions', { title: 'k', profile: { tools: ['git'], internet: true }, cwd: s.cwd })).json.id;
    expect((await h.call(h.admin, 'GET', `/sessions/${asked}`)).json.profile.internet).toBe(undefined);
  }, 60_000);
});

// ── the proxy itself ─────────────────────────────────────────────────────────────────────────────────────────────
const kids: ChildProcess[] = [];
afterAll(() => { for (const k of kids) k.kill('SIGTERM'); });

test('the proxy: 80 and 443 of any host by name, no other port, never a private address; a listed host keeps its ports', async () => {
  for (const [port, want] of [[80, true], [443, true], [22, false], [8443, false], [8080, false]] as const)
    expect([port, egress.policyAllows('any.example', port, { allow: [], internet: true })]).toEqual([port, want]);
  expect(egress.policyAllows('any.example', 443, { allow: ['a.example'] })).toBe(false);
  expect(egress.policyAllows('a.example', 22, { allow: ['a.example'], internet: true })).toBe(true);
  expect(egress.policyAllows('any.example', 443, { internet: 'yes' as any })).toBe(false);
  expect(egress.policyAllows('any.example', 443, null)).toBe(false);
  const dir = tmpDir('internet-'), key = 'k'.repeat(64);
  fs.mkdirSync(path.join(dir, 'policies'));
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
  fs.writeFileSync(path.join(dir, 'key'), key);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ proxyPort: port, relayPort: 0, bind: '127.0.0.1' }));
  fs.writeFileSync(path.join(dir, 'policies', 's1.json'), JSON.stringify({ allow: [], internet: true }));
  kids.push(spawn('bun', ['docker/sandbox/egress-proxy.ts', dir], { cwd: ROOT, env: { PATH: process.env.PATH!, HOME: dir }, stdio: 'ignore' }));
  await until(() => new Promise<boolean>((r) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); }));
  const auth = 'Basic ' + Buffer.from(`s1:${crypto.createHmac('sha256', key).update('s1').digest('base64url').slice(0, 32)}`).toString('base64');
  const ask = (line: string) => new Promise<string>((res) => { const s = net.connect(port, '127.0.0.1'); let got = ''; s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) s.end(); }); s.on('close', () => res(got)); s.on('error', () => {}); s.write(`${line}\r\nProxy-Authorization: ${auth}\r\n\r\n`); });
  for (const t of ['127.0.0.1:443', 'localhost:443', '169.254.169.254:80', '[::1]:443', '[fc00::1]:443', '[::ffff:7f00:1]:443', '[64:ff9b::7f00:1]:443', '0.0.0.0:80'])
    expect([t, (await ask(`CONNECT ${t} HTTP/1.1`)).split('\r\n')[0]]).toEqual([t, 'HTTP/1.1 403 Forbidden']);
  expect((await ask('GET http://127.0.0.1/ HTTP/1.1')).split('\r\n')[0]).toBe('HTTP/1.1 403 Forbidden');
  for (const t of ['93.184.216.34:22', '93.184.216.34:25', '93.184.216.34:8443']) expect([t, await ask(`CONNECT ${t} HTTP/1.1`)]).toEqual([t, expect.stringContaining('not in this session')]);
}, 40_000);
