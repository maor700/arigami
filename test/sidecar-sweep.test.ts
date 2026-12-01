// What the host removes under sandbox/sessions/<id> (the one-shot sweep at a launch, the leftovers
// at boot) is removed there or not at all — a link planted at any component never takes the removal somewhere else.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path');
  const D = process.env.ARIGAMI_DIR, S = path.join(D, 'sandbox', 'sessions'), W = path.join(D, 'work');
  const { cfg } = await import('./server/lib/config.ts');
  cfg.sandbox = { mode: 'sidecar', agent: '127.0.0.1:1', workRoots: [W], restrictedSessionsShareFilesAndUser: true };
  const sbx = await import('./server/lib/sandbox.ts');
  const host = path.join(D, 'host-files'); fs.mkdirSync(host, { recursive: true }); fs.mkdirSync(path.join(W, 'job'), { recursive: true });
  const old = (p) => { fs.utimesSync(p, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3)); };
  const put = (n) => { const p = path.join(host, n); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'HOST'); old(p); return p; };
  const there = (...ps) => ps.map((p) => fs.existsSync(p));
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('sweep-'), ARIGAMI_PORT: '3512', HOME: tmpDir('sweep-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('the one-shot sweep at a launch: a planted `oneshot` link is replaced, its target untouched; real old entries still go', () => {
  const o = run(`
    const spec = (id) => sbx.sidecarSpec({ id, profile: { name: 'p' }, cwd: path.join(W, 'job') }, { bin: '/bin/true', args: [], env: {}, cwd: path.join(W, 'job') }, 'claude', 'run-1');
    const f = put('a'); fs.mkdirSync(path.join(S, 'sess_a'), { recursive: true }); fs.symlinkSync(host, path.join(S, 'sess_a', 'oneshot'));
    const e1 = spec('sess_a').error || '';
    const real = path.join(S, 'sess_a', 'oneshot', 'left'); fs.mkdirSync(real, { recursive: true }); old(real);
    const e2 = spec('sess_a').error || '';
    emit({ e1, e2, host: there(f), link: fs.lstatSync(path.join(S, 'sess_a', 'oneshot')).isSymbolicLink(), leftGone: !fs.existsSync(real) });
  `);
  expect(o).toEqual({ e1: '', e2: '', host: [true], link: false, leftGone: true });
});

test('boot leftovers: links at the session, codex, cred and oneshot components leave their targets intact; real leftovers go', () => {
  const o = run(`
    const a = put('auth.json'), b = put('codex/auth.json'), c = put('cred/x'), d = put('oneshot/y');
    const mk = (id) => { fs.mkdirSync(path.join(S, id), { recursive: true }); return path.join(S, id); };
    fs.symlinkSync(host, path.join(mk('sess_codex'), 'codex'));
    for (const n of ['cred', 'oneshot']) fs.symlinkSync(path.join(host, n), path.join(mk('sess_' + n), n));
    fs.symlinkSync(host, path.join(S, 'sess_link'));                                   // the session's own dir is a link
    const ok = mk('sess_ok'); for (const n of ['codex/auth.json', 'cred/z', 'oneshot/w', 'codex/config.toml']) { fs.mkdirSync(path.dirname(path.join(ok, n)), { recursive: true }); fs.writeFileSync(path.join(ok, n), 'x'); }
    const st = await sbx.startSidecar(() => {});
    emit({ ready: st.ready, host: there(a, b, c, d), real: there(...['codex/auth.json', 'cred', 'oneshot', 'codex/config.toml'].map((n) => path.join(ok, n))) });
  `);
  expect(o).toEqual({ ready: true, host: [true, true, true, true], real: [false, false, false, true] });
});
