// The gatekeeper's tools against a fake network, in a child of their own (its store fixes its directory when it is loaded). `body` is
// code with: W (the world, to change: thread, pages, checkRuns, statuses, reviews, prs, on), calls, run(tool, args, over), state(), word(text, minAgo, user).
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

export function gatekeeper(body: string): any {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), dir = process.env.GATEKEEPER_DIR, OP = 'UOPERATOR1';
    const pem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
    fs.writeFileSync(path.join(dir, 'identities.json'), JSON.stringify({ github: { appId: '1', installationId: '2', privateKey: pem }, slack: { botToken: 'xoxb-fake-canary-token-000' }, linear: { apiKey: 'lin_api_fake' }, sentry: { token: 'fake', alertsToken: 'fake2' } }));
    const nowTs = (minAgo) => ((Date.now() - minAgo * 60000) / 1000).toFixed(6), THREAD = nowTs(120);
    const config = (auto = { enabled: false }) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ github: { repo: 'o/app', apiUrl: 'https://gh.test', webUrl: 'https://gh.test', autoMerge: auto }, slack: { apiUrl: 'https://slack.test/api', channel: 'CINCIDENT1', operators: [{ id: OP, name: 'Op' }], threadOpeners: ['BSENTRY01'] }, linear: { teamId: 'T1' }, sentry: { baseUrl: 'https://sentry.test', org: 'org', project: 'app', alertRules: ['55'] } }));
    config(); fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ bindings: { s1: { channel: 'CINCIDENT1', thread_ts: THREAD, by: 'admin', at: '' } }, consumed: {} }));
    const pr = (n, o = {}) => ({ number: n, state: 'open', merged: false, node_id: 'PR_' + n, user: { login: 'bot' }, head: { sha: 'sha' + n, ref: 'fix/' + n, repo: { full_name: 'o/app' } }, base: { ref: 'main', repo: { full_name: 'o/app' } }, ...o });
    const W = { thread: [{ ts: THREAD, bot_id: 'BSENTRY01', text: 'alert' }], prs: { 7: pr(7), 8: pr(8) }, checkRuns: [], statuses: [], reviews: [], on: async () => null, slackPages: null }, calls = [];
    const word = (text, minAgo = 1, user = OP, o = {}) => { const m = { ts: nowTs(minAgo), user, text, thread_ts: THREAD, ...o }; W.thread.push(m); return m; };
    const mod = await import('./extensions/gatekeeper/tools/module.ts'), svc = await import('./extensions/gatekeeper/lib/services.ts');
    const ok = (j, status = 200) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
    svc.setFetch(async (url, init = {}) => {
      const u = new URL(String(url)), method = init.method || 'GET', body = init.body ? JSON.parse(init.body) : null, p = u.pathname, page = Number(u.searchParams.get('page') || 1), per = Number(u.searchParams.get('per_page') || 30);
      calls.push(method + ' ' + p + u.search);
      const own = await W.on(method, p, body, ok); if (own) return own;
      const part = (l) => l.slice((page - 1) * per, page * per);
      let m;
      if (p.includes('/access_tokens')) return ok({ token: 'ghs_faketokenfaketokenfaketoken00', expires_at: new Date(Date.now() + 3600e3).toISOString() });
      if (p.endsWith('/repos/o/app')) return ok({ full_name: 'o/app', default_branch: 'main' });
      if ((m = /\\/pulls\\/(\\d+)$/.exec(p)) && method === 'GET') return W.prs[m[1]] ? ok(W.prs[m[1]]) : ok({ message: 'no' }, 404);
      if (/\\/pulls\\/\\d+\\/merge$/.test(p)) return ok({ merged: true, sha: 'merged' });
      if (p.endsWith('/check-runs')) return ok({ total_count: W.checkTotal ?? W.checkRuns.length, check_runs: part(W.checkRuns) });
      if (p.endsWith('/status')) return ok({ total_count: W.statuses.length, statuses: part(W.statuses) });
      if (p.endsWith('/reviews')) return ok(part(W.reviews));
      if (p.endsWith('/conversations.replies')) { const c = Number(W.endless ? 0 : u.searchParams.get('cursor') || body?.cursor || 0), l = Number(u.searchParams.get('limit') || body?.limit || 200); const next = c + l < W.thread.length ? String(c + l) : ''; return ok({ ok: true, messages: W.thread.slice(c, c + l), response_metadata: { next_cursor: W.endless ? 'more' : next } }); }
      if (p.endsWith('/workflows/55/')) return ok({ id: '55', name: 'rule', enabled: true });
      return ok({ message: 'not found' }, 404);
    });
    const caller = (over = {}) => ({ session: 's1', shared: true, hostCall: false, profile: { name: 'fix', grants: ['github.merge', 'github.revert', 'github.read', 'sentry.alerts', 'slack.read', 'slack.post'].map((g) => 'gatekeeper:' + g), parent: null }, lineage: [], cwd: '/work/s1', ...over });
    const run = (tool, args, over) => mod._test.sessionTools.find((t) => t.name === tool).run(args, { caller: caller(over) });
    const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const merges = () => calls.filter((c) => /PUT .*\\/merge$/.test(c)).length;
    ${body}
  `, { GATEKEEPER_DIR: tmpDir('gk-net-'), HOME: tmpDir('gk-net-h-'), GATEKEEPER_IDENTITIES_FILE: '', GATEKEEPER_CONFIG_FILE: '' });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
}
