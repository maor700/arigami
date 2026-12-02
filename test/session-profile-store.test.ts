// The profile store on disk (server/session-profile.ts): one that cannot be read is never "no profiles" — what may be bound
// to a profile does not start, a running session's connections and skills close, and nothing writes over the file.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const GOOD = JSON.stringify({ profiles: { p: { name: 'p', tools: null, connections: { tracker: {} }, skills: ['one'] } }, attach: { 'folder:f': 'p', 'agent:a': 'p', 'trigger:t': 'p' } });
const run = (contents: string | null, more = '') => {
  const dir = tmpDir('arigami-store-'), file = path.join(dir, 'session-profiles.json');
  fs.writeFileSync(file, GOOD);
  const r = runInChild(`const fs = await import('node:fs'); const sp = await import('./server/session-profile.ts'); const { checkConnection } = await import('./server/connection-policy.ts');
    const p = sp.resolveForNewSession({ folderId: 'f' }); // running since before
    ${contents === null ? `fs.rmSync(${JSON.stringify(file)});` : `fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(contents)});`} ${more}
    const tried = (f) => { try { const r = f(); return r ? 'restricted' : 'full'; } catch (e) { return (e.status || 500) + ' ' + e.message; } };
    emit({ folder: tried(() => sp.resolveForNewSession({ folderId: 'f' })), agent: tried(() => sp.resolveForNewSession({ agent: 'a' })), trigger: tried(() => sp.resolveForNewSession({ triggerId: 't' })), other: tried(() => sp.resolveForNewSession({ folderId: 'elsewhere' })),
      plain: tried(() => sp.resolveForNewSession({})), builtin: tried(() => sp.resolveForNewSession({ explicit: 'restricted' })), named: tried(() => sp.resolveForNewSession({ explicit: 'p' })),
      conn: checkConnection(p, 'tracker', { name: 'get_issue' }, {}).allow, skills: [sp.skillAllowed(p, 'one'), sp.skillAllowed(p, 'two')],
      write: tried(() => sp.writeStore({ profiles: {}, attach: {} })), attach: tried(() => sp.setAttachment('folder:x', 'restricted')), file: fs.existsSync(${JSON.stringify(file)}) ? fs.readFileSync(${JSON.stringify(file)}, 'utf8') : null });`, { ARIGAMI_DIR: dir });
  expect(r.error ?? r.ok).toBe(true);
  return r.out[0];
};

for (const [what, contents] of [['cut short', GOOD.slice(0, 60)], ['empty', ''], ['null', 'null'], ['a list', '[]'], ['bindings that are not a map', '{"profiles":{},"attach":[]}'], ['profiles that are not a map', '{"profiles":"x","attach":{}}']] as const)
  test(`unreadable (${what}): bound folders, agents and triggers are refused with the reason; nothing overwrites it`, () => {
    const r = run(contents);
    for (const k of ['folder', 'agent', 'trigger', 'other', 'write', 'attach']) expect([k, r[k]]).toEqual([k, expect.stringMatching(/^409 .*session-profiles\.json/)]);
    expect([r.plain, r.builtin, r.named.slice(0, 3)]).toEqual(['full', 'restricted', '400']); // nothing could bind these
    expect([r.conn, r.skills]).toEqual([false, [false, false]]);
    expect(r.file).toBe(contents);
  });

test('a file that is fixed is read again; no file at all means no profiles, as ever', () => {
  expect(run('', `sp.readStore(); fs.writeFileSync(process.env.ARIGAMI_DIR + '/session-profiles.json', ${JSON.stringify(GOOD)});`)).toMatchObject({ folder: 'restricted', agent: 'restricted', trigger: 'restricted', other: 'full', conn: true, skills: [true, false] });
  expect(run(null)).toMatchObject({ folder: 'full', other: 'full', plain: 'full', conn: false, skills: [false, false] });
});
