// A policy script's isolation (server/lib/policy-script.ts): what it can see, and that every failure blocks.
import { test, expect } from 'bun:test';
import { runScript } from '../server/lib/policy-script.ts';

const run = (code: string, args: unknown = {}, lookup: any = async () => { throw new Error('no'); }) => runScript(code, { connection: 'tracker', tool: 't', args }, { id: 's1' }, lookup);

test('allow only on a clean { allow: true }; args and session facts are plain data', async () => {
  expect(await run('(call, s) => ({ allow: call.args.x === 1 && s.id === "s1" })', { x: 1 })).toEqual({ allow: true });
  expect(await run('() => ({ allow: false, reason: "wrong project" })')).toEqual({ allow: false, reason: 'script: wrong project' });
  for (const code of ['() => true', '() => ({ allow: 1 })', '() => null', '() => {}', '() => { throw new Error("x") }', 'not a function', '(((', 'async () => new Promise(() => {})'])
    expect((await run(code)).allow).toBe(false);
});

test('no host objects, no module loader: import() settles as a rejection', async () => {
  const seen = '() => ({ allow: ["process","Bun","require","fetch","WebAssembly","Worker","setTimeout","console","std","os"].every((n) => typeof globalThis[n] === "undefined") && ({}).constructor.constructor("return typeof process")() === "undefined" })';
  expect(await run(seen)).toEqual({ allow: true });
  for (const m of ['fs', 'node:fs', 'bun', './policy-script.ts', 'std'])
    expect(await run(`async () => { try { await import(${JSON.stringify(m)}); return { allow: false, reason: "loaded" } } catch (e) { return { allow: true } } }`)).toEqual({ allow: true });
});

test('time and memory are capped: loop, backtracking regex, deep recursion, runaway memory all block', async () => {
  for (const code of ['() => { for (;;); }', '() => ({ allow: /^(a+)+$/.test("a".repeat(40) + "b") })', '() => { const f = () => f(); f() }', 'async () => { for (;;) await 0 }']) {
    const t = performance.now();
    expect((await run(code)).allow).toBe(false);
    expect(performance.now() - t).toBeLessThan(1500);
  }
  // the cap, not the timeout: the script itself catches the refused allocation
  for (const alloc of ['"x".repeat(2 ** 27)', 'new ArrayBuffer(2 ** 26)', 'new Array(1e7).fill(1)'])
    expect(await run(`() => { try { const v = ${alloc}; return { allow: false, reason: "allocated" } } catch (e) { return { allow: true } } }`)).toEqual({ allow: true });
  const t = performance.now();
  expect((await run('() => { const s = []; for (;;) s.push("x".repeat(1e5) + s.length) }')).allow).toBe(false);
  expect(performance.now() - t).toBeLessThan(1500);
});

test('lookup: answers and refusals reach the script; too many block; too many scripts at once block', async () => {
  const lk = async (t: string, a: any) => { if (t !== 'get') throw new Error('not a read tool'); return { project: a.id }; };
  expect(await run('async (c, s, lookup) => ({ allow: (await lookup("get", { id: "P1" })).project === "P1" })', {}, lk)).toEqual({ allow: true });
  expect((await run('async (c, s, lookup) => { await lookup("update", {}); return { allow: true } }', {}, lk)).reason).toContain('not a read tool');
  expect((await run('async (c, s, lookup) => { for (let i = 0; i < 9; i++) await lookup("get", {}); return { allow: true } }', {}, lk)).reason).toContain('too many lookups');
  expect((await run('async (c, s, lookup) => { await lookup("get", {}); return { allow: true } }', {}, () => new Promise(() => {}))).reason).toContain('timed out');
  // more than run at once wait their turn; past the queue they block; nothing is left behind
  for (let i = 0; i < 2; i++) expect((await Promise.all(Array.from({ length: 12 }, () => run('() => ({ allow: true })')))).every((v) => v.allow)).toBe(true);
  const many = await Promise.all(Array.from({ length: 40 }, () => run('() => ({ allow: true })')));
  expect(many.filter((v) => /too many checks/.test(v.reason || '')).length).toBe(4); // 4 run, 32 wait
  const slow = Promise.all(Array.from({ length: 4 }, () => run('async (c, s, lookup) => { await lookup("get", {}); return { allow: true } }', {}, () => new Promise(() => {}))));
  expect((await run('() => ({ allow: true })')).reason).toBe(undefined); // a slot came free when one of them timed out
  expect((await slow).every((v) => !v.allow)).toBe(true);
}, 15_000);
