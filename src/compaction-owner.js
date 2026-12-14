/** Resolve the caller's canonical compaction provider, never an arbitrary engine row. */
export function compactionForAgent(agent) {
  const scope = agent?.ctx;
  if (typeof scope?.get !== "function") return undefined;
  try {
    const presets = scope.get("agentPresets");
    if (typeof presets?.serviceFor === "function") {
      // RC1 presets parent the registration scope, not the Cordis isolate realm.
      // The retained composition is authoritative even when ctx.get sees a host engine.
      const provider = presets.serviceFor(agent, "compaction");
      if (provider !== undefined && provider !== null) return provider;
      // A preset with no provider must not borrow the host's engine.
      if (presets.composedPreset?.(scope) !== undefined) return undefined;
    }
    return scope.get("compaction");
  } catch {
    // A failed lookup never grants ownership or falls back to another realm.
    return undefined;
  }
}
