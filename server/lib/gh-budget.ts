// How much of GitHub's hourly quota the statuses of pull requests may use. The agents' own `gh` calls spend the same quota
// (5000 points an hour) and come first. Pure: the time and what is left are given.

/** Below this the statuses stop until the quota is full again. The listeners go on to RATE_FLOOR (listeners-pr.ts). */
export const STATUS_FLOOR = 1000;

/** How many times longer to wait between two looks. Infinity: stop. */
export function slowdown(left: number | undefined): number {
  if (left === undefined || left >= 3000) return 1;
  return left >= 2000 ? 2 : left >= STATUS_FLOOR ? 4 : Infinity;
}

export const POINTS_AN_HOUR = 600;
export const BURST = 60;

/** At most BURST points at once, and POINTS_AN_HOUR for each hour after that, for any number of sessions. */
export class Budget {
  private points = BURST;
  private at = 0;
  /** How long to wait until there is a point. */
  wait(now: number): number {
    this.points = Math.min(BURST, this.points + (Math.max(0, now - (this.at || now)) * POINTS_AN_HOUR) / 3_600_000);
    this.at = now;
    return this.points >= 1 ? 0 : Math.ceil(((1 - this.points) * 3_600_000) / POINTS_AN_HOUR);
  }
  spend(points: number): void {
    this.points -= points;
  }
}
