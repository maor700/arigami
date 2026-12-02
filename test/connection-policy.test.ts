// Connection policy (server/connection-policy.ts): the verdict of one call. Pure; the gateway test drives it over HTTP.
import { test, expect, beforeAll } from 'bun:test';
import * as sp from '../server/session-profile.ts';
import { checkConnection, checkConnections, type ConnectionPolicy } from '../server/connection-policy.ts';

const READ = { name: 'get_issue', annotations: { readOnlyHint: true } };
const WRITE = { name: 'update_issue' };
const set = (profiles: Record<string, sp.ProfileSpec>) => sp.writeStore({ profiles, attach: {} });
const under = (c: ConnectionPolicy | undefined, tool: any, args?: unknown) => {
  set({ p: { tools: ['git'], connections: c ? { tracker: c } : {} } });
  return checkConnection(sp.namedProfile('p')!, 'tracker', tool, args).allow;
};
beforeAll(() => set({}));

test('off unless listed; on = read and write; an unclassified tool is a write; the override beats the hint', () => {
  expect(under(undefined, READ, {})).toBe(false);
  expect(under({}, READ, {}) && under({}, WRITE, {})).toBe(true);
  expect(under({ write: false }, WRITE, {})).toBe(false);
  expect(under({ write: false }, READ, {})).toBe(true);
  expect(under({ write: false, kind: { update_issue: 'read' } }, WRITE, {})).toBe(true);
  expect(under({ write: false, kind: { get_issue: 'write' } }, READ, {})).toBe(false);
  expect(under({ write: false, tools: { update_issue: 'allow' } }, WRITE, {})).toBe(true);
  expect(under({ tools: { update_issue: 'block' } }, WRITE)).toBe(false);
});

test('rules: eq / in / not / glob on a dotted path; absent breaks eq and in; every array element counts; no prototype walk', () => {
  const r = (op: any, value: unknown, path = 'a.project') => ({ rules: [{ tool: 'update_issue', path, op, value }] });
  expect(under(r('eq', 'P1'), WRITE, { a: { project: 'P1' } })).toBe(true);
  expect(under(r('eq', 'P1'), WRITE, { a: { project: 'P2' } })).toBe(false);
  expect(under(r('eq', 'P1'), WRITE, {})).toBe(false);
  expect(under(r('in', ['P1', 'P3']), WRITE, { a: { project: ['P1', 'P2'] } })).toBe(false);
  expect(under(r('in', ['P1', 'P3']), WRITE, { a: { project: ['P1', 'P3'] } })).toBe(true);
  expect(under(r('not', 'P2'), WRITE, { a: { project: 'P2' } })).toBe(false);
  expect(under(r('not', 'P2'), WRITE, {})).toBe(true);
  expect(under(r('eq', 'Object', 'constructor.name'), WRITE, {})).toBe(false);
  for (const [p, v, ok] of [['a*', 'abc', true], ['a*c', 'abc', true], ['*b*', 'abc', true], ['ab*bc', 'abc', false], ['a*', 'xa', false], ['abc', 'abcd', false], ['a*', 5, false], ['*', undefined, false]] as const)
    expect(under(r('glob', p), WRITE, { a: { project: v } })).toBe(ok);
  expect(under(r('eq', 'P1'), READ, {})).toBe(true); // another tool
});

test('a child narrows: both its parent\'s and its own profile must allow; edits are live; a deleted profile closes', () => {
  set({ wide: { tools: ['git'], connections: { tracker: {} } }, ro: { tools: ['git'], connections: { tracker: { write: false } } }, none: { tools: ['git'], connections: {} } });
  const wide = sp.namedProfile('wide')!;
  const ok = (p: sp.SessionProfile, t: any) => checkConnection(p, 'tracker', t, {}).allow;
  const child = sp.narrow(sp.namedProfile('ro'), wide)!;
  expect(sp.isWithin(child, sp.namedProfile('ro'))).toBe(true);
  expect(ok(child, WRITE)).toBe(false);
  expect(ok(child, READ)).toBe(true);
  expect(ok(sp.narrow(wide, sp.namedProfile('none'))!, READ)).toBe(false);
  expect(ok(sp.narrow(wide, { maySpawn: false })!, WRITE)).toBe(true); // an inline narrowing that says nothing of connections
  set({ wide: { tools: ['git'], connections: { tracker: { write: false } } } });
  expect(ok(wide, WRITE)).toBe(false);
  set({});
  expect(ok(wide, READ)).toBe(false);
});

test('a policy that cannot be read is refused, not dropped', () => {
  for (const c of [{ tracker: { rules: [{ tool: 't', path: 'a', op: 'like', value: 1 }] } }, { tracker: { wirte: false } }, { tracker: { write: 'no' } }, { arigami: {} }, []])
    expect(() => checkConnections(c)).toThrow('connections');
});

test('a tool that sends to a person needs a named profile with "don\'t ask again"; an inline or empty one has no say', () => {
  set({ ask: { tools: null, connections: { tracker: {} } }, no: { tools: null, connections: { tracker: { noAsk: true } } } });
  const SEND = { name: 'send_note' };
  const sends = (p: sp.SessionProfile | null) => { const v = checkConnection(p!, 'tracker', SEND, {}, true); return [v.allow, v.cause]; };
  const inline = (spec: sp.ProfileSpec, base: sp.SessionProfile | null = null) => sp.narrow(base, sp.asProfile(spec));
  const named = (id: string) => sp.namedProfile(id);
  for (const p of [inline({}), inline({ name: 'x' }), inline({ tools: ['git', 'mcp__tracker__*'] }), inline({ domains: ['a.com'] }), inline({}, inline({ tools: ['mcp__tracker__*'] }))]) expect(sends(p)).toEqual([false, 'ask']);
  expect(sends(named('no'))).toEqual([true, undefined]);
  expect(sends(named('ask'))).toEqual([false, 'ask']);
  // under a named one that allows it, an inline narrowing keeps that; a named one that does not still blocks
  expect(sends(inline({}, named('no')))).toEqual([true, undefined]);
  expect(sends(inline({ tools: ['mcp__tracker__*'] }, named('no')))).toEqual([true, undefined]);
  expect(sends(sp.narrow(named('no'), named('ask')))).toEqual([false, 'ask']);
  // what does not send is as before
  expect(checkConnection(inline({})!, 'tracker', WRITE, {}).allow).toBe(true);
});
