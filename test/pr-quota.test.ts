// What the statuses of pull requests spend of GitHub's hourly quota, in hours of a clock that the test moves.
import { test, expect } from 'bun:test';
import path from 'node:path';
import { BURST, Budget, POINTS_AN_HOUR, slowdown, STATUS_FLOOR } from '../server/lib/gh-budget.ts';
import { RATE_FLOOR } from '../server/listeners-pr.ts';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

function run(body: string): any {
  const dir = tmpDir('pr-quota-');
  const r = runInChild(body, { ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_STATE_FILE: path.join(dir, 'state.json'), ARIGAMI_CHAT_DIR: path.join(dir, 'chat'), ARIGAMI_CLAUDE_BIN: '/bin/false' }) as any;
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
}

const CLOCK = `
  let time = Date.now(), seq = 0;
  const immediate = globalThis.setImmediate, timers = new Map();
  Date.now = () => time;
  const add = (fn, ms = 0, every = 0) => { const id = ++seq; timers.set(id, { fn, at: time + ms, every }); return { id, unref() { return this; }, ref() { return this; } }; };
  globalThis.setTimeout = (fn, ms, ...a) => add(() => fn(...a), ms);
  globalThis.setInterval = (fn, ms) => add(fn, ms, ms);
  globalThis.clearTimeout = globalThis.clearInterval = (t) => void timers.delete(t?.id);
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => immediate(r)); };
  const pass = async (ms) => {
    for (const end = time + ms; ;) {
      let next;
      for (const t of timers) if (!next || t[1].at < next[1].at) next = t;
      if (!next || next[1].at > end) { time = end; return; }
      time = Math.max(time, next[1].at);
      if (next[1].every) next[1].at = time + next[1].every; else timers.delete(next[0]);
      next[1].fn();
      await settle();
    }
  };
`;

for (const sessions of [15, 50, 200]) {
  test(`${sessions} sessions where everything moves all the time stay under the maximum, and no pull request is forgotten`, () => {
    const o = run(`${CLOCK}
      const gql = await import('./server/lib/gh-graphql.ts');
      const st = await import('./server/state.ts');
      const act = await import('./server/session-activity.ts');
      const prs = await import('./server/pr-status.ts');
      const { broadcast } = await import('./server/bus.js');
      const spent = [], seen = new Map();
      let flip = 0;
      gql.setGhGraphqlRunner(async (args) => {
        const n = args.filter((a) => /^n\\d+=/.test(a)).map((a) => Number(a.split('=')[1]));
        spent.push([time, Math.max(1, Math.ceil(n.length / 20))]);
        for (const x of n) seen.set(x, time);
        const mergeable = flip++ % 2 ? 'MERGEABLE' : 'CONFLICTING';
        const data = { viewer: { login: 'me' }, rateLimit: { cost: spent.at(-1)[1], remaining: 4500, resetAt: new Date(time + 36e5).toISOString() } };
        n.forEach((number, i) => { data['p' + i] = { pullRequest: { number, state: 'OPEN', mergeable, createdAt: new Date(time).toISOString() } }; });
        return JSON.stringify({ data });
      });
      const ids = Array.from({ length: ${sessions} }, (_, i) => st.createSession({ title: 's' + i, cwd: process.env.ARIGAMI_DIR, metadata: { pr: 'https://github.com/acme/web/pull/' + (i + 1) } }).id);
      act.startActivity(); prs.startPrStatus();
      let old = 0;
      for (let step = 0; step < 130; step++) {
        for (const id of ids) {
          broadcast({ type: 'chat:' + id, event: { kind: 'tool-use', toolUseId: 't', name: 'Bash', input: { command: 'git push' } } });
          broadcast({ type: 'chat:' + id, event: { kind: 'tool-result', toolUseId: 't' } });
          if (step % 4 === 0) act.noteOpened(id);
        }
        await pass(15000);
        for (const id of ids) if (step % 2) { st.setClaude(id, { state: 'working' }); st.setClaude(id, { state: 'idle' }); }
        await pass(15000);
        if (step > 10) old = Math.max(old, time - Math.min(...seen.values()));
      }
      const hour = Math.max(...spent.map(([from]) => spent.filter(([t]) => t >= from && t < from + 36e5).reduce((n, [, c]) => n + c, 0)));
      emit({ hour, seen: seen.size, oldSec: old / 1000 });
    `);
    expect(o.seen).toBe(sessions);
    expect(o.hour).toBeGreaterThan(60);
    expect(o.hour).toBeLessThanOrEqual(POINTS_AN_HOUR + BURST);
    expect(o.oldSec).toBeLessThan(180);
  }, 60_000);
}

test('the budget holds for any use, and the statuses stop well before the listeners', () => {
  const b = new Budget();
  let points = 0;
  for (let t = 1; t <= 3_600_000; t += 100) if (!b.wait(t)) { b.spend(1); points++; }
  expect(points).toBeLessThanOrEqual(POINTS_AN_HOUR + BURST);
  expect(points).toBeGreaterThan(POINTS_AN_HOUR);
  expect([5000, 3000, 2999, 2000, 1999, STATUS_FLOOR, STATUS_FLOOR - 1, undefined].map(slowdown)).toEqual([1, 1, 2, 2, 4, 4, Infinity, 1]);
  expect(STATUS_FLOOR).toBeGreaterThanOrEqual(4 * RATE_FLOOR);
});

test('GitHub asks to wait: Retry-After, a secondary limit that comes again, and the headers of an answer', () => {
  const o = run(`${CLOCK}
    const gql = await import('./server/lib/gh-graphql.ts');
    const waits = [];
    const ask = async (stdout, stderr) => {
      gql.setGhGraphqlRunner(async () => { if (stderr) throw Object.assign(new Error('gh'), { stdout, stderr }); return stdout; });
      const r = await gql.ghGraphql('query { viewer { login } }', {});
      const until = gql.ghPausedUntil(time);
      waits.push([r.ok, until && Math.round((until - time) / 1000)]);
      if (until) time = until;
    };
    const head = (h) => 'HTTP/2.0 200 OK\\r\\n' + h + '\\r\\n\\r\\n';
    await ask(head('Retry-After: 90') + '{"message":"wait"}', 'gh: HTTP 403');
    const said = 'gh: You have exceeded a secondary rate limit (HTTP 403)';
    for (let i = 0; i < 3; i++) await ask('', said);
    await ask(head('X-Other: 1') + '{"data":{"viewer":{"login":"me"}}}');
    await ask('', said);
    await ask(head('X-Ratelimit-Remaining: 150\\r\\nX-Ratelimit-Reset: ' + (Math.round(time / 1000) + 600)) + '{"data":{}}');
    emit(waits.map(([, w]) => w));
  `);
  expect(o).toEqual([90, 60, 120, 240, null, 60, expect.any(Number)]);
  expect(Math.abs(o[6] - 600)).toBeLessThan(2);
});
