// What the host knows about a live session that has no place on its record: it is gone or rebuilt after a restart.
// state.ts reads it to compute the state, the modules that see the event write it.
import type { ErrorClass } from './supervisor.js';

export interface LiveFacts {
  turnStartedAt?: string | null;
  /** The error that ended the last turn. */
  error?: { cls: ErrorClass; at: string } | null;
  /** The request the engine waits on. Read only while claude.state is 'awaiting-input', so nobody has to clear it. */
  permission?: { tool: string; at: string; subagent?: { id: string; title: string } } | null;
  accountsExhausted?: boolean;
  budgetExceeded?: boolean;
  /** The state at the last sweep: time alone can change it. */
  swept?: string;
  /** What the last look at the approval said: does it still cover the work, and who is left. */
  approval?: { current: boolean; open: boolean; reviewers: boolean } | null;
}

const facts = new Map<string, LiveFacts>();
const NONE: LiveFacts = {};

export const factsOf = (id: string): LiveFacts => facts.get(id) || NONE;
export const forgetFacts = (id: string): void => void facts.delete(id);

/** Returns whether anything changed. */
export function noteFacts(id: string, patch: LiveFacts): boolean {
  const cur = factsOf(id);
  const changed = Object.entries(patch).some(([k, v]) => JSON.stringify((cur as any)[k] ?? null) !== JSON.stringify(v ?? null));
  if (changed) facts.set(id, { ...cur, ...patch });
  return changed;
}
