// Host-side caps for RESTRICTED sessions (a loop that burns model quota). A profile's `limits`:
//
//   concurrent  sessions of that profile (by name) working at once, host-wide. A turn that would go over waits in
//               a host queue and starts when a slot frees — nothing is dropped, nothing runs beyond the cap.
//   spendUsd    model spend of one session TREE (the top restricted session and every descendant): claude's own
//               `total_cost_usd` at each turn end, plus a conservative estimate from the token usage streamed while a
//               turn is still running (so one endless turn cannot run past the cap unseen).
//   tokens      the same for engines that report no cost (codex): tokens of the whole tree.
//
// Going over a spend cap trips the tree: every session in it gets a `budget` error line in its chat, working ones
// are interrupted (killed if they keep going), queued turns are dropped, every further turn is refused (429), and
// the owner is alerted (notify: Web Push / the configured channels) — once per tree.
//
// Full sessions never reach any of this: every entry point returns at once for a session without a profile.
// The meters live in memory (a host restart starts them at zero); the alert is also one JSON line in
// $ARIGAMI_DIR/profile-limits.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import { ARIGAMI_DIR } from './lib/instance.js';
import type { ProfileLimits, SessionProfile } from './session-profile.js';

type S = { id: string; engine?: string; archived?: boolean; title?: string; metadata?: Record<string, unknown> | null; profile?: SessionProfile | null; claude?: { state?: string; model?: string | null; modelChoice?: string | null } | null };

export interface LimitsDeps {
  getSession(id: string): S | null;
  listSessions(): S[];
  /** Start a turn that was queued (claude.sendMessage with the gate already passed). */
  send(id: string, text: string, attachments: unknown[], opts: Record<string, unknown>): void;
  interrupt(id: string): void;
  kill(id: string): void;
  appendChat(id: string, ev: Record<string, unknown>): void;
  notify(p: { title: string; body: string; tag?: string; sessionId?: string }): void;
  /** Is the restricted session's own repo ready (lib/restricted-repo.ts readiness)? Pending → the turn waits here. */
  prepare?(id: string): { ready: true } | { pending: string } | { error: string };
  /** Keep a queued turn on disk (a pending prompt of the session) until it is sent or dropped; answers its id. */
  keep?(id: string, text: string, attachments: unknown[], opts: Record<string, unknown>): string | null;
  kept?(id: string, promptId: string): boolean;
  unkeep?(id: string, promptId: string): void;
}
let deps: LimitsDeps | null = null;
export const wire = (d: LimitsDeps) => { deps = d; };

/**
 * Per-million-token USD for the in-turn estimate, by model family (list prices, rounded up). An unknown model is priced
 * as the dearest family, so the estimate errs on the side of stopping early; the engine's own figure replaces it at
 * every turn end, so the estimate only ever covers the turn still running.
 */
export const EST_PRICES: Record<string, { input: number; output: number; cacheCreation: number; cacheRead: number }> = {
  haiku: { input: 1, output: 5, cacheCreation: 1.25, cacheRead: 0.1 },
  sonnet: { input: 3, output: 15, cacheCreation: 3.75, cacheRead: 0.3 },
  opus: { input: 5, output: 25, cacheCreation: 6.25, cacheRead: 0.5 },
  unknown: { input: 15, output: 75, cacheCreation: 18.75, cacheRead: 1.5 },
};
export const priceFor = (model: string | null | undefined) => {
  const m = String(model || '').toLowerCase();
  return EST_PRICES[['haiku', 'sonnet', 'opus'].find((f) => m.includes(f)) || 'unknown'];
};

/** `proc`: the engine process `est`, `lastTotal` and `msg` are about. `up`: the session and its restricted ancestors, kept
 *  here so that what it spent stays counted when it is deleted. */
interface Meter { proc?: number; up: string[]; usd: number; est: number; tokens: number; lastTotal: number; msg: { id: string; tokens: number; est: number } | null }
const meters = new Map<string, Meter>();
const tripped = new Map<string, { at: number; why: string }>();
interface Queued { id: string; text: string; attachments: unknown[]; opts: Record<string, unknown>; at: number; /** its pending prompt */ prompt?: string | null }
const queue: Queued[] = [];
const announced = new Set<string>();
let drainTimer: ReturnType<typeof setInterval> | null = null;

/** `proc` given and not the one before: a new process, whose running total starts at 0. What the old one had not billed yet stays. */
const meter = (id: string, proc?: number): Meter => {
  let m = meters.get(id);
  if (!m) meters.set(id, (m = { up: [id], usd: 0, est: 0, tokens: 0, lastTotal: 0, msg: null }));
  if (proc !== undefined && proc !== m.proc) {
    m.usd += m.est;
    Object.assign(m, { proc, est: 0, lastTotal: 0, msg: null });
  }
  return m;
};

/** The top restricted session above `s` (itself when its parent is not restricted or gone). */
export function rootOf(s: S, get: (id: string) => S | null): string {
  let cur = s;
  const seen = new Set<string>([s.id]);
  for (;;) {
    const pid = cur.profile?.parent;
    if (!pid || seen.has(pid)) return cur.id;
    const p = get(pid);
    if (!p?.profile) return cur.id;
    seen.add(pid);
    cur = p;
  }
}

/** Every session whose root is `root` (archived ones too: their spend counts). */
export function treeOf(root: string, all: S[], get: (id: string) => S | null): S[] {
  return all.filter((s) => s.profile && rootOf(s, get) === root);
}

export function estimateUsd(u: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }, model?: string | null): number {
  const p = priceFor(model);
  return ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output +
    (u.cache_creation_input_tokens || 0) * p.cacheCreation + (u.cache_read_input_tokens || 0) * p.cacheRead) / 1e6;
}

function spentUnder(top: string): { usd: number; tokens: number } {
  let usd = 0, tokens = 0;
  for (const m of meters.values()) if (m.up.includes(top)) { usd += m.usd + m.est; tokens += m.tokens; }
  return { usd, tokens };
}

function spendOf(root: string): { usd: number; tokens: number; sessions: number } {
  const d = deps!;
  const tree = treeOf(root, d.listSessions(), d.getSession);
  return { ...spentUnder(root), sessions: tree.length };
}

function capsOf(root: string): ProfileLimits | undefined {
  return deps?.getSession(root)?.profile?.limits;
}

/** `s` and its restricted ancestors, nearest first (the chain the host recorded; a Full parent ends it). */
function chainOf(s: S, get: (id: string) => S | null): S[] {
  const out: S[] = [s];
  const seen = new Set<string>([s.id]);
  for (let cur = s; ; ) {
    const pid = cur.profile?.parent;
    if (!pid || seen.has(pid)) return out;
    const p = get(pid);
    if (!p?.profile) return out;
    seen.add(pid);
    out.push((cur = p));
  }
}

/** Sessions at or below `top` (by the host-recorded parent chain). */
function subtreeOf(top: string): S[] {
  const d = deps!;
  return d.listSessions().filter((x) => x.profile && chainOf(x, d.getSession).some((a) => a.id === top));
}

/**
 * Every restricted ancestor that carries a spend cap (the session itself included) caps its own subtree — a child
 * that narrowed its parent's cap is held to its own, and can never escape the parent's.
 */
function check(id: string): void {
  if (!deps) return;
  const s = deps.getSession(id);
  if (!s?.profile) return;
  // top first: a trip there covers every subtree below it (one alert, not one per inherited copy of the cap)
  for (const a of chainOf(s, deps.getSession).reverse()) {
    if (tripped.has(a.id)) return;
    const caps = a.profile?.limits;
    if (!caps?.spendUsd && !caps?.tokens) continue;
    const tree = subtreeOf(a.id);
    const { usd, tokens } = spentUnder(a.id);
    const over = caps.spendUsd && usd >= caps.spendUsd ? `spend ~$${usd.toFixed(2)} ≥ cap $${caps.spendUsd}` : caps.tokens && tokens >= caps.tokens ? `${tokens} tokens ≥ cap ${caps.tokens}` : null;
    if (over) return trip(a.id, over, tree.length);
  }
}

function trip(root: string, why: string, sessions: number): void {
  const d = deps!;
  tripped.set(root, { at: Date.now(), why });
  const rootS = d.getSession(root);
  const profile = rootS?.profile?.name || 'restricted';
  const line = `[host] spend cap reached for this restricted session tree (profile "${profile}"): ${why}. Every session in it is stopped; further turns are refused.`;
  const tree = subtreeOf(root);
  const inTree = new Set(tree.map((x) => x.id));
  for (let i = queue.length - 1; i >= 0; i--) if (inTree.has(queue[i].id)) take(i);
  for (const s of tree) {
    try { d.appendChat(s.id, { kind: 'error', text: line, isError: true, budget: true }); } catch {}
    if (s.claude?.state === 'working') {
      try { d.interrupt(s.id); } catch {}
      // an engine that keeps going after the interrupt is stopped outright
      setTimeout(() => { try { if (d.getSession(s.id)?.claude?.state === 'working') d.kill(s.id); } catch {} }, 15_000).unref?.();
    }
  }
  const alert = { ts: new Date().toISOString(), kind: 'spend-cap', root, profile, why, sessions };
  try { fs.appendFileSync(path.join(ARIGAMI_DIR, 'profile-limits.jsonl'), JSON.stringify(alert) + '\n'); } catch {}
  console.warn(`[limits] spend cap tripped: tree ${root} (profile ${profile}, ${sessions} session(s)): ${why}`);
  try { d.notify({ title: 'Restricted sessions stopped: spend cap', body: `${rootS?.title || root} (profile ${profile}): ${why}. ${sessions} session(s) stopped.`, tag: `spend-cap-${root}`, sessionId: root }); } catch {}
  // The session that started the tree, when it is not restricted itself (a person's / a controller's Full session),
  // gets the alert in its own chat too — as a line, not a turn.
  const starter = (rootS?.profile?.parent as string | null) || (typeof rootS?.metadata?.master === 'string' ? (rootS.metadata.master as string) : null);
  const st = starter ? d.getSession(starter) : null;
  if (st && !st.profile) {
    try { d.appendChat(st.id, { kind: 'error', text: `[host] alert: the restricted session tree "${rootS?.title || root}" (profile ${profile}) hit its spend cap — ${why}. ${sessions} session(s) stopped.`, isError: true, budget: true, alert: 'spend-cap', root }); } catch {}
  }
}


// ---- the engine hooks (claude.js noteTurnUsage / recordTurn — every engine) ---------------------------------------

/**
 * One assistant message's usage (streamed while the turn runs). Claude repeats a message's usage on every content
 * block of it (same message id): a repeat REPLACES that message's previous figures instead of adding to them.
 */
export function noteUsage(id: string, u: Record<string, number> | null | undefined, messageId?: string | null, proc?: number): void {
  if (!deps || !u) return;
  const s = deps.getSession(id);
  if (!s?.profile) return;
  const m = meter(id, proc);
  m.up = [...new Set([...m.up, ...chainOf(s, deps.getSession).map((a) => a.id)])];
  const tokens = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  // an engine that reports no cost (codex) is capped by tokens only — its usage is not priced against spendUsd
  const est = s.engine !== 'codex' ? estimateUsd(u, s.claude?.model || s.claude?.modelChoice) : 0;
  if (messageId && m.msg?.id === messageId) {
    m.tokens -= m.msg.tokens;
    m.est = Math.max(0, m.est - m.msg.est);
  }
  m.tokens += tokens;
  m.est += est;
  m.msg = messageId ? { id: messageId, tokens, est } : null;
  check(id);
}

/** A turn's end. `totalCostUsd` = the engine process's running total (claude), null when it reports none (codex). */
export function noteResult(id: string, totalCostUsd: number | null | undefined, proc?: number): void {
  if (!deps) return;
  const s = deps.getSession(id);
  if (!s?.profile) return;
  const m = meter(id, proc);
  m.up = [...new Set([...m.up, ...chainOf(s, deps.getSession).map((a) => a.id)])];
  if (typeof totalCostUsd === 'number' && Number.isFinite(totalCostUsd)) {
    const delta = totalCostUsd >= m.lastTotal ? totalCostUsd - m.lastTotal : totalCostUsd; // lower = a new process
    m.lastTotal = totalCostUsd;
    m.usd += delta;
    m.est = 0; // the engine's figure covers everything up to here
    m.msg = null;
  }
  check(id);
}

// ---- the turn gate (claude.js sendMessage) -------------------------------------------------------------------------

/** The concurrency bucket: the profile name at the top of the session's restricted chain. */
function bucketOf(s: S): string {
  const c = chainOf(s, deps!.getSession);
  return c[c.length - 1].profile?.name || 'restricted';
}

export type Admit = { ok: true } | { ok: false; queued: true; note: string } | { ok: false; queued: false; error: Error & { status?: number; budget?: unknown } };

/** May a new turn of `id` start now? Full sessions: always. */
export function admit(id: string): Admit {
  if (!deps) return { ok: true };
  const s = deps.getSession(id);
  if (!s?.profile) return { ok: true };
  // its own repo first (a restricted session never works in a shared .git): the turn waits in this queue until it exists
  const prep = deps.prepare?.(id);
  if (prep && 'pending' in prep) return { ok: false, queued: true, note: prep.pending };
  if (prep && 'error' in prep) return { ok: false, queued: false, error: Object.assign(new Error(prep.error), { status: 409 }) };
  const chain = chainOf(s, deps.getSession);
  const hit = chain.find((a) => tripped.has(a.id));
  if (hit) {
    const t = tripped.get(hit.id)!;
    const err = Object.assign(new Error(`restricted session tree stopped by its spend cap (${t.why}); no further turns`), { status: 429, budget: { root: hit.id, why: t.why } });
    return { ok: false, queued: false, error: err };
  }
  const cap = s.profile.limits?.concurrent;
  if (!cap || s.claude?.state === 'working') return { ok: true }; // already counted: a mid-turn message adds no slot
  // The bucket is the profile at the TOP of the tree: a child cannot leave it by naming its own (inline) profile.
  const bucket = bucketOf(s);
  const working = deps.listSessions().filter((x) => x.id !== id && !x.archived && x.profile && x.claude?.state === 'working' && bucketOf(x) === bucket).length;
  if (working < cap) return { ok: true };
  return { ok: false, queued: true, note: `[host] waiting for a free slot: ${working} session(s) of profile "${bucket}" are working (cap ${cap}). This turn starts by itself when one finishes.` };
}

export function enqueue(id: string, text: string, attachments: unknown[], opts: Record<string, unknown>, note: string): void {
  // on disk before the caller's 200: a host that restarts meanwhile still has it (restore)
  push({ id, text, attachments, opts, at: Date.now(), prompt: deps?.keep?.(id, text, attachments, opts) });
  try { deps?.appendChat(id, { kind: 'system', text: note }); } catch {}
  const s = deps?.getSession(id);
  if (s?.profile && !announced.has(s.profile.name)) {
    announced.add(s.profile.name);
    console.warn(`[limits] profile ${s.profile.name}: concurrency cap reached, turns are queued`);
  }
}

function push(q: Queued): void {
  queue.push(q);
  if (!drainTimer) drainTimer = setInterval(drain, 2_000);
  (drainTimer as { unref?: () => void }).unref?.();
}

/** Out of the queue, and off the disk. */
function take(i: number): Queued {
  const [q] = queue.splice(i, 1);
  if (q.prompt) try { deps?.unkeep?.(q.id, q.prompt); } catch {}
  return q;
}

/** Boot: a turn the previous run had queued, from its session's record. */
export function restore(id: string, prompt: string, text: string, attachments: unknown[], opts: Record<string, unknown>): void {
  if (!queue.some((q) => q.prompt === prompt)) push({ id, text, attachments, opts, at: Date.now(), prompt });
}

/** A message the host took and cannot deliver: the chat shows it, and why. */
function dropped(q: { id: string; text: string }, why: string): void {
  console.error('[limits] queued turn failed:', why);
  try {
    deps?.appendChat(q.id, { kind: 'user', text: q.text });
    deps?.appendChat(q.id, { kind: 'error', text: `not delivered: ${why}` });
  } catch {}
}

/** Start queued turns whose slot has freed (FIFO). */
export function drain(): void {
  if (!deps) return;
  for (let i = 0; i < queue.length; ) {
    const q = queue[i];
    const s = deps.getSession(q.id);
    if (!s || s.archived) { take(i); continue; }
    if (q.prompt && deps.kept && !deps.kept(q.id, q.prompt)) { take(i); continue; } // removed by a person meanwhile
    const a = admit(q.id);
    if (a.ok) {
      queue.splice(i, 1); // (send may come back here)
      try { deps.send(q.id, q.text, q.attachments, { ...q.opts, admitted: true, saved: true }); } catch (e) { dropped(q, (e as Error).message); }
      if (q.prompt) try { deps.unkeep?.(q.id, q.prompt); } catch {} // only now: until it was sent it is on disk
      continue;
    }
    if (!a.queued) { take(i); dropped(q, a.error.message); continue; } // tripped meanwhile, or its own place could not be made
    i++;
  }
  if (!queue.length && drainTimer) { clearInterval(drainTimer); drainTimer = null; }
}

/** Did a spend cap stop this session or one above it? */
export function stopped(id: string): boolean {
  const s = deps?.getSession(id);
  return !!s?.profile && chainOf(s, deps!.getSession).some((a) => tripped.has(a.id));
}

/** Model use outside the session's own turns (its name and summary). It counts toward the same caps. */
export function noteExtra(id: string, u: { usd?: number; tokens?: number }): void {
  const s = deps?.getSession(id);
  if (!s?.profile) return;
  const m = meter(id);
  m.up = [...new Set([...m.up, ...chainOf(s, deps!.getSession).map((a) => a.id)])];
  m.usd += u.usd || 0;
  m.tokens += u.tokens || 0;
  check(id);
}

/** For GET /__api/sessions/<id>/policy (restricted sessions only). */
export function usageOf(id: string) {
  if (!deps) return null;
  const s = deps.getSession(id);
  if (!s?.profile) return null;
  const root = rootOf(s, deps.getSession);
  const sp = spendOf(root);
  return { root, caps: capsOf(root) || null, treeUsd: Math.round(sp.usd * 1e4) / 1e4, treeTokens: sp.tokens, sessions: sp.sessions, tripped: tripped.get(root) || null, queued: queue.filter((q) => q.id === id).length };
}

/** Test hook. */
export function _reset(): void {
  meters.clear(); tripped.clear(); queue.length = 0; announced.clear();
  if (drainTimer) { clearInterval(drainTimer); drainTimer = null; }
}
