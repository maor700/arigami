// What really happened since a message, and stays when the owner edits it: an edit moves the conversation, not the world.
import { getChat } from './claude.js';
import { listSessions, untildify, type Session } from './state.js';
import { helperStepsSince } from './subagents.js';
import { HOST_MARK, list as markedProcesses, ofSession } from './lib/session-procs.js';
import { isWritten, plainGit } from './lib/written-tree.js';
import type { ChatEventLike } from './lib/ladder-replay.js';

export interface Aftermath {
  /** Files that were changed and not committed. */
  files: string[];
  commits: string[];
  /** Messages that went out to people, "on Slack to Dana". */
  sent: string[];
  /** Actions in other services, and what was pushed. */
  outside: string[];
  sessions: { id: string; title: string }[];
  helpers: string[];
  /** Commands that keep running. */
  processes: string[];
  /** Background commands of the agent's own process. They stop: it starts again at the earlier point. */
  stops: string[];
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const HELPER_TOOLS = new Set(['Task', 'Agent', 'collabAgentToolCall']);
const SERVICE_WRITE = /(^|[_-])(create|save|update|delete|remove|add|send|post|reply|comment|merge|submit|publish|invite|share|upload|move)([_-]|$)/i;
const PUBLISHES = /\bgit\s+(?:-C\s+\S+\s+)?push\b|\bgh\s+(?:pr|issue|release)\s+(?:create|comment|merge|review|close|edit|ready|reopen)\b/;
const COMMITTED = /^\[[^\]\n]+ ([0-9a-f]{7,40})\] (.+)$/gm;
const REFLOG_MADE = /^(?:commit|merge|cherry-pick|revert|rebase)\b/;

const oneLine = (v: unknown, max = 120): string => {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const textOf = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));

/** Pure: what the chat itself says. */
export function fromChat(events: ChatEventLike[]): Pick<Aftermath, 'files' | 'commits' | 'sent' | 'outside' | 'helpers'> {
  const results = new Map(events.filter((e) => e.kind === 'tool-result').map((e) => [e.toolUseId, e]));
  const files = new Set<string>();
  const commits: string[] = [];
  const sent: string[] = [];
  const outside: string[] = [];
  const helpers: string[] = [];
  for (const e of events) {
    if (e.kind === 'user') {
      const text = e.text || '';
      const one = /^\[host\] SENT on (.+?), exactly as/.exec(text);
      if (one) sent.push(oneLine(one[1]));
      else if (/^\[host\] The owner approved \d+ of/.test(text)) for (const l of text.split('\n')) if (/ — SENT$/.test(l)) sent.push(oneLine(l.replace(/ — SENT$/, '')));
      continue;
    }
    // The engine's own helpers (subagents.ts): the chat names them in one line, and what they did is in their log.
    if (e.kind === 'agents') {
      const titles = Array.isArray(e.titles) ? e.titles : [];
      for (const t of titles) helpers.push(oneLine(t));
      continue;
    }
    if (e.kind !== 'tool-use') continue;
    const name = String(e.name || '');
    const input = (e.input || {}) as Record<string, unknown>;
    const result = results.get(e.toolUseId);
    if (HELPER_TOOLS.has(name)) helpers.push(oneLine(input.description || input.subagent_type || input.prompt || name));
    if (result?.isError) continue;
    if (EDIT_TOOLS.has(name)) for (const f of String(input.file_path || input.notebook_path || '').split(', ')) if (f) files.add(f);
    const command = name === 'Bash' ? String(input.command || '') : '';
    if (PUBLISHES.test(command)) outside.push(oneLine(command));
    if (command) for (const m of textOf(result?.content).matchAll(COMMITTED)) commits.push(oneLine(`${m[1].slice(0, 7)} ${m[2]}`));
    const service = /^mcp__(.+?)__(.+)$/.exec(name);
    if (service && SERVICE_WRITE.test(service[2])) outside.push(`${service[1]} · ${service[2]}`);
  }
  return { files: [...files], commits, sent, outside, helpers };
}

/** What git knows, also about changes that no edit tool made. Null = not a repository, or one the host does not run git in. */
async function fromGit(cwd: string, since: number): Promise<{ files: string[]; commits: string[] } | null> {
  if (!cwd || isWritten(cwd)) return null;
  const [log, changed, top] = await Promise.all([
    plainGit(cwd, ['log', '-g', '--format=%H%x09%ct%x09%gs%x09%s', '-n', '200', 'HEAD'], 5_000),
    plainGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], 10_000),
    plainGit(cwd, ['rev-parse', '--show-toplevel'], 5_000),
  ]);
  if (!changed.ok || !top.ok) return null;
  const seen = new Set<string>();
  const commits = (log.ok ? log.out : '').split('\n').map((l) => l.split('\t')).filter(([sha, at, action]) => {
    if (!sha || Number(at) * 1000 < since - 1000 || !REFLOG_MADE.test(action || '') || seen.has(sha)) return false;
    seen.add(sha);
    return true;
  }).map(([sha, , , subject]) => oneLine(`${sha.slice(0, 7)} ${subject}`));
  const root = top.out.trim();
  const rows = changed.out.split('\0');
  const files: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    if (/^[RC]/.test(row)) i++; // the next one is the name it had
    const file = row.slice(3);
    const at = await Bun.file(`${root}/${file}`).stat().then((s) => Math.max(s.mtimeMs, s.ctimeMs), () => since); // a deleted file has no time
    if (at >= since) files.push(file);
  }
  return { files, commits };
}

interface Proc { pid: number; ppid: number; startedAt: number; command: string }

/** The session's own processes that outlive the engine's, started after `since`. */
async function detached(s: Session, since: number): Promise<string[]> {
  const pids = ofSession(markedProcesses() || [], s.id, HOST_MARK).map((r) => r.pid);
  if (!pids.length) return [];
  const ps = Bun.spawn(['ps', '-o', 'pid=,ppid=,lstart=,args=', '-p', pids.join(',')], { stdout: 'pipe', stderr: 'ignore', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  const procs: Proc[] = (await new Response(ps.stdout).text()).split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/.exec(l);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), startedAt: Date.parse(`${m[3]} UTC`), command: m[4] }] : [];
  });
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const ofEngine = (p: Proc): boolean => {
    for (let at: Proc | undefined = p; at; at = byPid.get(at.ppid)) if (at.ppid === process.pid) return true;
    return false;
  };
  // Only the top of each tree: the shell that started a server says what it is, its workers do not.
  return procs.filter((p) => !byPid.has(p.ppid) && !ofEngine(p) && p.startedAt >= since - 1000).map((p) => oneLine(p.command));
}

export async function aftermath(s: Session, message: { seq?: number; ts?: unknown }): Promise<Aftermath> {
  const since = Number(message.ts) || 0;
  // What the engine's own helpers did is not in the chat (decision 21), but it happened too.
  const said = fromChat([...((getChat(s.id, message.seq) as ChatEventLike[]) || []), ...(helperStepsSince(s.id, since) as unknown as ChatEventLike[])]);
  const cwd = untildify((s.metadata?.worktree as string) || s.cwd) || '';
  const git = await fromGit(cwd, since);
  const relative = said.files.map((f) => (f.startsWith(`${cwd}/`) ? f.slice(cwd.length + 1) : f));
  const elsewhere = relative.filter((f) => f.startsWith('/') || f.startsWith('~')); // git does not see these
  const running = ((s.bg || []) as { status?: string; command?: string }[]).filter((b) => b.status === 'running');
  return {
    files: git ? [...new Set([...git.files, ...elsewhere])] : relative,
    commits: git ? git.commits : said.commits,
    sent: said.sent,
    outside: said.outside,
    sessions: listSessions({ archived: true }).filter((x) => x.metadata?.master === s.id && Date.parse(x.createdAt) >= since).map((x) => ({ id: x.id, title: x.title })),
    helpers: said.helpers,
    processes: await detached(s, since),
    stops: running.map((b) => oneLine(b.command)),
  };
}

export const changedFiles = (a: Aftermath): boolean => a.files.length > 0 || a.commits.length > 0;
