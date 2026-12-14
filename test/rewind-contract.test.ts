// One contract for every engine: what the agent knows after an edit, a return to an earlier version, and a fork.
// The recorded engines keep their conversations on disk, so `knows` is what the real one would have in its memory.
import { test, expect, beforeAll, afterAll, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { ENGINES, engineHost, until, type Engine, type EngineHost } from './_engine-host.js';
import { tmpDir } from './_tmp.js';
import { restrictedHost } from './_restricted-host.ts';

let H: EngineHost;
beforeAll(async () => { H = await engineHost(); }, 60_000);
afterAll(() => H?.stop());

const NATIVE: Record<Engine, boolean> = { claude: true, codex: true, gemini: false };
const texts = (evs: any[]) => evs.filter((e) => e.kind === 'user').map((e) => e.text);
const seqOf = async (id: string, text: string) => (await H.chat(id)).find((e) => e.kind === 'user' && e.text === text).seq;
/** Everything the engine has before it answers its last message. */
const heard = (id: string) => { const m = H.log(id, 'message').at(-1); return `${m.knows}\n${m.text}`; };
function knows(id: string, yes: string[], no: string[]) {
  const all = heard(id);
  for (const t of yes) expect(all).toContain(t);
  for (const t of no) expect(all).not.toContain(t);
}
async function edit(id: string, was: string, text: string) {
  const before = H.log(id, 'message').length;
  const r = await H.api('POST', `/sessions/${id}/edit`, { seq: await seqOf(id, was), text });
  if (r.status === 200) await until(`an answer to "${text}"`, async () => H.log(id, 'message').length > before && (await H.get(id)).claude.state === 'idle' && (await H.chat(id)).at(-1).kind === 'result');
  return r;
}
const flip = async (id: string, shown: string, version: number) => H.api('POST', `/sessions/${id}/version`, { seq: await seqOf(id, shown), version });
const versions = async (id: string, text: string) => {
  const e = (await H.api('GET', `/sessions/${id}/chat?limit=100`)).json.events.find((x: any) => x.text === text);
  return e?.versions ? `${e.versions.version}/${e.versions.count}` : null;
};
async function spoken(engine: Engine, o: Record<string, unknown> = {}) {
  const id = await H.start(engine, o);
  for (const t of ['alpha one.', 'bravo two.', 'charlie three.']) await H.say(id, t);
  return id;
}

describe.each([...ENGINES])('%s', (engine) => {
  test('after an edit the agent knows what came before the message and nothing that came after it', async () => {
    const id = await spoken(engine);
    const own = (await H.get(id)).claude.sessionId;
    expect((await edit(id, 'bravo two.', 'delta instead.')).status).toBe(200);
    knows(id, ['alpha one.', 'delta instead.'], ['bravo two.', 'charlie three.']);
    expect(texts(await H.chat(id))).toEqual(['alpha one.', 'delta instead.']);
    expect(await versions(id, 'delta instead.')).toBe('2/2');

    const conversation = H.log(id, 'conversation').at(-1);
    if (NATIVE[engine]) expect(conversation.from).toBe(own);
    else expect(conversation).toMatchObject({ resumed: false });
    expect(conversation.id).not.toBe(own);
    // the log only grew, and the next message goes on in the new conversation
    const file = fs.readFileSync(path.join(H.dir, 'chat', `${id}.jsonl`), 'utf8');
    expect(file).toContain('charlie three.');
    await H.say(id, 'echo four.');
    knows(id, ['alpha one.', 'delta instead.', 'echo four.'], ['bravo two.', 'charlie three.']);
  }, 30_000);

  test('a return to the first version, and to the second, continues each one where it was left', async () => {
    const id = await spoken(engine);
    await edit(id, 'bravo two.', 'delta instead.');
    expect((await flip(id, 'delta instead.', 1)).status).toBe(200);
    expect(texts(await H.chat(id))).toEqual(['alpha one.', 'bravo two.', 'charlie three.']);
    expect(await versions(id, 'bravo two.')).toBe('1/2');
    await H.say(id, 'foxtrot five.');
    knows(id, ['alpha one.', 'bravo two.', 'charlie three.', 'foxtrot five.'], ['delta instead.']);

    await flip(id, 'bravo two.', 2);
    await H.say(id, 'golf six.');
    knows(id, ['alpha one.', 'delta instead.', 'golf six.'], ['bravo two.', 'charlie three.', 'foxtrot five.']);
    await flip(id, 'delta instead.', 1);
    expect(texts(await H.chat(id)).at(-1)).toBe('foxtrot five.');
  }, 30_000);

  test('an edit of an edited message is its third version, and an edit further on leaves its versions alone', async () => {
    const id = await spoken(engine);
    await edit(id, 'bravo two.', 'delta instead.');
    await edit(id, 'delta instead.', 'hotel again.');
    expect(await versions(id, 'hotel again.')).toBe('3/3');
    knows(id, ['alpha one.', 'hotel again.'], ['bravo two.', 'charlie three.', 'delta instead.']);
    await H.say(id, 'india next.');
    await edit(id, 'india next.', 'juliet next.');
    knows(id, ['alpha one.', 'hotel again.', 'juliet next.'], ['bravo two.', 'delta instead.', 'india next.']);
    expect([await versions(id, 'hotel again.'), await versions(id, 'juliet next.')]).toEqual(['3/3', '2/2']);
  }, 30_000);

  test('the first message of a session: the agent starts from nothing', async () => {
    const id = await spoken(engine);
    await edit(id, 'alpha one.', 'kilo first.');
    knows(id, ['kilo first.'], ['alpha one.', 'bravo two.', 'charlie three.']);
    expect(H.log(id, 'conversation').at(-1)).toMatchObject({ resumed: false });
    expect(H.log(id, 'message').at(-1).knows).toBe('');
  }, 30_000);

  test('a fork knows the conversation up to the message, and the source does not change', async () => {
    const folder = (await H.api('POST', '/folders', { name: `project ${engine}` })).json.id;
    const id = await spoken(engine, { metadata: { branch: 'feat/x', base: 'main', port: 4100 }, folderId: folder, model: engine === 'codex' ? 'gpt-5.5' : undefined });
    const [was, said] = [await H.get(id), await H.chat(id)];
    const r = await H.api('POST', `/sessions/${id}/fork`, { seq: await seqOf(id, 'bravo two.') });
    expect(r.status).toBe(201);
    const fork = r.json.id;
    expect(r.json).toMatchObject({ folderId: folder, engine, cwd: was.cwd, title: `on ${engine} (2)`, metadata: { branch: 'feat/x', base: 'main' } });
    expect(r.json.metadata.port).toBeUndefined(); // a port belongs to one session
    expect(r.json.claude.modelChoice).toBe(was.claude.modelChoice);
    expect(texts(await H.chat(fork))).toEqual(['alpha one.', 'bravo two.']);
    expect(H.log(fork, 'message')).toEqual([]); // nothing runs until the owner writes

    await H.say(fork, 'lima other way.');
    knows(fork, ['alpha one.', 'bravo two.', 'lima other way.'], ['charlie three.']);
    expect(await H.chat(id)).toEqual(said);
    expect({ ...(await H.get(id)), updatedAt: was.updatedAt }).toEqual(was);
    await H.say(id, 'mike goes on.');
    knows(id, ['alpha one.', 'bravo two.', 'charlie three.', 'mike goes on.'], ['lima other way.']);
  }, 30_000);

  test('attachments stay with the message when it is edited, also where the log has no path for them', async () => {
    const id = await H.start(engine);
    await H.say(id, 'alpha one.');
    await H.say(id, 'look at this.', [{ name: 'cart page.png', type: 'image/png', dataBase64: Buffer.from('png').toString('base64') }, { name: 'notes.txt', type: 'text/plain', dataBase64: Buffer.from('hi').toString('base64') }]);
    await H.say(id, 'charlie three.');
    const sent = H.log(id, 'message').at(-2);
    expect(sent.images).toBe(1);
    await H.restart(() => {
      const f = path.join(H.dir, 'chat', `${id}.jsonl`);
      fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { const e = JSON.parse(l); for (const a of e.attachments || []) delete a.path; return JSON.stringify(e) + '\n'; }).join(''));
    });
    expect((await H.api('GET', `/sessions/${id}/edit?seq=${await seqOf(id, 'look at this.')}`)).json).toMatchObject({ files: ['cart page.png', 'notes.txt'], missing: [] });
    await edit(id, 'look at this.', 'look again.');
    const again = H.log(id, 'message').at(-1);
    expect(again.images).toBe(1);
    expect(again.text).toMatch(/uploads\/\S+-notes\.txt/);
    expect((await H.chat(id)).filter((e) => e.kind === 'user').at(-1).attachments.map((a: any) => a.name)).toEqual(['cart page.png', 'notes.txt']);

    for (const f of fs.readdirSync(path.join(H.dir, 'uploads', id))) fs.rmSync(path.join(H.dir, 'uploads', id, f), { recursive: true });
    const gone = await edit(id, 'look again.', 'once more.');
    expect([gone.status, gone.json.code]).toEqual([409, 'files-gone']);
    expect(texts(await H.chat(id)).at(-1)).toBe('look again.');
  }, 60_000);

  test('a host restart changes nothing: not the live chat, not the conversation, not where the next edit goes', async () => {
    const id = await spoken(engine);
    await edit(id, 'bravo two.', 'delta instead.');
    await H.restart();
    expect(texts(await H.chat(id))).toEqual(['alpha one.', 'delta instead.']);
    expect(await versions(id, 'delta instead.')).toBe('2/2');
    await H.say(id, 'november back.');
    knows(id, ['alpha one.', 'delta instead.', 'november back.'], ['bravo two.', 'charlie three.']);
    await edit(id, 'november back.', 'oscar back.');
    knows(id, ['alpha one.', 'delta instead.', 'oscar back.'], ['bravo two.', 'charlie three.', 'november back.']);
    if (NATIVE[engine]) expect(H.log(id, 'conversation').at(-1).from).toBeTruthy();
    await flip(id, 'delta instead.', 1);
    await H.restart();
    await H.say(id, 'papa first.');
    knows(id, ['bravo two.', 'charlie three.', 'papa first.'], ['delta instead.', 'november back.', 'oscar back.']);
  }, 90_000);

  test('a message from before the host kept these points is edited through the history', async () => {
    const id = await spoken(engine);
    await H.restart(() => {
      const f = path.join(H.dir, 'chat', `${id}.jsonl`);
      fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { const { at: _at, ...e } = JSON.parse(l); return JSON.stringify(e) + '\n'; }).join(''));
    });
    await edit(id, 'bravo two.', 'delta instead.');
    expect(H.log(id, 'conversation').at(-1)).toMatchObject({ resumed: false });
    expect(H.log(id, 'conversation').at(-1).from).toBeUndefined();
    knows(id, ['alpha one.', 'delta instead.'], ['bravo two.', 'charlie three.']);
  }, 60_000);

  test('a message that went to an engine the session has left is edited on the engine it runs on now', async () => {
    const to = engine === 'claude' ? 'codex' : 'claude';
    const id = await spoken(engine);
    const own = (await H.get(id)).claude.sessionId;
    await H.move(id, to);
    await H.say(id, 'quebec there.');
    await edit(id, 'bravo two.', 'delta instead.');
    expect((await H.get(id)).engine).toBe(to);
    knows(id, ['alpha one.', 'delta instead.'], ['bravo two.', 'charlie three.', 'quebec there.']);

    // the conversation the former engine kept holds what was cut off, so a switch back does not resume it
    await H.move(id, engine);
    knows(id, ['alpha one.', 'delta instead.'], ['bravo two.', 'charlie three.', 'quebec there.']);
    expect((await H.get(id)).claude.sessionId).not.toBe(own);
    // and in the first version it is still there
    await flip(id, 'delta instead.', 1);
    expect(texts(await H.chat(id)).at(-1)).toBe('quebec there.');
    await H.say(id, 'romeo last.');
    knows(id, ['alpha one.', 'bravo two.', 'charlie three.', 'quebec there.', 'romeo last.'], ['delta instead.']);
  }, 60_000);
});

test('a Claude CLI without the hidden flag gets the history, with the attachments, and nothing of the failure shows', async () => {
  const id = await H.start('claude');
  await H.say(id, 'alpha one.');
  await H.say(id, 'look at this.', [{ name: 'cart.png', type: 'image/png', dataBase64: Buffer.from('png').toString('base64') }]);
  await H.during('no-flag', async () => { await edit(id, 'look at this.', 'look again.'); });
  expect(H.log(id, 'conversation').at(-1)).toMatchObject({ resumed: false });
  knows(id, ['alpha one.', 'look again.'], ['look at this.']);
  expect(H.log(id, 'message').at(-1).images).toBe(1);
  expect((await H.chat(id)).filter((e) => e.kind === 'error')).toEqual([]);
}, 30_000);

describe.each(['claude', 'codex'] as const)('%s', (engine) => {
  test('a conversation that is gone from its store: the edit goes through the history', async () => {
    const id = await spoken(engine);
    for (const f of fs.readdirSync(H.dir)) if (f.startsWith(`replay.jsonl.${engine}-${(await H.get(id)).claude.sessionId}`)) fs.rmSync(path.join(H.dir, f));
    await edit(id, 'bravo two.', 'delta instead.');
    knows(id, ['alpha one.', 'delta instead.'], ['bravo two.', 'charlie three.']);
    expect((await H.chat(id)).filter((e) => e.kind === 'error')).toEqual([]);
    expect(H.log(id, 'conversation').at(-1).from).toBeUndefined();
  }, 30_000);
});

test('refused, with the reason and nothing changed: while a card waits, a message of another version, one the owner did not write', async () => {
  const id = await spoken('claude');
  const was = await H.chat(id);
  const seq = await seqOf(id, 'bravo two.');
  const post = async (p: string, body: unknown) => { const r = await H.api('POST', `/sessions/${id}/${p}`, body); return [r.status, r.json.code]; };
  await H.api('POST', `/sessions/${id}/action`, { prompt: 'Which one?', buttons: [{ label: 'A', value: 'a' }] });
  expect(await post('edit', { seq, text: 'x' })).toEqual([409, 'waiting']);
  expect((await H.api('GET', `/sessions/${id}/edit?seq=${seq}`)).json.blocked.code).toBe('waiting');
  await H.api('PATCH', `/sessions/${id}`, { action: null });
  expect(await post('edit', { seq: was.at(-1).seq, text: 'x' })).toEqual([404, undefined]);
  expect(await post('edit', { seq, text: '  ' })).toEqual([400, undefined]);
  expect(await post('version', { seq, version: 2 })).toEqual([404, undefined]);
  expect((await H.chat(id)).filter((e) => e.kind !== 'action-request')).toEqual(was);

  await edit(id, 'bravo two.', 'delta instead.');
  expect(await post('edit', { seq, text: 'x' })).toEqual([409, 'not-live']);
  expect(await post('fork', { seq })).toEqual([409, 'not-live']);
  await H.say(id, '[Message from Other (sess_x)]\n\nhello.');
  expect(await post('edit', { seq: (await H.chat(id)).filter((e) => e.kind === 'user').at(-1).seq, text: 'x' })).toEqual([409, 'not-yours']);
}, 30_000);

test('refused while the agent works', async () => {
  const id = await H.start('claude');
  for (let n = 1; n <= 7; n++) await H.say(id, `step ${n}.`);
  await H.during('slow', async () => {
    const moving = H.api('POST', `/sessions/${id}/engine`, { engine: 'codex' });
    await until('the switch is announced', async () => (await H.get(id)).switchingEngine === 'codex');
    const r = await H.api('POST', `/sessions/${id}/edit`, { seq: await seqOf(id, 'step 2.'), text: 'x' });
    expect([r.status, r.json.code]).toEqual([409, 'switching']);
    fs.rmSync(`${H.replayLog}.slow`);
    await moving;
  });
}, 30_000);

test('an approval that was given after the message does not offer a merge any more, and comes back with its version', async () => {
  const id = await spoken('claude', { metadata: { branch: 'feat/x' } });
  await H.api('PATCH', `/sessions/${id}`, { progress: { steps: [{ label: 'two of three', state: 'active' }] }, metadata: { review: { state: 'approved', at: new Date().toISOString(), by: 'owner' } } });
  await edit(id, 'bravo two.', 'delta instead.');
  let s = await H.get(id);
  expect([s.metadata.review, s.progress, s.metadata.branch]).toEqual([null, null, 'feat/x']);
  await flip(id, 'delta instead.', 1);
  s = await H.get(id);
  expect([s.metadata.review.state, s.progress.steps.length]).toEqual(['approved', 1]);

  // one that was given before the message stays
  await H.api('PATCH', `/sessions/${id}`, { metadata: { review: { state: 'approved', at: new Date().toISOString(), by: 'owner' } } });
  await H.say(id, 'sierra after.');
  await edit(id, 'sierra after.', 'tango after.');
  expect((await H.get(id)).metadata.review.state).toBe('approved');
}, 30_000);

test('the search finds what the live version says, and a fork as soon as it is there', async () => {
  const id = await H.start('claude');
  for (const t of ['quokka start.', 'quokka first.']) await H.say(id, t);
  const find = async (what: string, want: Record<string, string[]>) => {
    let got: Record<string, string[]> = {};
    await until(what, async () => {
      const r = await H.api('GET', '/search?q=quokka&chats=1');
      expect(r.status).toBe(200);
      got = Object.fromEntries(r.json.chats.groups.map((g: any) => [g.sessionId, g.hits.map((h: any) => `${h.before}${h.match}${h.after}`)]));
      return JSON.stringify(Object.entries(got).sort()) === JSON.stringify(Object.entries(want).sort());
    }).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(got)}`); });
  };
  await find('both messages', { [id]: ['quokka first.', 'quokka start.'] });
  await edit(id, 'quokka first.', 'quokka second.');
  await find('the edited one', { [id]: ['quokka second.', 'quokka start.'] });
  await flip(id, 'quokka second.', 1);
  await find('the first version again', { [id]: ['quokka first.', 'quokka start.'] });
  const fork = (await H.api('POST', `/sessions/${id}/fork`, { seq: await seqOf(id, 'quokka start.') })).json.id;
  await find('the fork', { [id]: ['quokka first.', 'quokka start.'], [fork]: ['quokka start.'] });
}, 30_000);

test('what the agent declared, and a failure, belong to their version', async () => {
  const id = await spoken('claude');
  const { outcome: _none, ...before } = await H.get(id);
  expect(before.finishedAt).toBeTruthy();
  const r = await H.api('POST', `/sessions/${id}/outcome`, { kind: 'needs_answer', ask: 'Which rounding?' });
  expect(r.status).toBe(200);
  const was = (await H.get(id)).outcome;
  await edit(id, 'bravo two.', 'delta instead.');
  expect((await H.get(id)).outcome ?? null).toBeNull();
  await flip(id, 'delta instead.', 1);
  expect((await H.get(id)).outcome).toEqual(was);
}, 30_000);

test('a client that was away learns that its rows are old; one with nothing to miss gets the new ones', async () => {
  const id = await spoken('claude');
  const last = (await H.chat(id)).at(-1).seq;
  await edit(id, 'bravo two.', 'delta instead.');
  const gap = (await H.api('GET', `/sessions/${id}/chat?since=${last}`)).json;
  expect(gap.map((e: any) => e.kind)).toEqual(['rewind']);
  const after = (await H.api('GET', `/sessions/${id}/chat?since=${gap[0].seq}`)).json;
  expect(texts(after)).toEqual(['delta instead.']);
  // pages walk the live chat only
  const page = (await H.api('GET', `/sessions/${id}/chat?limit=3&before=${after[0].seq}`)).json;
  expect(page.events.every((e: any) => e.seq < gap[0].toSeq + 1)).toBe(true);
  expect(page.events.some((e: any) => e.text === 'bravo two.')).toBe(false);
}, 30_000);

test('a restricted session: its fork has the same profile, its edit too, and no session edits or forks by itself', async () => {
  const at = tmpDir('arigami-rewind-restricted-');
  const R = await restrictedHost({ REPLAY_LOG: path.join(at, 'log') });
  try {
    await R.store({ web: { tools: ['git'] } });
    const s = await R.session('web', { engine: 'claude', permissionMode: 'default' });
    expect((await R.call(R.admin, 'POST', `/sessions/${s.id}/message`, { text: 'alpha one.' })).status).toBe(200);
    const chat = async () => (await R.call(R.admin, 'GET', `/sessions/${s.id}/chat`)).json as any[];
    const seq = (await chat()).find((e) => e.text === 'alpha one.').seq;
    const full = await R.session(undefined, { engine: 'claude' });
    for (const own of [s, full]) for (const [m, p] of [['GET', `edit?seq=${seq}`], ['POST', 'edit'], ['POST', 'version'], ['POST', 'fork']] as const)
      expect([p, (await R.call(own.token, m, `/sessions/${s.id}/${p}`, m === 'POST' ? { seq, text: 'x', version: 1 } : undefined)).status]).toEqual([p, 403]);

    const was = (await R.call(R.admin, 'GET', `/sessions/${s.id}`)).json;
    const fork = await R.call(R.admin, 'POST', `/sessions/${s.id}/fork`, { seq });
    expect(fork.status).toBe(201);
    const { parent: _p, ...profile } = fork.json.profile;
    const { parent: _q, ...source } = was.profile;
    expect(profile).toEqual(source);
    expect(fork.json.claude.permissionMode).toBe(was.claude.permissionMode);
    expect(fork.json.claude.startsFrom).toEqual({ uptoSeq: 0 }); // never another session's stored conversation

    // the stub engine never ends a turn
    await R.call(R.admin, 'POST', `/sessions/${s.id}/interrupt`);
    const edited = await R.call(R.admin, 'POST', `/sessions/${s.id}/edit`, { seq, text: 'bravo instead.' });
    expect(edited.status).toBe(200);
    expect(edited.json.session.profile).toEqual(was.profile);
    expect(edited.json.session.claude.permissionMode).toBe(was.claude.permissionMode);
  } finally {
    await R.stop();
    fs.rmSync(at, { recursive: true, force: true });
  }
}, 90_000);
