#!/usr/bin/env bun
// arigami MCP server (stdio). Every tool is a thin fetch() to the host's
// REST API. Session scoping: explicit session_id arg wins, else the
// ARIGAMI_SESSION_ID env injected by the host when it spawned this agent process.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { makeBlockingCall } from './blocking-call.js';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The arigami tool server for ONE session, from that session's environment
 * (ARIGAMI_URL, ARIGAMI_TOKEN, ARIGAMI_SESSION_ID, ARIGAMI_AGENT, ARIGAMI_ENGINE).
 *
 * Run as a file (`bun mcp/host-mcp.js`), this serves one session over stdio with
 * process.env, as it always has. The host's MCP gateway (server/lib/mcp-gateway.ts)
 * imports it instead and builds one per session in-process, served over HTTP —
 * the same tools, the same calls back to the REST API with the same session
 * token, without a process per session.
 */
/**
 * A tool result becomes MCP content. A result carrying `__image` ({data: base64, mimeType}) is returned as a
 * real IMAGE block (the model sees it) followed by the rest as JSON text; anything else is JSON text as before.
 */
export function toMcpContent(result) {
  if (result && typeof result === 'object' && result.__image?.data) {
    const { __image, ...rest } = result;
    return [
      { type: 'image', data: __image.data, mimeType: __image.mimeType || 'image/png' },
      { type: 'text', text: JSON.stringify(rest) },
    ];
  }
  return [{ type: 'text', text: JSON.stringify(result ?? { ok: true }) }];
}

export async function createArigamiServer(env = process.env) {
  // INTERNAL base for host→self fetches only. NEVER put HOST into a value the
  // agent might echo to a human — results carry host-relative paths instead
  // (they resolve against whatever origin the human used; see
  // server/lib/public-url.ts). Guarded by test/no-localhost-urls.test.js.
  const HOST = env.ARIGAMI_URL || 'http://127.0.0.1:3099';
  // Where the cockpit lives on any origin; the human's browser resolves it.
  const PUBLIC_PATH = (env.ARIGAMI_PUBLIC_PATH || '/__host/').replace(/\/+$/, '') + '/';
  // C1: the host injects a per-session bearer token (ARIGAMI_TOKEN) into every
  // agent process it spawns; without it every /__api call is a 401 once auth is on.
  const TOKEN = env.ARIGAMI_TOKEN || '';

  async function api(method, path, body, headers = {}) {
    const res = await fetch(HOST + path, {
      method,
      headers: { 'content-type': 'application/json', ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    if (!res.ok) throw new Error(json.error || `${res.status} ${text.slice(0, 300)}`);
    return json;
  }

  // CHAT1: the endpoints that block on a human (permission_prompt / question
  // cards, request_screen, request_setup) go through the long-poll wrapper —
  // a single open request died after ~5 min and took the answer with it.
  // agy abandons an MCP tool call after 3 minutes (measured): a gemini session gets {still_waiting, wait_key} before
  // that and calls the tool again with the key — same card, same request.
  const GEMINI = env.ARIGAMI_ENGINE === 'gemini';
  const blockingCall = makeBlockingCall(api, GEMINI ? { maxWaitMs: Number(env.ARIGAMI_GEMINI_TOOL_WAIT_MS) || 150_000 } : {});
  const WAIT_PROP = GEMINI ? { wait_key: { type: 'string', description: 'Only when a previous call of this tool answered {still_waiting:true, wait_key}: pass that key (with the same arguments) to keep waiting for the same request.' } } : {};

  function sid(args) {
    const id = args?.session_id || env.ARIGAMI_SESSION_ID;
    if (!id) throw new Error('no session: pass session_id or run inside a host session (ARIGAMI_SESSION_ID)');
    return id;
  }

  // Session mutations (PATCH /__api/sessions/:id) return the FULL updated session
  // — which carries a large `capabilities` blob. The agent doesn't need it echoed
  // back, and stringifying it into every set_*/progress call silently burns tens of
  // thousands of context tokens per call. Ack compactly instead.
  const patchSession = async (a, body) => {
    await api('PATCH', `/__api/sessions/${sid(a)}`, body);
    return { ok: true };
  };

  // A1: the memory namespace a call acts in — explicit `agent` wins ("" = the
  // shared store), else the agent this session was born from (ARIGAMI_AGENT).
  const agentNs = (a) => (a?.agent !== undefined ? String(a.agent || '') : env.ARIGAMI_AGENT || '') || null;


  // OPENUI pilot: the render_ui syntax lives in skills/render-ui/SKILL.md (generated
  // from the web library by web/scripts/openui-prompt.mjs); the tool description
  // carries its component list so an agent can write a block without loading the skill.
  function openuiHelp() {
    try {
      const md = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../skills/render-ui/SKILL.md'), 'utf8');
      return md.replace(/^---[\s\S]*?---\s*/, '').replace(/<!--[\s\S]*?-->\s*/, '').trim();
    } catch {
      return '';
    }
  }
  const OPENUI_HELP = openuiHelp();
  const OPENUI_SIGNATURES = (OPENUI_HELP.match(/## Components\n\n([\s\S]*?)\n\n## /) || [])[1] || '';

  const SID_PROP = { session_id: { type: 'string', description: 'Host session id (defaults to ARIGAMI_SESSION_ID env)' } };
  const SHARED_PROP = {
    shared: {
      type: 'boolean',
      description: "true = the SHARED desktop (the owner's own screen, with their real browser) instead of this session's own. Needs the lease: shared_desktop_acquire first.",
    },
  };
  const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

  const TOOLS = [
    {
      name: 'create_session',
      description:
        'Create a new host session (spawns an agent process — claude or codex — in cwd). Returns {id, url} — `url` is a host-RELATIVE path ' +
        '(/__host/?session=<id>) that works from any device; show it as-is, never prefix it with http://localhost.\n' +
        'DISPATCH (orchestration): pass `kind` to spawn a CHILD under you — you (the caller) automatically become its master. Kinds: ' +
        '"mutating" = a SUB-AGENT (helper) with a host-made `dispatch/<subtask>` worktree+branch off `base`; ' +
        '"readonly" = a SUB-AGENT in your repo, no worktree. A sub-agent shows in YOUR session (the owner sees it beside ' +
        'your chat and can write to it), never in the session list or a project; it never gets more permission than you; ' +
        'it cannot start another session or sub-agent; stopping or archiving you stops it. ' +
        '"full" = a REGULAR session that joins your project folder (auto-created on the first full child) — no thinning, ' +
        'it provisions itself (pass `skill` to have it run a specific bundled skill, e.g. from a ticket) and the human works ' +
        'with it like any session. ' +
        'Global caps apply across the whole tree — if at capacity you get `{deferred:true, reason:"at-capacity"}` and ' +
        'NO session is created (leave the node ready and retry next wake). Children report back via report_to_master; ' +
        'task a RUNNING child later with task_session.',
      inputSchema: obj({
        title: { type: 'string' },
        cwd: { type: 'string' },
        prompt: { type: 'string', description: 'First message to send to the new session. Merged in after `skill`\'s own instructions if both are given.' },
        skill: { type: 'string', description: 'Name of a bundled skill (from GET /__api/skills) for the session to run, e.g. for ticket work' },
        engine: { type: 'string', enum: ['claude', 'codex', 'gemini'], description: 'Which agent-engine CLI drives the new session. Default: the `agent`\'s engine, else (with `kind`) your own engine, else the host default engine.' },
        model: { type: 'string', description: 'Model value for the chosen `engine` (claude: a `--model` alias or full id; codex: e.g. gpt-5.6-terra; gemini: a family like gemini-4-neon or a full id like gemini-4-neon-high); omit for that engine\'s default' },
        effort: { type: 'string', description: 'Reasoning effort (low | medium | high | xhigh | max, plus whatever the model adds). claude: `--effort` (low…max). codex: the `model_reasoning_effort` config key, and its ladder is per-model — gpt-5.6-terra adds `ultra`, gpt-5.5 stops at `xhigh`. Omit for the model\'s own default.' },
        permission_mode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] },
        metadata: { type: 'object' },
        kind: { type: 'string', enum: ['mutating', 'readonly', 'full'], description: 'Spawn as your child: a sub-agent of your session (mutating/readonly) or a full regular session in your project (full)' },
        subtask: { type: 'string', description: 'ORCHESTRATION.json node id this worker owns (names its branch/worktree)' },
        base: { type: 'string', description: 'Branch/ref to fork the worktree off (default = your current branch)' },
        worktree: { type: ['boolean', 'string'], description: 'full only: true (default when `subtask` is given) → the HOST creates <reposDir>/<repo>-wt-<subtask> on branch <prefix>/<subtask>-<id> off `base`, stamps metadata.worktree/branch/base/cleanup and starts the child IN it (its Changes tab works at once; after human approval you merge it with merge_session). A string = explicit worktree path. false → the child provisions itself (legacy).' },
        branch_prefix: { type: 'string', description: 'full+worktree only: branch prefix (default "child")' },
        needs_server: { type: 'boolean', description: 'Worker needs a dev server — host allocates a free port from the pool into metadata.port and passes it to the worker as $PORT' },
        needs_screen: { type: 'boolean', description: 'Session will drive a browser/machine — host allocates a per-session desktop (Xvfb+VNC) up front instead of lazily on the first request_screen/capture_screen/browser open' },
        agent: { type: 'string', description: 'Slug of an agent (see list_agents) the session is born from: it inherits the agent\'s engine and default model (unless `engine` / `model` are given), persona (system prompt), referenced skills, memory namespace and rail emoji/color, and carries metadata.agent. Unknown slug → error.' },
        folder_name: { type: 'string', description: 'Project folder name (trimmed, exact match); creates it if missing. folder_id takes precedence. A full child goes to its master\'s project folder; a sub-agent (mutating/readonly) is in no folder.' },
        folder_id: { type: 'string', description: 'Project-folder rail id to place the new session in at creation time (same effect as dragging it into that folder afterward). Works regardless of which other fields are set — an unknown id is silently ignored (session lands at root). Not needed for `kind` dispatch: that already places the child in your own project folder.' },
      }),
      run: async (a) => {
        const body = {
          title: a.title, cwd: a.cwd, prompt: a.prompt, skill: a.skill, model: a.model, effort: a.effort,
          ...(a.engine ? { engine: a.engine } : {}),
          permissionMode: a.permission_mode, metadata: a.metadata,
          ...(a.agent ? { agent: a.agent } : {}),
          ...(a.folder_id ? { folderId: a.folder_id } : {}),
          ...(a.folder_name ? { folderName: a.folder_name } : {}),
        };
        if (a.needs_screen) body.needsScreen = true;
        // Dispatch: forward the caller as the worker's master + the worker spec.
        if (a.kind) {
          body.master = a.session_id || env.ARIGAMI_SESSION_ID;
          body.kind = a.kind;
          if (a.subtask) body.subtask = a.subtask;
          if (a.base) body.base = a.base;
          if (a.needs_server) body.needsServer = true;
          if (a.worktree !== undefined) body.worktree = a.worktree;
          if (a.branch_prefix) body.branchPrefix = a.branch_prefix;
        }
        const s = await api('POST', '/__api/sessions', body);
        if (s.deferred) return { deferred: true, reason: s.reason || 'at-capacity' };
        // S1: cwd names a registered repo that is not cloned yet → the host does
        // not fail, it asks — pass the needs_setup shape through (call request_setup).
        if (s.needs_setup) return s;
        // `url` is relative on purpose (A3): the human may open it from a phone or
        // over a tailnet. `url_internal` = loopback form, kept for one version for
        // callers that fetch it from the host box itself.
        const url = `${PUBLIC_PATH}?session=${encodeURIComponent(s.id)}`;
        return { id: s.id, url, url_internal: `${HOST}${url}` };
      },
    },
    {
      name: 'merge_session',
      description:
        'Merge an APPROVED child branch into its base — executed by the HOST (git merge in the base checkout), not by any agent turn. ' +
        'Rules: the child never merges; the HUMAN approves (Approve — on the review card or in the Changes tab, one action — stamps metadata.review.state="approved"); ' +
        'after that the merge is one click for the human or this one call for you (the child\'s master/controller). ' +
        'Refused (409) if not approved, the base checkout is dirty, or the base branch is not checked out; on a conflict the merge is ' +
        'aborted and you get {conflict:true, files:[…]} (plus a chat line) — resolve with the human, never force. ' +
        'Success: {ok, sha, hint} — the merge runs NO project gates: run tsc/tests/build on the base yourself, then push. ' +
        'delete_branch:true also removes the child\'s worktree (a checked-out branch cannot be deleted).',
      inputSchema: obj({
        session_id: { type: 'string', description: 'The child session whose branch to merge' },
        strategy: { type: 'string', enum: ['no-ff', 'squash'], description: 'default no-ff (a merge commit); squash = one commit on base' },
        delete_branch: { type: 'boolean', description: 'After a successful merge run the child\'s cleanup (removes its worktree + branch)' },
      }, ['session_id']),
      run: async (a) => {
        const body = { strategy: a.strategy || 'no-ff', deleteBranch: !!a.delete_branch };
        return api('POST', `/__api/sessions/${a.session_id}/merge`, body);
      },
    },
    {
      name: 'report_to_master',
      description:
        'Worker → master handoff. Persists a CAPPED result struct to your own session, then wakes your master ' +
        'with a THIN pointer (it pulls detail itself — it never reads your chat). Call this when you finish, hit a ' +
        'blocker, error out, or want to flag a milestone. ALWAYS report even on error/block (never hang on a prompt — ' +
        'escalate up instead). state: done | blocked | error | milestone. summary: ≤~2KB of what you did (server truncates). ' +
        'artifacts: pointers the master can open on demand, e.g. [{kind:"branch",ref:"dispatch/x"},{kind:"file",path:"REPORT.md"},{kind:"diff",ref:"HEAD~1"}]. ' +
        'If you farmed out part of your work, aggregate your children into ONE result before reporting up. ' +
        'Normally the host already recorded your master at spawn time; pass `master` only if you know your parent id ' +
        'and the handoff reports no master (it back-fills the pointer for next time). ' +
        'skill_proposal_id: if your retro step (see skill_propose) filed a proposal while doing this task, pass its id ' +
        'here so your master can see it was raised — purely a pointer, not required.',
      inputSchema: obj({
        state: { type: 'string', enum: ['done', 'blocked', 'error', 'milestone'] },
        note: { type: 'string', description: 'One-line pointer shown to the master (the thin wake text)' },
        summary: { type: 'string', description: 'Capped (~2KB) bounded handoff of what you did' },
        artifacts: {
          type: 'array',
          items: obj({ kind: { type: 'string' }, ref: { type: 'string' }, path: { type: 'string' } }),
        },
        master: { type: 'string', description: 'Explicit master/parent session id — fallback when the spawn-time pointer is missing' },
        skill_proposal_id: { type: 'string', description: 'Optional: id of a skill_propose you filed this task, for your master to see' },
        ...SID_PROP,
      }, ['state', 'note']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/report`, {
        state: a.state, note: a.note, summary: a.summary, artifacts: a.artifacts, master: a.master,
        skillProposalId: a.skill_proposal_id,
      }),
    },
    {
      name: 'task_session',
      description:
        'Controller → child command channel. Send a task/instruction to a session in YOUR project folder. ' +
        'Never interrupts: if the child is idle it is delivered now; if busy it lands in the child\'s pending-prompt ' +
        'queue and auto-plays when its current turn ends (returns delivered: "now" | "queued"). ' +
        'Authority = folder membership: if the human dragged the session out of your folder you get a 403 — stop ' +
        'orchestrating around it. This is a COMMAND channel, not a file channel: keep messages short and point at ' +
        'artifacts (branches/files) instead of pasting content. The child answers via report_to_master.',
      inputSchema: obj({
        target_session_id: { type: 'string', description: 'The child session to task (must be in your project folder)' },
        message: { type: 'string', description: 'The task/instruction to deliver' },
        ...SID_PROP,
      }, ['target_session_id', 'message']),
      run: (a) =>
        api('POST', `/__api/sessions/${a.target_session_id}/task`, {
          text: a.message,
          from: sid(a),
        }),
    },
    {
      name: 'send_message',
      description:
        'Peer-to-peer message to ANY session on this host — any engine (claude or codex), regardless of project-folder/dispatch ' +
        'hierarchy. Use this instead of Claude Code\'s own built-in cross-session SendMessage/ListAgents when the peer might be a ' +
        'codex-engine session (or any session outside your project folder): SendMessage/ListAgents only discover other Claude ' +
        'Code CLI processes on this box and structurally cannot see or reach a codex session — this tool goes through the host ' +
        'instead, so it works for any engine pairing. Find target_session_id with list_sessions (id/title/engine/status). ' +
        'Never interrupts: delivered now if the target is idle, else queued into its pending-prompt queue and auto-played when ' +
        'its current turn ends (delivered: "now" | "queued").',
      inputSchema: obj({
        target_session_id: { type: 'string', description: 'The session to message (any engine, anywhere on this host)' },
        message: { type: 'string', description: 'The message to deliver' },
        ...SID_PROP,
      }, ['target_session_id', 'message']),
      run: (a) =>
        api('POST', `/__api/sessions/${a.target_session_id}/send`, {
          text: a.message,
          from: sid(a),
        }),
    },
    {
      name: 'cronjob',
      description:
        'Schedule a durable, host-owned job (survives restart — unlike a scheduler built into the agent CLI itself ' +
        '(e.g. Claude Code\'s CronCreate), which is ' +
        'session-local and lost on close). action "create": schedule_kind "cron" (5-field expr, e.g. "0 9 * * 1-5"), ' +
        '"interval" (e.g. "30m"/"2h"/"1d", repeats from the last run), or "at" (ISO timestamp, fires once). ' +
        'session_mode "isolated" (default) spawns a fresh session per run with `prompt` as its first message + the host\'s ' +
        'memory bootstrap, and closes/archives it once it calls report_to_master — set autonomous:true so it runs ' +
        'unattended (bypassPermissions, no pausing for questions/review). session_mode "existing" delivers the prompt into ' +
        'target_session_id instead (like task_session: now if idle, queued if busy) — nothing is auto-archived for that mode. ' +
        'delivery (existing only): "auto" (default, never interrupts) or "interrupt" (aborts the target\'s running turn for immediate delivery — can drop in-progress work, so opt in deliberately). ' +
        'deliver controls what happens with the result of an isolated run: deliver_push (default true) sends a web-push to ' +
        'the human\'s phone; deliver_master wakes another session with a thin pointer (like report_to_master); ' +
        'deliver_whatsapp is accepted but not yet wired to an outbound channel in this version — do not rely on it. ' +
        'A run\'s summary/note starting with "[SILENT]" suppresses a SUCCESS delivery only — failures always deliver. ' +
        'GUARD: a session that was itself spawned by a cron job cannot create new ones (loop protection) — action ' +
        '"create" from such a session fails. Other actions: "list" (your jobs + recent runs), "pause"/"resume" (toggle ' +
        '`enabled`, id required), "run" (fire now, bypassing the schedule and the shared maxConcurrent gate, id required), ' +
        '"remove" (id required).',
      inputSchema: obj({
        action: { type: 'string', enum: ['create', 'list', 'pause', 'resume', 'run', 'remove'] },
        id: { type: 'string', description: 'Cron job id — required for pause/resume/run/remove' },
        name: { type: 'string', description: 'create: short label shown in the Triggers UI' },
        prompt: { type: 'string', description: 'create: the message the job sends (first message for isolated, task text for existing)' },
        folder_name: { type: 'string', description: 'Project folder name for isolated runs (trimmed, exact match); creates it on launch if missing. folder_id takes precedence. Existing-session delivery keeps its folder.' },
        folder_id: { type: 'string', description: 'Project folder id for isolated runs; takes precedence over folder_name.' },
        schedule_kind: { type: 'string', enum: ['cron', 'interval', 'at'], description: 'create: required' },
        schedule_value: { type: 'string', description: 'create: e.g. "0 9 * * 1-5" (cron), "30m" (interval), or an ISO timestamp (at). Required.' },
        session_mode: { type: 'string', enum: ['isolated', 'existing'], description: 'create: default "isolated"' },
        target_session_id: { type: 'string', description: 'create: required when session_mode is "existing"' },
        delivery: { type: 'string', enum: ['auto', 'interrupt'], description: 'create: session_mode "existing" only. "auto" (default) never interrupts — idle delivers now, busy queues like task_session. "interrupt" aborts the target\'s running turn (same as the human Stop button) so this fires immediately even mid-turn — use only when the prompt is time-critical, since an aborted turn can drop in-progress work.' },
        deliver_push: { type: 'boolean', description: 'create: default true' },
        deliver_whatsapp: { type: 'string', description: 'create: JID — accepted but not yet sent in this version' },
        deliver_master: { type: 'string', description: 'create: session id to wake with the result' },
        autonomous: { type: 'boolean', description: 'create: isolated runs only. true — bypassPermissions + no-questions directive. false — the run asks the human before each command or edit. Omitted — no approval prompts, but it may ask questions' },
        engine: { type: 'string', enum: ['claude', 'codex', 'gemini'], description: 'create: CLI the isolated runs use; omit for the agent\'s engine, else the host default' },
        agent: { type: 'string', description: 'create: agent slug the isolated runs are born from (persona, memory, connections, browser profile — same as create_session({agent})). Defaults to YOUR agent when you run as one; pass "" for a plain run. Unknown slug → error.' },
        ...SID_PROP,
      }, ['action']),
      run: async (a) => {
        if (a.action === 'create') {
          if (!a.prompt) throw new Error('prompt is required');
          if (!a.schedule_kind || !a.schedule_value) throw new Error('schedule_kind and schedule_value are required');
          const sessionMode = a.session_mode === 'existing' ? `existing:${a.target_session_id || ''}` : 'isolated';
          if (sessionMode === 'existing:') throw new Error('target_session_id is required when session_mode is "existing"');
          return api('POST', '/__api/triggers', {
            type: 'cron',
            name: a.name,
            prompt: a.prompt,
            schedule: { kind: a.schedule_kind, value: a.schedule_value },
            sessionMode,
            ...(a.delivery ? { delivery: a.delivery } : {}),
            deliver: { push: a.deliver_push, whatsapp: a.deliver_whatsapp, master: a.deliver_master },
            autonomous: a.autonomous,
            ...(a.agent !== undefined ? { agent: a.agent } : {}),
            ...(a.engine ? { engine: a.engine } : {}),
            folderId: a.folder_id,
            folderName: a.folder_name,
            createdBySessionId: sid(a),
          });
        }
        if (a.action === 'list') {
          const all = await api('GET', '/__api/triggers');
          return all
            .filter((t) => t.type === 'cron')
            .map((t) => ({
              id: t.id, name: t.name, enabled: t.enabled, schedule: t.schedule, prompt: t.prompt,
              sessionMode: t.sessionMode, delivery: t.delivery || 'auto', deliver: t.deliver, autonomous: t.autonomous, agent: t.agent || null, engine: t.engine || null,
              lastRun: t.lastRun, nextRunAt: t.nextRunAt, recentRuns: (t.runs || []).slice(-5),
            }));
        }
        if (a.action === 'pause' || a.action === 'resume') {
          if (!a.id) throw new Error('id is required');
          return api('PATCH', `/__api/triggers/${a.id}`, { enabled: a.action === 'resume' });
        }
        if (a.action === 'run') {
          if (!a.id) throw new Error('id is required');
          return api('POST', `/__api/triggers/${a.id}/run`);
        }
        if (a.action === 'remove') {
          if (!a.id) throw new Error('id is required');
          return api('DELETE', `/__api/triggers/${a.id}`);
        }
        throw new Error(`unknown action: ${a.action}`);
      },
    },
    {
      name: 'list_sessions',
      description: 'List host sessions (summaries) — the peer-discovery source for send_message/task_session. Each entry includes `engine` (claude|codex|gemini) so you can tell which channel will actually reach it.',
      inputSchema: obj({}),
      run: async () => {
        // full=1: untruncated result.summary (the web wire form caps finished workers' summaries).
        const all = await api('GET', '/__api/sessions?archived=true&full=1');
        return all.map((s) => ({
          id: s.id, title: s.title, status: s.status, color: s.color, cwd: s.cwd, engine: s.engine || 'claude',
          archived: s.archived, claude_state: s.claude?.state, state: s.sessionState?.state, metadata: s.metadata,
        }));
      },
    },
    {
      name: 'delete_session',
      description:
        'Delete a session permanently. The HOST tears it down, the same way every time: it stops every process the session started ' +
        '(including detached dev servers and Storybooks), removes the worktree it owns — unless that worktree has uncommitted or unpushed work, ' +
        'in which case it is kept and reported (only a person\'s own delete in the cockpit removes that too) — and deletes its scratch dir ($TMPDIR), browser profile and transcript. ' +
        'Do not clean up yourself first (no rm -rf, no git worktree remove, no kill): the host does it, and a hand-rolled cleanup is how leftovers happened. ' +
        'Idempotent: succeeds even if the session is already gone. ' +
        'NOTE: deleting the CURRENT session (no session_id, or your own) ends it immediately — call it last, only after a human confirmed (e.g. via request_action).',
      inputSchema: obj({ ...SID_PROP }),
      run: async (a) => {
        const id = sid(a);
        try {
          return await api('DELETE', `/__api/sessions/${id}`);
        } catch (e) {
          if (/no such session|unknown session/i.test(e.message)) return { ok: true, alreadyGone: true };
          throw e;
        }
      },
    },
    {
      name: 'restart_session',
      description:
        'Restart a session in place — kills its agent process and respawns it (resuming the conversation) in the same cwd. ' +
        'The worktree, branch, metadata, chat and tabs are all preserved; only the process is fresh, which re-establishes ' +
        'dropped MCP server connections (Linear/Notion/Figma). Also revives a dead session. ' +
        'NOTE: restarting the CURRENT session (no session_id, or your own) aborts your in-flight turn — call it last.',
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/restart`),
    },
    {
      name: 'host_resources',
      description:
        'What this MACHINE is doing right now: CPU, memory, swap, disk, the heaviest processes, and how much of it each SESSION accounts for. ' +
        'Ask before you start something expensive (a full build, a test matrix, a big clone), and ask again when something is inexplicably slow.\n' +
        '`pressure` is the short answer — "ok" | "busy" | "critical" — and `why` is the sentence to repeat to a human.\n' +
        'WHEN IT IS "critical": do not start new heavy work. Either wait for it to clear (register_listener type "host-load"), or look at ' +
        '`processes`/`sessions` and work out WHAT is eating the machine — often it is a runaway dev server or a session that was left running. ' +
        'Say what you found; do not kill anything that is not yours.\n' +
        'NULLS ARE HONEST: a field is null when THIS platform cannot measure it (loadavg on Windows, per-process CPU on Windows, swap off Linux). ' +
        'null means "unknown", never "zero" — do not read a null as idle.',
      inputSchema: obj({
        top: { type: 'number', description: 'How many of the heaviest processes to return (default 12, max 100)' },
        ...SID_PROP,
      }),
      run: async (a) => {
        const top = Number.isFinite(a.top) && a.top > 0 ? Math.min(Math.round(a.top), 100) : 12;
        return await api('GET', `/__api/host/resources?top=${top}`);
      },
    },
    {
      name: 'host_restart',
      description:
        'Restart the Arigami HOST process itself (not a session) — e.g. after a merge to master so the new code runs, ' +
        'or with upgrade:true to `git pull --ff-only && bun install && build web` first. The supervisor (systemd/launchd/pm2) ' +
        'brings it back within seconds; every session is resumed. when:"idle" waits until no session has a turn in flight ' +
        '(max 30 min), when:"now" gives in-flight turns a short grace period then restarts. ' +
        'GUARDED: only master/controller sessions may call this (403 otherwise); 409 when the host has no supervisor. ' +
        'Your own turn will be cut — say what you did first, then call this last.',
      inputSchema: obj({
        when: { type: 'string', enum: ['now', 'idle'], description: 'default "idle"' },
        upgrade: { type: 'boolean', description: 'Pull + install + build before restarting (refused if the repo is dirty)' },
        ...SID_PROP,
      }),
      run: (a) => {
        const when = a.when === 'now' ? 'now' : 'idle';
        const hdr = { 'x-arigami-confirm': 'yes', 'x-arigami-session': sid(a) };
        return api('POST', `/__api/host/${a.upgrade ? 'upgrade' : 'restart'}?when=${when}`, {}, hdr);
      },
    },
    {
      name: 'set_title',
      description: 'Set the session title shown in the host rail.',
      inputSchema: obj({ title: { type: 'string' }, ...SID_PROP }, ['title']),
      run: async (a) => {
        const s = await api('PATCH', `/__api/sessions/${sid(a)}`, { title: a.title });
        return s?.titleSource === 'owner' ? { ok: true, title: s.title, note: 'the owner wrote this name, so it stays' } : { ok: true };
      },
    },
    {
      name: 'set_color',
      description: 'Set the session accent color (hex).',
      inputSchema: obj({ color: { type: 'string' }, ...SID_PROP }, ['color']),
      run: (a) => patchSession(a, { color: a.color }),
    },
    {
      name: 'set_status',
      description: 'Set the session status (free-form string; the rail groups by it).',
      inputSchema: obj({ status: { type: 'string' }, ...SID_PROP }, ['status']),
      run: (a) => patchSession(a, { status: a.status }),
    },
    {
      name: 'set_metadata',
      description:
        'Merge a patch into session.metadata (e.g. {worktree, branch, ticket, cleanup: [cmds]}). ' +
        '{needs_server:true} asks the host to allocate a dev-server port into metadata.port (see allocate_port).',
      inputSchema: obj({ patch: { type: 'object' }, ...SID_PROP }, ['patch']),
      run: (a) => patchSession(a, { metadata: a.patch }),
    },
    {
      name: 'allocate_port',
      description:
        'Reserve a free dev-server port for THIS session from the host pool (same pool dispatch workers get via ' +
        'needs_server). Returns {port, existing}. Idempotent — a session keeps one port until it is deleted. ' +
        'Bind your dev server to it, then open_tab({type:"url", url:"http://localhost:<port>"}) so the human sees it ' +
        'through the host proxy — do not paste the localhost URL into your reply.',
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/allocate-port`),
    },
    {
      name: 'set_progress',
      description: 'Set the progress strip. steps: [{label, state: done|active|pending|error}]. null/[] clears.',
      inputSchema: obj({
        steps: {
          type: ['array', 'null'],
          items: obj({ label: { type: 'string' }, state: { type: 'string', enum: ['done', 'active', 'pending', 'error'] } }, ['label', 'state']),
        },
        ...SID_PROP,
      }),
      run: (a) => patchSession(a, { progress: a.steps?.length ? { steps: a.steps } : null }),
    },
    {
      name: 'open_tab',
      description:
        'Open a tab in the session: type "url" (rendered in an iframe via the host proxy) or "content" (html/markdown). Returns {tab_id}. ' +
        'This is THE way to show the human a live dev server: pass its http://localhost:<port> URL here and the host proxies it — ' +
        'never paste that URL into your reply (the human may be on a phone). For static output use publish_artifact instead. ' +
        'URL guidance — localhost URLs (dev server, Storybook) render directly; for a Linear issue use "/__ticket/<ID>" (linear.app cannot be embedded); ' +
        'for a GitHub PR use "/__pr/<owner>/<repo>/<number>" (github.com cannot be embedded; this renders via the local gh auth) — raw linear.app/github.com PR urls are auto-rewritten to these; ' +
        'other unembeddable sites (e.g. Chromatic builds) become external link tabs that open in a new window. ' +
        'type "ext" opens a tab an installed EXTENSION provides: pass ext (its name), optionally tab (which of its tabs) and params — ' +
        'the host resolves it to the extension\'s sandboxed page and the human sees it in this session.',
      inputSchema: obj({
        type: { type: 'string', enum: ['url', 'content', 'ext'] },
        title: { type: 'string' },
        url: { type: 'string' },
        format: { type: 'string', enum: ['html', 'markdown'] },
        body: { type: 'string' },
        ext: { type: 'string', description: 'Extension name — for type "ext" (see GET /__api/extensions for what is installed)' },
        tab: { type: 'string', description: 'Which tab of that extension (manifest tabs[].id); defaults to its first — for type "ext"' },
        params: { type: 'object', description: 'Query params handed to the extension page — for type "ext"', additionalProperties: true },
        badge: { type: 'string' },
        ...SID_PROP,
      }, ['type', 'title']),
      run: async (a) => {
        const tab = await api('POST', `/__api/sessions/${sid(a)}/tabs`, {
          type: a.type, title: a.title, url: a.url, format: a.format, body: a.body,
          badge: a.badge,
          ext: a.ext, tab: a.tab, params: a.params,
        });
        return { tab_id: tab.id };
      },
    },
    {
      name: 'publish_artifact',
      description:
        'Publish a static artifact (an HTML file, a built app folder, a report, an image) so the human can open it ' +
        'from ANY device (laptop, phone). The host snapshots the file/folder and serves it on its own origin. ' +
        'Returns a HOST-RELATIVE path — NEVER print localhost URLs; show the returned `path` or rely on the chat card that appears. ' +
        'Directory: entry defaults to index.html; build with relative asset paths (Vite: base "./"). ' +
        'Re-publishing the same `path` creates a new version and updates the card. The page runs sandboxed (opaque origin: no cookies, ' +
        'no localStorage, no same-origin /__api calls). `share:true` also returns `share_url`: an expiring link (default 7 days) that opens THIS artifact ' +
        'without login — for sending to people who have no account (WhatsApp, email). It is absolute only when the host has ARIGAMI_PUBLIC_URL; otherwise relative + a warning.',
      inputSchema: obj({
        path: { type: 'string', description: 'Absolute path (or relative to the session cwd) to a file or directory' },
        title: { type: 'string' },
        entry: { type: 'string', description: 'Entry file inside a directory (default index.html)' },
        open: { type: 'boolean', description: 'Also open as a session tab (default true)' },
        notify: { type: 'boolean', description: 'Send a push notification with the link (default false)' },
        share: { type: 'boolean', description: 'Also mint an expiring public share link (no login needed to open it)' },
        share_days: { type: 'number', description: 'Share link lifetime in days (default 7, max 90)' },
        ...SID_PROP,
      }, ['path', 'title']),
      run: async (a) => {
        const r = await api('POST', `/__api/sessions/${sid(a)}/artifacts`, {
          path: a.path, title: a.title, entry: a.entry, open: a.open, notify: a.notify, share: a.share, share_days: a.share_days,
        });
        if (r?.error) throw new Error(r.error);
        return {
          artifact_id: r.artifact_id, path: r.path, version: r.version, bytes: r.bytes, files: r.files,
          warnings: r.warnings || [], share_url: r.share_url ?? null, share_exp: r.share_exp ?? null,
        };
      },
    },
    {
      name: 'render_ui',
      description:
        'Render a rich UI block (stats, table, bar/line chart, buttons, a form) as a card in this session\'s chat, written in OpenUI Lang. ' +
        'One statement per line, `root = Stack([...])` required, arguments POSITIONAL in the order below, optional ones may be omitted from the end; ' +
        'values are "strings", numbers, true/false, null, [arrays] and references to other statements. Button/Form submit come back to you as the human\'s next message ' +
        '(a Form adds a ```json block of its fields). Keep blocks small — one card, chart, table or form. Full syntax + examples: the `render-ui` skill. ' +
        'Prefer publish_artifact for whole pages.\n\nComponents:\n' + OPENUI_SIGNATURES,
      inputSchema: obj({
        ui: { type: 'string', description: 'OpenUI Lang source, e.g. root = Stack([s])\ns = Stat("Visitors", "12,480", "+8%")' },
        title: { type: 'string', description: 'Optional card title' },
        ...SID_PROP,
      }, ['ui']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/ui`, { ui: a.ui, title: a.title }),
    },
    {
      name: 'panel_card',
      description:
        'Keep a small live card beside the chat (the side of the session): a status, a table of results, links that the owner wants in sight while they read the conversation. ' +
        'The same id replaces the card in place, so update it when the facts change. Three cards at most. `ui` is OpenUI Lang, the same as render_ui, in a panel 320 px wide: keep it short. ' +
        'Not for an answer (write it in the chat), not for progress (set_progress) and not for a whole page (publish_artifact). When the owner closed a card, do not show it again.',
      inputSchema: obj({
        id: { type: 'string', description: 'A short slug: a-z, 0-9 and "-"' },
        title: { type: 'string', description: 'Up to 60 characters. Required, except with remove' },
        ui: { type: 'string', description: 'OpenUI Lang source. Required, except with remove' },
        remove: { type: 'boolean', description: 'Take the card down' },
      }, ['id']),
      run: (a) => {
        const at = `/__api/sessions/${sid({})}/panel-cards/${encodeURIComponent(a.id)}`;
        return a.remove ? api('DELETE', at) : api('PUT', at, { title: a.title, ui: a.ui });
      },
    },
    {
      name: 'share_artifact',
      description:
        'Mint an expiring public link for an already-published artifact (its CURRENT version). Anyone with the link can open that one artifact — ' +
        'nothing else — until it expires or is revoked. Use for "send the report to X". Absolute only when the host has ARIGAMI_PUBLIC_URL.',
      inputSchema: obj({
        artifact_id: { type: 'string' },
        days: { type: 'number', description: 'Lifetime in days (default 7, max 90)' },
        ...SID_PROP,
      }, ['artifact_id']),
      run: async (a) => {
        const r = await api('POST', `/__api/sessions/${sid(a)}/artifacts/${encodeURIComponent(a.artifact_id)}/share`, { days: a.days });
        if (r?.error) throw new Error(r.error);
        return { share_url: r.share_url, expires_at: r.exp, version: r.version, warnings: r.warnings || [] };
      },
    },
    {
      name: 'unshare_artifact',
      description: 'Revoke every live share link of an artifact — the links stop working immediately.',
      inputSchema: obj({ artifact_id: { type: 'string' }, ...SID_PROP }, ['artifact_id']),
      run: async (a) => {
        const r = await api('DELETE', `/__api/sessions/${sid(a)}/artifacts/${encodeURIComponent(a.artifact_id)}/share`);
        if (r?.error) throw new Error(r.error);
        return { revoked: r.revoked };
      },
    },
    {
      name: 'update_tab',
      description: 'Update fields of an existing tab.',
      inputSchema: obj({
        tab_id: { type: 'string' },
        title: { type: 'string' },
        url: { type: 'string' },
        format: { type: 'string', enum: ['html', 'markdown'] },
        body: { type: 'string' },
        badge: { type: 'string' },
        ...SID_PROP,
      }, ['tab_id']),
      run: (a) => {
        const patch = {};
        for (const k of ['title', 'url', 'format', 'body', 'badge']) if (a[k] !== undefined) patch[k] = a[k];
        return api('PATCH', `/__api/sessions/${sid(a)}/tabs/${a.tab_id}`, patch);
      },
    },
    {
      name: 'close_tab',
      description: 'Close a tab (the first "session" tab cannot be closed).',
      inputSchema: obj({ tab_id: { type: 'string' }, ...SID_PROP }, ['tab_id']),
      run: (a) => api('DELETE', `/__api/sessions/${sid(a)}/tabs/${a.tab_id}`),
    },
    {
      name: 'activate_tab',
      description: 'Bring a tab to the front.',
      inputSchema: obj({ tab_id: { type: 'string' }, ...SID_PROP }, ['tab_id']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/activate-tab`, { tabId: a.tab_id }),
    },
    {
      name: 'set_changes_explanation',
      description:
        "Store explanations of the session worktree's git changes, shown in the Changes tab (and open that tab). " +
        'Write the explanation text in the language the user asked for (any language; e.g. Hebrew, Spanish) — match the chat. ' +
        'files: [{path, summary, dir?}] — for each changed file, what changed and why (1–3 sentences). ' +
        'features: [{title, summary, files:[paths], details?, dir?}] — cross-file groupings: a coherent change that spans several files, ' +
        'with the files it touches and an optional longer "details" walkthrough. ' +
        'dir: optional text direction "rtl" | "ltr" | "auto" (default auto) — set "rtl" for Hebrew/Arabic/Farsi so it renders right-aligned. ' +
        'base: optional comparison ref the explanation is for — omit (or "HEAD") for uncommitted changes, or a branch/commit (e.g. "main", "abc1234") to explain what differs from it. ' +
        'mode: optional, one of "uncommitted" | "pr" | "work" — pass this explicitly when you were told which mode to explain (e.g. "work", this session\'s own base..HEAD plus its working tree); without it the host guesses from `base` alone, which can never resolve to "work". ' +
        'The Changes tab opens on this base. Read the matching diff first: GET /__api/sessions/:id/changes?mode=<mode> and /changes/diff?path=&mode=<mode>.',
      inputSchema: obj({
        language: { type: 'string', description: 'Human name of the explanation language, e.g. "Hebrew"' },
        base: { type: 'string', description: 'Comparison ref: "HEAD"/omit for uncommitted, or a branch/commit like "main"' },
        mode: { type: 'string', enum: ['uncommitted', 'pr', 'work'], description: 'Which Changes-tab view this explanation is for' },
        files: {
          type: 'array',
          items: obj({ path: { type: 'string' }, summary: { type: 'string' }, dir: { type: 'string', enum: ['rtl', 'ltr', 'auto'] } }, ['path', 'summary']),
        },
        features: {
          type: 'array',
          items: obj({
            title: { type: 'string' },
            summary: { type: 'string' },
            files: { type: 'array', items: { type: 'string' } },
            details: { type: 'string' },
            dir: { type: 'string', enum: ['rtl', 'ltr', 'auto'] },
          }, ['title', 'summary']),
        },
        ...SID_PROP,
      }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/changes/explanation`, {
        language: a.language, files: a.files, features: a.features, base: a.base, mode: a.mode,
      }),
    },
    {
      name: 'set_status_summary',
      description:
        "Deliver a session's status brief (shown in the header Summary popover). This is the ONLY deliverable of a " +
        'summary run — the summary does not exist until you call it. text: the brief as markdown, in the language of the ' +
        'conversation. tldr: a 2–3 line plain-text condensation of the brief (shown as the sidebar tooltip). ' +
        'at_seq: the transcript sequence number you were told this summary accounts for (pass it back verbatim).',
      inputSchema: obj({
        text: { type: 'string', description: 'The status brief, markdown, in the conversation language' },
        tldr: { type: 'string', description: '2–3 line plain-text condensation of the brief (sidebar tooltip)' },
        at_seq: { type: 'number', description: 'The chat seq this summary covers (given to you in the prompt)' },
        ...SID_PROP,
      }, ['text']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/summary/result`, {
        text: a.text, tldr: a.tldr, atSeq: a.at_seq,
      }),
    },
    {
      name: 'turn_outcome',
      // claude hides MCP tools behind a search when there are many: this one is needed in every turn
      _meta: { 'anthropic/alwaysLoad': true },
      description:
        'Say how this turn ends. Call it once, when the work is done and before you write your final message. Then write the final message, with the full answer, as the last thing in the turn. ' +
        'needs_answer: you cannot go on without the owner (put the question in ask). waiting: something else must happen first (name it in on). ' +
        'finished: the request is done. Not for "anything else?". When unsure, say finished. The owner sees only your text in the chat, not your thinking and not ask: this call only tells the list where the session stands.',
      inputSchema: obj({
        outcome: { type: 'string', enum: ['needs_answer', 'waiting', 'finished'] },
        ask: { type: 'string', description: 'needs_answer: the question, one short sentence' },
        on: { type: 'string', description: 'waiting: the session, pull request or time you wait for' },
        state_id: { type: 'string', description: "One of the owner's own states, when one fits better" },
      }, ['outcome']),
      run: async (a) => {
        await api('POST', `/__api/sessions/${sid({})}/outcome`, { kind: a.outcome, ask: a.ask, on: a.on, stateId: a.state_id });
        // A tool call cannot end a turn: the engine always gives the model one more step after this result, and that step is the answer.
        return { ok: true, note: 'Now write your final message to the owner, with the full answer. The owner sees only your text in the chat, not your thinking and not ask. If you already wrote the full answer in this turn, do not repeat it: write its main point in one sentence.' };
      },
    },
    {
      name: 'request_action',
      description:
        'Show an action bar with buttons in the session UI. Answers come ONLY from a human click (delivered as a user message). ' +
        'Sends a push notification to the human\'s phone, so use it for real decisions, not status updates (use set_status_summary / set_progress for those). ' +
        'Best practice: one short question in `prompt` (what you need decided and why, ≤200 chars — that is the notification body), 2–4 buttons with clear labels, ' +
        'and stop working until the answer arrives. Do NOT use it for things the human has to DO: signing in anywhere is sign_in; CAPTCHA, payment, a push approval is request_screen.',
      inputSchema: obj({
        prompt: { type: 'string' },
        buttons: {
          type: 'array',
          items: obj({ label: { type: 'string' }, value: { type: 'string' }, style: { type: 'string', enum: ['primary', 'default', 'danger'] } }, ['label', 'value']),
        },
        kind: { type: 'string', description: 'A3: short machine tag of the action type ("send-email", "merge", "post:facebook"). In a session born from an agent the human can tick "auto-approve this kind from now on"; kinds already in the agent\'s autoApprove list are answered by the host at once with the primary button (the result says autoApproved:true + the value).' },
        ...SID_PROP,
      }, ['prompt', 'buttons']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/action`, { prompt: a.prompt, buttons: a.buttons, kind: a.kind }),
    },
    {
      name: 'request_review',
      description: 'Sugar: set status to "In Review" and show a review card (Request changes / Approve). Approve is the one approval action (same as the Changes tab\'s): for your own work it stamps metadata.review.state="approved" (a child branch then becomes mergeable by the host); for someone else\'s PR it posts an APPROVE review. Already approved and unchanged → the card shows Approved. The answer arrives as a message.',
      inputSchema: obj({ summary: { type: 'string' }, ...SID_PROP }),
      run: async (a) => {
        const id = sid(a);
        await api('PATCH', `/__api/sessions/${id}`, { status: 'In Review' });
        return api('POST', `/__api/sessions/${id}/action`, {
          prompt: a.summary || 'The agent finished — review the changes',
          kind: 'review',
          buttons: [
            { label: 'Request changes', value: 'request-changes' },
            { label: 'Approve', value: 'approve', style: 'primary' },
          ],
        });
      },
    },
    {
      name: 'propose_pull_request',
      restrictedOnly: true,
      description: 'Tell the owner which pull request you opened for this session\'s work: pass its GitHub url. The owner confirms it once on a card; from then on it is this session\'s pull request (Changes, Approve, Merge on GitHub). Go on working: a [host] line tells you the answer. The host does not check the url for you: propose one that is open, and only your own.',
      inputSchema: obj({ url: { type: 'string', description: 'https://github.com/<owner>/<repo>/pull/<number>' }, ...SID_PROP }, ['url']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/pull-request`, { url: a.url }),
    },
    {
      name: 'register_listener',
      description:
        'Arm a deterministic poller for an external event this session is waiting on, so you can stop working and be woken when something happens — instead of polling yourself. ' +
        'type "github-pr" — watches a pull request and wakes this session (with a thin pointer; you then re-fetch and decide) on new reviews/comments/approval, CI failures, merge conflicts, and once when it is merged/closed. ' +
        'PR target: pass a github PR url, or owner+repo+number; if you omit both, it infers the PR for the current branch in the session worktree. ' +
        'PR fire_on (default ["new_review","new_comment","ci_failed","conflicts"]): any of new_review | approved | changes_requested | new_comment | ci_failed (a check-run/status turned red — fires once per check per push) | ci_passed (ALL checks green — once per push) | conflicts (PR became unmergeable — once until resolved) | new_push (new commits on the PR head — once per head; for review sessions). Reviews/comments by the GitHub user this host is signed in as are ignored — on a PR you review, the author\'s replies still wake you. ' +
        'type "linear-issue" — watches a Linear ticket and wakes this session when someone comments on it (or, opted-in, when its status/assignee changes), and once when it is completed/canceled. ' +
        'Issue target: pass issue_id (the ENG-XXXX identifier or the UUID). ' +
        'Linear fire_on (default ["new_comment"]): any of new_comment | status_changed | assignee_changed. Comments authored by this session\'s own Linear user are ignored. ' +
        'type "slack" — watches a Slack channel/DM (or a single thread) and wakes this session on new messages. ' +
        'Slack target: pass channel_id (a channel/DM id like C0123ABCD / D0123ABCD), optionally thread_ts to watch one thread, or a Slack message url. Requires a Slack user token connected in the host settings. ' +
        'Slack fire_on (default ["new_message"]): any of new_message | mention (a message that @-mentions you) | reply (a threaded reply). Messages authored by your own Slack user are ignored — pass ignore_user_id to self-filter a DIFFERENT identity instead (e.g. when a separate bot token does the actual posting and the connected user token is a human\'s, so "your own Slack user" would otherwise wrongly mean that human). ' +
        'type "host-load" — watches THIS MACHINE and wakes this session when it calms down. This is how you PAUSE instead of making a loaded box worse: call host_resources, see "critical", register this, and stop. '
        + 'until: "ok" (default, comfortable) | "not-critical" (just out of the red); for_sec: how long it must HOLD before waking you (default 60 — load is spiky and a one-sample dip is not a free machine); interval_sec: min 15. '
        + 'The wake-up carries the heaviest processes, so you can see what had been eating it. No target required. '
        + 
        'type "whatsapp" — watches the local WhatsApp DB (written by the whatsapp-mcp Baileys process) and wakes this session when new incoming messages arrive. No target required. ' +
        'For personal chats (default): omit group_jid — only direct messages are tracked. ' +
        'For a specific group: pass group_jid (e.g. "120363000000000000@g.us") — tracking starts immediately and stops when the listener is cancelled. Group messages are NOT stored unless explicitly subscribed. ' +
        'To wake only for specific people/groups: pass contacts — ALWAYS an ARRAY of strings, so ONE contact is a one-element array (e.g. contacts:["+972500000000"]). ' +
        'Each entry may be a JID (…@s.whatsapp.net / …@lid / …@g.us), an E.164 phone (+972…), or a display-name substring; the host resolves each entry against the WhatsApp DB at registration (phone → its LID too, name → every matching contact/group) and stores the resolved JIDs, so matching is exact. ' +
        'A message matches when its chat JID, or its sender JID inside a group, is in the set; the wake message names the matched contact. Empty/absent contacts = no contact filter. Combines with group_jid as AND. An entry that resolves to nothing is a registration error. ' +
        'Optionally pass db_path to override the default DB location. ' +
        'type "sms" — watches for inbound SMS messages forwarded by the phone\'s SMS Gateway app via webhook. ' +
        'Optionally pass from_filter to only match SMS from a specific number (partial match). ' +
        'It auto-stops on the terminal event (merge/close, or completed/canceled), after ttl_days (default 7), or when this session is archived. Returns the listener {id, label, ...}.',
      inputSchema: obj({
        // EXT: the enum is filled in at startup from GET /__api/listener-types so
        // a type an extension contributed is offered like a built-in one; the
        // static list here is the fallback when the host isn't answering yet.
        type: { type: 'string', enum: ['github-pr', 'linear-issue', 'slack', 'whatsapp', 'sms', 'host-load'], description: 'Listener type (default github-pr)' },
        url: { type: 'string', description: 'GitHub PR url, or a Slack message url (for type slack)' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        issue_id: { type: 'string', description: 'Linear issue identifier (ENG-1234) or UUID — for type linear-issue' },
        channel_id: { type: 'string', description: 'Slack channel/DM id (C…/D…/G…) — for type slack' },
        thread_ts: { type: 'string', description: 'Slack thread ts to watch a single thread — for type slack' },
        ignore_user_id: { type: 'string', description: 'Slack user id to self-filter instead of the connected token\'s own user — for type slack. Use when a different identity (e.g. a bot token) does the actual posting.' },
        fire_on: { type: 'array', items: { type: 'string', enum: ['new_review', 'approved', 'changes_requested', 'new_comment', 'ci_failed', 'ci_passed', 'conflicts', 'new_push', 'status_changed', 'assignee_changed', 'new_message', 'mention', 'reply', 'new_sms', 'host_clear'] } },
        until: { type: 'string', enum: ['ok', 'not-critical'], description: 'host-load: how calm is calm enough (default "ok")' },
        for_sec: { type: 'number', description: 'host-load: how long the bar must hold before waking you (default 60)' },
        group_jid: { type: 'string', description: 'WhatsApp group JID to track (e.g. "120363000000000000@g.us") — for type whatsapp. Omit for personal messages only.' },
        contacts: { type: 'array', items: { type: 'string' }, description: 'WhatsApp contact filter — an ARRAY of JIDs / E.164 phones / display-name substrings (one contact = one-element array, e.g. ["+972500000000"]). Only messages whose chat or group-sender resolves to one of them wake the session. Omit for no contact filter. For type whatsapp.' },
        db_path: { type: 'string', description: 'Override WhatsApp DB path (for type whatsapp, default: <whatsapp-mcp data dir>/whatsapp.db — ~/.local/lib/whatsapp-mcp/data natively, /data/.arigami/whatsapp/data in Docker)' },
        from_filter: { type: 'string', description: 'SMS sender filter — partial match on phone number (for type sms)' },
        ttl_days: { type: 'number', description: 'Auto-stop after this many days (default 7)' },
        interval_sec: { type: 'number', description: 'Poll interval seconds (default 10 for whatsapp, 30 for others)' },
        folder_name: { type: 'string', description: 'Place the session this listener wakes in this project folder, creating it if missing. Listeners wake their existing session; they do not spawn one.' },
        folder_id: { type: 'string', description: 'Place the listener session in this project folder id; wins over folder_name.' },
        ...SID_PROP,
      }),
      // Extension types take their own arguments (declared in the provider's
      // schema), so anything the caller passed that isn't a core field rides along.
      run: (a) => {
        const { session_id, ...rest } = a || {};
        return api('POST', `/__api/sessions/${sid(a)}/listeners`, { ...rest, folderId: a.folder_id, folderName: a.folder_name, type: a.type || 'github-pr' });
      },
    },
    {
      name: 'list_listeners',
      description: 'List the listeners armed for this session (id, type, label, status, firedCount).',
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('GET', `/__api/sessions/${sid(a)}/listeners`),
    },
    {
      name: 'cancel_listener',
      description: 'Cancel (remove) a listener by id.',
      inputSchema: obj({ listener_id: { type: 'string' }, ...SID_PROP }, ['listener_id']),
      run: (a) => api('DELETE', `/__api/sessions/${sid(a)}/listeners/${a.listener_id}`),
    },
    {
      name: 'request_screen',
      description:
        'Hand the shared desktop over to the human for a step only their hands can do — CAPTCHA, payment, a push/app approval, an interactive installer, or an installer. Signing in to a site is sign_in, not this (inside it, a CAPTCHA / push is sign_in({site, human})). ' +
        'Shows a live embedded view in the chat with a "Take over" / "Done" control and pushes a notification to the human\'s phone. ' +
        'BLOCKS until they click Done (or ~30 min timeout); the response may include a short note about what they did. ' +
        'Best practice (see the machine-work skill): (1) call capture_screen right before, so the human sees where you are; ' +
        '(2) `prompt` = one sentence on what you were trying to do and where you got stuck; (3) set `reason` to the closest category — it drives the notification title; ' +
        '(4) `hint` = exactly what the human should do and what "done" looks like (e.g. "enter the SMS code and wait for the dashboard, then click Done"); ' +
        '(5) after it returns, verify the state yourself (re-read the page / capture_screen) before continuing — do not assume it worked; ' +
        '(6) never ask for passwords or codes in chat. Signing in (username / password / one-time code) is NOT this tool: call sign_in. ' +
        'Opens in Watch (view-only) mode; the human can click "Take over" to drive the machine, then "Done". Returns {takenOver: boolean, note?: string} — takenOver=true means the human actually intervened. ' +
        'Do not call it for questions or decisions — use request_action for those.',
      inputSchema: obj(
        {
          prompt: { type: 'string', description: 'What you were doing and why you need the human (shown in the card and the push).' },
          reason: { type: 'string', enum: ['login', '2fa', 'captcha', 'payment', 'other'], description: 'Why the human is needed. Drives the card label and push title.' },
          hint: { type: 'string', description: 'Exactly what to do and what "done" looks like.' },
          shared: { type: 'boolean', description: 'The step is on the SHARED desktop (the owner\'s screen). Automatic while you hold it: your lease is parked until the human answers, then you get it back first.' },
          ...WAIT_PROP,
          ...SID_PROP,
        },
        ['prompt']
      ),
      run: (a) =>
        blockingCall('/__mcp/screen-request', {
          session_id: sid(a),
          prompt: a.prompt,
          ...(a.reason ? { reason: a.reason } : {}),
          ...(a.hint ? { hint: a.hint } : {}),
          ...(a.shared === true ? { shared: true } : {}),
        }, a.wait_key),
    },
    {
      name: 'request_setup',
      description:
        'Ask for a capability this host does not have yet (JIT setup) — call it whenever a tool answers {needs_setup:"<capability>", why, hint}. ' +
        'Capability ids: identity (Google login in Chrome) · claude (Claude account) · codex (ChatGPT login / OpenAI key) · gemini (Google sign-in for the Antigravity CLI) — the engine logins, each only for sessions on that engine · git (gh/PAT) · repo:<name> · whatsapp · composio:<toolkit> (gmail/googledrive/googlecalendar/slack/linear/notion…) · desktop · push · remote (tailscale) · telemetry · voice:<openai|elevenlabs|cartesia|deepgram> / telephony:twilio (voice & phone keys). ' +
        'The host posts a Setup card in the chat (with a QR / token field / OAuth button / Auto-Manual switch as appropriate) and pushes "the agent needs <capability>" to the human\'s phone. ' +
        'mode: omit to let the host pick — "auto" when a Google identity is connected and the capability is auto-capable, else "manual". ' +
        'ALWAYS BLOCKS (≤15 min) until the human acts on the card: connects it manually → {state:"done"}, clicks "Not now" → {state:"skipped"}, nobody → {state:"timeout"}, or clicks "Connect automatically" (consent) → {state:"auto", id, playbook}. `mode` only PRESELECTS the card switch — there is never auto without that click. On "skipped"/"timeout" offer an alternative, never nag. ' +
        'AUTO: YOU then run the named playbook skill (connect-<provider>, machine-work rules: never type passwords/2FA yourself — a sign-in is sign_in, CAPTCHA / push approval is request_screen — ≤2 attempts, one final screenshot as evidence), narrate with report_setup({capability, line}) and finish with report_setup({capability, ok}). ' +
        'If the capability is already connected you get {state:"done", already:true} at once (one audit line is still written). why: one short clause the card shows ("read your inbox"); defaults to the capability title.',
      inputSchema: obj(
        {
          capability: { type: 'string', description: 'Registry id, e.g. "composio:gmail", "repo:my-app", "whatsapp"' },
          why: { type: 'string', description: 'What you need it for — shown on the card and in the push (when you run as an agent, identity/composio connect to YOUR agent: its Chrome profile + its own Composio account; the shared one is used only as a fallback)' },
          mode: { type: 'string', enum: ['auto', 'manual', 'ask'], description: 'Omit for the host default (auto when possible)' },
          ...WAIT_PROP,
          ...SID_PROP,
        },
        ['capability', 'why']
      ),
      run: (a) =>
        blockingCall('/__mcp/setup-request', {
          session_id: sid(a),
          capability: a.capability,
          why: a.why,
          ...(a.mode ? { mode: a.mode } : {}),
        }, a.wait_key),
    },
    {
      name: 'report_setup',
      description:
        'Close an AUTO setup you ran yourself (after request_setup returned state:"auto"). ok:true → the card turns green (with your screenshot if `evidence` is a published artifact path like "/__artifacts/<id>/") and the capability is re-checked; ' +
        'ok:false → the card goes to state "failed" in MANUAL mode with `detail` as the reason so the human can finish it (call request_setup again to wait for them). ' +
        'Progress: omit `ok` and pass `line` ("Opening Composio…") to append one narration line to the card (a few lines at most). Always close it — an unreported auto setup times out after 15 min. ' +
        'A card that was closed by a timeout / session restart is reopened and updated by your report ({closed:true}); {closed:false, reason:"skipped by the human"} means the human clicked "Not now" — do not retry.',
      inputSchema: obj(
        {
          capability: { type: 'string' },
          ok: { type: 'boolean', description: 'Final outcome. Omit together with `line` for a progress update.' },
          line: { type: 'string', description: 'Progress narration line (no ok) — shown on the card' },
          evidence: { type: 'string', description: 'Host-relative artifact path of the final screenshot, e.g. /__artifacts/abc123/' },
          detail: { type: 'string', description: 'Short outcome / failure reason (no secrets)' },
          id: { type: 'string', description: 'The setup id from request_setup (optional — capability alone resolves the open card)' },
          ...SID_PROP,
        },
        ['capability']
      ),
      run: (a) =>
        api('POST', '/__mcp/setup-report', {
          session_id: sid(a),
          capability: a.capability,
          ...(a.ok === undefined && a.line ? { line: a.line } : { ok: !!a.ok }),
          ...(a.evidence ? { evidence: a.evidence } : {}),
          ...(a.detail ? { detail: a.detail } : {}),
          ...(a.id ? { id: a.id } : {}),
        }),
    },
    {
      name: 'whatsapp',
      description:
        'Read or send WhatsApp on the human\'s own account (linked-device bridge on the host). ' +
        'tool: list_chats | list_messages | search_contacts | search_messages | get_chat | get_message_context | get_recent_messages | download_media | send_message; ' +
        'args: that tool\'s arguments (e.g. list_chats {limit, query}; list_messages {chat_jid, limit}; search_contacts {query}; download_media {chat_jid, message_id} returns a local file path (50 MiB limit); send_message {recipient, message}). ' +
        'If WhatsApp is not connected yet the result is {needs_setup:"whatsapp", why, hint} — do NOT say you have no access: call request_setup({capability:"whatsapp", why}) so the human gets the QR card in the chat, then retry. ' +
        'send_message is NOT sent by this call: the owner gets a card with the recipient and your exact text, and the host sends it only if they press Send — you get {pending:true}; stop and wait for the "[host] …" message. Write the message exactly as it should go out. ' +
        'Returns {ok:true, result} (the MCP content blocks) or {ok:false, error}.',
      inputSchema: obj({ tool: { type: 'string' }, args: { type: 'object', additionalProperties: true }, why: { type: 'string', description: 'What you need it for — shown on the setup card' }, ...SID_PROP }, ['tool']),
      run: (a) => api('POST', '/__api/whatsapp/tool', { tool: a.tool, args: a.args || {}, why: a.why }),
    },
    {
      name: 'send_batch',
      description:
        'Put SEVERAL messages to people on ONE approval card (comments, WhatsApp, Slack, email — up to 100). The owner sees every item verbatim, can untick any, and presses Send once; only then does the host make each call, in order, with exactly the args you gave. ' +
        'Nothing is sent by this call: on {pending:true} stop and wait for one "[host] …" message with a result per item. ' +
        'server + tool = the same tool you would call directly: mcp__linear__save_comment → {server:"linear", tool:"save_comment", args}; mcp__composio-mcp__GMAIL_SEND_EMAIL → server "composio-mcp"; an extension → "ext-<name>"; WhatsApp → {server:"whatsapp", tool:"send_message", args:{recipient, message}}. ' +
        'If any item is invalid no card is filed and the error names it.',
      inputSchema: obj({
        items: {
          type: 'array',
          items: obj({ server: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object', additionalProperties: true, description: 'Exactly the tool\'s arguments, as they should go out' } }, ['server', 'tool', 'args']),
        },
        why: { type: 'string', description: 'Shown on the card' },
      }, ['items']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/outbound/batch`, { items: a.items, why: a.why }),
    },
    {
      name: 'call_contact',
      description:
        'Phone ANOTHER person for the owner (stage 4a): files a card with the recipient, goal, the brief the voice caller will follow, caller ID and cost — NOTHING dials until the owner presses Send. ' +
        'to = a WhatsApp contact name or a phone number (+… international; a local number only when Settings has a default country code); never guess a number — if the result says it is unknown or ambiguous, ask the owner. ' +
        'The caller introduces itself as the owner\'s digital assistant, follows only the brief, can take notes, ask the owner (≤60 s) or transfer to them, and leaves a voicemail per settings. ' +
        'Refusals (quiet hours/Shabbat, daily cap, budget, opted out) come back as {ok:false, error} — tell the owner the reason. On success {pending:true}: stop and wait for the "[host] …" lines; the outcome, summary and transcript arrive as a card when the call ends. ' +
        'If Twilio is not connected you get {needs_setup} — call request_setup({capability:"telephony:twilio", why}).',
      inputSchema: obj({
        to: { type: 'string', description: 'Contact name or phone number' },
        goal: { type: 'string', description: 'One sentence: what the call should achieve' },
        brief: { type: 'string', description: 'What the caller may say, ask and agree to — full sentences; it never goes beyond this' },
        caller_id: { type: 'string', description: 'Optional: "agent" (the agent\'s Twilio number) or "owner" (the owner\'s own number, once verified); default from settings' },
        language: { type: 'string', enum: ['he', 'en'], description: 'Optional: the call\'s language (default the voice language)' },
        voicemail: { type: 'string', description: 'Optional: the short message to leave on an answering machine' },
        why: { type: 'string', description: 'Shown on the card' },
        ...SID_PROP,
      }, ['to', 'goal', 'brief']),
      run: (a) => api('POST', '/__api/voice/call', { to: a.to, goal: a.goal, brief: a.brief, caller_id: a.caller_id, language: a.language, voicemail: a.voicemail, why: a.why }),
    },
    {
      name: 'send_sms',
      description:
        'Send an SMS to ANOTHER person from the agent\'s Twilio number (stage 4a): files a card with the recipient and your exact text — NOTHING is sent until the owner presses Send. ' +
        'to = a WhatsApp contact name or a phone number; never guess a number. Refusals come back as {ok:false, error}. On success {pending:true}: stop and wait for the "[host] …" message. Replies to the number land in the "Voice calls" session and wake sms listeners.',
      inputSchema: obj({ to: { type: 'string', description: 'Contact name or phone number' }, text: { type: 'string', description: 'The exact message' }, why: { type: 'string', description: 'Shown on the card' }, ...SID_PROP }, ['to', 'text']),
      run: (a) => api('POST', '/__api/voice/sms', { to: a.to, text: a.text, why: a.why }),
    },
    {
      name: 'check_setup',
      description:
        'Cheap probe: is a capability connected right now? Returns {ok:true, detail}, the needs_setup shape {needs_setup, why, hint}, or {ok:false, denied:true, detail, hint} when it IS connected but your agent\'s tool allowlist excludes it (then request_setup cannot help — ask the human via request_action instead). ' +
        'Use it BEFORE calling a provider MCP tool that cannot report needs_setup itself (e.g. Composio Gmail tools: check_setup({capability:"composio:gmail", why:"read your inbox"})). Cached ~60s for Composio. `why` defaults to the capability title.',
      inputSchema: obj({ capability: { type: 'string' }, why: { type: 'string' }, ...SID_PROP }, ['capability']),
      run: (a) => api('GET', `/__api/setup/capabilities/${encodeURIComponent(a.capability)}?why=${encodeURIComponent(a.why || '')}`),
    },
    {
      name: 'capture_screen',
      description:
        'Take a screenshot of the session\'s desktop and post it in the chat as a screenshot card. Screenshots are for the HUMAN\'s timeline, not a log — fewer, meaningful ones. ' +
        'Required moments only (machine-work skill): (a) once the first page has loaded, (b) right before request_screen, (c) right after it returns, to verify the human\'s step, (d) the final state or a failure. ' +
        'Any other capture only when YOU need to see the screen to decide what to do next — then it is a viewing tool, not documentation. Never after every click/scroll/form field. ' +
        'Frames that look the same as the previous screenshot are deduped server-side: you get {ok, duplicate:true, url:<previous>} and no new card — do not retry. ' +
        'Give a short factual `caption` ("Login page loaded", "Order confirmed #123"). Returns {ok, url, ts}; {ok:false, error} if no screen is available — then continue without screenshots, do not improvise your own.',
      inputSchema: obj({ caption: { type: 'string', description: 'What this screenshot shows (short, factual).' }, ...SID_PROP }),
      run: async (a) => {
        try {
          return await api('POST', `/__api/sessions/${sid(a)}/screenshot`, { ...(a.caption ? { caption: a.caption } : {}) });
        } catch (e) {
          return { ok: false, error: String(e?.message || e) };
        }
      },
    },
    // ---- DESKTOP CONTROL — engine-neutral: any session, Claude or Codex, drives its OWN desktop ----------------
    {
      name: 'desktop_screenshot',
      description:
        'Take a FRESH screenshot of this session\'s own desktop right now and get it back as an IMAGE you can look at (also saved as a file: `file`). ' +
        'Coordinates in the image are screen pixels — exactly what desktop_pointer takes; `width`/`height` are the screen size. ' +
        'Look at the screen before every action that depends on it, and again after it: this tool never returns a cached frame. ' +
        'For anything inside a browser page prefer the browser_* tools (precise, cheap); use the desktop tools for what is outside the page — other windows, menus, installers, apps. ' +
        'Never use them to type passwords, 2FA or other secrets: signing in is sign_in (the host types vault values; you never see them).',
      inputSchema: obj({ ...SHARED_PROP, ...SID_PROP }),
      run: async (a) => {
        const r = await api('POST', `/__api/sessions/${sid(a)}/desktop/screenshot`, a.shared === true ? { shared: true } : {});
        if (r && r.ok === false) return r;
        return {
          __image: { data: r.png_base64, mimeType: 'image/png' },
          ok: true, width: r.width, height: r.height, ts: r.ts, file: r.file,
          ...(r.shared ? { shared: true } : {}),
          coordinates: 'screen pixels, origin top-left',
        };
      },
    },
    {
      name: 'desktop_pointer',
      description:
        'Move or click the mouse on this session\'s own desktop. action: move | click | double_click | right_click | middle_click | drag (from x,y to x2,y2) | scroll (at x,y by dy wheel ticks: >0 down, <0 up). ' +
        'x/y are screen pixels from desktop_screenshot. After acting, take another desktop_screenshot to confirm it did what you meant.',
      inputSchema: obj({
        action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll'] },
        x: { type: 'number' }, y: { type: 'number' },
        x2: { type: 'number', description: 'drag: end x' }, y2: { type: 'number', description: 'drag: end y' },
        dy: { type: 'number', description: 'scroll: wheel ticks, >0 down, <0 up' },
        ...SHARED_PROP,
        ...SID_PROP,
      }, ['action', 'x', 'y']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/desktop/act`, { action: a.action, x: a.x, y: a.y, x2: a.x2, y2: a.y2, dy: a.dy, ...(a.shared === true ? { shared: true } : {}) }),
    },
    {
      name: 'desktop_keyboard',
      description:
        'Type text (any printable text; `text`) or press a key / combo (`key`, e.g. Return, Tab, Escape, ctrl+l, ctrl+a, alt+F4) on this session\'s own desktop, into whatever has focus. ' +
        'Click the target first. A sign-in field is sign_in({site, fill}) (the host types it from the vault) — but whatever the human wrote in the chat themselves (a code, a password) and asked you to enter, type it here.',
      inputSchema: obj({
        text: { type: 'string', description: 'Text to type' },
        key: { type: 'string', description: 'A key or combo like ctrl+l' },
        from_human: { type: 'boolean', description: 'shared desktop only: this text is what the human wrote in the chat themselves and asked you to enter' },
        ...SHARED_PROP,
        ...SID_PROP,
      }),
      run: (a) => {
        if (a.text !== undefined && a.key !== undefined) throw new Error('pass either text or key, not both');
        if (a.text === undefined && a.key === undefined) throw new Error('pass text or key');
        const extra = a.shared === true ? { shared: true, ...(a.from_human === true ? { from_human: true } : {}) } : {};
        return api('POST', `/__api/sessions/${sid(a)}/desktop/act`, a.text !== undefined ? { action: 'type', text: a.text, ...extra } : { action: 'key', key: a.key, ...extra });
      },
    },
    {
      name: 'desktop_launch',
      description:
        'Start a program on this session\'s own desktop, detached so it keeps running after the call (a plain background shell command dies with its shell). ' +
        '`command` is one program name or path, its arguments go in `args`. Returns the pid; stop it with desktop_quit. ' +
        'To open a browser with a persistent profile and NO automation port: command "google-chrome", args ["--user-data-dir=<dir>", "--password-store=basic", "--no-first-run", "<url>"].',
      inputSchema: obj({
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        ...SHARED_PROP,
        ...SID_PROP,
      }, ['command']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/desktop/launch`, { command: a.command, args: a.args || [], ...(a.shared === true ? { shared: true } : {}) }),
    },
    {
      name: 'shared_desktop_acquire',
      description:
        "Take the SHARED desktop — the owner's own screen, with their real browser where they are signed in to Google — for one job. A sign-in does NOT start here: sign_in takes the desktop itself. " +
        'One session at a time: {granted:true} = yours, act with the desktop_* tools and shared:true; {queued:true, position} = STOP and end your turn — the host messages you "[host] Your turn…" when it is yours (never poll, never xinput on it). ' +
        '`site` = the site you are signing in to: only its URLs, the sign-in providers and the owner\'s account email can be typed there; no passwords, no pasting, no closing windows. ' +
        'It goes back after 60 s without an action; request_screen parks it (others may use the screen meanwhile, you get it back first). While the owner uses the screen your action waits: {moved:true} = take a screenshot and go on; {paused:true} = end your turn, the host starts you again (do not tell the human about either). Release it with shared_desktop_release as soon as you are done.',
      inputSchema: obj({
        site: { type: 'string', description: 'The site you are signing in to, e.g. todoist.com' },
        reason: { type: 'string', description: 'One line the owner sees in the cockpit' },
        ...SID_PROP,
      }, ['site']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/shared-desktop/acquire`, { site: a.site, reason: a.reason || '' }),
    },
    {
      name: 'shared_desktop_release',
      description: 'Give the shared desktop back (or leave its queue). Call it as soon as you are done on it — the next session is waiting.',
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/shared-desktop/release`, {}),
    },
    {
      name: 'desktop_quit',
      description: 'Stop a program you started with desktop_launch (by pid).',
      inputSchema: obj({ pid: { type: 'number' }, ...SID_PROP }, ['pid']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/desktop/quit`, { pid: a.pid }),
    },
    {
      name: 'sign_in',
      description:
        'THE way to get signed in anywhere — a website, a service, or a CLI (site: "gcloud"). The host runs the order itself: a connection it already has (MCP / Composio) → ' +
        "a saved login that is really signed in → a NEW sign-in in the owner's own Chrome on the shared desktop, with real mouse and keyboard. It waits, then answers ONE of: " +
        '{status:"signed_in", via, next} — do what next says; {status:"blocked", reason} — stop and report that one reason; ' +
        "{status:\"driving\", next} — the site's sign-in is open in the owner's Chrome and the shared desktop is yours: look with desktop_screenshot({shared:true}), click with desktop_pointer({shared:true}), " +
        'and for a username / password / one-time-code field click into it and call sign_in({site, fill:"username"|"password"|"otp"}) — the HOST types it from the vault, you never see or type a secret. ' +
        'A CAPTCHA, an SMS code or a push only the owner can do: sign_in({site, human:"<exactly what to do>"}). When the page shows you signed in: sign_in({site, done:true}). ' +
        'The owner has more than one account (work / personal)? pass account (an email, "work.example", a Chrome profile name).',
      inputSchema: obj({
        site: { type: 'string', description: 'The site (a domain or url, e.g. facebook.com or https://app.todoist.com/auth/login), a service name, or "gcloud"' },
        reason: { type: 'string', description: 'One short line the owner sees: what you need it for' },
        account: { type: 'string', description: 'Which of the owner\'s accounts: an email, a Chrome profile name, or a domain (work.example)' },
        browser: { type: 'boolean', description: 'You need the site in your browser even though the host has an API connection for it' },
        url: { type: 'string', description: 'A connect playbook\'s consent / authorize page (https) to finish in the owner\'s Chrome, where their Google is signed in; done gives the desktop back' },
        fill: { type: 'string', enum: ['username', 'password', 'otp'], description: 'driving only: the host types this vault value into the field you clicked into' },
        human: { type: 'string', description: 'driving only: the one step only the owner can do, in one line ("solve the I\'m-not-a-robot check")' },
        done: { type: 'boolean', description: 'driving only: the page shows you signed in — the host checks the session and brings it into your browser' },
        ...WAIT_PROP,
        ...SID_PROP,
      }),
      run: (a) => blockingCall(`/__api/sessions/${sid(a)}/sign-in`, {
        site: a.site, reason: a.reason, account: a.account, ...(a.browser === true ? { browser: true } : {}), ...(a.url ? { url: a.url } : {}),
        ...(a.fill ? { fill: a.fill } : {}), ...(a.human ? { human: a.human } : {}), ...(a.done === true ? { done: true } : {}),
      }, a.wait_key),
    },
    // VAULT2: the owner's named details beyond a sign-in — a card number, an ID number, a customer code. Names and
    // outcomes reach the model; a value goes cockpit → host → the page, never through a tool result.
    {
      name: 'vault_fields',
      description:
        "Which details the owner's vault holds for a site — entries (accounts) with their FIELD NAMES and types, never a value. " +
        'Call it before vault_fill to learn the names, and before vault_collect to see what is missing. ' +
        'Standard names: username, password, otp; anything else is a name the owner or an agent gave (e.g. "card_number", "id_number", "expiry").',
      inputSchema: obj({
        site: { type: 'string', description: 'The site the details belong to (a domain or url)' },
        ...SID_PROP,
      }, ['site']),
      run: (a) => api('GET', `/__api/sessions/${sid(a)}/vault/fields?site=${encodeURIComponent(a.site)}`),
    },
    {
      name: 'vault_collect',
      description:
        'Ask the human for private details you need for a site (card number and expiry, an ID number, a customer code…) on a SECURE FORM only they see: the cockpit encrypts what they type straight into their vault; ' +
        'you get back {status:"saved", entry:{id, title, fields:[names]}} and never a value. Then vault_fill puts a field into a page. ' +
        'Never ask for such details in the chat. {status:"cancelled"|"expired", reason} — stop and tell the human that one reason. It waits for the human (up to 30 minutes).',
      inputSchema: obj({
        site: { type: 'string', description: 'The site the details are for (a domain) — the entry is matched to it on fill' },
        fields: {
          type: 'array',
          description: 'The fields to ask for, in order. type shapes the input only: secret (default, dots) | text | multiline (notes) | number | date | email | phone | otp (a TOTP secret / otpauth:// URI)',
          items: { type: 'object', properties: { name: { type: 'string', description: 'The field name you will fill by (≤ 64 chars, any language)' }, type: { type: 'string', enum: ['secret', 'text', 'multiline', 'number', 'date', 'email', 'phone', 'otp'] }, label: { type: 'string', description: 'What the human sees on the form (the name when absent)' }, required: { type: 'boolean' } }, required: ['name'] },
        },
        title: { type: 'string', description: 'The entry (account) these belong to, when the owner has more than one for the site — e.g. a person\'s name' },
        reason: { type: 'string', description: 'One short line the human sees: what you need these for' },
        ...WAIT_PROP,
        ...SID_PROP,
      }, ['site', 'fields']),
      run: (a) => blockingCall(`/__api/sessions/${sid(a)}/vault/collect`, { site: a.site, fields: a.fields, ...(a.title ? { title: a.title } : {}), ...(a.reason ? { reason: a.reason } : {}) }, a.wait_key),
    },
    {
      name: 'vault_fill',
      description:
        'Have the host put ONE saved detail from the owner\'s vault into a field of the page in your browser — you never see the value. ' +
        'Click into the field first (browser_click), or pass target: words of its label / name / placeholder, then vault_fill({site, field}). ' +
        'The owner sees on a card which page field it goes into and taps (a named field is never automatic); the host types it into that one field on that host, draws the field as dots, and answers {status:"filled"} — then press the page\'s own button yourself and check with browser_snapshot. ' +
        'A secret is never put into a search box or a free-text area (blocked) — aim at the field made for it. A <select> (an expiry month / year) gets the matching option, with part:"month" | "year" on the saved expiry. A filled field is hidden and off-limits afterwards: browser_click / browser_type refuse it. After you submit, the site may show the value back on its next page; that is the site\'s doing, not a value for you to repeat. ' +
        'Only in YOUR session browser: while you are driving a sign-in in the owner\'s Chrome it is refused (finish with sign_in({site, done:true}) first, or hand the step to the owner with sign_in({site, human})). ' +
        '{status:"manual", next} — the owner types it themselves (request_screen); {status:"blocked"|"cancelled"|"expired", reason} — stop and report that one reason. ' +
        'The field names: vault_fields({site}); a missing one: vault_collect.',
      inputSchema: obj({
        site: { type: 'string', description: 'The site the detail belongs to (a domain or url) — it is filled only on that site' },
        field: { type: 'string', description: 'The saved field\'s name (username | password | otp, or a name from vault_fields / vault_collect)' },
        part: { type: 'string', enum: ['value', 'month', 'year'], description: 'Which part of the saved value: value (default, the whole of it) | month | year — for an expiry saved as MM/YY (or MM/YYYY, YYYY-MM) going into two selects; the vault splits it (month two digits, year four), the host picks the matching option' },
        entry: { type: 'string', description: 'Which entry (account) when the owner has several for the site: its title or id from vault_fields' },
        target: { type: 'string', description: 'Words of the page field\'s label / name / placeholder, instead of clicking into it first' },
        reason: { type: 'string', description: 'One short line the owner sees on the card' },
        ...WAIT_PROP,
        ...SID_PROP,
      }, ['site', 'field']),
      run: (a) => blockingCall(`/__api/sessions/${sid(a)}/vault/fill`, { site: a.site, field: a.field, ...(a.part ? { part: a.part } : {}), ...(a.entry ? { entry: a.entry } : {}), ...(a.target ? { target: a.target } : {}), ...(a.reason ? { reason: a.reason } : {}) }, a.wait_key),
    },
    {
      name: 'browser_logins',
      description:
        "Which sites the owner is signed in to in their OWN browsers — \"my browser\" (sources: vault) and, on a host that has one, their everyday Chrome on the shared desktop (sources: chrome) — site names only, never a cookie or token. " +
        'Check this before signing in anywhere: if the site is listed, call request_login for it instead of asking for credentials.',
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('GET', `/__api/sessions/${sid(a)}/logins`),
    },
    {
      name: 'request_login',
      description:
        "Ask to use the owner's login for ONE site (e.g. 'facebook', 'github.com', a url) in this session's browser. " +
        'Your browser starts with no logins; this is the only way one gets in. The owner sees a card and chooses: use their login, always for this site, sign in fresh, or no. ' +
        'Returns {available:false, next} when there is nothing to hand over or the site must never be copied (WhatsApp Web, banks) — then do what `next` says. ' +
        'Returns {pending:true} when a card is up: STOP and wait — the host messages you "[host] …" with the outcome, and on approval the login is already in your browser. ' +
        "Never ask the owner to type a password into the chat: for a fresh sign-in, sso_login if the site offers SSO, else open the login page and call request_credentials.",
      inputSchema: obj({
        site: { type: 'string', description: "The site: a name ('google'), a domain ('linear.app') or a url" },
        reason: { type: 'string', description: 'One short line shown on the card: what you need the login for' },
        ...SID_PROP,
      }, ['site']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/login-request`, { site: a.site, reason: a.reason }),
    },
    {
      name: 'request_credentials',
      description:
        "Sign in on the page that is open in your browser now (a sign-in form: username, password, or a one-time code), without ever seeing the details. " +
        "The host looks at the form and shows the owner a card: they fill it from their vault (or type it once, and save it for next time), or choose to type it themselves. " +
        'Returns {pending:true} when the card is up: STOP and wait — the host messages you "[host] …" once it is filled (and submitted), or tells you to call request_screen when the owner types it themselves. ' +
        'Returns {manual:true, next} when the owner always types this site themselves, and {ok:false, next} when the page has no sign-in field or the site is never signed in to with a password (Google, GitHub) — do what `next` says. ' +
        'Before it: browser_logins / request_login (the owner may already be signed in), and sso_login when the site offers SSO (Continue with Google / Microsoft…). Never type a password, never read a password field, never ask for one in the chat.',
      inputSchema: obj({
        site: { type: 'string', description: "The site you expect the form to be on (a domain or url) — the card only fills a page on that site" },
        reason: { type: 'string', description: 'One short line shown on the card: what you need to sign in for' },
        ...SID_PROP,
      }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/credentials/request`, { site: a.site, reason: a.reason }),
    },
    {
      name: 'sso_login',
      description:
        "Sign in to a site through the owner's identity provider (\"Continue with Google\", \"Sign in with Microsoft\", Apple, Okta, company SSO) — " +
        "the first way into a site that offers SSO, once browser_logins / request_login has nothing for it. SSO only works in the owner's own browser (\"My browser\", signed in to their account); your session's browser cannot. " +
        'The owner approves on a card; then the site opens in a tab of its own in My browser and you drive it with sso_look / sso_click / sso_navigate — only that site and the sign-in pages, no typing. ' +
        'Returns {pending:true}: STOP and wait for the "[host] …" line. {available:true, next} = the owner is already signed in there, do what next says. When signed in: sso_done brings the login into your browser.',
      inputSchema: obj({
        site: { type: 'string', description: "The site's sign-in page url (or its domain)" },
        reason: { type: 'string', description: 'One short line shown on the card' },
        ...SID_PROP,
      }, ['site']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/sso-request`, { site: a.site, reason: a.reason }),
    },
    {
      name: 'sso_look',
      description: "See the SSO tab in My browser (after sso_login was approved): a screenshot, its url and text, and needsHuman when it asks for a password or a code — that part is the owner's. Nothing is shown when the tab is outside the site and the sign-in pages.",
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/sso/look`, {}),
    },
    {
      name: 'sso_click',
      description: 'Click in the SSO tab of My browser — by visible text ("Continue with Google", the account email) or by {x,y} from sso_look. Only inside the site and the sign-in pages. There is no typing tool, on purpose.',
      inputSchema: obj({ text: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/sso/click`, { text: a.text, x: a.x, y: a.y }),
    },
    {
      name: 'sso_navigate',
      description: "Move the SSO tab of My browser to another page of the same site (e.g. its /login) or of a sign-in provider. Anywhere else is refused.",
      inputSchema: obj({ url: { type: 'string' }, ...SID_PROP }, ['url']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/sso/navigate`, { url: a.url }),
    },
    {
      name: 'sso_done',
      description: "The SSO sign-in landed (the site shows you signed in): close the tab in My browser and bring that one site's login into your own browser. Then browser_open the site and carry on there.",
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/sso/done`, {}),
    },
    {
      name: 'save_login',
      description:
        "After a fresh sign-in in this session, offer to save THAT site's login to the owner's own browser so future sessions can request it. " +
        'Shows the owner a card; nothing is saved unless they approve. One site only — nothing else in your browser moves.',
      inputSchema: obj({
        site: { type: 'string' },
        reason: { type: 'string' },
        ...SID_PROP,
      }, ['site']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/login-save`, { site: a.site, reason: a.reason }),
    },
    {
      name: 'save_browser_logins',
      description:
        "AGENT sessions only: sync this session's Chrome profile back into the agent's OWN persistent profile ($ARIGAMI_DIR/agents/<slug>/browser), so the agent's next sessions start with its identity. " +
        "Never reaches the owner's browser — for that use save_login (one site, with the owner's approval). A plain session gets an error pointing there.",
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/browser/sync-logins`, {}),
    },
    // BROWSE1: the `browser` family — actually DRIVE the session's own Chrome
    // (own desktop, own profile, per-A2 agent identity), not just view it.
    // open_tab/capture_screen (the `desktop` family) show a page; these
    // navigate one. Built on the existing CDP/xdotool plumbing — no playwright.
    // Human-in-the-loop: browser_type refuses to type into a password/OTP field
    // or on a page showing a CAPTCHA — it returns needsHuman/hint instead; call
    // request_screen. `domains` (A3) is enforced on browser_open/browser_navigate,
    // same as open_tab.
    {
      name: 'browser_open',
      description:
        'Ensure this session has its own desktop + Chrome (allocating both on first use) and open a url in it, or just focus the existing browser if url is omitted. ' +
        'Returns {ok, url, title, screenshot:{url,ts}|null} — a screenshot card is posted in the chat (this is the "first page loaded" moment the machine-work skill asks for). ' +
        'Reuses the SAME running Chrome across calls (never spawns a second instance) — subsequent navigation is browser_navigate. ' +
        'Refused outside the agent\'s `domains` allowlist, same as open_tab. ' +
        '`hidden: true` in the answer: on the owner\'s own computer the browser has no window — they watch and drive it in the cockpit. If a site refuses a hidden browser, or needs the computer itself (a passkey, a file dialog), call again with window:true.',
      inputSchema: obj({
        url: { type: 'string', description: 'Omit to just ensure/focus the browser without navigating' },
        window: { type: 'boolean', description: 'Only where the browser is hidden: true restarts it as a real window on the owner\'s screen (same logins and tabs), false hides it again' },
        ...SID_PROP,
      }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/browser/open`, { url: a.url, window: a.window }),
    },
    {
      name: 'browser_navigate',
      description:
        'Navigate the session\'s existing browser tab to a new url (opens the browser first if it is not running yet — same as browser_open). ' +
        'Waits for the page to finish loading. Returns {ok, url, title}. Refused outside the agent\'s `domains` allowlist. ' +
        'Does not screenshot — call browser_snapshot when you actually need to look at the result (machine-work: fewer, meaningful captures, not one per navigation).',
      inputSchema: obj({ url: { type: 'string' }, ...SID_PROP }, ['url']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/browser/navigate`, { url: a.url }),
    },
    {
      name: 'browser_snapshot',
      description:
        'Look at the current page: a screenshot card (posted in chat, deduped like capture_screen) PLUS the page\'s url, title and visible text (innerText, truncated). ' +
        'Also reports {needsHuman, reason, hint} when the page shows a credential/OTP field or a CAPTCHA — if needsHuman is true, stop: a credential/OTP field → sign_in({site}); a CAPTCHA → request_screen. ' +
        'This is the browser_* equivalent of capture_screen — use it at the required moments (first page, before/after a hand-over, the end), not after every click.',
      inputSchema: obj({ caption: { type: 'string', description: 'What this snapshot shows (short, factual) — used as the screenshot caption.' }, ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/browser/snapshot`, { caption: a.caption }),
    },
    {
      name: 'browser_click',
      description:
        'Click on the page at viewport coordinates {x,y} (from a browser_snapshot screenshot), or find-and-click the smallest element whose visible text/label/placeholder contains `text` (a button, link, field label…). ' +
        'Coordinates are PAGE viewport pixels (CDP Input), not screen pixels — do not use xdotool-style screen coordinates here. Returns {ok, x, y}; throws if `text` matches nothing.',
      inputSchema: obj({
        x: { type: 'number' }, y: { type: 'number' },
        text: { type: 'string', description: 'Find-and-click by visible text instead of coordinates' },
        accept_dialog: { type: 'boolean', description: 'Hidden browser only: accept the confirm/prompt box this click opens. Without it the box is dismissed, and `dialogs` in the answer says what it asked' },
        ...SID_PROP,
      }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/browser/click`, { x: a.x, y: a.y, text: a.text, acceptDialog: a.accept_dialog }),
    },
    {
      name: 'browser_type',
      description:
        'Type text into whatever has focus on the page (CDP Input.insertText, unicode ok), optionally pressing Enter after (`submit:true`). ' +
        'REFUSES and returns {ok:false, needsHuman:true, reason, hint} instead of typing when the focused field looks like a password/OTP/2FA input, or the page shows a CAPTCHA — ' +
        'then call sign_in({site}) for a password/OTP field (a sign-in runs in the owner\'s Chrome; the host types vault values — you never see them), or request_screen for a CAPTCHA.',
      inputSchema: obj({ text: { type: 'string' }, submit: { type: 'boolean', description: 'Press Enter after typing (default false)' }, ...SID_PROP }, ['text']),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/browser/type`, { text: a.text, submit: a.submit === true }),
    },
    {
      name: 'browser_scroll',
      description: 'Scroll the page by (dx,dy) CSS pixels (default dy:600, i.e. one screen down) at an optional (x,y) viewport origin (default page center).',
      inputSchema: obj({ dx: { type: 'number' }, dy: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' }, ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/browser/scroll`, { dx: a.dx, dy: a.dy, x: a.x, y: a.y }),
    },
    {
      name: 'browser_close',
      description: 'Close this session\'s Chrome (never touches any other session\'s browser or the shared desktop). Safe to call even if it is not running.',
      inputSchema: obj({ ...SID_PROP }),
      run: (a) => api('POST', `/__api/sessions/${sid(a)}/browser/close`, {}),
    },
    {
      name: 'memory_write',
      description:
        "Write to Arigami's own long-term memory (owned by the host, shared by EVERY session/worker on this instance — not your agent CLI's per-project auto-memory, and not scoped to your cwd/worktree). " +
        'target "user" = facts about the human (preferences, people, ~600 token cap), "memory" = standing facts/decisions/context (~900 token cap), "journal" = append-only log of what happened today (no cap, action must be "add"). ' +
        'action "add" appends a new bullet (silently deduped if an equivalent line already exists); "replace" needs old_text (the existing line to match) + content (its replacement); "remove" needs old_text (or content) to delete a line — "user"/"memory" only, not journal. ' +
        'Refused if the content looks like a credential/secret or a prompt-injection/exfiltration attempt, or would exceed the target\'s token cap — trim or replace an existing line first. Every write is logged (before/after) and undoable from the host UI/API.',
      inputSchema: obj(
        {
          target: { type: 'string', enum: ['user', 'memory', 'journal'] },
          action: { type: 'string', enum: ['add', 'replace', 'remove'] },
          content: { type: 'string', description: 'New/replacement text (required for add/replace; usable as the remove needle if old_text is omitted)' },
          old_text: { type: 'string', description: 'Existing line to match, for replace/remove' },
          agent: { type: 'string', description: 'Agent namespace for target "memory"/"journal" (default: the agent this session was born from, if any; "" = the shared MEMORY.md). "user" is always the shared USER.md.' },
          expected_hash: { type: 'string', description: 'Optional: the `hash` memory_get returned for this file. If the file changed since, the write is refused (conflict) instead of overwriting another writer — re-read and retry.' },
          ...SID_PROP,
        },
        ['target', 'action']
      ),
      run: (a) =>
        api('POST', '/__api/memory/write', {
          target: a.target,
          action: a.action,
          content: a.content,
          old_text: a.old_text,
          source: 'agent',
          sessionId: a.session_id || env.ARIGAMI_SESSION_ID,
          agent: agentNs(a),
          expectedHash: a.expected_hash || undefined,
        }),
    },
    {
      name: 'memory_search',
      description:
        "Full-text search over Arigami's own memory (USER.md, MEMORY.md, journal/*.md, episodes/*.md) — the on-demand half of the two-layer memory model (USER.md+MEMORY.md are already injected once at session start; use this for anything older/deeper). " +
        'Zero token cost until called. Returns short ranked snippets (~700 chars each), not full files — follow up with memory_get for the whole file. scope optionally narrows to one of "user" | "memory" | "journal" | "episode" | "agent:<slug>". ' +
        'A session born from an agent searches USER.md + episodes + its OWN namespace by default; pass agent:"" for the shared view or scope:"agent:<slug>" for another agent\'s memory.',
      inputSchema: obj({
        query: { type: 'string' },
        scope: { type: 'string', description: 'user | memory | journal | episode | agent:<slug>' },
        limit: { type: 'number', description: 'Max results (default 8, max 50)' },
        agent: { type: 'string', description: 'Namespace to search as (default: the session\'s agent; "" = shared)' },
      }, ['query']),
      run: (a) => {
        const ns = agentNs(a);
        return api('GET', `/__api/memory/search?query=${encodeURIComponent(a.query)}${a.scope ? `&scope=${encodeURIComponent(a.scope)}` : ''}${a.limit ? `&limit=${a.limit}` : ''}${ns ? `&agent=${encodeURIComponent(ns)}` : ''}`);
      },
    },
    {
      name: 'memory_get',
      description: 'Read one memory file in full by its path (as returned by memory_search, e.g. "USER.md", "journal/2026-08-28.md", "episodes/<id>.md", "agents/<slug>/MEMORY.md").',
      inputSchema: obj({ path: { type: 'string' } }, ['path']),
      run: (a) => api('GET', `/__api/memory/get?path=${encodeURIComponent(a.path)}`),
    },
    {
      name: 'propose_permission_script',
      description:
        'Hand in a DRAFT of a permission script for one tool of a connection, when argument rules cannot say it. It is not active: the owner ' +
        'reviews, tries and activates it under Settings › Permissions. code: ONE function (call, session, lookup) => ({ allow, reason }) — ' +
        'call = {connection, tool, args}; lookup(tool, args) reaches READ tools of that connection only; no imports, network or files. ' +
        'samples: calls for the owner to try it on.',
      inputSchema: obj({
        connection: { type: 'string', description: 'The MCP server name, e.g. "linear"' },
        tool: { type: 'string' },
        code: { type: 'string' },
        note: { type: 'string', description: 'What it enforces, in one line' },
        samples: { type: 'array', items: { type: 'object', properties: { args: { type: 'object' }, expect: { type: 'string', enum: ['allow', 'block'] } }, required: ['args'] } },
      }, ['connection', 'tool', 'code']),
      run: (a) => api('POST', '/__api/session-profiles/drafts', { connection: a.connection, tool: a.tool, code: a.code, note: a.note, samples: a.samples }),
    },
    {
      name: 'skill_propose',
      description:
        'Propose a change to a skill (or a brand-new one) for HUMAN review — writes ONLY to a staging area ' +
        '($ARIGAMI_DIR/skill-proposals/), never to the live skills/ pack. Use this from a retro/reflection step ' +
        '(end of dispatch/project-manager/machine-work, or any time you learn something a future skill run should ' +
        'know) — not speculatively, and never as a background/periodic habit. ' +
        'name: the skill dir (existing to edit it, new to propose creating it — lowercase/digits/hyphens). ' +
        'content: the FULL new SKILL.md text (frontmatter + body) — the reliable way to propose, prefer this. ' +
        'patch: alternative — a unified diff against the skill\'s current content (or against empty, for a new skill); ' +
        'refused with an error if it fails to apply cleanly, in which case pass full `content` instead. Exactly one of ' +
        'content/patch is required. rationale (required): why — what you learned and why a future run needs it. ' +
        'evidence: optional supporting detail (what happened, a link, a transcript excerpt). ' +
        'A human then reviews a diff and applies/rejects/quarantines it from the Skills UI — nothing here is ever ' +
        'auto-applied. Returns the proposal id; you can pass it to report_to_master\'s skill_proposal_id.',
      inputSchema: obj({
        name: { type: 'string' },
        content: { type: 'string', description: 'Full proposed SKILL.md content — preferred over patch' },
        patch: { type: 'string', description: 'Unified diff against the current (or empty, if new) SKILL.md content' },
        rationale: { type: 'string' },
        evidence: { type: 'string' },
        ...SID_PROP,
      }, ['name', 'rationale']),
      run: (a) => api('POST', '/__api/skill-proposals', {
        name: a.name, content: a.content, patch: a.patch, rationale: a.rationale, evidence: a.evidence,
        sessionId: a.session_id || env.ARIGAMI_SESSION_ID,
      }),
    },
    // ---- A1 agents (the Team section) — persistent identities sessions are born from ----
    {
      name: 'create_agent',
      description:
        'Create a persistent AGENT (who): name, emoji, persona (≤~20 lines "who you are + limits", goes into the system prompt of every session born from it), ' +
        'default model, referenced SHARED skills (names from GET /__api/skills — agents have no private skills), tool/domain allowlists and a daily token budget. ' +
        'The agent gets its own memory namespace ($ARIGAMI_DIR/agents/<slug>/memory) and a rail entry under Team; sessions born from it (create_session({agent})) carry its emoji/color. ' +
        'confirm (default true): post an editable Agent card in THIS chat — the human confirms/cancels there and you get a message with the decision; nothing is written before that. ' +
        'confirm:false creates it immediately (only when the human already spelled out every field). Returns the card payload {cardId, state, agent?}. ' +
        'KEEP IT SIMPLE: ask the human only for name, emoji and a few persona lines; leave model/budget/tools/domains/skills unset unless they asked — the card hides them under "advanced settings" and everything has a sensible default.',
      inputSchema: obj({
        name: { type: 'string' },
        slug: { type: 'string', description: 'lowercase letters/digits/hyphens; derived from name when omitted (pass one for Hebrew names)' },
        emoji: { type: 'string' },
        color: { type: 'string', description: '#rrggbb (host picks a free palette color when omitted)' },
        engine: { type: 'string', enum: ['claude', 'codex', 'gemini'], description: 'CLI the agent\'s sessions run on; omit for the host default engine' },
        model: { type: 'string', description: 'Model for the agent\'s engine (claude alias/id, or a codex catalog slug); omit for the engine default' },
        persona: { type: 'string' },
        skills: { type: 'array', items: { type: 'string' }, description: 'Names of shared skills the agent should use' },
        tools: { type: 'array', items: { type: 'string' }, description: 'Tool allowlist (advisory in A1)' },
        domains: { type: 'array', items: { type: 'string' }, description: 'Domain allowlist (advisory in A1)' },
        budget: { type: 'object', properties: { tokensPerDay: { type: 'number' } }, additionalProperties: false },
        confirm: { type: 'boolean', description: 'default true — card first, create on the human\'s click' },
        ...SID_PROP,
      }, ['name']),
      run: (a) => {
        const { confirm, session_id, ...draft } = a;
        return api('POST', '/__mcp/agent-card', { session_id: sid(a), action: 'create', confirm: confirm !== false, draft });
      },
    },
    {
      name: 'list_agents',
      description: 'List the agents (the Team section) on this host: slug, name, emoji, color, engine (claude|codex|gemini; absent = host default), model, skills, tools, budget, homeSessionId, persona. Use a slug with create_session({agent}).',
      inputSchema: obj({}),
      run: async () => (await api('GET', '/__api/agents')).agents,
    },
    {
      name: 'update_agent',
      description:
        'Update an agent: any of name/emoji/color/engine/model/persona/skills/tools/domains/budget (only the fields you pass change; skills/tools/domains replace the list). ' +
        'Applied immediately (the human sees an "updated" Agent card in this chat). Existing sessions of the agent keep their spawn-time persona until restarted.',
      inputSchema: obj({
        slug: { type: 'string' },
        name: { type: 'string' },
        emoji: { type: 'string' },
        color: { type: 'string' },
        engine: { type: ['string', 'null'], enum: ['claude', 'codex', 'gemini', null], description: 'CLI the agent\'s sessions run on; null = host default engine' },
        model: { type: ['string', 'null'], description: 'Model for the agent\'s engine; null = engine default' },
        persona: { type: 'string' },
        skills: { type: 'array', items: { type: 'string' } },
        tools: { type: 'array', items: { type: 'string' } },
        domains: { type: 'array', items: { type: 'string' } },
        budget: { type: ['object', 'null'], properties: { tokensPerDay: { type: 'number' } }, additionalProperties: false },
        ...SID_PROP,
      }, ['slug']),
      run: (a) => {
        const { slug, session_id, ...draft } = a;
        return api('POST', '/__mcp/agent-card', { session_id: sid(a), action: 'update', slug, draft });
      },
    },
    {
      name: 'permission_prompt',
      description: 'Internal: permission bridge for --permission-prompt-tool. Blocks until the human answers in the host UI.',
      inputSchema: {
        type: 'object',
        properties: {
          tool_name: { type: 'string' },
          input: { type: 'object' },
          tool_use_id: { type: 'string' },
        },
        required: ['tool_name', 'input'],
        additionalProperties: true, // claude may pass extra fields; never reject
      },
      // Claude Code permission-prompt-tool protocol: return a JSON-stringified
      // {behavior:'allow', updatedInput} or {behavior:'deny', message} as text.
      run: async (a) => {
        try {
          return await blockingCall('/__mcp/permission', {
            session_id: a.session_id || env.ARIGAMI_SESSION_ID,
            tool_name: a.tool_name,
            input: a.input ?? {},
            tool_use_id: a.tool_use_id,
          });
        } catch (e) {
          return { behavior: 'deny', message: `arigami unreachable: ${e.message}` };
        }
      },
    },
  ];

  // The host's rules for a session (scratch files, logins, outbound cards, teardown, the container note) moved to the
  // first message, as editable blocks (server/prompt-blocks.ts) that every engine gets — an engine that does not show
  // MCP server instructions used to miss them, and the owner could not change them. This line only points there.
  const INSTRUCTIONS = "Arigami's tools. The host's rules for this session are in its first message.";

  const server = new Server({ name: 'arigami', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  // A3: a session born from an agent with a tools allowlist sees only the host
  // tools the policy allows (GET /__api/sessions/:id/policy?names=…); a call to a
  // hidden one is refused here too (the PreToolUse hook is the outer layer).
  let hiddenTools = null; // Set<string> | null (null = unrestricted / not yet known)
  // P2-3: codex never asks for permission, so a permission_prompt card would wait 30 minutes for nobody.
  const ENGINE_HIDDEN = new Set(env.ARIGAMI_ENGINE === 'codex' || env.ARIGAMI_ENGINE === 'gemini' ? ['permission_prompt'] : []);
  // sign_in runs the login ladder in the host; the steps it used to be made of are its internals now, not the model's
  // to pick between. save_browser_logins stays for an AGENT session (its own identity, not the owner's).
  const LOGIN_INTERNAL = new Set(['browser_logins', 'request_login', 'request_credentials', 'sso_login', 'sso_look', 'sso_click', 'sso_navigate', 'sso_done', 'save_login', ...(env.ARIGAMI_AGENT ? [] : ['save_browser_logins'])]);
  const isHidden = (name) => ENGINE_HIDDEN.has(name) || LOGIN_INTERNAL.has(name) || !!hiddenTools?.has(name);

  // EXT: teach `register_listener` about the types an extension registered. One
  // call at startup (like refreshHidden's policy probe); a failure keeps the
  // static enum, so a host that is still booting never breaks the tool.
  async function refreshListenerTypes() {
    const tool = TOOLS.find((t) => t.name === 'register_listener');
    if (!tool) return;
    try {
      const r = await api('GET', '/__api/listener-types');
      const types = (r?.types || []).filter((t) => t && typeof t.type === 'string');
      if (!types.length) return;
      tool.inputSchema.properties.type.enum = types.map((t) => t.type);
      const extras = types.filter((t) => !t.builtin);
      if (extras.length) {
        tool.description +=
          ' Extension types on this host: ' +
          extras
            .map((t) => `"${t.type}"${t.label && t.label !== t.type ? ` (${t.label})` : ''}${t.ext ? ` [from the ${t.ext} extension]` : ''}` +
              (t.schema?.required?.length ? ` — required args: ${t.schema.required.join(', ')}` : '') +
              (t.fireOn?.length ? `; fire_on: ${t.fireOn.join(' | ')}` : ''))
            .join('; ') +
          '. Pass their arguments as top-level fields.';
        const fireOn = tool.inputSchema.properties.fire_on?.items?.enum;
        if (Array.isArray(fireOn)) for (const t of extras) for (const f of t.fireOn || []) if (!fireOn.includes(f)) fireOn.push(f);
      }
    } catch {
      /* host not ready — keep the static enum */
    }
  }
  async function refreshHidden() {
    const id = env.ARIGAMI_SESSION_ID;
    if ((!env.ARIGAMI_AGENT && !env.ARIGAMI_PROFILE) || !id) return (hiddenTools = null);
    try {
      const r = await api('GET', `/__api/sessions/${id}/policy?names=${encodeURIComponent(TOOLS.map((t) => t.name).join(','))}`);
      hiddenTools = Array.isArray(r.hidden) && r.hidden.length ? new Set(r.hidden) : null;
    } catch {
      /* host not ready — keep the last answer; the hook still enforces */
    }
    return hiddenTools;
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await refreshHidden();
    return {
      tools: TOOLS.filter((t) => !isHidden(t.name) && (!t.restrictedOnly || env.ARIGAMI_PROFILE)).map(({ name, description, inputSchema, _meta }) => ({ name, description, inputSchema, ...(_meta ? { _meta } : {}) })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = TOOLS.find((t) => t.name === req.params.name);
    if (!tool) return { content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }], isError: true };
    if (ENGINE_HIDDEN.has(tool.name)) return { content: [{ type: 'text', text: `error: tool "${tool.name}" does not exist on this engine` }], isError: true };
    if (LOGIN_INTERNAL.has(tool.name))
      return { content: [{ type: 'text', text: `error: "${tool.name}" is internal to sign_in now — call sign_in({site, reason}) and follow its answer` }], isError: true };
    if (hiddenTools?.has(tool.name))
      return { content: [{ type: 'text', text: `error: tool "${tool.name}" is not in this ${env.ARIGAMI_PROFILE ? "session's profile. It stays blocked: do not wait or ask — continue another way, or report what you could not do" : "agent's allowlist (ask the human with request_action)"}` }], isError: true };
    try {
      const result = await tool.run(req.params.arguments || {});
      return { content: toMcpContent(result) };
    } catch (e) {
      if (tool.name === 'permission_prompt') {
        // never error the permission channel — deny instead
        return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: e.message }) }] };
      }
      return { content: [{ type: 'text', text: `error: ${e.message}` }], isError: true };
    }
  });

  // The owner's own states, as they are when the session starts.
  async function refreshStates() {
    try {
      const r = await api('GET', '/__api/states');
      const own = (r?.states || []).filter((s) => String(s.id).startsWith('own_'));
      const prop = TOOLS.find((t) => t.name === 'turn_outcome').inputSchema.properties;
      if (!own.length) delete prop.state_id;
      else prop.state_id.description += `: ${own.map((s) => `${s.id} = "${s.name}"${s.when ? ` (${s.when})` : ''}`).join('; ')}`;
    } catch {
      /* host not ready: the tool works without them */
    }
  }

  await Promise.all([refreshListenerTypes(), refreshStates()]);
  return server;
}

if (import.meta.main) {
  const server = await createArigamiServer(process.env);
  await server.connect(new StdioServerTransport());
}
