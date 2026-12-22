// The statuses of a session on the whole cockpit: the row of the list, the side, the project view and the row editor.
import { test, expect, beforeAll } from 'bun:test';
import { cockpit, inFreshProcess } from './_cockpit-dom.js';
import recorded from './fixtures/github/pr-stages.json';
import { prStatusOf } from '../server/lib/pr-stage.ts';
import { declareStatuses, extSource, GITHUB, statusesForWire } from '../server/session-statuses.ts';

if (inFreshProcess(import.meta.url, 'the statuses of a session')) {
  let p;
  let look;
  beforeAll(async () => { p = await cockpit(); look = await import('../web/src/components/session-state/Status.jsx'); }, 30_000);

  const SRC = extSource('deploys');
  const def = (priority) => declareStatuses(SRC, 'Deploys', [{ id: 'failed', name: { en: 'Deploy failed', he: 'הפריסה נכשלה' }, icon: '/__ext/deploys/failed.svg?v=1', color: 'err', priority }]);
  const STAGES = ['draft', 'opened', 'review', 'changes', 'rereview', 'approved', 'merged', 'closed'];
  const pr = (stage, patch) => prStatusOf({ ...recorded.data[`p${STAGES.indexOf(stage)}`].pullRequest, ...patch });
  const github = (stage, patch) => { const s = pr(stage, patch); return { [GITHUB]: { id: s.stage, url: s.url, at: s.at, pr: s } }; };
  const failed = { [SRC]: { id: 'failed', text: 'eu-west', url: 'https://example.com/d/1', at: '2026-01-01T10:00:00Z' } };
  const session = (id, stored = {}, extra = {}) => ({
    id, title: `Session ${id}`, titleSource: 'auto', cwd: '/work/repo', metadata: {}, claude: { state: 'idle' }, updatedAt: '2026-01-01T10:00:00Z', sessionState: { state: 'quiet', reason: 'idle', since: '2026-01-01T10:00:00Z' },
    brief: { now: 'now', tldr: 'Summary', atSeq: 3, at: '2026-01-01T10:00:00Z' }, tabs: [{ id: 'chat', type: 'session', title: 'Session' }], activeTabId: 'chat', sortOrder: 0, statuses: statusesForWire(stored), ...extra,
  });
  const open = (sessions, extra) => p.open({ hash: '#/session/a', sessions, ...extra });
  const row = (id) => p.$(`[data-session-row="${id}"] [data-row-pr]`);
  const line = (source) => p.$(`[data-beside] [data-status="${source}"]`);
  const ready = { sessionState: { state: 'merge', reason: 'merge-ready', since: '2026-01-07T10:00:00Z' } };

  test('the colour of each stage is the one that the host declares', () => {
    for (const stage of STAGES) expect([stage, look.STAGE_COLOR[stage]]).toEqual([stage, statusesForWire(github(stage))[0].color]);
  });

  test('the row: the icon and the number of each stage, and the round', async () => {
    await open(STAGES.map((stage, i) => session(i ? `s${i}` : 'a', github(stage), { sortOrder: i })));
    const marks = STAGES.map((_, i) => row(i ? `s${i}` : 'a'));
    expect(marks.map((m) => [m.querySelector('svg').dataset.prStage, m.querySelector('bdi').textContent, m.querySelector('bdi').className])).toEqual([
      ['draft', '1', 'text-muted-foreground'], ['opened', '2', 'text-muted-foreground'], ['review', '3', 'text-warn'], ['changes', '4', 'text-err'],
      ['rereview', '5 ·2', 'text-warn'], ['approved', '6', 'text-ok'], ['merged', '7', 'text-violet'], ['closed', '8', 'text-err'],
    ]);
    // open: the line on the left is gray and the branch has the colour. Merged and closed: one colour
    expect(marks.map((m) => [...m.querySelectorAll('svg > g')].map((g) => g.getAttribute('class')))).toEqual([
      ['st-base', 'st-base'], ['st-base', 'st-base'], ['st-base', 'text-warn'], ['st-base', 'text-err'], ['st-base', 'text-warn'], ['st-base', 'text-ok'], ['text-violet'], ['text-err'],
    ]);
    expect(marks[4].title).toContain('GitHub #5: Review requested again');
    expect(p.$('[data-pr-fault]')).toBeNull();
  });

  test('the row: the icon of the highest priority, the words of all of them, and a pull request that nobody read yet', async () => {
    def(90);
    await open([session('a', { ...github('review'), ...failed }), session('b', failed, { sortOrder: 1 }), session('c', {}, { sortOrder: 2, metadata: { prNumber: 12 } }), session('d', {}, { sortOrder: 3 }), session('e', {}, { sortOrder: 4, metadata: { pr: 'https://github.com/acme/web/pull/77' } })]);
    const marks = ['a', 'b', 'c'].map(row);
    expect(marks[0].querySelector('[data-status-icon]').style.mask || marks[0].innerHTML).toContain('/__ext/deploys/failed.svg');
    expect([marks[0].querySelector('svg'), marks[0].querySelector('bdi').textContent]).toEqual([null, '3']);
    expect(marks[0].title.replace(/[⁨⁩]/g, '').split('\n')).toEqual(['Deploys: Deploy failed · eu-west', 'GitHub #3: Review requested · waits for dana-l']);
    expect(marks[1].querySelector('bdi')).toBeNull();
    expect([marks[2].querySelector('svg').dataset.prStage, marks[2].querySelector('bdi').textContent]).toEqual(['opened', '12']);
    expect(row('d')).toBeNull();
    expect(row('e').querySelector('bdi').textContent).toBe('77');
    def(10);
    await p.pushSession(session('a', { ...github('review'), ...failed }));
    expect(row('a').querySelector('svg').dataset.prStage).toBe('review');
  });

  test('the owner can hide it in the row editor', async () => {
    const layout = p.prefs.getPrefs().rowLayout;
    const without = Object.fromEntries(Object.entries(layout).map(([k, items]) => [k, Array.isArray(items) ? items.filter((x) => x.id !== 'pr') : items]));
    await open([session('a', github('review'))]);
    expect(row('a')).not.toBeNull();
    await p.act(async () => p.prefs.setPrefs({ rowLayout: { ...without, hidden: [...without.hidden, { id: 'pr', form: 'wide' }] } }));
    expect(row('a')).toBeNull();
    await p.act(async () => p.prefs.setPrefs({ rowLayout: null }));
  });

  test('the side: a line for each source, who must act, the faults and the strip of the stages', async () => {
    def(50);
    await open([session('a', { ...github('changes', { mergeable: 'CONFLICTING', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } }), ...failed })]);
    const gh = line('github');
    expect(p.$$('[data-beside] [data-status]').map((x) => x.dataset.status)).toEqual(['github', SRC]);
    for (const words of ['Changes requested', '#4', 'waits for you']) expect(gh.textContent).toContain(words);
    expect(gh.querySelector('[data-pr-faults]').textContent).toBe('CI failed · Merge conflict');
    expect(gh.querySelector('[data-pr-fault]')).not.toBeNull();
    expect([...gh.querySelectorAll('[data-step]')].map((x) => [x.dataset.step, x.getAttribute('aria-current'), x.className.includes('opacity')])).toEqual([
      ['opened', null, false], ['review', null, false], ['changes', 'step', false], ['rereview', null, true], ['approved', null, true], ['merged', null, true],
    ]);
    expect(line(SRC).textContent).toContain('Deploys · Deploy failed');
    expect(line(SRC).textContent).toContain('eu-west');
    await p.pushSession(session('a'));
    expect(p.$('[data-beside] [data-status]')).toBeNull();
  });

  test('a click on the line opens the page in a tab, and goes to the tab that is there', async () => {
    await open([session('a', github('rereview'))]);
    expect(line('github').textContent).toContain('round 2');
    p.host.replies['/sessions/a/tabs'] = { id: 't1' };
    await p.click(line('github').querySelector('button'));
    expect(p.writes()[0]).toEqual({ method: 'POST', path: '/sessions/a/tabs', body: { type: 'url', title: 'GitHub', url: 'https://github.com/acme/web/pull/5' } });
    await p.pushSession(session('a', github('rereview'), { tabs: [{ id: 'chat', type: 'session', title: 'Session' }, { id: 't1', type: 'url', title: 'GitHub', url: '/__pr/acme/web/5' }] }));
    p.forget();
    await p.click(line('github').querySelector('button'));
    expect(p.writes().filter((c) => c.path === '/sessions/a/tabs')).toEqual([]);
  });

  test('a merge that is ready: the side and the project view lead to the pull request, not to a merge from here', async () => {
    p.host.replies['/sessions/a/tabs'] = { id: 't1' };
    await open([session('a', github('approved'), ready)]);
    const step = p.$('[data-next-step="merge"]');
    expect(step.textContent).toContain('Open the pull request');
    await p.click(step.querySelector('button'));
    expect(p.writes()[0]).toMatchObject({ path: '/sessions/a/tabs', body: { url: 'https://github.com/acme/web/pull/6' } });

    const folder = { id: 'f1', name: 'Checkout', collapsed: false, controllerSessionId: 'pm' };
    p.host.replies['/sessions/pm/orchestration'] = { plan: { task: 'x', nodes: [{ id: 'n', title: 'Pay', state: 'done', worker: 'x', deps: [] }] }, children: [{ id: 'x', branch: null }], outputs: [] };
    await open([session('pm', {}, { folderId: 'f1' }), session('x', github('approved'), { ...ready, folderId: 'f1', sortOrder: 1, metadata: { master: 'pm' } })], { hash: '#/session/pm', folders: [folder] });
    const task = p.$('[data-project-view] [data-task="n"]');
    expect(task.querySelector('[data-row-pr] svg').dataset.prStage).toBe('approved');
    expect(task.querySelector('[data-task-action="merge"]').textContent).toBe('Open');
    await p.click(task.querySelector('[data-task-action="merge"]'));
    expect(p.writes()[0]).toMatchObject({ path: '/sessions/x/tabs', body: { url: 'https://github.com/acme/web/pull/6' } });
  });
}
