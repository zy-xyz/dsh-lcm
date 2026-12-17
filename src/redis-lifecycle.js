/** Bounded Redis operations. Never expose connection URLs or server error text. */
export function redisDeadline(operation, timeoutMs, label = "operation", onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve().then(operation),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch {}
        reject(new Error(`Redis ${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}
export function destroyRedis(client) {
  try {
    if (typeof client?.destroy === "function") client.destroy();
    else client?.disconnect?.();
  } catch {}
}
/** Only call for a client this facade/connector owns. Cleanup never masks failure. */
export async function closeRedis(client, timeoutMs = 1000) {
  if (!client) return;
  try { await redisDeadline(() => client.quit(), timeoutMs, "close", () => destroyRedis(client)); }
  catch { destroyRedis(client); }
}
