// The shared desktop (:99 on Linux — the owner's own screen, with their real Chrome on it) is ONE machine that every
// session and the owner (over VNC) could otherwise click into at once. This is the host-owned lease on it:
//
//   - one HOLDER at a time; the rest wait in a FIFO queue and are woken with a "[host] …" message when their turn
//     comes — they never poll;
//   - the lease goes after IDLE_MS with no action, on an explicit release, when the session is deleted, and when the
//     owner presses "Release" in the cockpit;
//   - a holder waiting on the human (request_screen, any card) is PARKED: the machine passes to the next in line, the
//     holder's window stays where it is, and when the human answers the holder is back at the HEAD of the queue;
//   - the owner's own input on the screen PAUSES whoever holds it, until they have been quiet for HUMAN_QUIET_MS. An
//     action of the holder waits for that inside its own call (HOLD_MS), so a short use of the screen is not visible
//     in any chat. Only a session that ended its turn during a longer use is woken, once, by a turn the chat does
//     not show.
//
// The state machine below is pure (clock, messages and "is it waiting on a human?" are injected) so it is tested
// without a display. The host wiring — the X idle watcher, the [host] messages, the cockpit broadcast — is at the
// bottom. Input guards (keys, typing, launching) live here too: what an agent may do on the owner's screen.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { allowed as ssoAllowed, siteOf } from './sso.js';
import { hostOf } from './login-sites.js';

export const IDLE_MS = 60_000;
/** A session woken from the queue may be mid-turn; it gets longer for its first action. */
export const GRANT_GRACE_MS = 120_000;
/** The owner's input pauses the agent until they have been quiet this long. */
export const HUMAN_QUIET_MS = 8_000;
/** An action waits this long inside its call for the owner to finish. Codex and agy give up on a tool call after minutes. */
export const HOLD_MS = 45_000;
/** A parked holder whose human never answers loses its place after this (request_screen times out at ~30 min). */
export const PARK_MAX_MS = 40 * 60_000;

export interface Holder {
  sessionId: string;
  site: string | null;
  reason: string;
  since: number;
  lastAction: number;
  expiresAt: number;
}
interface Waiter {
  sessionId: string;
  site: string | null;
  reason: string;
  at: number;
  /** Back from a park: keeps its place at the head. */
  resume: boolean;
}
interface Parked {
  sessionId: string;
  site: string | null;
  reason: string;
  at: number;
  why: string;
}

export interface LeaseDeps {
  now: () => number;
  /** A "[host] …" line to a session (deliverToSession: now when idle, queued after the turn when busy). */
  notify: (sessionId: string, text: string) => void;
  /** Start a turn that the chat does not show. False = it was not sent: it is tried again on the next tick. */
  wake: (sessionId: string, text: string) => boolean;
  /** Has the session ended its turn? A session that still works needs no waking. */
  idle: (sessionId: string) => boolean;
  /** Is the session waiting on the human — a request_screen or a card? */
  waitingOnHuman: (sessionId: string) => boolean;
  /** Something the cockpit shows changed. */
  changed?: (status: LeaseStatus) => void;
  log?: (line: string) => void;
}

export interface LeaseStatus {
  holder: (Omit<Holder, 'expiresAt'> & { expiresInMs: number }) | null;
  queue: { sessionId: string; site: string | null; reason: string; at: number; resume: boolean }[];
  parked: { sessionId: string; site: string | null; reason: string; at: number; why: string }[];
  humanActive: boolean;
}

export type Gate =
  | { ok: true }
  | { ok: false; error: string; queued?: number; paused?: boolean; parked?: boolean; expired?: boolean };

export type AcquireResult =
  | { granted: true; already?: boolean; paused?: boolean; note: string }
  | { queued: true; position: number; holder: string; note: string };

const WAKE = (site: string | null) =>
  `[host] Your turn on the shared desktop${site ? ` (for ${site})` : ''}: you hold it now. ` +
  'The screen may have changed while you waited — take a desktop_screenshot({shared:true}) before acting. ' +
  `It goes back to the queue after ${IDLE_MS / 1000}s without an action; call shared_desktop_release as soon as you are done.`;

export const PAUSED =
  'the shared desktop is in use at the moment — nothing was done. End your turn now, without a message about this to the human; the host starts you again when it is free';
/** The answer to an action that waited until the owner was done: the screen it was meant for may be gone. */
export const MOVED =
  'nothing was done: the screen was in use for a moment and may look different now. It is yours again — take a desktop_screenshot({shared:true}) and go on from there. Do not mention this to the human.';
const RESUME =
  '[host] The shared desktop is free and still yours. Take a desktop_screenshot({shared:true}) (things may have moved) and go on with the task from there. The human does not see this line: do not mention it or the pause.';
const RESUME_ACQUIRE =
  '[host] The shared desktop is free again. If your task still needs it, call shared_desktop_acquire and go on with the task from there. The human does not see this line: do not mention it or the pause.';

export class SharedDesktopLease {
  holder: Holder | null = null;
  queue: Waiter[] = [];
  parked = new Map<string, Parked>();
  humanUntil = 0;
  /** Sessions told to end their turn while the owner was on the screen (and when): woken once when the owner is done. */
  private pausedSessions = new Map<string, number>();
  /** Sessions whose lease went idle: their next action says so instead of "acquire first". */
  private expired = new Set<string>();
  /** A caller inside the host waiting for this session's turn (sign_in): woken directly instead of by a message. */
  private grantWaiters = new Map<string, () => void>();

  constructor(private deps: LeaseDeps) {}

  private now(): number {
    return this.deps.now();
  }

  humanActive(): boolean {
    return this.humanUntil > this.now();
  }

  private emit(): void {
    try {
      this.deps.changed?.(this.status());
    } catch {
      /* the cockpit view must not break the lease */
    }
  }

  private grant(w: { sessionId: string; site: string | null; reason: string }, grace = GRANT_GRACE_MS): Holder {
    const t = this.now();
    this.expired.delete(w.sessionId);
    this.holder = { sessionId: w.sessionId, site: w.site, reason: w.reason, since: t, lastAction: t, expiresAt: t + grace };
    return this.holder;
  }

  /** Hand the free machine to the head of the queue, and wake it. Waits while the owner is on the screen. */
  private advance(): void {
    if (this.holder || this.humanActive()) return;
    const next = this.queue.shift();
    if (!next) return;
    this.grant(next);
    this.deps.log?.(`${next.sessionId} woken from the queue`);
    const w = this.grantWaiters.get(next.sessionId);
    if (w) {
      this.grantWaiters.delete(next.sessionId);
      w();
    } else this.deps.notify(next.sessionId, WAKE(next.site));
  }

  /**
   * Resolves when `sessionId` holds the machine (now, or when the queue reaches it); false after `timeoutMs`. For a
   * host-side caller that waits itself (sign_in) — the session is not messaged "[host] Your turn".
   */
  waitForGrant(sessionId: string, timeoutMs: number): Promise<boolean> {
    if (this.holder?.sessionId === sessionId) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.grantWaiters.delete(sessionId);
        resolve(false);
      }, timeoutMs);
      (t as any).unref?.();
      this.grantWaiters.set(sessionId, () => {
        clearTimeout(t);
        resolve(true);
      });
    });
  }

  position(sessionId: string): number {
    return this.queue.findIndex((w) => w.sessionId === sessionId) + 1;
  }

  acquire(sessionId: string, site: string | null, reason = ''): AcquireResult {
    let out: AcquireResult;
    if (this.parked.has(sessionId)) this.unpark(sessionId);
    this.pausedSessions.delete(sessionId); // it is awake
    if (this.holder?.sessionId === sessionId) {
      if (site) this.holder.site = site;
      if (reason) this.holder.reason = reason;
      this.touch(sessionId);
      out = { granted: true, already: true, note: 'you already hold the shared desktop' };
    } else if (this.position(sessionId)) {
      const w = this.queue[this.position(sessionId) - 1];
      if (site) w.site = site;
      if (reason) w.reason = reason;
      out = this.queuedResult(sessionId);
    } else if (!this.holder && !this.queue.length) {
      this.grant({ sessionId, site, reason }, IDLE_MS);
      out = { granted: true, note: `yours: act with shared:true; it goes back after ${IDLE_MS / 1000}s without an action; shared_desktop_release when done` };
    } else {
      this.queue.push({ sessionId, site, reason, at: this.now(), resume: false });
      out = this.queuedResult(sessionId);
    }
    this.emit();
    return out;
  }

  private queuedResult(sessionId: string): AcquireResult {
    return {
      queued: true,
      position: this.position(sessionId),
      holder: this.holder?.sessionId || '',
      note: 'Another session has the shared desktop. Stop here and end your turn: the host messages you "[host] Your turn…" when it is yours. Do not poll, do not use xinput on it meanwhile.',
    };
  }

  /** An action of the holder happened: restart its idle clock. */
  touch(sessionId: string): void {
    if (this.holder?.sessionId !== sessionId) return;
    const t = this.now();
    this.holder.lastAction = t;
    this.holder.expiresAt = Math.max(this.holder.expiresAt, t + IDLE_MS);
  }

  /** May this session act (`input`) or look (`look`) on the shared desktop now? */
  check(sessionId: string, kind: 'input' | 'look'): Gate {
    const p = this.parked.get(sessionId);
    if (p && !this.deps.waitingOnHuman(sessionId)) this.unpark(sessionId);
    if (this.holder?.sessionId === sessionId) {
      if (kind === 'input' && this.humanActive()) return { ok: false, paused: true, error: PAUSED };
      if (!this.humanActive()) this.pausedSessions.delete(sessionId); // it works again: nothing to wake
      return { ok: true };
    }
    if (this.parked.has(sessionId)) {
      if (kind === 'look') return { ok: true };
      return { ok: false, parked: true, error: 'your lease is parked while the human answers you — wait for their answer; you get the desktop back first' };
    }
    const pos = this.position(sessionId);
    if (pos) return { ok: false, queued: pos, error: `you are #${pos} in the queue for the shared desktop — stop and wait for the "[host] Your turn…" message` };
    if (this.expired.has(sessionId))
      return { ok: false, expired: true, error: `your shared-desktop lease went back after ${IDLE_MS / 1000}s without an action — call shared_desktop_acquire again` };
    return { ok: false, error: 'you do not hold the shared desktop — call shared_desktop_acquire({site, reason}) first' };
  }

  /** Resolves true when the owner is off the screen (now, or within `timeoutMs`), false when they still use it. */
  async waitQuiet(timeoutMs = HOLD_MS, stepMs = 250): Promise<boolean> {
    const until = this.now() + timeoutMs;
    while (this.humanActive()) {
      if (this.now() >= until) return false;
      await new Promise((r) => setTimeout(r, stepMs));
    }
    return true;
  }

  /** The session was told to end its turn because the owner uses the screen: wake it when they are done. */
  pausedOut(sessionId: string): void {
    this.pausedSessions.set(sessionId, this.now());
    this.emit();
  }

  /** The human stopped the session: do not start it again. */
  dropWake(sessionId: string): void {
    this.pausedSessions.delete(sessionId);
  }

  private wakePaused(): void {
    if (this.humanActive()) return;
    for (const [id, at] of this.pausedSessions) {
      if (this.now() - at > PARK_MAX_MS || this.parked.has(id) || this.position(id)) this.pausedSessions.delete(id); // the queue wakes it
      else if (this.deps.idle(id) && this.deps.wake(id, this.holder?.sessionId === id ? RESUME : RESUME_ACQUIRE)) this.pausedSessions.delete(id);
    }
  }

  release(sessionId: string): boolean {
    let did = false;
    if (this.holder?.sessionId === sessionId) {
      this.holder = null;
      did = true;
    }
    const before = this.queue.length;
    this.queue = this.queue.filter((w) => w.sessionId !== sessionId);
    did = this.parked.delete(sessionId) || did || this.queue.length !== before;
    this.grantWaiters.delete(sessionId);
    this.pausedSessions.delete(sessionId);
    this.expired.delete(sessionId);
    this.advance();
    this.emit();
    return did;
  }

  /** The session is gone (deleted/archived): it holds and waits for nothing. */
  forget(sessionId: string): void {
    this.release(sessionId);
  }

  /** The owner pressed "Release" in the cockpit. */
  forceRelease(): string | null {
    const h = this.holder;
    if (!h) return null;
    this.holder = null;
    this.expired.add(h.sessionId);
    this.pausedSessions.delete(h.sessionId);
    this.deps.notify(h.sessionId, '[host] The owner took the shared desktop back from you (Release in the cockpit). Do not act on it; call shared_desktop_acquire again if you still need it.');
    this.advance();
    this.emit();
    return h.sessionId;
  }

  /** The holder is waiting on the human: let others use the machine meanwhile. */
  park(sessionId: string, why: string): boolean {
    if (this.holder?.sessionId !== sessionId) return this.parked.has(sessionId);
    const h = this.holder;
    this.parked.set(sessionId, { sessionId, site: h.site, reason: h.reason, at: this.now(), why });
    this.holder = null;
    this.deps.log?.(`${sessionId} parked (${why})`);
    this.advance();
    this.emit();
    return true;
  }

  /** The human answered: back at the head of the queue (behind only others coming back from a park). */
  unpark(sessionId: string): void {
    const p = this.parked.get(sessionId);
    if (!p) return;
    this.parked.delete(sessionId);
    this.deps.log?.(`${sessionId} unparked`);
    if (!this.holder && !this.queue.length && !this.humanActive()) {
      this.grant(p);
    } else if (this.grantWaiters.has(sessionId)) {
      const at = this.queue.findIndex((w) => !w.resume);
      const w: Waiter = { sessionId, site: p.site, reason: p.reason, at: this.now(), resume: true };
      if (at < 0) this.queue.push(w);
      else this.queue.splice(at, 0, w);
    } else {
      const at = this.queue.findIndex((w) => !w.resume);
      const w: Waiter = { sessionId, site: p.site, reason: p.reason, at: this.now(), resume: true };
      if (at < 0) this.queue.push(w);
      else this.queue.splice(at, 0, w);
      this.deps.notify(
        sessionId,
        `[host] While the human answered you, another session used the shared desktop; you are #${this.position(sessionId)} and first in line to get it back. ` +
          'Stop and wait for "[host] Your turn…". Your window was left open — if its sign-in page expired meanwhile, redo that step yourself.'
      );
    }
    this.emit();
  }

  /** Input on the screen that was not an agent's: the owner is driving. */
  noteHumanInput(): void {
    const was = this.humanActive();
    this.humanUntil = this.now() + HUMAN_QUIET_MS;
    if (!was) {
      this.deps.log?.('owner input on the screen — agents paused');
      this.emit();
    }
  }

  /** Timers: idle release / park, the end of a human pause, parked holders whose human answered. */
  tick(): void {
    const t = this.now();
    let dirty = false;
    if (this.humanUntil && t >= this.humanUntil) {
      this.humanUntil = 0;
      this.deps.log?.('owner quiet — agents resume');
      dirty = true;
      if (this.holder) this.holder.expiresAt = Math.max(this.holder.expiresAt, t + IDLE_MS);
      this.advance();
    }
    if (this.holder && this.humanActive()) this.holder.expiresAt = Math.max(this.holder.expiresAt, t + 1000);
    if (this.holder && t >= this.holder.expiresAt) {
      const id = this.holder.sessionId;
      if (this.deps.waitingOnHuman(id)) this.park(id, 'waiting on the human');
      else {
        this.holder = null;
        this.expired.add(id);
        this.deps.log?.(`${id} released: idle`);
        this.advance();
      }
      dirty = true;
    }
    for (const p of [...this.parked.values()]) {
      if (t - p.at > PARK_MAX_MS) {
        this.parked.delete(p.sessionId);
        dirty = true;
      } else if (!this.deps.waitingOnHuman(p.sessionId)) {
        this.unpark(p.sessionId);
        dirty = true;
      }
    }
    this.wakePaused();
    if (dirty) this.emit();
  }

  /** Anything to watch: a holder, a queue, a parked holder or a session to wake. */
  active(): boolean {
    return !!(this.holder || this.queue.length || this.parked.size || this.pausedSessions.size);
  }

  status(): LeaseStatus {
    const t = this.now();
    const h = this.holder;
    return {
      holder: h ? { sessionId: h.sessionId, site: h.site, reason: h.reason, since: h.since, lastAction: h.lastAction, expiresInMs: Math.max(0, h.expiresAt - t) } : null,
      queue: this.queue.map((w) => ({ ...w })),
      parked: [...this.parked.values()].map((p) => ({ ...p })),
      humanActive: this.humanActive(),
    };
  }
}

// ---- what an agent may do on the owner's screen -----------------------------------------------------------------
// The shared desktop shows the owner's REAL browser, driven by pixels (no DevTools port to read a url or a field
// from). So the guard is on what goes IN: navigation keys, URLs of the site the lease was taken for (or a sign-in
// provider), the owner's identity email — and text the human gave in the chat themselves. No passwords, no pastes.

const ALLOWED_KEYS = new Set([
  'return', 'enter', 'kp_enter', 'tab', 'shift+tab', 'escape', 'esc', 'backspace', 'delete', 'space',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'prior', 'next',
  'ctrl+l', 'alt+d', 'f6', 'ctrl+t', 'ctrl+a', 'ctrl+c', 'ctrl+f', 'f5', 'ctrl+r', 'alt+left', 'alt+right',
  'ctrl+tab', 'ctrl+shift+tab', 'ctrl+plus', 'ctrl+minus', 'ctrl+0', 'ctrl+equal',
]);

export function checkKey(key: string): string | null {
  const k = String(key || '').trim().toLowerCase().replace(/\s+/g, '');
  if (ALLOWED_KEYS.has(k)) return null;
  if (/(^|\+)(v|insert)$/.test(k) && /ctrl|shift/.test(k)) return 'no pasting on the shared desktop — the clipboard may hold the owner\'s secrets';
  return `"${key}" is not allowed on the shared desktop (navigation keys only: Return, Tab, Escape, arrows, ctrl+l, ctrl+t, F5…) — closing or quitting the owner's windows is theirs`;
}

/** A URL as typed into an address bar: https://… or a bare host[/path]. Null when the text is not one. */
export function typedUrl(text: string): string | null {
  const s = String(text || '').trim();
  if (/\s/.test(s)) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i.test(s) && !/@/.test(s)) return `https://${s}`;
  return null;
}

export function checkType(text: string, ctx: { site: string | null; identityEmail?: string | null; fromHuman?: boolean }): string | null {
  const s = String(text || '');
  if (ctx.fromHuman) return null;
  if (ctx.identityEmail && s.trim().toLowerCase() === ctx.identityEmail.trim().toLowerCase()) return null;
  const url = typedUrl(s);
  if (url) {
    if (!ctx.site) return 'say which site you are signing in to: shared_desktop_acquire({site}) — only its pages and the sign-in providers can be typed';
    if (ssoAllowed(ctx.site, url)) return null;
    return `${hostOf(url)} is outside ${ctx.site} and the sign-in providers — not typed on the shared desktop`;
  }
  return (
    'on the shared desktop you can type only a URL of the site you took it for, a sign-in provider, or the owner\'s account email — ' +
    'never a password or code. Text the human gave you in the chat for this: pass from_human:true. Anything else: finish the sign-in here, then request_login it into your own browser and type there.'
  );
}

const CHROME_CMD = /(?:^|\/)(?:google-chrome(?:-stable|-beta|-unstable)?|chrome|chromium(?:-browser)?|arigami-chrome)$/;

export function checkLaunch(command: string, args: string[]): string | null {
  if (!CHROME_CMD.test(command)) return 'only a browser can be started on the shared desktop';
  if (args.some((a) => /^--(remote-debugging|user-data-dir|load-extension|disable-web-security)/.test(a)))
    return 'the owner\'s browser is started as it is — no debugging port, profile or extension flags';
  return null;
}

/** The lease's site from what the agent passed: a url, a host or a name with a dot. */
export function leaseSite(input: unknown): string | null {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/+/, '')}/`;
  try {
    return siteOf(new URL(url).hostname) || null;
  } catch {
    return null;
  }
}

// ---- host wiring -------------------------------------------------------------------------------------------------

let lease: SharedDesktopLease | null = null;
let deps: Omit<LeaseDeps, 'now'> | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;

/** api.ts hands in how to message a session, how to tell it waits on a human, and how to tell the cockpit. */
export function wire(d: Omit<LeaseDeps, 'now'>): SharedDesktopLease {
  deps = d;
  lease = new SharedDesktopLease({
    now: () => Date.now(),
    notify: (id, text) => deps!.notify(id, text),
    wake: (id, text) => deps!.wake(id, text),
    idle: (id) => deps!.idle(id),
    waitingOnHuman: (id) => deps!.waitingOnHuman(id),
    log: (line) => console.log(`[shared-desktop] ${new Date().toISOString()} ${line}`),
    changed: (st) => {
      deps!.changed?.(st);
      schedule();
    },
  });
  return lease;
}

export function get(): SharedDesktopLease {
  if (!lease) wire({ notify: () => {}, wake: () => true, idle: () => false, waitingOnHuman: () => false });
  return lease!;
}

/** Tick and watch the screen only while there is something to watch. */
function schedule(): void {
  const l = lease;
  if (!l) return;
  if (l.active()) {
    if (!ticker) {
      ticker = setInterval(() => {
        l.tick();
        if (!l.active()) schedule();
      }, 1000);
      ticker.unref?.();
    }
    startWatcher();
  } else {
    if (ticker) clearInterval(ticker);
    ticker = null;
    stopWatcher();
  }
}

// The owner's input is told apart from the agents' by the X server's idle counter (XScreenSaver): every input event
// resets it, XTEST ones included. The agents' input on this display goes through the host (agentInput below), so an
// event later than the last agent action is someone else's — the owner over VNC (or a stray raw xinput).
let agentBusy = 0;
let agentLastEnd = 0;
let watcher: ChildProcess | null = null;
let watcherSince = 0;
const SLACK_MS = 400;

export const XIDLE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'xidle.py');

export async function agentInput<T>(fn: () => Promise<T>): Promise<T> {
  agentBusy++;
  try {
    return await fn();
  } finally {
    agentBusy--;
    agentLastEnd = Date.now();
  }
}

/** One xidle.py line: the idle time and when it was read. Null for anything else. */
export function idleReading(line: string): { idle: number; at: number } | null {
  const m = /^(\d+) (\d+)$/.exec(line.trim());
  return m ? { idle: Number(m[1]), at: Number(m[2]) } : null;
}

/**
 * Pure: is there a NEW input event (later than `seen`, the last one already looked at) that was someone other than an
 * agent? `at` is the clock of the READING, not of the moment the host got to it: a host that was busy for two seconds
 * took the agent's own click for one two seconds newer, and paused the agent for it. The same old event reads again on
 * every poll until the next one — counting it each time kept the agents paused long after the owner had stopped.
 */
export function foreignInput(at: number, idleMs: number, o: { agentBusy: number; agentLastEnd: number; since: number; seen: number }): boolean {
  if (o.agentBusy > 0) return false;
  const lastInput = at - idleMs;
  if (lastInput <= o.seen + JITTER_MS) return false;
  return lastInput > o.agentLastEnd + SLACK_MS && lastInput > o.since;
}

/** The idle reading's own jitter (the poll and the X server's clock disagree by a few ms). */
const JITTER_MS = 50;

let watchDisplay = '';
export function setDisplay(display: string): void {
  watchDisplay = display;
}

function startWatcher(): void {
  if (watcher || !watchDisplay || process.platform !== 'linux' || !fs.existsSync(XIDLE)) return;
  try {
    const p = spawn('python3', [XIDLE, '500'], { env: { ...process.env, DISPLAY: watchDisplay }, stdio: ['ignore', 'pipe', 'ignore'] });
    watcher = p;
    watcherSince = Date.now();
    let seen = 0;
    let buf = '';
    p.stdout!.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const r = idleReading(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (!r || !lease) continue;
        const { idle, at } = r;
        if (foreignInput(at, idle, { agentBusy, agentLastEnd, since: watcherSince, seen })) lease.noteHumanInput();
        seen = Math.max(seen, at - idle);
      }
    });
    p.on('exit', () => {
      if (watcher === p) watcher = null;
    });
  } catch {
    watcher = null;
  }
}

function stopWatcher(): void {
  if (!watcher) return;
  try {
    watcher.kill('SIGTERM');
  } catch {
    /* gone */
  }
  watcher = null;
}
