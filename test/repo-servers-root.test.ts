// A restricted session's own project servers come from the .mcp.json of ITS tree, from its folder up to the top of what the
// host recorded it was given — never from a folder above (the owner's, with its env), nor from where a link leads.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, { repoServers } = await import('./server/claude.js'), taint = await import('./server/lib/taint.ts');
  const ws = path.join(D, 'workspace'), job = path.join(ws, 'job'), sub = path.join(job, 'sub'); fs.mkdirSync(sub, { recursive: true });
  const mcp = (d, name) => fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: { [name]: { command: 'x', env: { OWNER_KEY: 'MARK' } } } }));
  mcp(D, 'state'); mcp(ws, 'owner'); mcp(job, 'mine'); mcp(sub, 'deep');
  const get = (cwd, id = 'sess_r', metadata = {}) => Object.keys(repoServers({ id, profile: { name: 'p' }, cwd, metadata }, null)).sort();
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('rsr-'), ARIGAMI_PORT: '3519', HOME: tmpDir('rsr-home-'), ARIGAMI_TELEMETRY: '0' });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('a plain folder: its own, up to the recorded top — nothing above it', () => {
  const o = run(`taint.record([job], 'sess_r', 't'); emit({ top: get(job), sub: get(sub) });`);
  expect(o).toEqual({ top: ['mine'], sub: ['deep', 'mine'] });
});

test('not recorded yet (its first launch): only its own folder; recorded for somebody else: not its root', () => {
  const o = run(`const first = get(job), firstSub = get(sub); taint.record([ws], 'sess_other', 't'); emit({ first, firstSub, other: get(job) });`);
  expect(o).toEqual({ first: ['mine'], firstSub: ['deep'], other: ['mine'] });
});

test('a git repo: up to its top, as before', () => {
  const o = run(`execFileSync('git', ['-C', job, 'init', '-q']); const before = get(sub); taint.record([job], 'sess_r', 't'); emit({ before, after: get(sub) });`);
  expect(o).toEqual({ before: ['deep', 'mine'], after: ['deep', 'mine'] });
});

test('a subfolder swapped for a link: where it leads is not its tree', () => {
  const o = run(`
    const other = path.join(D, 'elsewhere'); fs.mkdirSync(other); mcp(other, 'foreign');
    taint.record([job], 'sess_r', 't'); fs.rmSync(sub, { recursive: true }); fs.symlinkSync(other, sub); emit({ got: get(sub) });
  `);
  expect(o.got).toEqual([]);
});
