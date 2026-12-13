/**
 * Optional bridge between the 0.2 ToolsService executor surface and 0.3
 * composable root registries. Both versions accept contributions through
 * `ctx.tools.register`; 0.3 deliberately leaves root selection to the host's
 * Native/PTC preset. This adapter never mounts or rewrites a preset.
 */

/**
 * Register one tool only when the host exposes a recognized DSH registry shape.
 *
 * @param {object} ctx - plugin context with a DSH `tools` service.
 * @param {object} definition - registry-ready tool definition.
 * @returns {() => void} the host-owned registration disposer.
 */
export function registerToolCompat(ctx, definition) {
  const tools = ctx?.tools;
  if (tools === undefined || typeof tools.register !== "function") {
    throw new Error("unsupported DSH tools API: missing ctx.tools.register");
  }

  const composableRegistryHost = typeof tools.setRoot === "function"
    && typeof tools.getAll === "function";
  // The pre-0.3 service accepted direct registrations; absence of the new
  // setRoot capability keeps that legacy path. Never mount or replace roots.
  const legacyExecutorHost = typeof tools.setRoot !== "function";

  if (!legacyExecutorHost && !composableRegistryHost) {
    throw new Error("unsupported DSH tools API: incomplete composable root registry capabilities");
  }

  const dispose = tools.register(definition);
  if (typeof dispose !== "function") {
    throw new Error("unsupported DSH tools API: registration did not return a disposer");
  }
  return dispose;
}
