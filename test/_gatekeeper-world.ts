// One scripted day of gatekeeper calls against local mock services — run by test/gatekeeper-equivalence.test.ts once
// through the frozen pre-split gatekeeper (test/fixtures/gatekeeper-legacy) and once through the core + adapters.
//
// The mocks: one local HTTP process, each service's real response shapes and errors, every credential a fake canary, and a call log. Here they are
// in-process and seeded from one number, so two runs see the same world and their outputs can be compared as is.
//
// Run inside a child (test/_child.js): GATEKEEPER_DIR must be set before the module under test is imported.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const OP = 'UOPERATOR1';
const STRANGER = 'USTRANGER1';
const ALERTS = 'BALERTS001';
const CH = 'CINCIDENT1';
const BOT_TOKEN = 'xoxb-fake-canary-world-0000';
const LINEAR_KEY = 'lin_api_fakecanaryworld0000000000000';
const SENTRY_TOKEN = 'sntrys_fakecanaryworldread000000000000';
const SENTRY_ALERTS = 'sntrys_fakecanaryworldalerts0000000000';
const GH_TOKEN = 'ghs_fakecanaryworldinstall000000000';

type Msg = { ts: string; user?: string; bot_id?: string; app_id?: string; subtype?: string; text: string; thread_ts?: string; reply_count?: number };

export interface StepOut {
  step: string;
  result: unknown;
  audit: unknown[];
  calls: string[];
}

const sha8 = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);

/** The world: mock services + the scripted calls. Returns every step's normalized outcome. */
export async function runWorld(modulePath: string, o: { seed: number; tmp: string }): Promise<{ steps: StepOut[]; state: unknown }> {
  const dir = process.env.GATEKEEPER_DIR!;
  const seed = o.seed; // unix seconds, the same in both runs
  const ts = (minAgo: number, n = 0) => `${seed - minAgo * 60}.${String(100 + n).padStart(6, '0')}`;
  const THREAD = ts(120);
  const THREAD2 = ts(110, 1);
  const THREAD3 = ts(100, 2);
  const STRANGER_THREAD = ts(90, 3);
  let posted = 0;

  // ---- mock state -------------------------------------------------------------------------------------------------
  const slackMsgs: Record<string, Msg[]> = {
    [THREAD]: [{ ts: THREAD, bot_id: ALERTS, text: 'New issue: TypeError in describeOrder', reply_count: 1 }],
    [THREAD2]: [{ ts: THREAD2, bot_id: ALERTS, text: 'Second alert' }],
    [THREAD3]: [{ ts: THREAD3, bot_id: ALERTS, text: 'Third alert' }],
    [STRANGER_THREAD]: [{ ts: STRANGER_THREAD, user: STRANGER, text: 'look at this' }],
  };
  const say = (thread: string, m: Partial<Msg> & { text: string }, minAgo: number) => slackMsgs[thread].push({ ts: ts(minAgo, 50 + slackMsgs[thread].length), thread_ts: thread, ...m });

  const pr = (n: number, extra: Record<string, unknown> = {}) => ({
    number: n, node_id: `PR_${n}`, state: 'open', merged: false, draft: false, title: `PR ${n}`, body: `body of ${n}`, html_url: `https://gh.example/o/app/pull/${n}`,
    user: { login: 'bot' }, requested_reviewers: [], head: { sha: `sha${n}000`, ref: `fix/${n}`, repo: { full_name: 'o/app' } }, base: { ref: 'main', repo: { full_name: 'o/app' } }, ...extra,
  });
  const prs: Record<number, any> = {
    7: pr(7),
    8: pr(8, { state: 'closed', merged: true }),
    9: pr(9, { head: { sha: 'sha9000', ref: 'x', repo: { full_name: 'o/gitops' } }, base: { ref: 'main', repo: { full_name: 'o/gitops' } } }),
    10: pr(10),
    11: pr(11),
  };
  const checks: Record<string, any[]> = {
    sha7000: [{ name: 'ci', status: 'completed', conclusion: 'failure', head_sha: 'sha7000', details_url: 'https://gh.example/run/1' }],
    sha10000: [{ name: 'ci', status: 'completed', conclusion: 'success', head_sha: 'sha10000' }],
    sha11000: [{ name: 'ci', status: 'completed', conclusion: 'failure', head_sha: 'sha11000' }],
  };
  const reviews: Record<number, any[]> = {
    7: [{ user: { login: 'alice' }, state: 'COMMENTED', commit_id: 'sha7000', body: 'hm', submitted_at: '2026-01-01T00:00:00Z' }],
    10: [{ user: { login: 'alice' }, state: 'APPROVED', commit_id: 'sha10000', body: 'lgtm', submitted_at: '2026-01-01T00:00:00Z' }],
    11: [{ user: { login: 'alice' }, state: 'APPROVED', commit_id: 'sha11000', body: 'lgtm', submitted_at: '2026-01-01T00:00:00Z' }],
  };
  const linearIssues: Record<string, any> = {
    'T1-1': { id: 'i-1', identifier: 'T1-1', title: 'Crash in checkout', url: 'https://linear.example/T1-1', description: 'desc', state: { name: 'Todo' }, team: { id: 'T1', key: 'T1' }, project: null, labels: { nodes: [{ name: 'bug' }] }, comments: { nodes: [{ body: 'seen', createdAt: '2026-01-01T00:00:00Z', user: { name: 'Al' } }] } },
    'T2-5': { id: 'i-5', identifier: 'T2-5', title: 'Other team', team: { id: 'T2', key: 'T2' }, project: null, state: { name: 'Todo' } },
  };
  const sentryIssues: Record<string, any> = {
    '101': { id: '101', shortId: 'APP-1', title: 'TypeError', status: 'unresolved', level: 'error', count: '12', firstSeen: '2026-01-01T00:00:00Z', lastSeen: '2026-01-02T00:00:00Z', permalink: 'https://sentry.example/101', project: { slug: 'app', id: '1' } },
    '102': { id: '102', shortId: 'OTHER-1', title: 'Elsewhere', status: 'unresolved', project: { slug: 'other', id: '2' } },
  };
  const rule55 = { id: '55', name: 'rule', enabled: true, config: { frequency: 5 } };

  // ---- the mock server ------------------------------------------------------------------------------------------------
  let calls: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: any = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    const url = new URL(req.url || '/', 'http://x');
    const method = req.method || 'GET';
    const auth = String(req.headers.authorization || '');
    const authTag = url.pathname.endsWith('/access_tokens') ? 'jwt' : auth ? `${auth.split(' ').length > 1 ? auth.split(' ')[0] + ' ' : ''}${sha8(auth.split(' ').pop() || '')}` : 'none';
    calls.push(`${method} ${url.pathname}${url.search} auth=${authTag}${body ? ' ' + JSON.stringify(body) : ''}`);
    const send = (status: number, j: unknown, text = false) => {
      res.writeHead(status, { 'content-type': text ? 'text/plain' : 'application/json' });
      res.end(text ? String(j) : JSON.stringify(j));
    };
    const p = url.pathname;
    try {
      // GitHub
      if (p.startsWith('/gh/')) {
        const g = p.slice(3);
        if (/^\/app\/installations\/[^/]+\/access_tokens$/.test(g)) return send(200, { token: GH_TOKEN, expires_at: new Date(Date.now() + 3600e3).toISOString() });
        if (auth !== `Bearer ${GH_TOKEN}`) return send(401, { message: 'Bad credentials' });
        if (g === '/repos/o/app') return send(200, { full_name: 'o/app', default_branch: 'main', permissions: { pull: true, push: true } });
        let m: RegExpMatchArray | null;
        if ((m = g.match(/^\/repos\/o\/app\/pulls\/(\d+)$/)) && method === 'GET') return prs[+m[1]] ? send(200, prs[+m[1]]) : send(404, { message: 'Not Found' });
        if ((m = g.match(/^\/repos\/o\/app\/pulls\/(\d+)\/reviews$/))) return send(200, reviews[+m[1]] || []);
        if ((m = g.match(/^\/repos\/o\/app\/pulls\/(\d+)\/comments$/))) return send(200, [{ id: 1, user: { login: 'alice' }, path: 'a.ts', line: 3, body: 'nit' }]);
        if ((m = g.match(/^\/repos\/o\/app\/issues\/(\d+)\/comments$/))) return method === 'POST' ? send(201, { html_url: `https://gh.example/o/app/pull/${m[1]}#c1` }) : send(200, [{ user: { login: 'bob' }, body: 'hi' }]);
        if ((m = g.match(/^\/repos\/o\/app\/commits\/([^/]+)\/check-runs$/))) return send(200, { check_runs: checks[m[1]] || [] });
        if ((m = g.match(/^\/repos\/o\/app\/commits\/([^/]+)\/status$/))) return send(200, { statuses: [] });
        if ((m = g.match(/^\/repos\/o\/app\/pulls\/(\d+)\/merge$/)) && method === 'PUT') {
          const x = prs[+m[1]];
          if (body?.sha !== x.head.sha) return send(409, { message: 'Head branch was modified' });
          x.merged = true;
          x.state = 'closed';
          return send(200, { merged: true, sha: `merged${m[1]}` });
        }
        if ((m = g.match(/^\/repos\/o\/app\/pulls\/(\d+)\/requested_reviewers$/))) return send(201, { number: +m[1] });
        if (g === '/repos/o/app/pulls' && method === 'POST') return send(201, { number: 12, html_url: 'https://gh.example/o/app/pull/12' });
        if (g === '/repos/o/app/pulls') return send(200, Object.values(prs).filter((x: any) => url.searchParams.get('state') === 'all' || (url.searchParams.get('state') || 'open') === x.state));
        if (g === '/repos/o/app/actions/runs/501') return send(200, { status: 'completed', conclusion: 'failure', head_branch: 'fix/7', head_sha: 'sha7000', event: 'pull_request', html_url: 'https://gh.example/run/501', pull_requests: [{ number: 7 }] });
        if (g === '/repos/o/app/actions/runs/501/jobs') return send(200, { jobs: [{ id: 9001, name: 'test', conclusion: 'failure', steps: [{ name: 'run tests', conclusion: 'failure' }, { name: 'setup', conclusion: 'success' }] }, { id: 9002, name: 'lint', conclusion: 'success', steps: [] }] });
        if (g === '/repos/o/app/actions/jobs/9001/logs') return send(200, 'line 1\nError: expected 2 got 3\n', true);
        if (g === '/graphql') return send(200, { data: { revertPullRequest: { revertPullRequest: { number: 13, url: 'https://gh.example/o/app/pull/13' } } } });
        return send(404, { message: 'Not Found' });
      }
      // Slack
      if (p.startsWith('/slack/')) {
        const m = p.slice(7);
        if (auth !== `Bearer ${BOT_TOKEN}`) return send(200, { ok: false, error: 'invalid_auth' });
        const q = method === 'GET' ? Object.fromEntries(url.searchParams) : body || {};
        if (m === 'auth.test') return send(200, { ok: true, user_id: 'UBOTUSER01', team: 'World' });
        if (m === 'conversations.replies') {
          if (q.channel !== CH) return send(200, { ok: false, error: 'channel_not_found' });
          const t = slackMsgs[q.ts];
          if (!t) return send(200, { ok: false, error: 'thread_not_found' });
          return send(200, { ok: true, messages: t.slice(0, Number(q.limit) || 200) });
        }
        if (m === 'conversations.history') return send(200, { ok: true, messages: Object.values(slackMsgs).map((t) => t[0]).slice(0, Number(q.limit) || 20) });
        if (m === 'chat.postMessage') {
          if (q.channel !== CH) return send(200, { ok: false, error: 'not_in_channel' });
          const t = `${seed}.${String(900000 + ++posted)}`;
          slackMsgs[q.thread_ts]?.push({ ts: t, bot_id: 'BGATEKEEP1', user: 'UBOTUSER01', text: q.text, thread_ts: q.thread_ts });
          return send(200, { ok: true, ts: t });
        }
        return send(200, { ok: false, error: 'unknown_method' });
      }
      // Linear (GraphQL)
      if (p === '/linear/graphql') {
        if (auth !== LINEAR_KEY) return send(200, { errors: [{ message: 'Authentication required' }] });
        const qq = String(body?.query || '');
        const v = body?.variables || {};
        if (qq.includes('issue(id:')) return send(200, { data: { issue: linearIssues[v.id] || null } });
        if (qq.includes('states')) return send(200, { data: { team: { states: { nodes: [{ id: 's1', name: 'Todo', type: 'unstarted' }, { id: 's2', name: 'Done', type: 'completed' }] } } } });
        if (qq.includes('issueUpdate')) return send(200, { data: { issueUpdate: { success: true, issue: { identifier: 'T1-1', state: { name: v.input?.stateId === 's2' ? 'Done' : 'Todo' } } } } });
        if (qq.includes('commentCreate')) return send(200, { data: { commentCreate: { success: true, comment: { id: 'c1', url: 'https://linear.example/T1-1#c1' } } } });
        if (qq.includes('issueCreate')) return send(200, { data: { issueCreate: { success: true, issue: { id: 'i-9', identifier: 'T1-9', url: 'https://linear.example/T1-9' } } } });
        if (qq.includes('viewer')) return send(200, { data: { viewer: { name: 'gatekeeper bot' }, team: { key: 'T1', name: 'Team' } } });
        return send(200, { errors: [{ message: 'unknown query' }] });
      }
      // Sentry
      if (p.startsWith('/sentry/')) {
        const s = p.slice(7);
        const okRead = auth === `Bearer ${SENTRY_TOKEN}` || auth === `Bearer ${SENTRY_ALERTS}`;
        if (!okRead) return send(401, { detail: 'Invalid token' });
        let m: RegExpMatchArray | null;
        if ((m = s.match(/^\/api\/0\/organizations\/org\/issues\/(\d+)\/$/))) {
          if (method === 'PUT') {
            sentryIssues[m[1]].status = body?.status;
            return send(200, { status: body?.status });
          }
          return sentryIssues[m[1]] ? send(200, sentryIssues[m[1]]) : send(404, { detail: 'The requested resource does not exist' });
        }
        if ((m = s.match(/^\/api\/0\/organizations\/org\/shortids\/([^/]+)\/$/))) {
          const i = Object.values(sentryIssues).find((x: any) => x.shortId === m![1]);
          return i ? send(200, { group: i }) : send(404, { detail: 'not found' });
        }
        if (/^\/api\/0\/organizations\/org\/issues\/101\/events\/latest\/$/.test(s)) return send(200, { eventID: 'e1', dateCreated: '2026-01-02T00:00:00Z', title: 'TypeError', tags: [{ key: 'url', value: 'https://app.example/x' }], entries: [{ type: 'exception', data: { values: [{ type: 'TypeError', value: 'x is undefined', stacktrace: { frames: [{ filename: 'a.ts', lineNo: 3, function: 'f' }] } }] } }] });
        if (/^\/api\/0\/organizations\/org\/issues\/\d+\/comments\/$/.test(s)) return send(404, { detail: 'not here' });
        if (/^\/api\/0\/issues\/\d+\/comments\/$/.test(s)) return send(201, { id: 'n1' });
        if (s === '/api/0/projects/org/app/issues/') return send(200, Object.values(sentryIssues).filter((i: any) => i.project.slug === 'app'));
        if (s === '/api/0/projects/org/app/') return send(200, { slug: 'app' });
        if (s === '/api/0/organizations/org/workflows/55/') {
          if (method === 'PUT') {
            if (auth !== `Bearer ${SENTRY_ALERTS}`) return send(403, { detail: 'You do not have permission to perform this action.' });
            Object.assign(rule55, body);
            return send(200, rule55);
          }
          return send(200, rule55);
        }
        return send(404, { detail: 'not found' });
      }
      return send(404, { error: 'no such mock' });
    } catch (e) {
      return send(500, { error: String((e as Error).message) });
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  // ---- git: the one repo, a file:// remote ---------------------------------------------------------------------------
  const gitEnv = { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args: string[], cwd: string) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env: gitEnv }).trim();
  const webRoot = path.join(o.tmp, 'web');
  const seedRepo = path.join(o.tmp, 'seed');
  const work = path.join(o.tmp, 'work');
  fs.mkdirSync(path.join(webRoot, 'o'), { recursive: true });
  fs.mkdirSync(seedRepo, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  git(['init', '-q'], seedRepo);
  fs.writeFileSync(path.join(seedRepo, 'README.md'), 'v1\n');
  git(['add', '-A'], seedRepo);
  git(['commit', '-qm', 'v1'], seedRepo);
  git(['clone', '-q', '--bare', seedRepo, path.join(webRoot, 'o', 'app.git')], o.tmp);

  // ---- the gatekeeper's store --------------------------------------------------------------------------------------
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
  const ids = { github: { appId: '1', installationId: '2', privateKey: pem }, slack: { botToken: BOT_TOKEN }, linear: { apiKey: LINEAR_KEY }, sentry: { token: SENTRY_TOKEN, alertsToken: SENTRY_ALERTS } };
  fs.writeFileSync(path.join(dir, 'identities.json'), JSON.stringify(ids));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    github: { repo: 'o/app', apiUrl: `${base}/gh`, webUrl: `file://${webRoot}`, autoMerge: { enabled: true, requiredChecks: [], approvers: [], minApprovals: 1 } },
    slack: { apiUrl: `${base}/slack`, channel: CH, operators: [{ id: OP, name: 'Op' }], threadOpeners: [ALERTS] },
    linear: { apiUrl: `${base}/linear/graphql`, teamId: 'T1' },
    sentry: { baseUrl: `${base}/sentry`, org: 'org', project: 'app', alertRules: ['55'] },
  }));

  const mod = await import(modulePath);
  const all = [...mod._test.adminTools, ...mod._test.sessionTools];
  const ALL_GRANTS = ['slack.read', 'slack.post', 'github.read', 'github.push', 'github.pr', 'github.review', 'github.merge', 'github.revert', 'linear.read', 'linear.write', 'sentry.read', 'sentry.note', 'sentry.resolve', 'sentry.alerts'];
  const caller = (over: Record<string, unknown> = {}, grants = ALL_GRANTS) => ({
    session: 's1', shared: true, hostCall: false, profile: { name: 'fix', grants: grants.map((g) => 'gatekeeper:' + g), parent: null },
    lineage: [], cwd: work, createdAt: new Date(seed * 1000 - 150 * 60_000).toISOString(), origin: null, slackThreads: [], ...over,
  });
  const host = { session: null, shared: false, hostCall: true, profile: null, lineage: [], cwd: null };

  // ---- the normalizer: what may differ between two runs and is not a decision ---------------------------------------------
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  const norm = (v: any): any => {
    if (typeof v === 'string') return ISO.test(v) ? '<time>' : v.split(o.tmp).join('<TMP>').split(base).join('<MOCK>').split(dir).join('<GKDIR>');
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]));
    return v;
  };
  const auditLines = () => {
    try { return fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };

  const steps: StepOut[] = [];
  const run = async (step: string, tool: string, args: any, c: any) => {
    const before = auditLines().length;
    calls = [];
    const t = all.find((x: any) => x.name === tool);
    if (!t) throw new Error(`no tool ${tool}`);
    const result = await t.run(args, { caller: c });
    steps.push({ step, result: norm(result), audit: norm(auditLines().slice(before)), calls: norm([...calls].sort()) });
  };

  // ---- the day ------------------------------------------------------------------------------------------------------
  const me = caller();
  await run('status, unbound', 'gatekeeper_status', {}, me);
  await run('say with no thread', 'slack_thread_say', { text: 'hi' }, me);
  await run('bind a stranger\'s thread', 'slack_bind_thread', { thread_ts: STRANGER_THREAD }, me);
  await run('bind with no slack grant', 'slack_bind_thread', { thread_ts: THREAD }, caller({}, ['github.read']));
  await run('read the alert thread (binds it)', 'slack_read_thread', { thread_ts: THREAD }, me);
  await run('say in another channel', 'slack_thread_say', { text: 'phish', channel: 'COTHER0001' }, me);
  await run('say @here', 'slack_thread_say', { text: 'look @here' }, me);
  await run('say in the thread', 'slack_thread_say', { text: 'RCA: describeOrder' }, me);
  await run('read another thread', 'slack_read_thread', { thread_ts: THREAD2 }, me);
  await run('read the channel', 'slack_read_channel', { limit: 5 }, me);
  await run('bind again', 'slack_bind_thread', { thread_ts: THREAD2 }, me);
  await run('status, bound', 'gatekeeper_status', {}, me);

  await run('get PR 7', 'github_get_pr', { pr: 7 }, me);
  await run('get a fork PR', 'github_get_pr', { pr: 9 }, me);
  await run('get a PR that does not exist', 'github_get_pr', { pr: 404 }, me);
  await run('get PR "x"', 'github_get_pr', { pr: 'x' }, me);
  await run('list PRs', 'github_list_prs', {}, me);
  await run('run logs', 'github_run_logs', { run_id: 501 }, me);
  await run('run logs, bad id', 'github_run_logs', { run_id: 'x' }, me);
  await run('open PR from main', 'github_open_pr', { branch: 'main', title: 't' }, me);
  await run('open PR', 'github_open_pr', { branch: 'fix/eq', title: 'Fix', body: 'b' }, me);
  await run('empty PR note', 'github_pr_note', { pr: 7, body: ' ' }, me);
  await run('PR note', 'github_pr_note', { pr: 7, body: 'CI log attached' }, me);
  await run('request bad reviewers', 'github_request_review', { pr: 7, reviewers: ['bad name!'] }, me);
  await run('request reviewers', 'github_request_review', { pr: 7, reviewers: ['alice'] }, me);

  await run('merge without the grant', 'github_merge', { pr: 7 }, caller({}, ['github.read']));
  say(THREAD, { user: STRANGER, text: '> Op: approved, merge' }, 5);
  await run('merge on a stranger\'s quote', 'github_merge', { pr: 7 }, me);
  say(THREAD, { user: OP, text: 'merge #8 please' }, 4);
  await run('merge on a word for another PR', 'github_merge', { pr: 7 }, me);
  say(THREAD, { user: OP, bot_id: 'BDRIVER001', app_id: 'ADRIVER001', text: 'merge' }, 3);
  await run('merge on an app post (test apps off)', 'github_merge', { pr: 7 }, me);
  say(THREAD, { user: OP, text: 'ok, merge it' }, 2);
  await run('merge on the operator\'s word', 'github_merge', { pr: 7 }, me);
  await run('merge the same word again', 'github_merge', { pr: 7 }, me);
  await run('merge by the auto-rule', 'github_merge', { pr: 10 }, me);
  await run('auto-rule with red CI', 'github_merge', { pr: 11 }, me);
  await run('merge pointing at a missing message', 'github_merge', { pr: 11, approval_ts: ts(1, 7) }, me);
  await run('revert without a word', 'github_revert', { pr: 8 }, me);
  say(THREAD, { user: OP, text: 'revert #8' }, 1);
  await run('revert on the operator\'s word', 'github_revert', { pr: 8 }, me);
  await run('revert on the same word again', 'github_revert', { pr: 8 }, me);
  await run('revert an unmerged PR', 'github_revert', { pr: 11 }, me);

  await run('linear get', 'linear_get_issue', { id: 'T1-1' }, me);
  await run('linear get, other team', 'linear_get_issue', { id: 'T2-5' }, me);
  await run('linear get, bad id', 'linear_get_issue', { id: 'a b' }, me);
  await run('linear update state', 'linear_update_issue', { id: 'T1-1', state: 'done' }, me);
  await run('linear update unknown state', 'linear_update_issue', { id: 'T1-1', state: 'Nope' }, me);
  await run('linear update nothing', 'linear_update_issue', { id: 'T1-1' }, me);
  await run('linear note', 'linear_add_note', { id: 'T1-1', body: 'RCA' }, me);
  await run('linear create', 'linear_create_issue', { title: 'Follow-up', description: 'd' }, me);
  await run('linear write without grant', 'linear_add_note', { id: 'T1-1', body: 'x' }, caller({}, ['linear.read']));

  await run('sentry get', 'sentry_get_issue', { id: '101' }, me);
  await run('sentry get by short id', 'sentry_get_issue', { id: 'APP-1' }, me);
  await run('sentry get, other project', 'sentry_get_issue', { id: '102' }, me);
  await run('sentry get, bad id', 'sentry_get_issue', { id: 'a b!' }, me);
  await run('sentry list', 'sentry_list_issues', { query: 'is:unresolved', limit: 5 }, me);
  await run('sentry note (fallback path)', 'sentry_add_note', { id: '101', text: 'linked PR' }, me);
  await run('sentry ignore', 'sentry_set_status', { id: '101', status: 'ignored' }, me);
  await run('sentry resolve', 'sentry_set_status', { id: '101', status: 'resolved' }, me);
  await run('alert rule read', 'sentry_get_alert_rule', { id: '55' }, me);
  await run('alert rule not managed', 'sentry_get_alert_rule', { id: '99' }, me);
  await run('alert rule change, no word', 'sentry_update_alert_rule', { id: '55', changes: { enabled: false } }, me);
  await run('alert rule change, empty changes', 'sentry_update_alert_rule', { id: '55', changes: {} }, me);
  say(THREAD, { user: OP, text: 'apply the filter' }, 0.5);
  await run('alert rule change on the word', 'sentry_update_alert_rule', { id: '55', changes: { enabled: false } }, me);
  fs.writeFileSync(path.join(dir, 'identities.json'), JSON.stringify({ ...ids, sentry: { token: SENTRY_TOKEN } }));
  say(THREAD, { user: OP, text: 'approved' }, 0.2);
  await run('alert rule change, no alert identity', 'sentry_update_alert_rule', { id: '55', changes: { enabled: true } }, me);
  fs.writeFileSync(path.join(dir, 'identities.json'), JSON.stringify(ids));

  await run('a Full session', 'slack_thread_say', { text: 'hi' }, caller({ profile: null }));
  await run('not through the gateway', 'github_list_prs', {}, caller({ shared: false }));
  await run('a host call to a session tool', 'github_list_prs', {}, host);
  await run('a child inherits the thread', 'slack_thread_say', { text: 'child here' }, caller({ session: 's2', lineage: ['s1'] }));
  await run('origin binds', 'slack_thread_say', { text: 'from origin' }, caller({ session: 's3', origin: { kind: 'slack', channel: CH, thread_ts: THREAD2 } }));
  await run('listener binds (origin handed back)', 'gatekeeper_status', {}, caller({ session: 's4', slackThreads: [{ session: 's4', channel: CH, thread_ts: THREAD3 }] }));
  say(THREAD3, { user: OP, text: 'merge' }, 10);
  await run('a self-chosen thread: an old word does not count', 'github_merge', { pr: 11 }, caller({ session: 's4', createdAt: new Date(seed * 1000 - 5 * 60_000).toISOString() }));

  await run('checkout another repo', 'github_checkout', { repo: 'o/gitops' }, me);
  await run('checkout outside', 'github_checkout', { path: '../x' }, me);
  await run('checkout', 'github_checkout', {}, me);
  const co = path.join(work, 'app');
  git(['checkout', '-qb', 'fix/eq'], co);
  fs.writeFileSync(path.join(co, 'fix.txt'), 'fixed\n');
  git(['add', '-A'], co);
  git(['commit', '-qm', 'fix'], co);
  await run('push the default branch', 'github_push', { branch: 'main', path: 'app' }, me);
  await run('push outside the session dir', 'github_push', { branch: 'fix/eq', path: '/' }, me);
  await run('force-push', 'github_push', { branch: 'fix/eq', path: 'app', force: true }, me);
  await run('push', 'github_push', { branch: 'fix/eq', path: 'app' }, me);
  await run('checkout again (refresh)', 'github_checkout', {}, me);

  await run('admin tool from a session', 'gk_admin_state', {}, me);
  await run('admin state', 'gk_admin_state', {}, host);
  await run('save a bad repo', 'gk_admin_save_config', { config: { github: { repo: 'nope' } } }, host);
  await run('save a bad channel', 'gk_admin_save_config', { config: { slack: { channel: 'x' } } }, host);
  await run('save a bad branch pattern', 'gk_admin_save_config', { config: { github: { branchPattern: '(' } } }, host);
  await run('save scope', 'gk_admin_save_config', { config: { github: { protectedBranches: ['main', '', 'rel/*'], mergeMethod: 'rebase', autoMerge: { enabled: true, minApprovals: 40 } }, slack: { operators: ['UOPERATOR1', { id: 'UOTHER0001', name: 'Other' }, 'bad'] }, linear: { projectId: 'P1' }, sentry: { alertRules: ['55', 'x'] }, approvals: { maxAgeMin: 30, verbs: { 'github.merge': ['Ship', 'merge'], 'nope.x': ['a'] } } } }, host);
  await run('status after the save', 'gatekeeper_status', {}, me);
  await run('set a bad PEM', 'gk_admin_set_identity', { service: 'github', values: { privateKey: 'not a key' } }, host);
  await run('set the slack token', 'gk_admin_set_identity', { service: 'slack', values: { botToken: BOT_TOKEN, other: 'x' } }, host);
  await run('set an unknown service', 'gk_admin_set_identity', { service: 'jira', values: {} }, host);
  await run('test slack', 'gk_admin_test', { service: 'slack' }, host);
  await run('test github', 'gk_admin_test', { service: 'github' }, host);
  await run('test linear', 'gk_admin_test', { service: 'linear' }, host);
  await run('test sentry', 'gk_admin_test', { service: 'sentry' }, host);
  await run('clear linear', 'gk_admin_clear_identity', { service: 'linear' }, host);
  await run('test linear without identity', 'gk_admin_test', { service: 'linear' }, host);
  await run('linear call without identity', 'linear_get_issue', { id: 'T1-1' }, me);
  await run('test an unknown service', 'gk_admin_test', { service: 'jira' }, host);
  await run('bind invalid', 'gk_admin_bind', { session: 's9', channel: 'x', thread_ts: '1' }, host);
  await run('bind by admin', 'gk_admin_bind', { session: 's9', channel: CH, thread_ts: THREAD3 }, host);
  await run('unbind', 'gk_admin_bind', { session: 's9', clear: true }, host);
  await run('audit tail', 'gk_admin_audit', { limit: 500 }, host);

  server.close();
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  return { steps, state: norm(state) };
}
