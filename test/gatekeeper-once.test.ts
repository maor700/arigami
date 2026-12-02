// One word of an operator is one action (extensions/gatekeeper): calls that run side by side cannot both spend it, a call that fails
// before its action gives it back, and one whose action was sent and not plainly refused does not.
import { test, expect } from 'bun:test';
import { gatekeeper } from './_gatekeeper-net.ts';

test('two PRs at once on one plain "merge": one merges, the other is refused; nothing is left held', () => {
  const o = gatekeeper(`
    word('merge');
    W.on = async (m, p) => { if (m === 'PUT') await Bun.sleep(50); return null; }; // both have read the thread before either has merged
    const r = await Promise.all([run('github_merge', { pr: 7 }), run('github_merge', { pr: 8 })]);
    const again = await run('github_merge', { pr: 8 });
    emit({ ok: r.filter((x) => x.ok).length, merges: merges(), why: r.find((x) => !x.ok).error, again: again.ok, used: Object.keys(state().consumed).length });
  `);
  expect(o).toEqual({ ok: 1, merges: 1, why: expect.stringMatching(/already used for an earlier action/), again: false, used: 1 });
});

test('ten at once, by a session and its child, across actions that share a verb: still one; two words are two', () => {
  const o = gatekeeper(`
    const out = {};
    word('merge', 3);
    out.many = (await Promise.all(Array.from({ length: 10 }, (_, i) => run('github_merge', { pr: i % 2 ? 7 : 8 }, i % 3 ? {} : { session: 's2', lineage: ['s1'] })))).filter((x) => x.ok).length;
    word('merge', 2); word('ok, merge', 1);
    out.two = (await Promise.all([1, 2, 3].map(() => run('github_merge', { pr: 7 })))).filter((x) => x.ok).length;
    emit({ ...out, merges: merges() });
  `);
  expect(o).toEqual({ many: 1, two: 2, merges: 3 });
});

test('a call that fails before its action gives the word back, and one that GitHub plainly refuses; a pointed-at word is held the same way', () => {
  const o = gatekeeper(`
    const out = {}, w = word('merge');
    W.on = async (m, p, b, ok) => (/merge$/.test(p) && m === 'PUT' ? ok({ message: 'Head branch was modified' }, 409) : null);
    out.refused = [(await run('github_merge', { pr: 7 })).decision, Object.keys(state().consumed).length];
    W.on = async (m) => { if (m === 'PUT') await Bun.sleep(30); return null; };
    const r = await Promise.all([run('github_merge', { pr: 7, approval_ts: w.ts }), run('github_merge', { pr: 8, approval_ts: w.ts })]);
    out.then = [r.filter((x) => x.ok).length, Object.keys(state().consumed).length];
    // no alert identity: it fails before anything is sent
    word('apply'); const ids = JSON.parse(fs.readFileSync(path.join(dir, 'identities.json'))); fs.writeFileSync(path.join(dir, 'identities.json'), JSON.stringify({ ...ids, sentry: { token: 'fake' } }));
    out.noIdentity = [(await run('sentry_update_alert_rule', { id: '55', changes: { enabled: false } })).ok, Object.keys(state().consumed).length];
    fs.writeFileSync(path.join(dir, 'identities.json'), JSON.stringify(ids));
    out.withIt = [(await run('sentry_update_alert_rule', { id: '55', changes: { enabled: false } })).ok, Object.keys(state().consumed).length];
    emit(out);
  `);
  expect(o).toEqual({ refused: ['failed', 0], then: [1, 1], noIdentity: [false, 1], withIt: [true, 2] });
});

test('an action that was sent and not plainly refused is spent: no answer, a 502 — the word does not merge another PR', () => {
  for (const how of ['throw new Error("connection reset")', 'return ok({ message: "bad gateway" }, 502)']) {
    const o = gatekeeper(`
      word('merge'); let first = true;
      W.on = async (m, p, b, ok) => { if (/merge$/.test(p) && m === 'PUT' && first) { first = false; ${how}; } return null; };
      const a = await run('github_merge', { pr: 7 }), b = await run('github_merge', { pr: 8 });
      emit({ a: a.ok, b: b.ok, used: Object.keys(state().consumed).length });
    `);
    expect([how, o]).toEqual([how, { a: false, b: false, used: 1 }]);
  }
});
