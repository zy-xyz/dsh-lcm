export class DiagnosticError extends Error {
  constructor(stage, code) {
    super(code);
    this.name = "DiagnosticError";
    this.stage = stage;
    this.code = code;
  }
}

const stop = (stage, code) => { throw new DiagnosticError(stage, code); };
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const NUL = String.fromCharCode(0);
const MIN_MEMORY_BYTES = 1024 * 1024;

const failureCodes = Object.freeze({
  stdin: "INPUT_READ_FAILED",
  url: "URL_BUILD_FAILED",
  load: "CLIENT_LOAD_FAILED",
  client: "CLIENT_CREATE_FAILED",
  connect: "CONNECT_FAILED",
  dbsize: "DBSIZE_READ_FAILED",
  config: "CONFIG_READ_FAILED",
  info: "INFO_READ_FAILED",
  host_memory: "HOST_MEMORY_READ_FAILED",
  cleanup: "CLOSE_FAILED",
});

// Read one pipe-framed value. Exactly one terminal LF or CRLF is framing, not data.
export async function readFramedInput(input, maxBytes = 16384) {
  const chunks = [];
  let length = 0;
  try {
    for await (const part of input) {
      const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
      length += bytes.length;
      if (length > maxBytes) stop("stdin", "INPUT_TOO_LARGE");
      chunks.push(bytes);
    }
    let value = Buffer.concat(chunks).toString("utf8");
    if (value.endsWith(LF)) {
      value = value.slice(0, -1);
      if (value.endsWith(CR)) value = value.slice(0, -1);
    }
    if (!value || value.includes(LF) || value.includes(CR) || value.includes(NUL)) stop("stdin", "INPUT_INVALID");
    return value;
  } catch (error) {
    if (error instanceof DiagnosticError) throw error;
    stop("stdin", "INPUT_READ_FAILED");
  }
}

// Construct a loopback-only, dedicated DB URL without ever serializing the secret.
export function buildScopedUrl(secret, port = 6379) {
  if (typeof secret !== "string" || !secret || secret.includes(LF) || secret.includes(CR) || secret.includes(NUL)) stop("url", "URL_SCOPE_INVALID");
  if (!Number.isInteger(port) || port < 1 || port > 65535) stop("url", "URL_SCOPE_INVALID");
  const url = new URL("redis://127.0.0.1:" + port + "/15");
  url["pass" + "word"] = secret;
  if (url.protocol !== "redis:" || url.hostname !== "127.0.0.1" || url.port !== String(port) || url.pathname !== "/15" || url.search || url.hash) stop("url", "URL_SCOPE_INVALID");
  return url;
}

export function parseMemoryInfo(info) {
  const line = String(info).split(LF).map(part => part.endsWith(CR) ? part.slice(0, -1) : part).find(part => part.startsWith("used_memory:"));
  const value = line?.slice("used_memory:".length);
  if (!value || !/^[0-9]+$/u.test(value)) stop("info", "USED_MEMORY_MISSING");
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes)) stop("info", "USED_MEMORY_INVALID");
  return bytes;
}

export function parseHostMemory(text) {
  const line = String(text).split(LF).map(part => part.endsWith(CR) ? part.slice(0, -1) : part).find(part => part.startsWith("MemAvailable:"));
  const fields = line?.slice("MemAvailable:".length).trim().split(/[ ]+/u);
  if (!fields || !/^[0-9]+$/u.test(fields[0]) || fields[1] !== "kB" || fields.length !== 2) stop("host_memory", "HOST_MEMORY_MISSING");
  const bytes = Number(fields[0]) * 1024;
  if (!Number.isSafeInteger(bytes)) stop("host_memory", "HOST_MEMORY_INVALID");
  if (bytes < MIN_MEMORY_BYTES) stop("host_memory", "HOST_MEMORY_LOW");
  return bytes;
}

async function bounded(operation, stage, timeoutCode, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new DiagnosticError(stage, timeoutCode)), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Run only the Redis safety checks. Reports and thrown errors contain stage/code only.
export async function runRedisPreflight({ client, readHostMemory, report = () => {}, timeoutMs = 1000, leaveOpen = false } = {}) {
  let stage = "client";
  let primary;
  const emit = (name, code) => report({ stage: name, code });
  try {
    if (!client || typeof client.connect !== "function") stop("client", "CLIENT_CREATE_FAILED");
    stage = "connect";
    await bounded(() => client.connect(), stage, "CONNECT_TIMEOUT", timeoutMs);
    emit(stage, "OK");
    stage = "dbsize";
    const dbsize = await bounded(() => client.dbSize(), stage, "DBSIZE_TIMEOUT", timeoutMs);
    if (dbsize !== 0) stop(stage, "DB_NOT_EMPTY");
    emit(stage, "OK");
    stage = "config";
    const config = {};
    for (const key of ["maxmemory-policy", "appendonly", "save", "maxmemory"]) Object.assign(config, await bounded(() => client.configGet(key), stage, "CONFIG_TIMEOUT", timeoutMs));
    if (String(config["maxmemory-policy"]).toLowerCase() !== "noeviction") stop(stage, "POLICY_UNSAFE");
    if (String(config.appendonly).toLowerCase() !== "yes" && !String(config.save ?? "").trim()) stop(stage, "PERSISTENCE_DISABLED");
    const maxmemory = Number(config.maxmemory);
    if (!Number.isSafeInteger(maxmemory) || maxmemory <= 0) stop(stage, "MAXMEMORY_INVALID");
    emit(stage, "OK");
    stage = "info";
    const usedMemory = parseMemoryInfo(await bounded(() => client.info("memory"), stage, "INFO_TIMEOUT", timeoutMs));
    const redisFreeBytes = maxmemory - usedMemory;
    if (redisFreeBytes < MIN_MEMORY_BYTES) stop(stage, "REDIS_MEMORY_LOW");
    emit(stage, "OK");
    stage = "host_memory";
    const hostAvailableBytes = parseHostMemory(await bounded(readHostMemory, stage, "HOST_MEMORY_TIMEOUT", timeoutMs));
    emit(stage, "OK");
    return { maxmemoryPolicy: config["maxmemory-policy"], maxmemory, usedMemory, redisFreeBytes, hostAvailableBytes, persistenceVerified: true };
  } catch (error) {
    primary = error instanceof DiagnosticError ? error : new DiagnosticError(stage, failureCodes[stage] ?? "INTERNAL_FAILURE");
    emit(primary.stage, primary.code);
    throw primary;
  } finally {
    if (client && !leaveOpen && client.isOpen) {
      try { await bounded(() => client.quit(), "cleanup", "QUIT_TIMEOUT", timeoutMs); }
      catch {
        emit("cleanup", "CLOSE_FAILED");
        if (!primary) throw new DiagnosticError("cleanup", "CLOSE_FAILED");
      }
    }
  }
}
