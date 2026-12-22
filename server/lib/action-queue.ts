// A session shows one card (session.action), the rest wait in actionQueue; only an agent's newer question replaces its own older one.
export interface Card { id?: string; kind?: string; prompt?: unknown; [k: string]: unknown }
export interface Cards { action: Card | null; queue: Card[] }

const HOST_KINDS = new Set(['login', 'login-save', 'sso', 'share', 'outbound', 'call-question']);
const isHost = (c: Card): boolean => HOST_KINDS.has(String(c.kind || ''));

export function raiseCard({ action: cur, queue }: Cards, next: Card): Cards {
  if (!cur || cur.id === next.id) return { action: next, queue };
  // An outbound card waits its turn behind another; everything else comes up front, the card it covers returns after it.
  if (next.kind === 'outbound' && [cur, ...queue].some((c) => c.kind === 'outbound')) return { action: cur, queue: [...queue, next] };
  const sameQuestion = !isHost(cur) && !isHost(next);
  const sameAsk = cur.kind !== 'outbound' && cur.kind === next.kind && cur.prompt === next.prompt;
  return { action: next, queue: sameQuestion || sameAsk ? queue : [cur, ...queue] };
}

/** Remove one card wherever it is (the shown one when no id is given); the next in line comes up. */
export function dropCard({ action, queue }: Cards, id?: string): Cards {
  if (id !== undefined && action?.id !== id) return { action, queue: queue.filter((c) => c.id !== id) };
  return { action: queue[0] ?? null, queue: queue.slice(1) };
}
