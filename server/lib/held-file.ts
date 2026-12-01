// A file several runs of one session share — its codex login, which codex reads at one fixed path — and the last of them to end
// removes. A run that wants it makes a HOLD first (a file in the host-only run dir), then writes the file; when it ends it drops its
// hold, and removes the file only if nobody else holds it. A restart's next run is there before the previous one has ended. Node
// built-ins only: the launchers (processes of their own) use it as well as the host.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** A hold whose launcher has not said who it is by then was never started. */
const UNCLAIMED_MS = 60_000;
const prefixOf = (hold: string): string => path.basename(hold).replace(/[0-9a-f]{16}$/, '');

export function takeHold(runDir: string, key: string): string {
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const f = path.join(runDir, `hold-${key.replace(/[^A-Za-z0-9_-]/g, '_')}-${crypto.randomBytes(8).toString('hex')}`);
  fs.writeFileSync(f, '', { mode: 0o600, flag: 'wx' }); // host-only: sandbox/run is never mounted
  return f;
}

/** The launcher that runs it: as long as this process lives, the file is held. */
export function claimHold(hold: string): void {
  try { if (fs.existsSync(hold)) fs.writeFileSync(hold, String(process.pid), { mode: 0o600 }); } catch {} // host-only: sandbox/run
}

const alive = (hold: string): boolean => {
  try {
    const pid = Number(fs.readFileSync(hold, 'utf8')); // host-only: sandbox/run
    if (!pid) return Date.now() - fs.statSync(hold).mtimeMs < UNCLAIMED_MS;
    process.kill(pid, 0);
    return true;
  } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};
const heldByOther = (hold: string): boolean => {
  const dir = path.dirname(hold), p = prefixOf(hold), own = path.basename(hold);
  let held = false;
  try {
    for (const n of fs.readdirSync(dir)) if (n !== own && n.startsWith(p) && n.length === own.length) { if (alive(path.join(dir, n))) held = true; else fs.rmSync(path.join(dir, n), { force: true }); } // host-only: sandbox/run
  } catch {}
  return held;
};

/** Drop this run's hold; nobody else's left: the file goes. Never through a link where its folder should be (it is the session's). */
export function releaseHeld(file: string, hold: string): void {
  try { fs.rmSync(hold, { force: true }); } catch {} // host-only: sandbox/run
  if (heldByOther(hold)) return;
  const dir = path.dirname(file), gone = `${file}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    for (const d of [path.dirname(dir), dir]) if (!fs.lstatSync(d).isDirectory()) return;
    fs.renameSync(file, gone); // session-io: the name only, in a dir just seen to be a real one
  } catch { return; }
  // a run that came in between wrote it anew, or had it taken away just now: back, unless its own is there
  try { if (heldByOther(hold)) fs.linkSync(gone, file); } catch {}
  try { fs.rmSync(gone, { force: true }); } catch {} // session-io: the name this call made
}
