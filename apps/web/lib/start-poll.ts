/**
 * How often to ask about a game that has not started yet: every 30 s from five minutes before the
 * face-off until half an hour past it, then every five minutes; earlier only as often as the start
 * requires (at most every ten minutes).
 */
export function startPoll(startMs: number, now = Date.now()): number {
  const wait = startMs - now;
  if (wait < 5 * 60_000) return wait > -30 * 60_000 ? 30_000 : 300_000;
  return Math.min(Math.max(wait - 4 * 60_000, 60_000), 600_000);
}
