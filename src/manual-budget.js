/** Rolling manual-pass estimate. Spent wall time is never repriced at a faster recent rate. */
export function manualBudget({ startedAt, now, remainingLeaves, batchWidth, leafWallMs, floorMs, reserveMs, previousDeadline = 0 }) {
  const remaining = Math.max(batchWidth, remainingLeaves);
  const remainingMs = leafWallMs * remaining;
  return Math.max(previousDeadline, startedAt + floorMs, now + remainingMs + reserveMs);
}
