// /__api/session-profiles/* — the Permissions page's routes (docs/SECURITY.md § Restricted sessions). Writing a policy,
// activating a script and applying a profile are an admin PERSON's alone; a Full session may hand in a script DRAFT.
import fs from 'node:fs';
import path from 'node:path';
import * as profiles from './session-profile.js';
import * as state from './state.js';
import * as sandbox from './lib/sandbox.js';
import { ARIGAMI_DIR } from './lib/instance.js';
import { ENGINE_IDS, pickEngine } from './lib/engine-driver.js';
import { checkConnection, checkConnections, kindOf, readBlocked, regexRules, type ConnectionPolicy } from './connection-policy.js';

export interface Answer { status: number; body: unknown }
const ok = (body: unknown): Answer => ({ status: 200, body });
const err = (status: number, error: string): Answer => ({ status, body: { error } });

type S = { id: string; title?: string; archived?: boolean; profile?: profiles.SessionProfile };
const live = (): S[] => (state.listSessions({ archived: false }) as unknown as S[]).filter((s) => s.profile);

/** Profile id → the running sessions under it. */
function usage(): Record<string, number> {
  const n: Record<string, number> = {};
  for (const s of live()) for (const id of profiles.refsOf(s.profile)) n[id] = (n[id] || 0) + 1;
  return n;
}

export const overview = () => {
  const { sessions: _own, ...library } = profiles.readStore();
  return {
    builtin: profiles.BUILTIN_PROFILES, ...library, hostRouteGroups: Object.keys(profiles.HOST_ROUTE_GROUPS),
    usage: usage(), sandbox: sandbox.enabled(), engines: ENGINE_IDS.filter((id) => pickEngine({ engine: id }).sandbox),
  };
};

/** Running sessions whose engine does not have all its profile gives now. */
const waiting = async () => {
  const { awaitsRestart } = await import('./claude.js');
  return live().filter((s) => awaitsRestart(s.id)).map((s) => ({ id: s.id, title: s.title }));
};

const restricted = () => new Map((state.listSessions({ archived: true }) as unknown as S[]).filter((s) => s.profile).map((s) => [s.id, s]));

/**
 * Build the profiles of every restricted session again from the store, parents before children (`one`: how that session's
 * is built). A child keeps what it has of its own, beside what its parent HAD, and gets the rest from what its parent has
 * now. Archived sessions too: they may come back.
 */
function reapplyAll(one?: { id: string; build(parent: profiles.SessionProfile | null): profiles.SessionProfile }): number {
  const all = restricted();
  const before = new Map([...all].map(([id, s]) => [id, s.profile!]));
  const copies = profiles.readStore().sessions || {};
  const done = new Set<string>();
  let changed = 0;
  const visit = (s: S) => {
    if (done.has(s.id)) return;
    done.add(s.id);
    const old = s.profile!;
    const parent = all.get(String(old.parent || ''));
    if (parent) visit(parent);
    const now = parent?.profile || null;
    const { changed: _c, stale: _s, ...next } = one?.id === s.id ? one.build(now) : profiles.reapply(old, profiles.ownLayers(old, before.get(String(old.parent || '')) || null), now);
    const copy = copies[s.id];
    const mark = copy ? { changed: true as const, ...(Object.entries(copy.base).some(([id, f]) => profiles.fingerprint(id) !== f) ? { stale: true as const } : {}) } : {};
    const full = { ...next, ...mark };
    if (JSON.stringify(full) === JSON.stringify(old)) return;
    state.setSessionProfile(s.id, full);
    sandbox.refreshPolicy(s.id, full);
    s.profile = full;
    changed++;
  };
  for (const s of all.values()) visit(s);
  return changed;
}

const fail = (status: number, error: string): never => { throw Object.assign(new Error(error), { status }); };
const putCopies = (sessions: Record<string, profiles.SessionCopy>) => { const { profiles: p, attach } = profiles.readStore(); profiles.writeStore({ profiles: p, attach, sessions }); };
const parentOf = (s: S): profiles.SessionProfile | null => (s.profile?.parent ? (state.getSession(s.profile.parent) as unknown as S | null)?.profile || null : null);
const baseOf = (was: profiles.SessionProfile) => Object.fromEntries(profiles.refsOf(was).filter((r) => !r.startsWith('@')).map((r) => [r, profiles.fingerprint(r)]));

/** Change a restricted session's permissions for it alone: it gets a copy of its own, under its parent's as ever. */
export function changeSession(id: string, spec: profiles.ProfileSpec): void {
  const s = state.getSession(id) as unknown as S | null;
  if (!s?.profile) return fail(s ? 409 : 404, s ? 'a Full session stays Full' : 'no such session');
  const have = profiles.readStore().sessions || {};
  const { changed: _c, stale: _s, ...now } = s.profile;
  const was = have[id]?.was || { ...now, layers: profiles.ownLayers(now, parentOf(s)) };
  const clean = profiles.cleanSpec({ ...spec, name: was.name }, 'session');
  putCopies({ ...have, [id]: { spec: { ...clean, connections: clean.connections || {} }, was, base: have[id]?.base || baseOf(was) } });
  reapplyAll({ id, build: (parent) => ({ ...profiles.narrow(parent, profiles.namedProfile(profiles.copyRef(id)), now.parent)!, ...(!parent || parent.named ? { named: true as const } : {}) }) });
}

/** Back to its profiles as they are now (`pick`: to that one). */
function dropCopy(s: S, pick?: string): void {
  const { [s.id]: copy, ...rest } = profiles.readStore().sessions || {};
  const { changed: _c, stale: _s, ...now } = s.profile!;
  if (copy) putCopies(rest);
  const was = copy ? { ...copy.was, parent: now.parent } : now;
  const own = copy ? copy.was.layers : profiles.ownLayers(now, parentOf(s));
  // a profile picked by the owner is a fresh start: nothing it was narrowed by before
  reapplyAll({ id: s.id, build: (parent) => profiles.reapply(pick ? { ...was, named: true } : was, pick ? [] : own, parent, pick) });
}

/** Copies whose session is gone and that no session (a child of it) or trigger still runs under. Called on delete and boot. */
export function sweepCopies(): void {
  if (!state.listSessions({ archived: true }).length) return; // nothing loaded: no ground to drop anything
  const have = profiles.readStore().sessions || {};
  const used = new Set<string>();
  for (const [id, s] of restricted()) { used.add(id); for (const r of profiles.refsOf(s.profile)) if (r.startsWith('@')) used.add(r.slice(1)); }
  for (const v of Object.values(profiles.readStore().attach)) if (typeof v === 'object') for (const r of profiles.refsOf(v)) used.add(r.slice(1));
  const keep = Object.entries(have).filter(([id]) => used.has(id));
  if (keep.length !== Object.keys(have).length) putCopies(Object.fromEntries(keep));
}

/** What the session's own permissions page shows. */
function sessionView(s: S) {
  const copy = profiles.readStore().sessions?.[s.id];
  const parent = parentOf(s);
  const own = copy ? copy.was.layers : profiles.ownLayers(s.profile!, parent);
  const refs = profiles.refsOf({ ...s.profile!, layers: own });
  const from = refs.length === 1 && own.length === 1 && !parent ? refs[0] : null;
  return {
    spec: copy && !parent ? copy.spec : profiles.flatten(s.profile!), name: s.profile!.name, changed: !!copy, stale: !!s.profile!.stale,
    // the one profile it came from, when updating that profile would say the same thing
    from: !from ? null : { id: from, name: profiles.specOf(from)?.name || from, gone: !profiles.specOf(from), builtin: !profiles.readStore().profiles[from] && !!profiles.BUILTIN_PROFILES[from], sessions: usage()[from] || 0 },
    sources: refs, gone: Object.keys(copy?.base || {}).filter((r) => !profiles.specOf(r)), parent: parent ? s.profile!.parent : null,
    mine: [...refs, profiles.copyRef(s.id)],
    blocked: readBlocked(5000).filter((b) => b.session === s.id).slice(0, 50),
  };
}

const DRAFTS = () => path.join(ARIGAMI_DIR, 'script-drafts.json');
type Draft = { id: string; connection: string; tool: string; code: string; note: string; samples: { args: unknown; expect?: 'allow' | 'block' }[]; session: string; at: string };
const readDrafts = (): Draft[] => { try { return JSON.parse(fs.readFileSync(DRAFTS(), 'utf8')); } catch { return []; } };
const writeDrafts = (d: Draft[]) => fs.writeFileSync(DRAFTS(), JSON.stringify(d.slice(-50)), { mode: 0o600 });

/** What a new profile starts from. `open`: everything there is for a session in its sandbox — what is connected now, its own
 *  files, shell and browser, children, its own thread. `untrusted`: for input nobody vouches for. */
function templates(connections: string[]): Record<'open' | 'untrusted', profiles.ProfileSpec> {
  return {
    open: {
      name: '', tools: ['git', 'web', 'publish', 'task_session', 'send_message', 'list_sessions', 'delete_session', 'restart_session'], desktop: 'own', talkTo: ['parent', 'children'], maySpawn: true,
      triggers: 'own-origin', hostRoutes: ['memory'], egress: Object.keys(sandbox.EGRESS_GROUPS), connections: Object.fromEntries(connections.map((c) => [c, {}])),
    },
    untrusted: { ...profiles.BUILTIN_PROFILES.restricted, name: '', connections: {} },
  };
}

/** A policy tried on one call, without a session: the verdict, and why. */
async function tryCall(b: any): Promise<Answer> {
  const { adminConnection } = await import('./lib/mcp-gateway.js');
  const { runScript } = await import('./lib/policy-script.js');
  const name = String(b?.connection || '');
  const policy = checkConnections({ [name]: b?.policy || {} })[name] as ConnectionPolicy;
  const conn = await adminConnection(name);
  const def = conn?.tools.find((t) => t.name === b?.tool);
  if (!conn || !def) return err(404, `no tool ${b?.tool} on ${name}`);
  const v = checkConnection({ layers: [{ name: 'this profile', tools: null, domains: null }] } as any, name, def, b?.args || {}, conn.sends(def.name), policy);
  if (!v.allow) return ok({ ...v, reason: String(v.reason).replace(/ \(profile [^)]*\)$/, '') });
  const codes = [...regexRules(policy, def.name), ...(policy.scripts?.[def.name] ? [policy.scripts[def.name]] : [])];
  for (const code of codes) {
    const r = await runScript(code, { connection: name, tool: def.name, args: b?.args || {} }, b?.session && typeof b.session === 'object' ? b.session : { id: 'sample' }, async (t, a) => {
      const d = conn.tools.find((x) => x.name === t);
      if (!d || kindOf(policy, d) !== 'read') throw new Error(`lookup: ${t} is not a read tool of ${name}`);
      const text = ((await conn.call(t, a))?.content || []).map((x: any) => x?.text || '').join('');
      try { return JSON.parse(text); } catch { return text; }
    });
    if (!r.allow) return ok({ ...r, cause: 'script' });
  }
  return ok({ allow: true });
}

const LIVE_NOTE = 'what was taken away is off now; what was added (a connection, a tool, a skill, the desktop) reaches a running session at its next restart';

/** `person`: an admin person. `session`: the session a call speaks for, if any. */
export async function handle(sub: string, m: string, who: { person: boolean; session: string | null }, body: () => Promise<any>, q: URLSearchParams): Promise<Answer> {
  try {
    if (!sub && m === 'GET') profiles.readable(); // or its reason
    if (!sub && m === 'GET') return ok({ ...overview(), waiting: who.person ? await waiting() : [] });
    if (sub === 'drafts' && m === 'POST') {
      const s = who.session ? (state.getSession(who.session) as unknown as S) : null;
      if (!who.person && (!s || s.profile)) return err(403, 'a Full session or an admin only');
      const b = await body();
      if (![b?.connection, b?.tool, b?.code].every((x) => typeof x === 'string' && x) || b.code.length > 20_000) return err(400, 'connection, tool and code required');
      const d: Draft = { id: Math.random().toString(36).slice(2, 10), connection: b.connection, tool: b.tool, code: b.code, note: String(b.note || '').slice(0, 300), samples: (Array.isArray(b.samples) ? b.samples : []).slice(0, 10).filter((x: any) => x && typeof x.args === 'object').map((x: any) => ({ args: x.args, ...(x.expect === 'allow' || x.expect === 'block' ? { expect: x.expect } : {}) })), session: who.session || '', at: new Date().toISOString() };
      writeDrafts([...readDrafts(), d]);
      return ok({ id: d.id, note: 'a draft: an admin reviews and activates it on the Permissions page' });
    }
    if (!who.person) return err(403, 'admin only');
    if (!sub && m === 'PUT') {
      const b = await body();
      // a page may be old: what it does not mention stays. `profiles` = the whole library; `change` = some of it (null deletes);
      // `attach` = some bindings (null or 'full' removes).
      const have = profiles.readable();
      const next = { ...(b?.profiles || have.profiles), ...(b?.change || {}) };
      profiles.writeStore({ profiles: Object.fromEntries(Object.entries(next).filter(([, v]) => v !== null)) as profiles.ProfileStore['profiles'], attach: { ...have.attach, ...(b?.attach || {}) } });
      const changed = reapplyAll();
      return ok({ ...overview(), waiting: await waiting(), changed });
    }
    if (sub === 'blocked' && m === 'GET') return ok({ blocked: readBlocked(300, q.get('profile') || '') });
    if (sub === 'drafts' && m === 'GET') return ok({ drafts: readDrafts() });
    if (sub.startsWith('drafts/') && m === 'DELETE') return writeDrafts(readDrafts().filter((d) => d.id !== sub.slice(7))), ok({ ok: true });
    if (sub === 'catalog' && m === 'GET') {
      const { connectionNames } = await import('./lib/mcp-gateway.js');
      const { listSkills } = await import('./skills.js');
      const { extensionMods } = await import('./extensions.js');
      // an extension's mod may bring skills of its own
      const mods = extensionMods().flatMap((x) => { try { return fs.readdirSync(path.join(x.dir, 'skills')).filter((n) => fs.existsSync(path.join(x.dir, 'skills', n, 'SKILL.md'))).map((name) => ({ name, description: x.name, source: 'mod' })); } catch { return []; } });
      return ok({ connections: connectionNames(), templates: templates(connectionNames().map((c) => c.name)), skills: [...listSkills().skills.map((s: any) => ({ name: s.name, description: s.description, source: s.source })), ...mods] });
    }
    if (sub === 'tools' && m === 'GET') {
      const { adminConnection } = await import('./lib/mcp-gateway.js');
      const c = await adminConnection(String(q.get('connection') || ''));
      return c ? ok({ tools: c.tools.map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 300), kind: kindOf({}, t), ...(c.sends(t.name) ? { sends: true } : {}) })) }) : err(404, 'no such connection');
    }
    if (sub === 'try' && m === 'POST') return await tryCall(await body());
    if (sub === 'from' && m === 'GET') {
      const s = state.getSession(String(q.get('session') || '')) as unknown as S | null;
      if (!s) return err(404, 'no such session');
      if (s.profile) return ok({ spec: profiles.flatten(s.profile) });
      // a Full session: as open as a profile gets
      const { connectionNames } = await import('./lib/mcp-gateway.js');
      return ok({ spec: { ...templates(connectionNames().map((c) => c.name)).open, name: s.title || 'Profile' } });
    }
    if (sub === 'apply' && m === 'POST') {
      const b = await body();
      const s = state.getSession(String(b?.session || '')) as unknown as S | null;
      if (!s) return err(404, 'no such session');
      if (!s.profile) return err(409, 'a Full session stays Full — start a new session with a profile');
      if (b?.profile === 'full' || !profiles.knownProfile(String(b?.profile || ''))) return err(400, `unknown profile: ${b?.profile}`);
      dropCopy(s, String(b.profile));
      return ok({ profile: profiles.describe((state.getSession(s.id) as unknown as S).profile), note: LIVE_NOTE, waiting: (await waiting()).some((w) => w.id === s.id) });
    }
    if (sub === 'restart' && m === 'POST') {
      const b = await body();
      const { restartForPermissions } = await import('./api.js');
      const ids = (await waiting()).map((w) => w.id).filter((id) => !b?.session || id === b.session);
      for (const id of ids) restartForPermissions(id, b?.when === 'now');
      return ok({ restarting: ids.length, waiting: await waiting() });
    }
    if (sub === 'session') {
      const b = m === 'GET' ? null : await body();
      const s = state.getSession(String(b ? b.session : q.get('session') || '')) as unknown as S | null;
      if (!s) return err(404, 'no such session');
      if (!s.profile) return err(409, 'a Full session stays Full');
      const copy = profiles.readStore().sessions?.[s.id];
      if (m === 'PUT') changeSession(s.id, b.spec || {});
      else if (m === 'POST' && b.do === 'adopt') {
        if (sessionView(s).gone.length) return err(409, 'its profile was deleted — keep these permissions, or pick another profile');
        dropCopy(s);
      }
      else if (m === 'POST' && b.do === 'keep' && copy) {
        putCopies({ ...profiles.readStore().sessions, [s.id]: { ...copy, base: baseOf(copy.was) } });
        reapplyAll();
      } else if (m === 'POST' && (b.do === 'save-as' || b.do === 'update')) {
        // the profile first, then the session on it, unchanged: one profile, and whoever else uses it
        const { profiles: have, attach } = profiles.readStore();
        const from = sessionView(s).from;
        const id = b.do === 'update' ? from?.id : String(b.id || '');
        if (!id || (b.do === 'update' && (from!.builtin || from!.gone))) return err(409, 'this session does not come from one profile that can be updated');
        if (b.do === 'save-as' && (have[id] || profiles.BUILTIN_PROFILES[id])) return err(409, `a profile "${id}" already exists`);
        profiles.writeStore({ profiles: { ...have, [id]: { ...b.spec, name: b.do === 'update' ? have[id].name : b.name || id } }, attach });
        dropCopy(s, id);
      } else if (m !== 'GET') return err(400, 'unknown action');
      const now = state.getSession(s.id) as unknown as S;
      return ok({ ...sessionView(now), note: LIVE_NOTE, waiting: (await waiting()).some((w) => w.id === s.id), busy: (now as any).claude?.state !== 'idle' });
    }
    return err(404, 'not found');
  } catch (e) {
    return err((e as { status?: number }).status || 500, (e as Error).message);
  }
}
