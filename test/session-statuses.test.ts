// The contract of a status source: what it declares, what it may set, and what the cockpit gets.
import { test, expect } from 'bun:test';
import { declareStatuses, extSource, onSourceChange, statusesForWire, toStore, GITHUB, type StatusDef } from '../server/session-statuses.ts';

const SRC = extSource('statuses-test');
const defs = (priority = 50): StatusDef[] => [
  { id: 'failing', name: { en: 'Build failed', he: 'הבנייה נכשלה' }, icon: '/__ext/statuses-test/x.svg?v=1', color: 'err', priority },
  { id: 'fine', name: { en: 'Fine' }, icon: '/__ext/statuses-test/y.svg?v=1', color: 'ok', priority: 10 },
];

test('a source sets only what it declared, and what it sets is made safe', () => {
  expect(toStore(SRC, { id: 'failing' })).toBeNull();
  declareStatuses(SRC, 'Builds', defs());
  expect(toStore(SRC, { id: 'other' })).toBeNull();
  expect(toStore(SRC, { id: 'failing', text: ` two\n lines ${'x'.repeat(200)}`, url: 'https://example.com/1', at: 'T' })).toEqual({ id: 'failing', text: `two lines ${'x'.repeat(110)}`, url: 'https://example.com/1', at: 'T' });
  for (const url of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', '/\\evil.example', 'nothing']) expect(toStore(SRC, { id: 'fine', url })!.url).toBeUndefined();
  expect(toStore(SRC, { id: 'fine', url: '/__artifacts/a/' })!.url).toBe('/__artifacts/a/');
});

test('the time is when the status began: a new text does not move it, another status does', () => {
  const had = { id: 'failing', at: '2026-01-01T00:00:00Z' };
  expect(toStore(SRC, { id: 'failing', text: 'again' }, had)!.at).toBe(had.at);
  expect(toStore(SRC, { id: 'fine' }, had)!.at).not.toBe(had.at);
});

test('the highest priority is first, and a source that is gone does not show', () => {
  const said: string[] = [];
  onSourceChange((s) => said.push(s));
  const stored = { [SRC]: { id: 'failing', text: 't', at: 'T' }, [GITHUB]: { id: 'review', at: 'T' } };
  const order = () => statusesForWire(stored).map((s) => s.source);
  expect(statusesForWire(stored)[0]).toEqual({ source: SRC, title: 'Builds', id: 'failing', text: 't', at: 'T', name: { en: 'Build failed', he: 'הבנייה נכשלה' }, icon: '/__ext/statuses-test/x.svg?v=1', color: 'err', priority: 50 } as any);
  expect(order()).toEqual([SRC, GITHUB]);
  declareStatuses(SRC, 'Builds', defs());
  expect(said).toEqual([]); // the same again says nothing
  declareStatuses(SRC, 'Builds', defs(40));
  expect(order()).toEqual([GITHUB, SRC]); // a tie: GitHub first
  declareStatuses(SRC);
  expect(order()).toEqual([GITHUB]);
  expect(said).toEqual([SRC, SRC]);
  expect(statusesForWire(undefined)).toEqual([]);
});

test('only a built-in source can say that a merge is ready for the owner', () => {
  declareStatuses(SRC, 'Builds', defs());
  const said = { id: 'fine', mergeReady: true, at: 'T' };
  expect(toStore(SRC, said)).toEqual({ id: 'fine', at: 'T' });
  expect(toStore(GITHUB, { ...said, id: 'approved' })).toMatchObject({ mergeReady: true });
  expect(toStore(GITHUB, { id: 'approved', mergeReady: false })).toMatchObject({ mergeReady: false });
  expect(toStore(GITHUB, { id: 'approved' })).not.toHaveProperty('mergeReady');
});
