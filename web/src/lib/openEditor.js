// "Open in editor" on a folder a restricted session wrote: the host answers 409 with the folder to confirm (an admin person), or 403
// (anyone else). What a failed call means: { ask: <folder> } | { told: true } | null (any other failure).
export function writtenRefusal(e) {
  const b = e?.body;
  if (e?.status === 409 && b?.reason === 'written' && typeof b.confirm === 'string' && b.confirm) return { ask: b.confirm };
  if (e?.status === 403 && /restricted session wrote this folder/.test(String(b?.error))) return { told: true };
  return null;
}

/**
 * Open the session's folder; `confirm(folder)` asks the owner. The folder is sent back as the host named it, once: a second 409
 * (the folder changed meanwhile) is an error like any other. Resolves to { told } when the person may not open it.
 */
export async function openInEditor({ post, confirm, sessionId }) {
  const url = `/sessions/${sessionId}/open-editor`;
  try {
    return (await post(url, {})) || {};
  } catch (e) {
    const r = writtenRefusal(e);
    if (!r) throw e;
    if (r.told) return r;
    if (!(await confirm(r.ask))) return {};
    return (await post(url, { confirm: r.ask })) || {};
  }
}
