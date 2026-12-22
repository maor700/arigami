// The Permissions page's pure parts: "allow from now on", rule values as typed, what is left out of a saved policy.
import { test, expect } from 'bun:test';
import { isolate } from './_isolate.js';
isolate();
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const { allowing, triggersShown, triggersPicked } = await import('../web/src/components/permissions/ProfileEditor.jsx');
const { ruleValue, tidy } = await import('../web/src/components/permissions/ConnectionDialog.jsx');

test('"allow from now on" changes exactly what said no; a rule or a script is never loosened by a click', () => {
  const spec = { tools: ['git'], connections: { tracker: { write: false, rules: [{ tool: '*', path: 'a', op: 'eq', value: 1 }] } } };
  const c = (e) => allowing(spec, e)?.connections.tracker;
  expect(c({ tool: 'mcp__tracker__update', cause: 'tool' })).toEqual({ ...spec.connections.tracker, tools: { update: 'allow' } });
  expect(c({ tool: 'mcp__tracker__send', cause: 'ask' }).noAsk).toBe(true);
  expect(allowing(spec, { tool: 'mcp__wiki', cause: 'off' }).connections.wiki).toEqual({});
  expect(allowing(spec, { tool: 'WebFetch', cause: 'allowlist' }).tools).toEqual(['git', 'WebFetch']);
  for (const cause of ['rule', 'script']) expect(allowing(spec, { tool: 'mcp__tracker__update', cause })).toBe(null);
  expect(allowing(spec, { tool: 'mcp__tracker__update', cause: 'allowlist' })).toBe(null);
});

test('wake-ups: "own-origin" and the earlier "own-thread" are shown and kept as written', () => {
  expect(['own-origin', 'own-thread', true, false, undefined].map(triggersShown)).toEqual(['own', 'own', 'all', 'none', 'none']);
  expect([triggersPicked('own', 'own-thread'), triggersPicked('own', 'own-origin'), triggersPicked('own', false), triggersPicked('all', false), triggersPicked('none', 'own-origin')]).toEqual(['own-thread', 'own-origin', 'own-origin', true, false]);
});

test('rule values and the saved policy', () => {
  expect([ruleValue('eq', '5'), ruleValue('eq', 'P1'), ruleValue('in', 'a, 2,'), ruleValue('regex', '[0-9]+'), ruleValue('glob', '5')]).toEqual([5, 'P1', ['a', 2], '[0-9]+', '5']);
  expect(tidy({ read: true, write: false, tools: {}, rules: [], noAsk: false, scripts: { a: 'x' } })).toEqual({ write: false, scripts: { a: 'x' } });
});
