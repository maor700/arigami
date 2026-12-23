// states.json: how each session state looks, and the states the owner added. What a state means, and which one wins, is in session-state.ts.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ARIGAMI_DIR } from './lib/instance.js';
import { STATE_ORDER, needsOwner, type StateGroup, type StateName } from './session-state.js';

export interface State {
  id: string;
  /** Empty for a system state the owner did not rename: the cockpit has the word in the reader's language. */
  name: string;
  icon: string;
  color: string;
  hidden?: boolean;
  group: StateGroup;
  /** The owner's own states only: the sentence that tells the agent when to declare it. */
  when?: string;
}

export const ICONS = ['screen', 'ask', 'approve', 'merge', 'fail', 'work', 'wait', 'answer', 'done', 'clock', 'pause', 'eye', 'send', 'phone', 'user', 'flag', 'star'] as const;
export const COLORS = ['ask', 'approve', 'merge', 'fail', 'work', 'done', 'wait'] as const;
export const MAX_OWN = 20;
const MAX_NAME = 40;
const MAX_WHEN = 200;

type SystemId = Exclude<StateName, 'quiet'>;
const SYSTEM_IDS = STATE_ORDER.filter((s): s is SystemId => s !== 'quiet');
const groupOfSystem = (id: SystemId): StateGroup => (needsOwner(id) ? 'need' : id === 'done' || id === 'finished' ? 'done' : 'progress');
/** "done" is a new answer, and "finished" has the check mark. */
const ICON: Partial<Record<SystemId, string>> = { done: 'answer', finished: 'done' };
const COLOR: Partial<Record<SystemId, string>> = { screen: 'ask', finished: 'done' };
export const SYSTEM: readonly State[] = SYSTEM_IDS.map((id) => ({ id, name: '', icon: ICON[id] || id, color: COLOR[id] || id, group: groupOfSystem(id) }));

export class StateError extends Error {}

const file = (): string => path.join(ARIGAMI_DIR, 'states.json');
const line = (v: unknown, max: number): string => String(v ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, max);
const isGroup = (v: unknown): v is StateGroup => v === 'need' || v === 'progress' || v === 'done';

/** `base` with the fields of `patch` that are there. Throws on a value that is not allowed. */
function apply(base: State, patch: Record<string, unknown>, own: boolean): State {
  const out: State = { ...base };
  if (patch.name !== undefined) out.name = line(patch.name, MAX_NAME);
  if (own && !out.name) throw new StateError('a state needs a name');
  if (patch.icon !== undefined) {
    if (!(ICONS as readonly unknown[]).includes(patch.icon)) throw new StateError(`icon must be one of: ${ICONS.join(', ')}`);
    out.icon = patch.icon as string;
  }
  if (patch.color !== undefined) {
    if (!(COLORS as readonly unknown[]).includes(patch.color)) throw new StateError(`color must be one of: ${COLORS.join(', ')}`);
    out.color = patch.color as string;
  }
  if (own && patch.group !== undefined) {
    if (!isGroup(patch.group)) throw new StateError('group must be one of: need, progress, done');
    out.group = patch.group;
  }
  if (own && patch.when !== undefined) out.when = line(patch.when, MAX_WHEN);
  if (patch.hidden !== undefined) out.hidden = patch.hidden === true;
  if (out.hidden && out.group === 'need') {
    if (patch.hidden === true) throw new StateError('a state that waits for the owner cannot be hidden');
    out.hidden = false;
  }
  if (!out.hidden) delete out.hidden;
  if (!out.when) delete out.when;
  return out;
}

let cache: State[] | null = null;

/** The changed system states and the owner's own. An entry this version cannot read is left out, and the others stay. */
function load(): State[] {
  if (cache) return cache;
  let raw: unknown = null;
  try { raw = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[states] cannot read states.json:', (e as Error).message);
  }
  const out: State[] = [];
  for (const r of Array.isArray((raw as any)?.states) ? (raw as any).states : []) {
    const sys = SYSTEM.find((s) => s.id === r?.id);
    if (!sys && !/^own_[A-Za-z0-9]+$/.test(String(r?.id))) continue;
    try { out.push(apply(sys || { id: String(r.id), name: '', icon: 'clock', color: 'wait', group: 'progress' }, r, !sys)); } catch { /* not usable */ }
  }
  return (cache = out);
}

function store(next: State[]): void {
  fs.mkdirSync(ARIGAMI_DIR, { recursive: true });
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ states: next }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
  cache = next;
}

const isSystem = (id: string): boolean => SYSTEM.some((s) => s.id === id);

/** The system states in their order, then the owner's own in the order they were added. */
export function listStates(): State[] {
  const saved = load();
  return [...SYSTEM.map((s) => saved.find((x) => x.id === s.id) || s), ...saved.filter((x) => !isSystem(x.id))];
}
export const ownStates = (): State[] => load().filter((x) => !isSystem(x.id));
export const groupOf = (id: string): StateGroup | null => ownStates().find((x) => x.id === id)?.group ?? null;

export function addState(input: Record<string, unknown>): State {
  if (ownStates().length >= MAX_OWN) throw new StateError(`at most ${MAX_OWN} states of your own`);
  const s = apply({ id: `own_${randomBytes(6).toString('hex')}`, name: '', icon: 'clock', color: 'wait', group: 'progress' }, input, true);
  store([...load(), s]);
  return s;
}

/** Null when there is no such state. */
export function patchState(id: string, patch: Record<string, unknown>): State | null {
  const cur = listStates().find((s) => s.id === id);
  if (!cur) return null;
  const next = apply(cur, patch, !isSystem(id));
  const saved = load();
  store(saved.some((s) => s.id === id) ? saved.map((s) => (s.id === id ? next : s)) : [...saved, next]);
  return next;
}

/** One of the owner's own is deleted. A system state gets its first look back. */
export function removeState(id: string): boolean {
  if (!listStates().some((s) => s.id === id)) return false;
  store(load().filter((s) => s.id !== id));
  return true;
}

/** Every system state gets its first look back. The owner's own states stay. */
export function resetLooks(): void {
  store(ownStates());
}

/** What the agent is told about the owner's own states ('' when there are none). */
export function describeOwn(): string {
  const own = ownStates();
  if (!own.length) return '';
  return 'The owner also has states of their own. When one of them fits, pass its id as state_id: ' +
    own.map((s) => `${s.id} = "${s.name}"${s.when ? ` (${s.when})` : ''}`).join('; ') + '.';
}
