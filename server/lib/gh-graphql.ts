// The host's GraphQL calls to GitHub, through `gh` and its login. Every caller spends the same hourly bucket, so what is left
// of it is kept here for all of them.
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
export const ghPausedUntil = (now: number): number | null => quotaPausedUntil(rate, now);
export const ghQuotaLeft = (): number | undefined => rate?.remaining;

export async function ghGraphql(query: string, vars: Record<string, string | number>): Promise<GhResult> {
  // -f sends a string, -F types it (so $n is an Int). Values go through argv,
  // never a shell.
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`);
  try {
    const { stdout } = await execFileP('gh', args, { maxBuffer: 32e6, timeout: 30_000 });
    return { ok: true, status: 200, data: JSON.parse(stdout) };
  } catch (e: any) {
    const stderr = `${e?.stderr || ''}${e?.message || ''}`;
    const m = /HTTP (\d{3})/.exec(stderr);
    // `gh api` exits non-zero on a partial GraphQL error but still prints the
    // body — a NOT_FOUND for one alias must not discard the other results.
    const body = String(e?.stdout || '').trim();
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
