// The host's GraphQL calls to GitHub, through `gh` and its login. Every caller spends the same hourly bucket, so what is left
// of it, and how long GitHub asked to wait, is kept here for all of them.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { quotaPausedUntil, type RateLimitInfo } from '../listeners-pr.js';

const execFileP = promisify(execFile);

export interface GhResult {
  ok: boolean;
  status: number;
  data?: any;
  stderr?: string;
}

let rate: RateLimitInfo | null = null;
export function noteGhRate(r: RateLimitInfo | null): void {
  if (r) rate = r;
}

const LIMIT_MS = 60_000; // GitHub: without Retry-After wait a minute, and longer each time
const LIMIT_MAX_MS = 15 * 60_000;
let limits = 0;
let heldUntil = 0;

export const ghPausedUntil = (now: number): number | null => Math.max(quotaPausedUntil(rate, now) || 0, heldUntil > now ? heldUntil : 0) || null;
export const ghQuotaLeft = (): number | undefined => rate?.remaining;
/** What is left of the hour, or nothing when that hour is over. */
export const ghRate = (now: number): RateLimitInfo | null => (rate && rate.resetAt > now ? rate : null);

/** `gh api -i` prints the headers, an empty line and the body. */
function split(out: string): { headers: string; body: string } {
  if (!out.startsWith('HTTP/')) return { headers: '', body: out };
  const end = /\r?\n\r?\n/.exec(out);
  return end ? { headers: out.slice(0, end.index), body: out.slice(end.index + end[0].length) } : { headers: out, body: '' };
}

function noteLimits(headers: string, said: string, now: number): void {
  const num = (name: string): number | null => { const m = new RegExp(`^${name}:\\s*(\\d+)`, 'im').exec(headers); return m ? Number(m[1]) : null; };
  const [left, reset, after] = [num('x-ratelimit-remaining'), num('x-ratelimit-reset'), num('retry-after')];
  if (left !== null && reset !== null) noteGhRate({ remaining: left, resetAt: reset * 1000 });
  if (after !== null) heldUntil = now + after * 1000;
  else if (/secondary rate|abuse detection/i.test(said)) heldUntil = now + Math.min(LIMIT_MS * 2 ** limits++, LIMIT_MAX_MS);
  else if (!said) limits = 0;
}

type Runner = (args: string[]) => Promise<string>;
const gh: Runner = async (args) => (await execFileP('gh', args, { maxBuffer: 32e6, timeout: 30_000 })).stdout;
let run = gh;
/** Tests answer without a process. */
export function setGhGraphqlRunner(fn: Runner | null): void { run = fn || gh; }

export async function ghGraphql(query: string, vars: Record<string, string | number>): Promise<GhResult> {
  // -f sends a string, -F types it (so $n is an Int). Values go through argv,
  // never a shell.
  const args = ['api', 'graphql', '-i', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`);
  try {
    const { headers, body } = split(await run(args));
    const data = JSON.parse(body);
    noteLimits(headers, '', Date.now());
    return { ok: true, status: 200, data };
  } catch (e: any) {
    const stderr = `${e?.stderr || ''}${e?.message || ''}`;
    const m = /HTTP (\d{3})/.exec(stderr);
    // `gh api` exits non-zero on a partial GraphQL error but still prints the
    // body — a NOT_FOUND for one alias must not discard the other results.
    const { headers, body: raw } = split(String(e?.stdout || ''));
    const body = raw.trim();
    noteLimits(headers, `${stderr}\n${/^\{"data"/.test(body) ? '' : body}`, Date.now());
    if (body.startsWith('{')) {
      try {
        return { ok: true, status: 200, data: JSON.parse(body) };
      } catch {
        /* fall through to the failure */
      }
    }
    return { ok: false, status: m ? Number(m[1]) : 0, stderr };
  }
}
