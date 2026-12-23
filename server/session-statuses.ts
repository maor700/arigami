// The statuses on a session that do not come from its agent: the pull request on GitHub, and what an extension reports. Each
// source declares its statuses first, and then sets one of them on a session. The cockpit draws them, a source never does.
import type { PrStatus } from './lib/pr-stage.js';

export const STATUS_COLORS = ['dim', 'ok', 'warn', 'err', 'info', 'violet'] as const;
export type StatusColor = (typeof STATUS_COLORS)[number];

export interface StatusDef {
  id: string;
  name: { en: string; he?: string };
  /** The address of an SVG. null: the cockpit has its own drawing for this source. */
  icon: string | null;
  color: StatusColor;
  /** 0 to 100. The list shows the icon of the highest one. */
  priority: number;
}

export interface StatusInput {
  id: string;
  text?: string;
  url?: string;
  /** When it began. Without it, the time of the first call that sets this id. */
  at?: string;
  /** Only the GitHub source has it. */
  pr?: PrStatus;
  /**
   * true: nothing is left but a merge, and it is the owner's to do, so the session waits for them. false: not now, and an approval
   * in the cockpit does not change that. Absent: the source does not know. An extension cannot say it.
   */
  mergeReady?: boolean;
}
export type StoredStatus = StatusInput & { at: string };
export type SessionStatus = StoredStatus & { source: string; title: string } & Omit<StatusDef, 'id'>;

export const GITHUB = 'github';
export const extSource = (name: string): string => `ext:${name}`;
export const DEFAULT_PRIORITY = 50;

const def = (id: PrStatus['stage'], en: string, he: string, color: StatusColor, priority: number): StatusDef => ({ id, name: { en, he }, icon: null, color, priority });
const GITHUB_STATUSES: StatusDef[] = [
  def('draft', 'Draft', 'טיוטה', 'dim', 30),
  def('opened', 'Opened', 'נפתח', 'dim', 30),
  def('review', 'Review requested', 'התבקשה סקירה', 'warn', 40),
  def('changes', 'Changes requested', 'התבקשו שינויים', 'err', 60),
  def('rereview', 'Review requested again', 'התבקשה סקירה חוזרת', 'warn', 40),
  def('approved', 'Approved', 'אושר', 'ok', 60),
  def('merged', 'Merged', 'מוזג', 'violet', 20),
  def('closed', 'Closed', 'נסגר', 'err', 20),
];

interface Source { title: string; defs: StatusDef[] }
const sources = new Map<string, Source>([[GITHUB, { title: 'GitHub', defs: GITHUB_STATUSES }]]);
let changed: (source: string) => void = () => {};
/** state.ts sends the sessions of a source again when what it declares changes. */
export function onSourceChange(fn: (source: string) => void): void { changed = fn; }

/** An empty list, or none, takes the source away. What it set stays on the sessions, for when it comes back. */
export function declareStatuses(source: string, title = '', defs: StatusDef[] = []): void {
  const next = defs.length ? { title, defs } : undefined;
  if (JSON.stringify(sources.get(source)) === JSON.stringify(next)) return;
  if (next) sources.set(source, next);
  else sources.delete(source);
  changed(source);
}

const TEXT_MAX = 120;
const cleanUrl = (u: unknown): string | undefined => {
  const s = typeof u === 'string' ? u.trim() : '';
  if (/^\/(?![/\\])/.test(s)) return s;
  try { return ['http:', 'https:'].includes(new URL(s).protocol) ? s : undefined; } catch { return undefined; }
};

/** What to keep, or null when the source did not declare this status. `had`: the status of the same source until now. */
export function toStore(source: string, input: StatusInput, had?: StoredStatus): StoredStatus | null {
  const id = String(input?.id ?? '');
  if (!sources.get(source)?.defs.some((d) => d.id === id)) return null;
  const text = String(input.text ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, TEXT_MAX);
  const url = cleanUrl(input.url);
  const at = input.at || (had?.id === id ? had.at : new Date().toISOString());
  return { id, ...(text ? { text } : {}), ...(url ? { url } : {}), at, ...(input.pr ? { pr: input.pr } : {}), ...(typeof input.mergeReady === 'boolean' && !source.startsWith('ext:') ? { mergeReady: input.mergeReady } : {}) };
}

/** The statuses of a session as the cockpit gets them, the highest priority first. */
export function statusesForWire(stored: Record<string, StoredStatus> | undefined): SessionStatus[] {
  return Object.entries(stored || {})
    .flatMap(([source, s]) => {
      const from = sources.get(source);
      const d = from?.defs.find((x) => x.id === s.id);
      return from && d ? [{ ...s, source, title: from.title, name: d.name, icon: d.icon, color: d.color, priority: d.priority }] : [];
    })
    .sort((a, b) => b.priority - a.priority || Number(b.source === GITHUB) - Number(a.source === GITHUB) || a.source.localeCompare(b.source));
}
