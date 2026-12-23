// The one read of pull requests that the host repeats. What a session shows (pr-status.ts) and what wakes it (listeners.ts) come
// from the same query, so a pull request that both of them follow is read one time.
import { slowdown } from './lib/gh-budget.js';
import { ghGraphql, ghRate, noteGhRate, type GhResult } from './lib/gh-graphql.js';
import { PR_STAGE_FRAGMENT } from './lib/pr-stage.js';
import { buildPrBatchQuery, parsePrBatch, PR_FRAGMENT, type PrBatchResult, type PrTarget } from './listeners-pr.js';

/** `events`: with what a listener needs. That costs about ten times more than the status alone. */
export type PrAsk = PrTarget & { events?: boolean };
export type PrRead = PrBatchResult<any> | { err: { kind: 'transient'; message: string } };

let tell: (t: PrTarget, r: PrRead, viewer: string | null) => void = () => {};
export function onPrRead(fn: typeof tell): void { tell = fn; }

/** One query, for at most PR_BATCH_SIZE pull requests. */
export async function readPrBatch(asks: PrAsk[]): Promise<{ res: GhResult; results: PrBatchResult<any>[]; viewer: string | null; cost: number }> {
  // Below STATUS_FLOOR the listeners go on without the fields of the status.
  const show = slowdown(ghRate(Date.now())?.remaining) !== Infinity || asks.some((a) => !a.events);
  const uses = [...(show ? ['PrStage'] : []), ...(asks.some((a) => a.events) ? ['PrFields'] : [])];
  const fragments = uses.map((f) => (f === 'PrStage' ? PR_STAGE_FRAGMENT : PR_FRAGMENT)).join('\n');
  const { query, vars } = buildPrBatchQuery(asks, fragments, (a) => uses.filter((f) => a.events || f === 'PrStage').map((f) => `...${f}`).join(' '));
  const res = await ghGraphql(query, vars);
  const { results, rate, viewer } = parsePrBatch<any>(res.data?.data, res.data?.errors, asks.length, (node) => node || null);
  noteGhRate(rate);
  if (show) asks.forEach((a, i) => tell(a, results[i], viewer));
  return { res, results, viewer, cost: Number(res.data?.data?.rateLimit?.cost) || 1 };
}
