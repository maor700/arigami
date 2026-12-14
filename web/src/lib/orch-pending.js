// What is a child session waiting on? Pure functions over its raw chat events
// (GET /sessions/:id/chat — the same rows the child's own chat shows), so a task of
// the project view that asks for a permission can be approved or denied there
// without any new server capability: both go through the existing
// POST /sessions/:id/permission/answer (answerPermission in lib/store.js).

const toolOf = (e) => e.toolName ?? e.tool_name ?? e.name ?? 'tool';

/**
 * The child's open request, or null.
 *   { type: 'permission', requestId, tool, summary }  → Approve / Deny
 *   { type: 'question',  text }                       → Answer (opens the child)
 * Anything the conversation moved past (a later user message or result), or that has an answer, is closed.
 */
export function pendingRequestOf(events) {
  const evs = Array.isArray(events) ? events : [];
  const answered = new Set();
  for (const e of evs) if (e.kind === 'permission-answer') answered.add(e.requestId ?? e.request_id);
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    if (e.kind === 'user' || e.kind === 'result') return null; // moved on
    if (e.kind === 'permission-request') {
      const id = e.requestId ?? e.request_id;
      if (answered.has(id) || e.answered) return null;
      if (toolOf(e) === 'AskUserQuestion') {
        const q = e.input?.questions?.[0]?.question;
        return { type: 'question', text: String(q || '') };
      }
      return { type: 'permission', requestId: id, tool: toolOf(e), summary: summarizeInput(e.input) };
    }
  }
  return null;
}

/** One short line of what the tool wants to do ("git push origin HEAD", a path, …). */
export function summarizeInput(input) {
  if (!input || typeof input !== 'object') return '';
  const v = input.command ?? input.file_path ?? input.path ?? input.url ?? input.pattern ?? Object.values(input).find((x) => typeof x === 'string') ?? '';
  return String(v).replace(/\s+/g, ' ').slice(0, 140);
}
