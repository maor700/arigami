// sections.json: the named parts of the list, in their order. What a section holds is on the items themselves
// (session.sectionId, folder.sectionId), so a deleted item cannot leave a dangling reference here.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ARIGAMI_DIR } from './lib/instance.js';

export type SystemSection = 'team' | 'queue' | 'archive';
export type OpenBy = 'open' | 'closed' | 'last';
export interface Section {
  id: string;
  /** Empty while the owner did not name it: the cockpit has the word in the reader's language. */
  name: string;
  order: number;
  /** How it stands when the cockpit opens. 'last' = as it was left, which each device keeps for itself. */
  openBy: OpenBy;
  /** Filled by the host: agents, waiting tasks, archived sessions. Nothing else can go in, and it cannot be deleted. */
  system?: SystemSection;
}

export const MAX_SECTIONS = 50;
const MAX_NAME = 60;
const OPEN_BY: readonly unknown[] = ['open', 'closed', 'last'];
// In the order the list had before sections, so the first start moves nothing.
const FIRST: readonly Omit<Section, 'order'>[] = [
  { id: 'first', name: '', openBy: 'last' },
  { id: 'team', name: '', openBy: 'open', system: 'team' },
  { id: 'archive', name: '', openBy: 'closed', system: 'archive' },
  { id: 'queue', name: '', openBy: 'last', system: 'queue' },
];
const SYSTEM = FIRST.filter((s) => s.system);

export class SectionError extends Error {}

const file = (): string => path.join(ARIGAMI_DIR, 'sections.json');
const clean = (v: unknown): string => String(v ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, MAX_NAME);
const numbered = (list: readonly Omit<Section, 'order'>[]): Section[] => list.map((s, i) => ({ ...s, order: i }));

let cache: Section[] | null = null;

function load(): Section[] {
  if (cache) return cache;
  let raw: unknown = null;
  try { raw = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[sections] cannot read sections.json:', (e as Error).message);
  }
  const rows: any[] = Array.isArray((raw as any)?.sections) ? (raw as any).sections : [];
  const out: Omit<Section, 'order'>[] = [];
  for (const r of [...rows].sort((a, b) => (Number(a?.order) || 0) - (Number(b?.order) || 0))) {
    const id = String(r?.id || '');
    const system = SYSTEM.find((s) => s.id === id)?.system;
    if (out.some((s) => s.id === id) || (!system && !/^(first|sec_\w+)$/.test(id))) continue;
    out.push({ id, name: clean(r.name), openBy: OPEN_BY.includes(r.openBy) ? r.openBy : 'last', ...(system ? { system } : {}) });
  }
  if (!out.some((s) => !s.system)) out.unshift(FIRST[0]);
  for (const s of SYSTEM) if (!out.some((x) => x.id === s.id)) out.push(s);
  return (cache = numbered(out));
}

function store(next: readonly Omit<Section, 'order'>[]): Section[] {
  const list = numbered(next);
  fs.mkdirSync(ARIGAMI_DIR, { recursive: true });
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ sections: list }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
  return (cache = list);
}

export const listSections = (): Section[] => load();
const ownSections = (): Section[] => load().filter((s) => !s.system);

/** The section an item belongs to. One that is not known any more is the first. */
export const sectionOf = (item: { sectionId?: string | null }): string => {
  const own = ownSections();
  return own.some((s) => s.id === item.sectionId) ? item.sectionId! : own[0].id;
};
/** The id as it is stored on an item: null for one that cannot hold items. */
export const asSectionId = (id: unknown): string | null => ownSections().find((s) => s.id === id)?.id ?? null;

/** `index`: its place among all sections. Default: after the owner's last one. */
export function addSection(input: { name?: unknown; openBy?: unknown; index?: unknown }): Section {
  const name = clean(input.name);
  if (!name) throw new SectionError('a section needs a name');
  const list = load();
  if (list.length >= MAX_SECTIONS) throw new SectionError(`at most ${MAX_SECTIONS} sections`);
  const last = list.map((s) => !s.system).lastIndexOf(true) + 1;
  const at = Number.isInteger(input.index) ? Math.max(0, Math.min(list.length, input.index as number)) : last;
  const id = `sec_${randomBytes(6).toString('hex')}`;
  store([...list.slice(0, at), { id, name, openBy: OPEN_BY.includes(input.openBy) ? (input.openBy as OpenBy) : 'last' }, ...list.slice(at)]);
  return load().find((s) => s.id === id)!;
}

/** Null when there is no such section. An empty name gives the cockpit's own word back, where there is one. */
export function patchSection(id: string, patch: { name?: unknown; openBy?: unknown }): Section | null {
  const cur = load().find((s) => s.id === id);
  if (!cur) return null;
  const name = patch.name === undefined ? cur.name : clean(patch.name);
  if (!name && !FIRST.some((s) => s.id === id)) throw new SectionError('a section needs a name');
  if (patch.openBy !== undefined && !OPEN_BY.includes(patch.openBy)) throw new SectionError('openBy must be open, closed or last');
  store(load().map((s) => (s.id === id ? { ...s, name, openBy: (patch.openBy as OpenBy) ?? s.openBy } : s)));
  return load().find((s) => s.id === id)!;
}

/** Only the heading goes. state.ts moves what was in it. */
export function removeSection(id: string): boolean {
  const cur = load().find((s) => s.id === id);
  if (!cur) return false;
  if (cur.system) throw new SectionError('a section of the host cannot be deleted');
  if (ownSections().length < 2) throw new SectionError('the last section cannot be deleted');
  store(load().filter((s) => s.id !== id));
  return true;
}

/** Sections that are not named keep their place after the ones that are. */
export function orderSections(ids: readonly unknown[]): Section[] {
  const rank = new Map(ids.map((id, i) => [String(id), i]));
  return store([...load()].sort((a, b) => (rank.get(a.id) ?? ids.length) - (rank.get(b.id) ?? ids.length)));
}
