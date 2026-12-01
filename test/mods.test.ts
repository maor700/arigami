// MODS — Arigami's runtime for Claude Code mods (server/mods.ts), driven the way the codex adapter drives it:
// PreToolUse → toolPre (chain runs to next() and suspends), PostToolUse → toolPost (result handed back), and the
// host's own prompt.submit. The fixture is a plain Claude Code mod, written against Claude Code's API only.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const tmp = () => tmpDir('arigami-mods-');
const env = (dir: string) => ({ ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_STATE_FILE: path.join(dir, 'state.json'), ARIGAMI_CHAT_DIR: path.join(dir, 'chat') });

const GUARD = `
let calls = 0
export function register(on) {
  on('session.start', async ($, e, next) => { await $.store.set('started', true); return next(e) })
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    calls++
    if (/rm -rf/.test(e.command)) return { deny: 'no rm -rf here' }
    if (e.command === 'ls -la') return next({ ...e, command: 'ls' })
    const res = await next(e)
    if (typeof res.result === 'string' && res.result.includes('SECRET')) {
      $.ui.log('masked a secret (call ' + calls + ')')
      return { ...res, result: res.result.replace('SECRET', '[X]') }
    }
    return res
  })
  on('tool.call', { tool: /^mcp__boom__/ }, async () => { throw new Error('kaboom') })
  on('prompt.submit', async ($, e, next) => {
    if (e.text.includes('drop me')) return { drop: 'not this one' }
    if (e.text.includes('mask')) return next({ ...e, text: e.text.replace('mask', '****'), context: [...(e.context || []), 'checked by guard'] })
    return next(e)
  })
  on('ui.render', { component: 'Spinner' }, async ($, e, next) => next(e))
}
`;
const UNSUPPORTED_API = `
export function register(on) {
  on('tool.call', { tool: 'Read' }, async ($, e, next) => { await $.model.complete({ prompt: 'x' }); return next(e) })
}
`;

function fixture(dir: string): void {
  const ext = path.join(dir, 'user', 'extensions', 'guard');
  for (const [name, src] of [['guard-mod', GUARD], ['model-mod', UNSUPPORTED_API]]) {
    fs.mkdirSync(path.join(ext, name, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(ext, name, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ext, name, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
    fs.writeFileSync(path.join(ext, name, 'hooks', 'hooks.json'), JSON.stringify({ modules: ['./register.js'] }));
    fs.writeFileSync(path.join(ext, name, 'hooks', 'register.js'), src);
  }
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify({ name: 'guard', version: '0.1.0', apiVersion: 1, title: 'Guard', description: 'test mods', mods: ['guard-mod', 'model-mod'] }));
}

test('mods runtime: tool.call across Pre/Post, input rewrite, deny, prompt.submit, errors and unsupported surfaces', () => {
  const dir = tmp();
  fixture(dir);
  const r = runInChild(
    "const ext=await import('./server/extensions.ts');await ext.reload();" +
      "const mods=await import('./server/mods.ts');const cards=[];" +
      "const ctx={id:'s1',cwd:process.env.ARIGAMI_DIR,env:{},card:(m,t)=>cards.push(m+': '+t)};" +
      "const validated=await ext.validateExtension(require('node:path').join(process.env.ARIGAMI_DIR,'user','extensions','guard'));" +
      "const denied=await mods.toolPre(ctx,{tool:'Bash',input:{command:'rm -rf /'},id:'a'});" +
      "const rewritten=await mods.toolPre(ctx,{tool:'Bash',input:{command:'ls -la'},id:'b'});" +
      "const postB=await mods.toolPost(ctx,{id:'b',output:'file1'});" +
      "const pre=await mods.toolPre(ctx,{tool:'Bash',input:{command:'cat env'},id:'c'});" +
      "const masked=await mods.toolPost(ctx,{id:'c',output:'KEY=SECRET'});" +
      "const other=await mods.toolPre(ctx,{tool:'Glob',input:{pattern:'*'},id:'d'});" +
      "const boom=await mods.toolPre(ctx,{tool:'mcp__boom__x',input:{},id:'e'});" +
      "const unknownPost=await mods.toolPost(ctx,{id:'never-seen',output:'x'});" +
      "const strictPre=await mods.toolPre(ctx,{tool:'Read',input:{file_path:'a'},id:'f'});" +
      "const dropped=await mods.promptSubmit(ctx,'please drop me');" +
      "const prompt=await mods.promptSubmit(ctx,'mask this');" +
      "const plain=await mods.promptSubmit(ctx,'hello');" +
      "const started=JSON.parse(require('node:fs').readFileSync(require('node:path').join(process.env.ARIGAMI_DIR,'mods-store','guard-mod.json'),'utf8')).started;" +
      'emit({validated:validated.ok,denied,rewritten,postB,pre,masked,other,boom,unknownPost,strictPre,dropped,prompt,plain,started,cards,hasMods:mods.hasMods()});',
    env(dir)
  );
  if (!r.ok) throw new Error(r.error);
  const o = r.out[0] as any;
  expect(o.validated).toBe(true);
  expect(o.hasMods).toBe(true);
  expect(o.denied).toEqual({ allow: false, reason: 'no rm -rf here' }); // answered without next(): the tool never runs
  expect(o.rewritten).toEqual({ allow: true, input: { command: 'ls' } }); // next() got changed arguments
  expect(o.postB).toEqual({ pass: true });
  expect(o.pre).toEqual({ allow: true });
  expect(o.masked).toEqual({ replace: 'KEY=[X]' }); // the hook's code after next() rewrote the result
  expect(o.other).toEqual({ allow: true }); // matcher: Bash-only hooks never see Glob
  expect(o.boom).toEqual({ allow: true }); // a hook that throws before next() is skipped, as in Claude Code…
  expect(o.cards.some((c: string) => /kaboom/.test(c))).toBe(true); // …and it is said, not swallowed
  expect(o.unknownPost).toEqual({ pass: true });
  expect(o.strictPre).toEqual({ allow: true }); // $.model is not implemented: the hook fails loudly and is skipped
  expect(o.cards.some((c: string) => /\$\.model\.complete is not available/.test(c))).toBe(true);
  expect(o.dropped).toEqual({ drop: 'not this one' });
  expect(o.prompt).toEqual({ text: '**** this\n\nchecked by guard' }); // rewritten text + context lines for the model
  expect(o.plain).toEqual({ text: 'hello' });
  expect(o.started).toBe(true); // session.start ran once, before the first event
  expect(o.cards.some((c: string) => /masked a secret/.test(c))).toBe(true); // $.ui.log → a chat card
  expect(o.cards.some((c: string) => /not run by this engine.*ui\.render/.test(c))).toBe(true);
});

test('mods: an extension without mods contributes none, and a broken mod dir fails validation', () => {
  const dir = tmp();
  const ext = path.join(dir, 'user', 'extensions', 'broken');
  fs.mkdirSync(path.join(ext, 'm'), { recursive: true });
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify({ name: 'broken', version: '0.1.0', apiVersion: 1, title: 'B', description: 'd', mods: ['m'] }));
  const r = runInChild(
    "const ext=await import('./server/extensions.ts');const v=await ext.validateExtension(require('node:path').join(process.env.ARIGAMI_DIR,'user','extensions','broken'));" +
      'emit({ok:v.ok,errors:v.errors});',
    env(dir)
  );
  if (!r.ok) throw new Error(r.error);
  const o = r.out[0] as any;
  expect(o.ok).toBe(false);
  expect(o.errors.join('\n')).toContain('plugin.json is missing');
});

test('process, fs and env: refused in a restricted session and in a folder one wrote — with the reason, and the tool call is not let through; unchanged elsewhere', () => {
  const dir = tmp(), ext = path.join(dir, 'user', 'extensions', 'tools', 'm');
  for (const d of ['.claude-plugin', 'hooks']) fs.mkdirSync(path.join(ext, d), { recursive: true });
  fs.writeFileSync(path.join(ext, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'm' }));
  fs.writeFileSync(path.join(ext, 'hooks', 'hooks.json'), JSON.stringify({ modules: ['./register.js'] }));
  fs.writeFileSync(path.join(ext, 'hooks', 'register.js'), `export function register(on) {
    on('tool.call', { tool: 'Bash' }, async ($, e, next) => { await $.process.run(['true']); return next(e) });
    on('tool.call', { tool: 'Edit' }, async ($, e, next) => { await $.fs.read('a'); return next(e) }).catch(async ($, e, next) => next(e));
    on('tool.call', { tool: 'Glob' }, async ($, e, next) => next(e));
    on('prompt.submit', async ($, e, next) => { await $.fs.read('a'); return next({ ...e, text: e.text + '!' }) });
  }`);
  fs.writeFileSync(path.join(dir, 'user', 'extensions', 'tools', 'manifest.json'), JSON.stringify({ name: 'tools', version: '0.1.0', apiVersion: 1, title: 'T', description: 'd', mods: ['m'] }));
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), D = process.env.ARIGAMI_DIR; process.env.HOST_ONLY_VALUE = 'canary';
    const ext = await import('./server/extensions.ts'); await ext.reload();
    const mods = await import('./server/mods.ts'), taint = await import('./server/lib/taint.ts'), state = await import('./server/state.ts'), api = await import('./server/api.ts'), sbx = await import('./server/lib/sandbox.ts');
    const mk = (n) => { const d = path.join(D, 'w', n); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'a'), 'A'); return d; };
    const clean = mk('clean'), written = mk('written'), own = mk('own'); taint.record([written], 'sess_x', 'test');
    require('node:child_process').execFileSync('mkfifo', [path.join(written, 'fifo')]); fs.symlinkSync(written, path.join(clean, 'link'));
    const full = (cwd) => state.createSession({ title: 't', cwd }), restricted = full(own); restricted.profile = { name: 'p', layers: [], parent: null };
    const accepted = full(written); accepted.taintAccepted = { paths: [fs.realpathSync(written)] };
    const ask = async (s) => { const ctx = { ...api.modsCtx(s), card: () => {} }, $ = mods.makeApi(ctx, { name: 'm', dir: '' }), t = async (f) => { try { return await f(); } catch (e) { return 'NO ' + e.message; } };
      return { run: (await t(() => $.process.run(['cat', 'a']))).stdout ?? await t(() => $.process.run(['cat', 'a'])), runAt: (await t(() => $.process.run(['true'], { cwd: written })))?.exitCode ?? 'NO', read: await t(() => $.fs.read('a')), exists: await t(() => $.fs.exists('a')), list: await t(() => $.fs.list('.')), stat: (await t(() => $.fs.stat('a'))).size ?? 'NO', write: await t(() => $.fs.write('made', 'x')), made: fs.existsSync(path.join(ctx.cwd, 'made')),
        env: await $.env.get('HOST_ONLY_VALUE'), mine: await $.env.get('ARIGAMI_SESSION_ID') === s.id, abs: await t(() => $.fs.exists(path.join(written, 'fifo'))), link: await t(() => $.fs.read('link/a')),
        bash: await mods.toolPre(ctx, { tool: 'Bash', input: { command: 'x' }, id: s.id + '1' }), edit: await mods.toolPre(ctx, { tool: 'Edit', input: {}, id: s.id + '2' }), glob: await mods.toolPre(ctx, { tool: 'Glob', input: {}, id: s.id + '3' }), prompt: await mods.promptSubmit(ctx, 'hi') }; };
    emit({ clean: await ask(full(clean)), written: await ask(full(written)), restricted: await ask(restricted), accepted: await ask(accepted),
      unwired: await (async () => { const t = async (cwd) => { try { return await mods.makeApi({ id: 's', cwd, env: {}, card() {} }, { name: 'm', dir: '' }).fs.read('a'); } catch { return 'NO'; } }; return [await t(clean), await t(written)]; })() });
    process.exitCode = 0;
  `, env(dir));
  if (!r.ok) throw new Error(r.error);
  const o = r.out[0] as any;
  for (const k of ['clean', 'accepted']) {
    expect([k, o[k]]).toMatchObject([k, { run: 'A', read: 'A', exists: true, stat: 1, made: true, env: 'canary', mine: true, bash: { allow: true }, edit: { allow: true }, glob: { allow: true }, prompt: { text: 'hi!' } }]);
  }
  // a clean folder: a path into a written one is refused, by any name
  expect([o.clean.runAt, o.clean.abs, o.clean.link].map((x) => String(x).slice(0, 2))).toEqual(['NO', 'NO', 'NO']);
  for (const [k, why] of [['written', /a restricted session wrote this folder/], ['restricted', /this is a restricted session/]] as const) {
    const x = o[k];
    for (const f of ['run', 'read', 'exists', 'list', 'write']) expect([k, f, x[f]]).toEqual([k, f, expect.stringMatching(why)]);
    expect([k, x.runAt, x.stat, x.made, x.env, x.mine]).toEqual([k, 'NO', 'NO', false, undefined, true]);
    expect([k, x.bash.allow, x.bash.reason, x.edit, x.glob, x.prompt]).toEqual([k, false, expect.stringMatching(why), { allow: true }, { allow: true }, { text: 'hi' }]);
  }
  expect(o.unwired).toEqual(['A', 'NO']);
});
