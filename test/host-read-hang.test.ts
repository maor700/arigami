// The host never blocks on, or follows out of its session, a file a restricted session placed
// where the host reads: the repo layout (`commondir`), the repo's .mcp.json, a background shell's output file. The output
// path comes from the session's own text: for a restricted session it is read — and its holders ended — only inside what
// that session was given.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync, spawn } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const taint = await import('./server/lib/taint.ts');
  const job = path.join(D, 'area', 'job'), out = path.join(D, 'outside'); for (const d of [job, out]) fs.mkdirSync(d, { recursive: true });
  const timed = (fn) => { const t0 = Date.now(); const v = fn(); return { v, fast: Date.now() - t0 < 2000 }; };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('hang-'), ARIGAMI_PORT: '3510', HOME: tmpDir('hang-home-'), ARIGAMI_TELEMETRY: '0' }, { timeout: 12_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('locateRepo: a commondir that is a fifo, or too large, never hangs — and never reads as "its own git dir"', () => {
  const o = run(`
    const { locateRepo } = await import('./server/lib/git-locate.ts');
    execFileSync('git', ['-C', job, 'init', '-q']);
    const c = path.join(job, '.git', 'commondir'), plain = locateRepo(job);
    execFileSync('mkfifo', [c]); const fifo = timed(() => locateRepo(job)); fs.rmSync(c);
    fs.writeFileSync(c, 'x'.repeat(10_000)); const big = timed(() => locateRepo(job)); fs.rmSync(c);
    fs.writeFileSync(c, '../../other/.git\\n'); const ptr = locateRepo(job);
    const inside = (r) => r.commonDir === r.gitDir;
    emit({ plain: inside(plain), fifo: [inside(fifo.v), fifo.fast], big: [inside(big.v), big.fast], ptr: ptr.commonDir === path.resolve(fs.realpathSync(job), '.git', '../../other/.git') });
  `);
  expect(o).toEqual({ plain: true, fifo: [false, true], big: [false, true], ptr: true });
});

test("the repo's .mcp.json as a fifo or a link: no hang, no servers; a plain one is read as before", () => {
  const o = run(`
    const { repoServers } = await import('./server/claude.js');
    execFileSync('git', ['-C', job, 'init', '-q']);
    const f = path.join(job, '.mcp.json'), s = { id: 'sess_r', profile: { name: 'p' }, cwd: job, metadata: {} };
    const get = () => Object.keys(repoServers(s, null));
    execFileSync('mkfifo', [f]); const fifo = timed(get); fs.rmSync(f);
    fs.writeFileSync(path.join(out, 'm.json'), '{"mcpServers":{"host":{"command":"x"}}}'); fs.symlinkSync(path.join(out, 'm.json'), f); const link = get(); fs.rmSync(f);
    fs.writeFileSync(f, '{"mcpServers":{"mine":{"command":"x"}}}');
    emit({ fifo: [fifo.v, fifo.fast], link, plain: get() });
  `);
  expect(o).toEqual({ fifo: [[], true], link: [], plain: ['mine'] });
});

test('a background shell\'s output: restricted — only a plain file of its own; Full — as before; a fifo hangs neither', () => {
  const o = run(`
    const state = await import('./server/state.ts'), claude = await import('./server/claude.js');
    taint.record([job], 'x', 'test');
    const mk = (profile) => { const s = state.createSession({ title: 't', cwd: job }); if (profile) { s.profile = { name: 'p' }; taint.record([job], s.id, 'test'); } return s.id; };
    const r = mk(true), f = mk(false);
    fs.writeFileSync(path.join(job, 'a.output'), 'OWN'); fs.writeFileSync(path.join(out, 'h.output'), 'HOST');
    fs.symlinkSync(path.join(out, 'h.output'), path.join(job, 'l.output')); execFileSync('mkfifo', [path.join(job, 'p.output')]);
    const files = { own: path.join(job, 'a.output'), host: path.join(out, 'h.output'), link: path.join(job, 'l.output'), fifo: path.join(job, 'p.output') };
    for (const id of [r, f]) state.setBg(id, Object.entries(files).map(([k, v]) => ({ id: k, command: 'c', outputFile: v, startedAt: 0, status: 'exited' })));
    const res = {}; for (const [n, id] of [['r', r], ['f', f]]) for (const k of Object.keys(files)) { const t = timed(() => claude.bgOutput(id, k).output); res[n + k] = /^(OWN|HOST)$/.test(t.v) ? t.v : 'none'; if (!t.fast) res[n + k] += ' SLOW'; }
    // "kill" ends who holds the file — for a restricted session, never a process holding a file that is not its own
    const holder = spawn('sleep', ['30'], { stdio: ['ignore', fs.openSync(files.host, 'a'), 'ignore'] });
    await Bun.sleep(150);
    const killed = claude.bgKill(r, 'host'); await Bun.sleep(400);
    res.killed = killed; res.alive = holder.exitCode === null && holder.signalCode === null; holder.kill('SIGKILL');
    emit(res); 
  `);
  expect(o).toEqual({ rown: 'OWN', rhost: 'none', rlink: 'none', rfifo: 'none', fown: 'OWN', fhost: 'HOST', flink: 'HOST', ffifo: 'none', killed: false, alive: true });
});
