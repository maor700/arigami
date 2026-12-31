// A session moves to another engine and continues the same conversation (docs/ENGINES.md "Switching the engine of a session").
// The pure half is lib/engine-switch.ts.
import * as claude from './claude.js';
import { cfg, getSession, setClaude, setEngine, setSwitchingEngine, type ClaudeState, type EngineThread, type Session } from './state.js';
import { getAccount, isAvailable, pickSessionAccount } from './accounts.js';
import { cachedUsage } from './usage.js';
import { engineConnected } from './lib/config.js';
import { ENGINE_IDS, engineCan, isEngineId, pickEngine, type EngineId } from './lib/engine-driver.js';
import { PROVIDERS, providerForEngine } from './lib/providers.js';
import { codexCatalogWindows, confirmCodexLimit } from './lib/codex-quota.js';
import { resolveCtxWindow } from './lib/ctx-window.js';
import { digestPrompt, fallbackDigest, planReplay, type ChatEventLike } from './lib/ladder-replay.js';
import { runOneShot } from './lib/oneshot.js';
import * as sandbox from './lib/sandbox.js';
import { OPENING_REQUEST, handoffText, heldMessages, isSwitch, shapeHandoff, sinceCleared, type HandoffShape, type SwitchEvent } from './lib/engine-switch.js';

const SUMMARY_TIMEOUT_MS = 60_000;

const engineOf = (s: Session): EngineId => s.engine || 'claude';
const nameOf = (e: EngineId): string => PROVIDERS[providerForEngine(e)].label;
const chatOf = (id: string): ChatEventLike[] => sinceCleared((claude.getChat(id, 0) || []) as ChatEventLike[]);
const lastOf = (chat: ChatEventLike[], test: (e: ChatEventLike) => boolean): ChatEventLike | undefined => [...chat].reverse().find(test);

const GEMINI_WINDOW = 1_048_576; // every family reports this one, and the catalog may not be read yet
const windowOf = (engine: EngineId, model: string | null): number =>
  engine === 'gemini' ? GEMINI_WINDOW : resolveCtxWindow(model, engine === 'codex' ? codexCatalogWindows() : null).window;

// ---- may it switch ----------------------------------------------------------------

export type RefusalCode = 'unknown-engine' | 'same-engine' | 'switching' | 'working' | 'waiting' | 'not-connected' | 'restricted' | 'asks-first' | 'not-live' | 'not-yours' | 'files-gone';

export class SwitchRefused extends Error {
  status = 409;
  constructor(readonly code: RefusalCode, message: string) {
    super(message);
  }
}

/** Why the conversation of this session cannot move now, to another engine or to another point, or null. */
export function notNow(s: Session): SwitchRefused | null {
  const c = s.claude;
  if (s.switchingEngine) return new SwitchRefused('switching', 'the session is already switching its engine');
  if (s.action || s.credentialRequest || c.screenRequest || (c.setupRequest && !c.setupRequest.signIn) || c.state === 'awaiting-input')
    return new SwitchRefused('waiting', 'a card in this session waits for the owner: answer it first');
  if (c.state !== 'idle' && c.state !== 'dead') return new SwitchRefused('working', 'the agent is working: wait for the end of the turn or stop it');
  return null;
}

/** Why this session cannot run on `engine`, or null. */
function notThere(s: Session, engine: EngineId): SwitchRefused | null {
  const driver = pickEngine({ engine });
  const refused = s.profile ? sandbox.launchRefusal(s, driver) : null;
  if (refused) return new SwitchRefused('restricted', refused);
  if (driver.permissions.kind === 'none' && s.claude.permissionMode !== 'bypassPermissions')
    return new SwitchRefused('asks-first', `this session asks before it acts, and ${nameOf(engine)} cannot ask on this host`);
  if (!engineConnected(engine)) return new SwitchRefused('not-connected', `${nameOf(engine)} is not connected on this host`);
  return null;
}

/** The engine's quota is used up: when it resets (null = not known). Undefined = it has quota, as far as the host knows. */
function quotaOut(engine: EngineId): { resetAt: string | null } | undefined {
  const account = getAccount(pickSessionAccount(providerForEngine(engine)));
  if (!account) return undefined;
  if (!isAvailable(account)) return { resetAt: account.quarantineUntil };
  const usage = cachedUsage(account.id);
  if (usage?.extra) return undefined; // paid extra usage continues past a full window
  const { verdict, resetAt } = confirmCodexLimit(usage);
  return verdict === 'confirmed' && !(resetAt && Date.parse(resetAt) <= Date.now()) ? { resetAt } : undefined;
}

export interface EngineChoice {
  engine: EngineId;
  status: 'current' | 'ready' | 'no-quota' | 'not-connected' | 'refused';
  code?: RefusalCode;
  reason?: string;
  resetAt?: string | null;
  /** It ran this session before and continues its own conversation. */
  returns: boolean;
  can: ReturnType<typeof engineCan>;
}

/** What the cockpit's engine menu shows for this session. */
export function engineChoices(id: string): { engines: EngineChoice[]; blocked: { code: RefusalCode; reason: string } | null; lastTurns: number } {
  const s = getSession(id)!;
  const blocked = notNow(s);
  return {
    blocked: blocked && { code: blocked.code, reason: blocked.message },
    lastTurns: claude.ladderTailTurns(),
    engines: ENGINE_IDS.map((engine) => {
      const base = { engine, returns: !!s.engineThreads?.[engine] && engine !== engineOf(s), can: engineCan(engine) };
      if (engine === engineOf(s)) return { ...base, status: 'current' };
      const no = notThere(s, engine);
      if (no) return { ...base, status: no.code === 'not-connected' ? 'not-connected' : 'refused', code: no.code, reason: no.message };
      const out = quotaOut(engine);
      return out ? { ...base, status: 'no-quota', resetAt: out.resetAt } : { ...base, status: 'ready' };
    }),
  };
}

// ---- what is kept of the engine that is left ---------------------------------------------

/** The conversation to come back to. One that never finished a turn since the last switch did not take the handoff in, so it is not kept. */
function threadToKeep(s: Session, chat: ChatEventLike[]): EngineThread | undefined {
  const earlier = s.engineThreads?.[engineOf(s)];
  const since = lastOf(chat, isSwitch)?.seq || 0;
  const answered = chat.some((e) => (e.seq || 0) > since && (e.kind === 'assistant-text' || (e.kind === 'result' && !e.isError)));
  if (!answered || !s.claude.sessionId || s.claude.startsFrom) return earlier;
  // A model-ladder step down left the full history in an earlier conversation. That one is worth more than its digest.
  const ladder = s.claude.ladderReplay;
  if (ladder?.mode === 'compact' && ladder.originalSessionId) {
    const at = Date.parse(ladder.at);
    return { conversationId: ladder.originalSessionId, uptoSeq: lastOf(chat, (e) => Number(e.ts) <= at)?.seq || 0 };
  }
  return { conversationId: s.claude.sessionId, uptoSeq: claude.chatSeq(s.id) };
}

function permissionModeOn(engine: EngineId, mode: string): string {
  return engine === 'codex' && mode !== 'bypassPermissions' ? 'default' : mode; // Codex has no accept-edits or plan mode: it asks
}

/** The `claude` state on the new engine. What belongs to the former one (model, account, usage, capabilities, MCP health) does not come along. */
function stateOn(s: Session, engine: EngineId, pick: { model: string | null; effort: string | null; conversationId: string | null }): ClaudeState {
  const claudeState: ClaudeState & { acpSessions?: string[] } = {
    sessionId: pick.conversationId,
    state: 'idle',
    permissionMode: permissionModeOn(engine, s.claude.permissionMode),
    accountId: pickSessionAccount(providerForEngine(engine)) || null,
    modelChoice: pick.model,
    effort: null,
    autoCompactPct: s.claude.autoCompactPct ?? null,
  };
  if (claudeState.autoCompactPct) claudeState.autoCompactTokens = Math.round(windowOf(engine, pick.model) * (claudeState.autoCompactPct / 100));
  const { acpSessions } = s.claude as { acpSessions?: string[] };
  if (acpSessions) claudeState.acpSessions = acpSessions; // deleting the session deletes these conversations
  if (pick.effort && pickEngine({ engine }).effortLevels({ ...s, engine, claude: claudeState }).includes(pick.effort)) claudeState.effort = pick.effort;
  return claudeState;
}

// ---- the switch --------------------------------------------------------------------------

async function summaryOf(s: Session, shape: HandoffShape, from: EngineId, to: EngineId): Promise<{ text: string; ok: boolean }> {
  try {
    // On the engine the session moves to: the former one may be out of quota.
    const text = await runOneShot(digestPrompt(shape.summarySource, { from: nameOf(from), to: nameOf(to), newEngine: true }), {
      ...claude.restrictedText(s.id, to),
      engine: to,
      account: pickSessionAccount(providerForEngine(to)),
      timeoutMs: SUMMARY_TIMEOUT_MS,
      tag: 'engine-switch',
    });
    if (text.trim()) return { text, ok: true };
  } catch (e) {
    console.error('[engine-switch] no summary:', (e as Error)?.message || e);
  }
  return { text: fallbackDigest(shape.head), ok: false };
}

/** Moves the session to `engine`. Throws SwitchRefused, or the reason the new engine did not start; the session then stays where it was. */
export async function switchEngine(id: string, req: { engine: unknown; model?: unknown }): Promise<Session> {
  const s = getSession(id);
  if (!s) throw Object.assign(new Error(`no such session: ${id}`), { status: 404 });
  const { engine: to } = req;
  if (!isEngineId(to)) throw new SwitchRefused('unknown-engine', `engine must be one of ${ENGINE_IDS.join(', ')}`);
  if (to === engineOf(s)) throw new SwitchRefused('same-engine', `the session already runs on ${nameOf(to)}`);
  const refused = notNow(s) || notThere(s, to);
  if (refused) throw refused;

  heldMessages.set(id, []);
  setSwitchingEngine(id, to);
  try {
    return await moveTo(s, to, typeof req.model === 'string' && req.model ? req.model : null);
  } finally {
    const held = heldMessages.get(id) || [];
    heldMessages.delete(id);
    if (getSession(id)) {
      setSwitchingEngine(id, null);
      for (const send of held) {
        try { send(); } catch (e) { claude.appendChat(id, { kind: 'error', text: (e as Error).message, isError: true }); }
      }
    }
  }
}

async function moveTo(s: Session, to: EngineId, model: string | null): Promise<Session> {
  const { id } = s;
  const from = engineOf(s);
  const chat = chatOf(id);
  const left = lastOf(chat, (e) => isSwitch(e) && e.from === to) as SwitchEvent | undefined;
  const pickedModel = model === 'default' ? null : model || left?.fromModel || (to === 'claude' ? cfg.defaultModel : null) || null;
  // Effort levels are the engine's own, so a first move starts on the default of the new one.
  const effort = left ? left.fromEffort : (to === 'claude' && cfg.defaultEffort) || null;

  let thread = engineCan(to).resume ? s.engineThreads?.[to] : undefined;
  // A conversation larger than the picked model's window ends on its first turn, so that model starts from the summary.
  if (thread && planReplay({ estTokens: left?.fromTokens || 0, targetWindow: windowOf(to, pickedModel) }).mode === 'compact') thread = undefined;

  const tailTurns = claude.ladderTailTurns();
  const shape = shapeHandoff(chat.filter((e) => (e.seq || 0) > (thread?.uptoSeq || 0)), tailTurns);
  const summary = shape?.head.length ? await summaryOf(s, shape, from, to) : null;

  if (getSession(id) !== s || s.archived) throw Object.assign(new Error('the session was closed during the switch'), { status: 409 });
  const changed = notThere(s, to);
  if (changed) throw changed;

  const before = { engine: from, claude: s.claude, engineThreads: s.engineThreads };
  const kept = threadToKeep(s, chat);
  const fromTokens = s.claude.ladderReplay?.mode === 'compact' ? s.claude.ladderReplay.estTokens : claude.conversationTokens(id);

  claude.kill(id);
  setEngine(id, {
    engine: to,
    claude: stateOn(s, to, { model: pickedModel, effort, conversationId: thread?.conversationId || null }),
    engineThreads: { ...s.engineThreads, ...(kept ? { [from]: kept } : {}) },
  });
  let proc;
  try {
    proc = claude.ensureRunning(id);
    if (!proc) throw new Error(`${nameOf(to)} did not start`);
  } catch (e) {
    setEngine(id, { ...before, claude: { ...before.claude, state: 'idle' } });
    throw Object.assign(new Error((e as Error).message), { status: 409 });
  }

  claude.appendChat(id, {
    kind: 'engine-switch',
    from,
    to,
    returns: !!thread,
    lastTurns: shape?.lastTurns || 0,
    summary: !!summary,
    fromModel: before.claude.modelDowngradedFrom || before.claude.modelChoice || null,
    fromEffort: before.claude.effort || null,
    fromTokens,
  });
  import('./api.js').then((a) => a.closeSignInCard(id, 'skipped')).catch(() => {});
  if (summary && !summary.ok) claude.appendChat(id, { kind: 'system', text: `⤷ ${nameOf(to)} could not write a summary. It got the list of your messages instead.` });
  if (!shape) return s;

  const names = { from: nameOf(from), to: nameOf(to) };
  proc.preamble = handoffText({ ...names, returns: !!thread, summary: summary?.text || null, lastText: shape.lastText });
  if (thread) {
    // Without its own conversation the engine needs the whole handoff. No time for a model's summary here: its first message is already due.
    proc.resumeLost = () => {
      const all = shapeHandoff(chat, tailTurns);
      return all ? handoffText({ ...names, returns: false, summary: all.head.length ? fallbackDigest(all.head) : null, lastText: all.lastText }) : '';
    };
  }
  if (!heldMessages.get(id)?.length) {
    try {
      claude.sendMessage(id, OPENING_REQUEST, [], { hidden: true });
    } catch (e) {
      // A spent daily budget, for example. The handoff stays in front of the next message.
      console.warn('[engine-switch] no opening turn:', (e as Error).message);
    }
  }
  return s;
}
