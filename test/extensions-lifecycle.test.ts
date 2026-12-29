import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const tmp = () => tmpDir('arigami-extlife-');
const run = (dir: string, body: string) => {
  const r = runInChild("const ext=await import('./server/extensions.ts');" + body, {
    ARIGAMI_DIR: dir,
    ARIGAMI_PORT: '',
    ARIGAMI_STATE_FILE: path.join(dir, 'state.json'),
    ARIGAMI_CHAT_DIR: path.join(dir, 'chat'),
  });
  if (!r.ok) throw new Error(r.error);
  return r.out[0] as any;
};
const write = (f: string, s: string) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, s);
};
const manifest = (name: string, version = '1.0.0') =>
  JSON.stringify({ name, version, apiVersion: 1, description: 'x', settings: { schema: { greeting: { type: 'string', default: 'hi' } } }, hooks: { module: 'hooks.ts' } });

/** An installed extension whose hooks module is `hooks`. */
function installed(dir: string, name: string, hooks: string): string {
  const at = path.join(dir, 'user', 'extensions', name);
  write(path.join(at, 'manifest.json'), manifest(name));
  write(path.join(at, 'hooks.ts'), hooks);
  return at;
}
/** Hooks that append what happens to them to `trace`. */
const traced = (trace: string, start: string) =>
  `import fs from 'node:fs';\nconst say = (s: string) => fs.appendFileSync(${JSON.stringify(trace)}, s + '\\n');\nexport const hooks = { start: ${start} };\n`;
const lines = (f: string): string[] => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n') : []);

const TICKS = "(ctx: any) => { say('start ' + ctx.settings.greeting); const t = setInterval(() => say('tick'), 20); return () => { clearInterval(t); say('stop'); }; }";

for (const [how, act] of [
  ['disabled', "await ext.patchExtension('ticker',{enabled:false});"],
  ['removed', "await ext.removeExtension('ticker');"],
]) {
  test(`a timer that start() set up ends when the extension is ${how}`, () => {
    const dir = tmp();
    const trace = path.join(dir, 'trace.txt');
    installed(dir, 'ticker', traced(trace, TICKS));
    const o = run(
      dir,
      "const fs=await import('node:fs');" +
        `const n=()=>fs.readFileSync(${JSON.stringify(trace)},'utf8').split('\\n').filter(l=>l==='tick').length;` +
        'await ext.start();await Bun.sleep(150);const running=n();' +
        act +
        'const atStop=n();await Bun.sleep(150);emit({running,atStop,after:n()});ext.stop();'
    );
    expect(o.running).toBeGreaterThan(0);
    expect(o.after).toBe(o.atStop);
    expect(lines(trace).filter((l) => l !== 'tick')).toEqual(['start hi', 'stop']);
  });
}

test('a reload stops the old code before it starts the new one, and a slow stop() does not hold it forever', () => {
  const dir = tmp();
  const trace = path.join(dir, 'trace.txt');
  installed(dir, 'ticker', traced(trace, "() => { say('start'); return async () => { await Bun.sleep(50); say('stop'); }; }"));
  installed(dir, 'stuck', traced(trace, '() => () => new Promise(() => {})'));
  const o = run(dir, "await ext.start();const t=Date.now();await ext.reload();emit({ms:Date.now()-t,states:ext.listExtensions().filter(e=>['ticker','stuck'].includes(e.name)).map(e=>e.state)});ext.stop();");
  expect(lines(trace)).toEqual(['start', 'stop', 'start']);
  expect(o.states).toEqual(['loaded', 'loaded']);
  expect(o.ms).toBeLessThan(15_000);
}, 30_000);

test('a start() that throws is an error entry that contributes nothing', () => {
  const dir = tmp();
  installed(dir, 'bad', "export const hooks = { start() { throw new Error('no socket'); }, on: { 'merge.done': () => {} } };\n");
  const o = run(dir, "await ext.start();const e=ext.getExtension('bad');emit({state:e.state,error:e.error,unsubs:e.unsubs.length,hooks:e.contributions.hooks});ext.stop();");
  expect(o).toEqual({ state: 'error', error: expect.stringContaining('no socket'), unsubs: 0, hooks: 0 });
});

test('validation and a CLI process never run start()', () => {
  const dir = tmp();
  const trace = path.join(dir, 'trace.txt');
  const at = installed(dir, 'ticker', traced(trace, "() => say('start')"));
  const o = run(dir, `const v=await ext.validateExtension(${JSON.stringify(at)});await ext.reload();emit({ok:v.ok,state:ext.getExtension('ticker').state});`);
  expect(o).toEqual({ ok: true, state: 'loaded' });
  expect(lines(trace)).toEqual([]);
});

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const GOOD = 'export const hooks = { on: {} };\n';
/** An extension installed from git, and its upstream one commit ahead with `next` as the hooks module. */
function behind(dir: string, next: string, first = GOOD): { at: string; oldSha: string; newSha: string } {
  const up = path.join(dir, 'upstream');
  write(path.join(up, 'manifest.json'), manifest('gitty'));
  write(path.join(up, 'hooks.ts'), first);
  write(path.join(up, 'notes.txt'), 'upstream\n');
  git(up, 'init', '-q', '-b', 'main');
  git(up, 'add', '.');
  git(up, 'commit', '-qm', 'one');
  const at = path.join(dir, 'user', 'extensions', 'gitty');
  fs.mkdirSync(path.dirname(at), { recursive: true });
  git(dir, 'clone', '-q', up, at);
  write(path.join(up, 'manifest.json'), manifest('gitty', '2.0.0'));
  write(path.join(up, 'hooks.ts'), next);
  git(up, 'commit', '-qam', 'two');
  return { at, oldSha: git(at, 'rev-parse', 'HEAD'), newSha: git(up, 'rev-parse', 'HEAD') };
}
const UPDATE = "const r=await ext.updateExtension('gitty');const e=ext.getExtension('gitty');emit({r,state:e.state,version:e.manifest.version});ext.stop();";

test('an update that does not load goes back to the version that worked, keeps local edits, and says so', () => {
  const dir = tmp();
  const { at, oldSha } = behind(dir, "throw new Error('broken release');\n");
  fs.writeFileSync(path.join(at, 'notes.txt'), 'mine\n');
  const o = run(dir, 'await ext.start();' + UPDATE);
  expect(o.r.ok).toBe(false);
  expect(o.r.error).toContain('broken release');
  expect(o.state).toBe('loaded');
  expect(o.version).toBe('1.0.0');
  expect(git(at, 'rev-parse', 'HEAD')).toBe(oldSha);
  expect(fs.readFileSync(path.join(at, 'notes.txt'), 'utf8')).toBe('mine\n');
});

test('an update whose start() fails goes back too, also from a process that had not loaded the extension', () => {
  const dir = tmp();
  const { at, oldSha } = behind(dir, "export const hooks = { start() { throw new Error('cannot start'); } };\n");
  const o = run(dir, 'await ext.start();' + UPDATE);
  expect(o.r).toMatchObject({ ok: false, error: expect.stringContaining('cannot start') });
  expect(git(at, 'rev-parse', 'HEAD')).toBe(oldSha);

  const cli = tmp();
  const b = behind(cli, "throw new Error('broken release');\n");
  expect(run(cli, UPDATE)).toMatchObject({ r: { ok: false }, state: 'loaded', version: '1.0.0' });
  expect(git(b.at, 'rev-parse', 'HEAD')).toBe(b.oldSha);
});

test('an extension that was already broken takes the update, and ok says whether it loads now', () => {
  const broken = "throw new Error('still broken');\n";
  const fixed = tmp();
  const a = behind(fixed, GOOD, broken);
  expect(run(fixed, 'await ext.start();' + UPDATE)).toMatchObject({ r: { ok: true }, state: 'loaded', version: '2.0.0' });
  expect(git(a.at, 'rev-parse', 'HEAD')).toBe(a.newSha);

  const dir = tmp();
  const b = behind(dir, broken + '// 2\n', broken);
  expect(run(dir, 'await ext.start();' + UPDATE)).toMatchObject({ r: { ok: false, error: expect.stringContaining('still broken') }, state: 'error' });
  expect(git(b.at, 'rev-parse', 'HEAD')).toBe(b.newSha);
});
