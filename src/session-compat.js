/** Select the public surface predicate across 0.2 and 0.3 session exports. */
const session = await import("@deepseek-ai/dsh-session");
const surface = typeof session.isSurfaceEligibleType === "function"
  ? session
  : await import("@deepseek-ai/dsh-session/surface");

if (typeof surface.isSurfaceEligibleType !== "function") {
  throw new Error("unsupported DSH session API: missing isSurfaceEligibleType");
}

export const isSurfaceEligibleType = surface.isSurfaceEligibleType;
