// components/session-state: what the cockpit makes of the state the host computes.
import { test, expect, describe, beforeAll } from 'bun:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolate } from './_isolate.js';
import { STATE_ORDER, needsOwner as hostNeedsOwner } from '../server/session-state.ts';
import { COLORS, ICONS } from '../server/own-states.ts';
isolate();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = (p) => path.join(ROOT, 'web/src', p);
let look, marks, prefs, React, render;

beforeAll(async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  globalThis.window = globalThis;
  globalThis.location = { origin: 'http://host.test', port: '', pathname: '/', hash: '' };
  globalThis.document = { documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, dir: 'ltr' }, body: {}, querySelector: () => null, addEventListener() {}, removeEventListener() {} };
  globalThis.navigator = { language: 'en-US', userAgent: 'test' };
  globalThis.matchMedia = (q) => ({ matches: !/light/.test(q), addEventListener() {}, removeEventListener() {} }); // a wide screen, not a light theme: prefs.js keeps the theme for the files that run after
  React = (await import(path.join(ROOT, 'web/node_modules/react/index.js'))).default;
  ({ renderToStaticMarkup: render } = await import(path.join(ROOT, 'web/node_modules/react-dom/server.js')));
  prefs = await import(web('lib/prefs.js'));
  prefs.setPrefs({ language: 'en' });
  look = await import(web('components/session-state/look.js'));
  marks = await import(web('components/session-state/index.js'));
});

const at = (state, extra = {}) => ({ id: 's', title: 'A name', sessionState: { state, reason: 'idle', since: '2026-01-01T10:00:00Z' }, ...extra });

describe('the look of a state', () => {
  test('the cockpit knows every state, icon and colour the host can send, and agrees on what waits for the owner', () => {
    expect([...look.STATE_IDS, 'quiet']).toEqual([...STATE_ORDER]);
    for (const s of STATE_ORDER) expect(look.needsOwner(at(s))).toBe(hostNeedsOwner(s));
    expect(Object.keys(marks.STATE_ICONS).sort()).toEqual([...ICONS].sort());
    expect(Object.keys(look.COLORS).sort()).toEqual([...COLORS].sort());
  });

  test('the owner renames, recolours and hides; a state that waits for the owner shows even if a file says hidden', () => {
    const states = [{ id: 'work', name: 'Busy', icon: 'clock', color: 'done' }, { id: 'wait', name: '', icon: 'wait', color: 'wait', hidden: true }, { id: 'ask', name: '', icon: 'ask', color: 'ask', hidden: true }];
    expect(look.lookOf(at('work'), states)).toEqual({ state: 'work', label: 'Busy', need: false, hot: false, icon: 'clock', color: 'st-done' });
    expect(look.lookOf(at('wait'), states).label).toBe('');
    expect(look.lookOf(at('ask'), states).label).toBe('Question');
  });

  test('one of the owner\'s own states gives the name and the icon, and the group still says whether it waits for the owner', () => {
    const states = [{ id: 'own_1', name: 'With the client', icon: 'send', color: 'merge', group: 'need' }];
    const s = at('ask');
    s.sessionState.stateId = 'own_1';
    expect(look.lookOf(s, states)).toMatchObject({ label: 'With the client', icon: 'send', need: true });
    expect(look.lookOf(s, [])).toMatchObject({ label: 'Question', icon: 'ask' }); // deleted in the meantime
  });

  test('the two ends of a turn: both are bold until they are read, neither waits for the owner, and "Finished" keeps its word after', () => {
    const of = (state, seenAt) => { const s = at(state, { finishedAt: '2026-01-01T10:00:00Z', seenAt }); const { label, icon, color, need, hot } = look.lookOf(s, []); return [label, icon, color, need, hot, look.isUnread(s)]; };
    expect(of('done')).toEqual(['New answer', 'answer', 'st-done', false, true, true]);
    expect(of('finished')).toEqual(['Finished', 'done', 'st-done', false, true, true]);
    expect(of('finished', '2026-01-01T09:00:00Z')).toEqual(['Finished', 'done', 'st-done', false, true, true]); // read before this turn ended
    expect(of('finished', '2026-01-01T11:00:00Z')).toEqual(['Finished', 'done', 'st-done', false, false, false]);
  });

  test('the state "merge" of an older host is an approval when the merge is here, and nothing when a pull request says it', () => {
    const of = (reason) => look.lookOf(at('merge', { sessionState: { state: 'merge', reason } }), [{ id: 'merge', name: '', icon: 'merge', color: 'merge' }]);
    expect(of('merge-pending')).toMatchObject({ state: 'approve', label: 'Approve', need: true });
    expect(of('merge-ready')).toMatchObject({ state: 'quiet', label: '', need: false });
  });

  test('a quiet session and a session from a host that sends no state have no word', () => {
    expect(look.lookOf(at('quiet'), []).label).toBe('');
    expect(look.lookOf({ id: 's' }, [])).toMatchObject({ state: 'quiet', label: '', need: false });
    expect(render(React.createElement(marks.StateWord, { session: at('quiet') }))).toBe('');
  });
});

describe('the line that says what is going on', () => {
  const brief = { now: 'Comparing 40 orders', tldr: '' };
  test('a question shows the question, waiting shows for what, and the rest shows the summary', () => {
    const outcome = { ask: 'Round at the end?', on: 'the review of the client' };
    expect(look.nowText(at('ask', { brief, outcome }))).toBe('Round at the end?');
    expect(look.nowText(at('wait', { brief, outcome }))).toBe('the review of the client');
    expect(look.nowText(at('work', { brief, outcome }))).toBe('Comparing 40 orders');
  });
  test('where the chat decided the state, its question or what it waits for shows, not what the agent declared', () => {
    const chat = (state, chatOutcome) => ({ ...at(state, { brief, outcome: { kind: 'finished' }, chatOutcome }), sessionState: { state, reason: 'idle', sourceEvent: 'chat' } });
    expect(look.nowText(chat('ask', { kind: 'needs_answer', ask: 'Upgrade the seat or buy a Pro account?' }))).toBe('Upgrade the seat or buy a Pro account?');
    expect(look.nowText(chat('wait', { kind: 'waiting', on: 'the check of the pull request' }))).toBe('the check of the pull request');
    // the agent's own words stay where its declaration decided
    const own = at('ask', { brief, outcome: { kind: 'needs_answer', ask: 'Round at the end?' }, chatOutcome: { kind: 'needs_answer', ask: 'Other words' }, sessionState: { state: 'ask', reason: 'needs-answer', sourceEvent: 'turn-outcome' } });
    expect(look.nowText(own)).toBe('Round at the end?');
  });
  test('with no summary yet, only a state that needs explaining gets the reason of the host', () => {
    const s = at('fail');
    s.sessionState.reason = 'limit';
    expect(look.nowText(s)).toBe('The quota ran out in the middle of the turn');
    s.sessionState.state = 'wait';
    expect(look.nowText(s)).toBe('Out of quota until it resets');
    expect(look.nowText(at('work'))).toBe('');
    expect(look.nowText(at('quiet'))).toBe('');
  });
});

test('a session nobody named yet is "New session"; the first words of the owner are already a name', () => {
  expect(look.sessionTitle({ title: 'scratch-4', titleSource: 'placeholder' })).toBe('New session');
  expect(look.sessionTitle({ title: 'Find the cent that is missing', titleSource: 'placeholder' })).toBe('Find the cent that is missing');
  expect(look.sessionTitle({ title: 'scratch-4', titleSource: 'owner' })).toBe('scratch-4');
  expect(look.sessionTitle({ title: '' })).toBe('New session');
});

test('a reason that this cockpit does not know shows the word of the state, never the code', () => {
  expect(look.reasonText({ state: 'approve', reason: 'sign-in' })).toBe('A sign-in waits for you');
  expect(look.reasonText({ state: 'approve', reason: 'something-new' })).toBe('Approve');
  expect(look.nowText(at('approve', { sessionState: { state: 'approve', reason: 'something-new' } }))).toBe('Approve');
  expect(look.reasonText({ state: 'quiet', reason: 'something-new' })).toBe('');
});

test('every reason of the host has a sentence in both languages', async () => {
  const src = await Bun.file(path.join(ROOT, 'server/session-state.ts')).text();
  const reasons = [...src.slice(src.indexOf('export type StateReason'), src.indexOf('export type StateEvent')).matchAll(/'([\w-]+)'/g)].map((m) => m[1]);
  expect(reasons.length).toBeGreaterThan(20);
  for (const lang of ['en', 'he']) {
    const { strings } = await import(web(`locales/${lang}/sessions.js`));
    expect(reasons.filter((r) => !strings[`state.reason.${r}`])).toEqual([]);
  }
});

test('a project wears the colour of its manager, or the face of its agent; a folder has no colour', async () => {
  const el = (props) => render(React.createElement(marks.ProjectMark, props));
  expect(el({ controller: { color: '#123456', metadata: {} } })).toContain('#123456');
  expect(el({ controller: null })).toContain('data-folder-mark');
  expect(el({ controller: null })).not.toContain('color-mix');
});
