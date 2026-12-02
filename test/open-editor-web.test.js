// "Open in editor" on a folder a restricted session wrote (server side: open-editor-written.test.ts): the cockpit asks with the folder
// the host named and sends exactly that back, once, only on the owner's confirm; anybody else is told the reason and nothing is sent.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const { openInEditor, writtenRefusal } = await import(path.join(ROOT, 'web/src/lib/openEditor.js'));
const DIR = '/w/written';
const fail = (status, body) => Object.assign(new Error(`HTTP ${status}`), { status, body });
const WRITTEN = () => fail(409, { reason: 'written', confirm: DIR, error: `${DIR} was written…` });
const OWNER_ONLY = () => fail(403, { error: 'a restricted session wrote this folder: only the owner (an admin person, not a session) can open it in an editor' });
/** answers: what each post gives, in order; `yes`: what the person answers. */
async function run(answers, yes = true) {
  const sent = [], asked = [];
  const post = async (url, body) => { sent.push([url, body]); const a = answers[sent.length - 1]; if (a instanceof Error) throw a; return a; };
  const out = await openInEditor({ post, confirm: async (d) => { asked.push(d); return yes; }, sessionId: 's1' }).catch((e) => ({ threw: e.status }));
  return { sent: sent.map(([, b]) => b), url: [...new Set(sent.map(([u]) => u))], asked, out };
}

test('a folder nobody restricted wrote: one call, nothing asked', async () => {
  expect(await run([{ ok: true, dir: '/w/clean' }])).toEqual({ sent: [{}], url: ['/sessions/s1/open-editor'], asked: [], out: { ok: true, dir: '/w/clean' } });
});

test('409: asked with the folder; sent back on confirm, not otherwise', async () => {
  expect(await run([WRITTEN(), { ok: true, dir: DIR }])).toMatchObject({ sent: [{}, { confirm: DIR }], asked: [DIR], out: { ok: true } });
  expect(await run([WRITTEN()], false)).toMatchObject({ sent: [{}], asked: [DIR], out: {} });
});

test('a second 409 is an error: never asked twice, never in a loop', async () => {
  expect(await run([WRITTEN(), WRITTEN()])).toMatchObject({ sent: [{}, { confirm: DIR }], asked: [DIR], out: { threw: 409 } });
});

test('not the owner: the reason only, nothing to confirm', async () => {
  expect(await run([OWNER_ONLY()])).toMatchObject({ sent: [{}], asked: [], out: { told: true } });
});

test('any other failure stays an error', async () => {
  const other = [fail(409, { error: 'busy' }), fail(409, { reason: 'written' }), fail(409, { reason: 'written', confirm: true }), fail(403, { error: 'forbidden' }), fail(400, {}), fail(500, null), new Error('network')];
  for (const e of other) expect(writtenRefusal(e)).toBeNull();
  for (const e of other.filter((x) => x.status)) expect(await run([e])).toMatchObject({ sent: [{}], asked: [], out: { threw: e.status } });
});

test('the host says what this reads; both languages have the texts, the folder included', async () => {
  const api = fs.readFileSync(path.join(ROOT, 'server/api.ts'), 'utf8');
  for (const s of [OWNER_ONLY().body.error, "reason: 'written', confirm: dir"]) expect(api).toContain(s);
  const langs = [];
  for (const l of ['en', 'he']) langs.push((await import(path.join(ROOT, `web/src/locales/${l}/chat.js`))).strings);
  for (const k of ['Title', 'Body', 'Open', 'OwnerOnly']) {
    const [en, he] = langs.map((s) => s[`chat.editorWritten${k}`]);
    expect([k, !!en, /[א-ת]/.test(he)]).toEqual([k, true, true]);
    for (const s of [en, he]) expect([k, s.includes('{dir}')]).toEqual([k, k === 'Body']);
  }
});
