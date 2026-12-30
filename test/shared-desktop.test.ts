// The shared desktop's lease (server/lib/shared-desktop.ts) — the pure state machine, on a fake clock:
//   - one holder, a FIFO queue, the next one woken with a "[host] …" line (never polled)
//   - idle release, delete, explicit and owner release
//   - a holder waiting on the human is PARKED and comes back at the head of the queue
//   - the owner's input pauses the holder, and the queue waits for them
// and the input guards for the owner's screen.
import { test, expect } from 'bun:test';
import {
  SharedDesktopLease,
  IDLE_MS,
  GRANT_GRACE_MS,
  HUMAN_QUIET_MS,
  checkKey,
  checkType,
  checkLaunch,
  typedUrl,
  leaseSite,
  foreignInput,
  idleReading,
} from '../server/lib/shared-desktop.ts';

function rig() {
  let t = 1_000_000;
  const msgs: { id: string; text: string }[] = [];
  const waiting = new Set<string>();
  const busy = new Set<string>();
  const wakes: { id: string; text: string }[] = [];
  let refuse = false;
  const L = new SharedDesktopLease({
    now: () => t,
    notify: (id, text) => msgs.push({ id, text }),
    wake: (id, text) => { if (refuse) return false; wakes.push({ id, text }); return true; },
    idle: (id) => !busy.has(id),
    waitingOnHuman: (id) => waiting.has(id),
  });
  return {
    L,
    msgs,
    waiting,
    busy,
    wakes,
    refuse: (v: boolean) => { refuse = v; },
    advance(ms: number) {
      t += ms;
      L.tick();
    },
    woken: () => msgs.filter((m) => /^\[host\] Your turn/.test(m.text)).map((m) => m.id),
  };
}

test('one holder; the rest queue in order and are woken one by one', () => {
  const r = rig();
  const a = r.L.acquire('A', 'todoist.com', 'sign up');
  const b = r.L.acquire('B', 'ticktick.com');
  const c = r.L.acquire('C', 'notion.so');
  expect('granted' in a && a.granted).toBe(true);
  expect('queued' in b && b.position).toBe(1);
  expect('queued' in c && c.position).toBe(2);
  expect(r.L.check('A', 'input').ok).toBe(true);
  expect(r.L.check('B', 'input')).toMatchObject({ ok: false, queued: 1 });
  expect(r.L.check('C', 'look')).toMatchObject({ ok: false, queued: 2 });
  expect(r.L.check('Z', 'input')).toMatchObject({ ok: false, error: expect.stringMatching(/shared_desktop_acquire/) });
  expect(r.msgs).toEqual([]); // nobody is messaged while nothing changes hands

  r.L.release('A');
  expect(r.L.holder?.sessionId).toBe('B');
  expect(r.woken()).toEqual(['B']);
  expect(r.L.check('A', 'input').ok).toBe(false);
  expect(r.L.check('C', 'input')).toMatchObject({ queued: 1 });

  r.L.release('B');
  expect(r.woken()).toEqual(['B', 'C']);
  expect(r.L.holder?.site).toBe('notion.so');
  r.L.release('C');
  expect(r.L.holder).toBe(null);
  expect(r.L.active()).toBe(false);
});

test('a second acquire by the same session is idempotent — never a second place in the queue', () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.L.acquire('B', 'y.com');
  expect(r.L.acquire('A', 'x.com')).toMatchObject({ granted: true, already: true });
  expect(r.L.acquire('B', 'y.com')).toMatchObject({ queued: true, position: 1 });
  expect(r.L.queue.length).toBe(1);
});

test('an idle holder loses the lease after IDLE_MS; its next action says why', () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.L.acquire('B', 'y.com');
  r.advance(IDLE_MS - 1000);
  r.L.touch('A'); // an action restarts the clock
  r.advance(IDLE_MS - 1000);
  expect(r.L.holder?.sessionId).toBe('A');
  r.advance(2000);
  expect(r.L.holder?.sessionId).toBe('B');
  expect(r.woken()).toEqual(['B']);
  expect(r.L.check('A', 'input')).toMatchObject({ ok: false, expired: true });
});

test('a session woken from the queue gets the longer grace for its first action', () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.L.acquire('B', 'y.com');
  r.L.release('A');
  r.advance(IDLE_MS + 5000); // past the plain idle limit, inside the grace
  expect(r.L.holder?.sessionId).toBe('B');
  r.advance(GRANT_GRACE_MS - IDLE_MS);
  expect(r.L.holder).toBe(null);
});

test('a deleted session holds and waits for nothing', () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.L.acquire('B', 'y.com');
  r.L.acquire('C', 'z.com');
  r.L.forget('B'); // queued one goes
  expect(r.L.queue.map((w) => w.sessionId)).toEqual(['C']);
  r.L.forget('A'); // holder goes → next
  expect(r.L.holder?.sessionId).toBe('C');
  expect(r.woken()).toEqual(['C']);
});

test('the owner takes it back from the cockpit: the holder is told, the next one woken', () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.L.acquire('B', 'y.com');
  expect(r.L.forceRelease()).toBe('A');
  expect(r.msgs[0]).toMatchObject({ id: 'A', text: expect.stringMatching(/owner took the shared desktop back/) });
  expect(r.L.holder?.sessionId).toBe('B');
  expect(r.L.forceRelease()).toBe('B');
  expect(r.L.forceRelease()).toBe(null);
});

test('parked on the human: others use the machine; the holder comes back at the HEAD of the queue', () => {
  const r = rig();
  r.L.acquire('A', 'todoist.com');
  r.L.acquire('B', 'ticktick.com');
  r.waiting.add('A');
  expect(r.L.park('A', 'request_screen')).toBe(true);
  expect(r.L.holder?.sessionId).toBe('B'); // B uses the machine meanwhile
  expect(r.woken()).toEqual(['B']);
  expect(r.L.check('A', 'look').ok).toBe(true); // A may look at its window
  expect(r.L.check('A', 'input')).toMatchObject({ ok: false, parked: true });
  r.L.acquire('C', 'notion.so'); // a newcomer queues behind
  // the human takes a long time; B keeps acting
  for (let i = 0; i < 5; i++) {
    r.advance(30_000);
    r.L.touch('B');
  }
  expect(r.L.parked.has('A')).toBe(true);
  // the human answers
  r.waiting.delete('A');
  r.advance(1000);
  expect(r.L.queue.map((w) => w.sessionId)).toEqual(['A', 'C']); // A first, ahead of C who asked earlier
  expect(r.msgs.find((m) => m.id === 'A' && /first in line/.test(m.text))?.text).toMatch(/redo that step yourself/);
  r.L.release('B');
  expect(r.L.holder?.sessionId).toBe('A');
  expect(r.L.holder?.site).toBe('todoist.com'); // its job is kept
  expect(r.woken()).toEqual(['B', 'A']);
});

test('parked with nobody waiting: the human answers and the holder simply has it again', () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.waiting.add('A');
  r.L.park('A', 'request_screen');
  expect(r.L.holder).toBe(null);
  r.waiting.delete('A');
  expect(r.L.check('A', 'input').ok).toBe(true); // the action itself notices the answer
  expect(r.L.holder?.sessionId).toBe('A');
  expect(r.msgs).toEqual([]);
});

test('an idle holder that is waiting on a card is parked, not released', () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.L.acquire('B', 'y.com');
  r.waiting.add('A');
  r.advance(IDLE_MS + 1);
  expect(r.L.parked.has('A')).toBe(true);
  expect(r.L.holder?.sessionId).toBe('B');
});

test("the owner's input pauses the holder, and no chat hears of it", () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.L.noteHumanInput();
  expect(r.L.check('A', 'input')).toMatchObject({ ok: false, paused: true });
  expect(r.L.check('A', 'look').ok).toBe(true);
  // a long pause does not count against the holder's idle clock
  for (let i = 0; i < 10; i++) {
    r.advance(HUMAN_QUIET_MS - 1000);
    r.L.noteHumanInput();
  }
  expect(r.L.holder?.sessionId).toBe('A');
  r.advance(HUMAN_QUIET_MS + 1);
  expect(r.L.check('A', 'input').ok).toBe(true);
  expect(r.msgs).toEqual([]);
  expect(r.wakes).toEqual([]); // it never ended its turn: nothing to wake
});

test('a session that ended its turn is woken once, when it is idle, however often it was refused', () => {
  const r = rig();
  r.busy.add('A');
  r.L.acquire('A', 'x.com');
  for (let i = 0; i < 30; i++) {
    r.L.noteHumanInput();
    r.L.pausedOut('A');
    r.advance(HUMAN_QUIET_MS + 1);
  }
  expect(r.wakes).toEqual([]); // still in its turn
  r.busy.delete('A');
  r.refuse(true); // the host cannot start a turn now
  r.advance(1000);
  r.refuse(false);
  r.advance(1000);
  r.advance(1000);
  expect(r.wakes).toEqual([{ id: 'A', text: expect.stringMatching(/still yours/) }]);
  expect(r.msgs).toEqual([]);
});

test('no wake for a session that went on by itself, was stopped, or lost the desktop to the owner', () => {
  for (const end of [(L: SharedDesktopLease) => L.check('A', 'look'), (L: SharedDesktopLease) => L.dropWake('A'), (L: SharedDesktopLease) => L.release('A'), (L: SharedDesktopLease) => L.forceRelease()]) {
    const r = rig();
    r.busy.add('A');
    r.L.acquire('A', 'x.com');
    r.L.noteHumanInput();
    r.L.pausedOut('A');
    r.advance(HUMAN_QUIET_MS + 1);
    end(r.L);
    r.busy.delete('A');
    r.advance(1000);
    expect(r.wakes).toEqual([]);
  }
});

test('a session whose lease went back while it still worked is told to take the desktop again', () => {
  const r = rig();
  r.busy.add('A');
  r.L.acquire('A', 'x.com');
  r.L.noteHumanInput();
  r.L.pausedOut('A');
  r.advance(HUMAN_QUIET_MS + 1);
  r.advance(IDLE_MS + 1);
  expect(r.L.holder).toBe(null);
  expect(r.L.active()).toBe(true); // the clock keeps running for the wake
  r.busy.delete('A');
  r.advance(1000);
  expect(r.wakes).toEqual([{ id: 'A', text: expect.stringMatching(/shared_desktop_acquire/) }]);
  expect(r.L.active()).toBe(false);
});

test('waitQuiet: an action waits for the owner, up to its limit', async () => {
  let t = 0;
  const L = new SharedDesktopLease({ now: () => (t += 1000), notify: () => {}, wake: () => true, idle: () => true, waitingOnHuman: () => false });
  expect(await L.waitQuiet(5000, 0)).toBe(true); // nobody there
  L.noteHumanInput();
  expect(await L.waitQuiet(3000, 0)).toBe(false);
  expect(await L.waitQuiet(60_000, 0)).toBe(true);
});

test('while the owner is on the screen, the queue waits for them', () => {
  const r = rig();
  r.L.acquire('A', 'x.com');
  r.L.acquire('B', 'y.com');
  r.L.noteHumanInput();
  r.L.release('A');
  expect(r.L.holder).toBe(null); // not handed to B under the owner's hands
  expect(r.woken()).toEqual([]);
  r.advance(HUMAN_QUIET_MS + 1);
  expect(r.L.holder?.sessionId).toBe('B');
  expect(r.woken()).toEqual(['B']);
});

test('status is what the cockpit shows: holder, queue, parked, owner', () => {
  const r = rig();
  r.L.acquire('A', 'x.com', 'sign up');
  r.L.acquire('B', 'y.com');
  const st = r.L.status();
  expect(st.holder).toMatchObject({ sessionId: 'A', site: 'x.com', reason: 'sign up', expiresInMs: IDLE_MS });
  expect(st.queue.map((w) => w.sessionId)).toEqual(['B']);
  expect(st.humanActive).toBe(false);
});

// ---- the owner's input, told apart from the agents' ---------------------------------------------------------------

test("foreignInput: an input event after the last agent action is the owner's", () => {
  const now = 100_000;
  const o = { agentBusy: 0, agentLastEnd: 49_000, since: 0, seen: 0 };
  expect(foreignInput(now, 50_000, o)).toBe(true); // input at 50 000, agent at 49 000
  expect(foreignInput(now, 51_000, o)).toBe(false); // input at 49 000 = the agent's
  expect(foreignInput(now, 50_800, o)).toBe(false); // within the slack
  expect(foreignInput(now, 0, { ...o, agentBusy: 1, agentLastEnd: 0 })).toBe(false); // an agent action is running
  expect(foreignInput(now, 1000, { ...o, agentLastEnd: 0, since: now })).toBe(false); // older than the watcher
});

test('foreignInput: the same old event, read again on the next polls, is not new input', () => {
  // measured live: the owner stopped at 50 000; every later poll still reads "last input at 50 000"
  const o = { agentBusy: 0, agentLastEnd: 0, since: 0, seen: 50_000 };
  expect(foreignInput(60_000, 10_000, o)).toBe(false);
  expect(foreignInput(200_000, 150_003, o)).toBe(false); // a few ms of clock jitter
  expect(foreignInput(200_000, 100_000, o)).toBe(true); // a new event at 100 000
});

test("a reading the host gets to late is not new input: it carries its own clock", () => {
  // measured live: the host stalled 1.8 s every 30 s and took the agent's own click for the owner's
  const r = idleReading('5000 1015000')!;
  const o = { agentBusy: 0, agentLastEnd: 1_010_050, since: 0, seen: 0 };
  expect(foreignInput(r.at, r.idle, o)).toBe(false);
  expect(foreignInput(r.at + 1800, r.idle, o)).toBe(true); // what the host did before: its own clock at the late read
  for (const bad of ['', '5000', 'x 1', '1 2 3']) expect(idleReading(bad)).toBe(null);
});

// ---- input guards on the owner's screen ---------------------------------------------------------------------------

test('keys: navigation yes; paste, closing and quitting no', () => {
  for (const k of ['Return', 'Tab', 'shift+Tab', 'Escape', 'ctrl+l', 'ctrl+t', 'F5', 'Down', 'BackSpace']) expect(checkKey(k)).toBe(null);
  expect(checkKey('ctrl+v')).toMatch(/no pasting/);
  expect(checkKey('shift+Insert')).toMatch(/no pasting/);
  for (const k of ['alt+F4', 'ctrl+w', 'ctrl+q', 'ctrl+shift+n', 'super']) expect(checkKey(k)).toMatch(/not allowed/);
});

test('typing: the leased site, a sign-in provider, the identity email, or what the human gave', () => {
  const ctx = { site: 'todoist.com', identityEmail: 'owner@example.com' };
  expect(typedUrl('todoist.com/auth/login')).toBe('https://todoist.com/auth/login');
  expect(typedUrl('hello world')).toBe(null);
  expect(typedUrl('owner@example.com')).toBe(null);
  expect(checkType('https://app.todoist.com/app', ctx)).toBe(null);
  expect(checkType('todoist.com', ctx)).toBe(null);
  expect(checkType('https://accounts.google.com/signin', ctx)).toBe(null);
  expect(checkType('Owner@Example.com', ctx)).toBe(null);
  expect(checkType('mail.google.com', ctx)).toMatch(/outside todoist.com/);
  expect(checkType('evil.example/phish', ctx)).toMatch(/outside todoist.com/);
  expect(checkType('hunter2', ctx)).toMatch(/never a password/);
  expect(checkType('123456', ctx)).toMatch(/never a password/);
  expect(checkType('123456', { ...ctx, fromHuman: true })).toBe(null);
  expect(checkType('todoist.com', { site: null })).toMatch(/say which site/);
});

test('launch: only a browser, as it is', () => {
  expect(checkLaunch('google-chrome-stable', [])).toBe(null);
  expect(checkLaunch('/usr/bin/google-chrome', ['https://todoist.com'])).toBe(null);
  expect(checkLaunch('xterm', [])).toMatch(/only a browser/);
  expect(checkLaunch('google-chrome', ['--remote-debugging-port=9222'])).toMatch(/as it is/);
  expect(checkLaunch('google-chrome', ['--user-data-dir=/tmp/x'])).toMatch(/as it is/);
});

test('leaseSite: a url, a host or a bare domain → the registrable site', () => {
  expect(leaseSite('https://app.todoist.com/auth/login')).toBe('todoist.com');
  expect(leaseSite('ticktick.com')).toBe('ticktick.com');
  expect(leaseSite('')).toBe(null);
});
