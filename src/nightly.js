/**
 * Nightly idle sweep: compact the sessions that were used today and then went
 * quiet, while nobody is waiting on them.
 *
 * This is the proactive half of the idle gate in `./index.js`. That gate pays
 * its sweep on the first request after the gap, which is correct but makes the
 * returning request wait up to `fullSweepMaxSeconds`. A nightly pass moves the
 * same work off the request path for the sessions most likely to be reopened,
 * and deliberately ignores the rest: an abandoned session is never worth a
 * summariser call, and the older it is the less likely it comes back.
 *
 * Both halves coexist. The on-demand gate refuses to sweep a gap that already
 * carries a checkpoint (`shouldSweepOnIdle`), so a session compacted here is
 * not compacted again when it is opened.
 *
 * @module dsh-lcm/nightly
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Milliseconds from `now` to the next occurrence of `hour`:00 local time.
 *
 * Strictly future: at exactly `hour`:00:00 the answer is a full day, not zero,
 * because a timer that returns 0 fires again immediately and two sweeps in the
 * same minute is the one outcome this schedule must never produce.
 *
 * @param now - epoch milliseconds.
 * @param hour - local hour of day, 0-23.
 * @returns delay in milliseconds, always > 0 and <= 24h.
 */
export function nightlyDelayMs(now, hour) {
  const at = new Date(now);
  const next = new Date(at.getFullYear(), at.getMonth(), at.getDate(), hour, 0, 0, 0);
  let delay = next.getTime() - now;
  if (delay <= 0) delay += DAY_MS;
  return delay;
}

/**
 * Pick the sessions one nightly pass should compact.
 *
 * The window is two-sided on purpose. Below `minIdleMs` a session may still be
 * in use (a conversation left open overnight, a background job); above
 * `maxAgeMs` it is abandoned and compacting it would spend a summary on a log
 * nobody reads again. Inside the window, newest first: the freshest quiet
 * session is the likeliest to be reopened, so it is the one worth paying for
 * when the cap bites.
 *
 * @param entries - `[{ id, file, mtimeMs }]` as `sessionFiles()` returns them.
 * @param options - window and cap.
 * @returns the selected entries, newest first, at most `limit` of them.
 */
export function selectIdleSessions(entries, options) {
  const { now, minIdleMs, maxAgeMs, limit } = options;
  const eligible = [];
  for (const entry of entries ?? []) {
    if (entry === null || typeof entry !== "object") continue;
    if (typeof entry.id !== "string" || typeof entry.mtimeMs !== "number") continue;
    const age = now - entry.mtimeMs;
    if (age < minIdleMs) continue;
    if (age > maxAgeMs) continue;
    eligible.push(entry);
  }
  eligible.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return eligible.slice(0, Math.max(0, limit));
}

/**
 * Resolve the window and cap from a resolved engine config.
 * @param config - resolved engine config.
 * @param now - epoch milliseconds.
 * @returns the options `selectIdleSessions` expects.
 */
export function nightlyOptions(config, now) {
  return {
    now,
    minIdleMs: config.idleCompactSeconds * 1000,
    maxAgeMs: Math.max(config.idleCompactSeconds, config.nightlyMaxAgeDays * 86_400) * 1000,
    limit: config.nightlyMaxSessions
  };
}
