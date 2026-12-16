// The Codex browser sign-in end to end, against a fake `codex login` (test/_fake-codex-login.mjs) that acts like
// the real loopback server: the person signs in on another device, pastes the address their browser landed on,
// and the host hands it to codex. Codex writes auth.json, redirects to /success and exits only after that page.
import { test, expect } from 'bun:test';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const FAKE = path.resolve(import.meta.dir, '_fake-codex-login.mjs');

const run = (body: string, env: Record<string, string> = {}) => {
  const dir = tmpDir('cdx-login-');
  const r = runInChild(
    `const cx = await import('./server/codex-account.ts'); const acc = await import('./server/accounts.js'); acc.initAccounts();
     const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
     const until = async (id, ok, ms = 15000) => { const end = Date.now() + ms; let s; while (Date.now() < end) { s = cx.loginStatus(id); if (ok(s)) return s; await sleep(100); } return s; };
     const callbackOf = (url) => { const q = new URL(url).searchParams; return q.get('redirect_uri') + '?code=ac_fake_code_1&state=' + q.get('state'); };
     ${body}
     /* a codex login left waiting would keep this child alive */
     setTimeout(() => process.exit(0), 500);
`,
    // FAKE_CODEX_PORT 0: any free port, never the real 1455 of a person on this machine.
    { ARIGAMI_DIR: dir, HOME: dir, ARIGAMI_CODEX_HOME: path.join(dir, 'no-codex-here'), ARIGAMI_CODEX_BIN: FAKE, FAKE_CODEX_PORT: '0', ...env },
    { timeout: 60_000 },
  );
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('a pasted callback address reaches the port codex listens on, and the sign-in completes into an account', () => {
  const o = run(`
    const st = await until(cx.startBrowserLogin({ label: 'Phone' }).id, (s) => s.state !== 'starting');
    const sent = await cx.submitCallback(st.id, callbackOf(st.url));
    const right = cx.loginStatus(st.id).state;
    const end = await until(st.id, (s) => s.state === 'done' || s.state === 'error');
    emit({ sent, right, end: end.state, error: end.error, label: end.account?.label, email: end.account?.email, codex: acc.listAccounts().accounts.filter((a) => a.provider === 'codex').length });
  `);
  expect(o.sent).toEqual({ ok: true });
  // the callback was accepted: the card must not fall back to "paste the address" while codex finishes
  expect(['verifying', 'done']).toContain(o.right);
  expect(o).toMatchObject({ end: 'done', error: null, label: 'Phone', email: 'stub@example.com', codex: 1 });
}, 70_000);

test('a second paste while codex finishes is not an error', () => {
  const o = run(`
    const st = await until(cx.startBrowserLogin({}).id, (s) => s.state !== 'starting');
    const cb = callbackOf(st.url);
    const first = await cx.submitCallback(st.id, cb);
    const second = await cx.submitCallback(st.id, cb);
    const end = await until(st.id, (s) => s.state === 'done' || s.state === 'error');
    emit({ first, second, end: end.state });
  `);
  expect(o).toEqual({ first: { ok: true }, second: { ok: true }, end: 'done' });
}, 70_000);

test('a callback for another sign-in (wrong state) is refused and the flow keeps waiting', () => {
  const o = run(`
    const st = await until(cx.startBrowserLogin({}).id, (s) => s.state !== 'starting');
    const q = new URL(st.url).searchParams;
    const r = await cx.submitCallback(st.id, q.get('redirect_uri') + '?code=ac_x_123456&state=not-this-one');
    const still = cx.loginStatus(st.id).state;
    cx.cancelLogin(st.id);
    emit({ ok: r.ok, error: r.error, still });
  `);
  expect(o.ok).toBe(false);
  expect(o.error).toContain('State mismatch');
  expect(o.still).toBe('awaiting');
}, 70_000);

test('the account REST start waits for the sign-in address, so the click can open it', () => {
  const o = run(`
    const st = await cx.startBrowserLoginReady({ label: 'x' });
    cx.cancelLogin(st.id);
    emit({ state: st.state, url: /^https:\\/\\/auth\\.openai\\.com\\//.test(st.url || '') });
  `);
  expect(o).toEqual({ state: 'awaiting', url: true });
}, 70_000);
