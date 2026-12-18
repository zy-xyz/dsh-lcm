import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function openReadOnly(file) { return new DatabaseSync(file, { readOnly: true }); }
function sha(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
function sourceProfile(db, identityHash) { return db.prepare("SELECT * FROM lcm_embedding_profile WHERE identity_hash = ?").get(identityHash); }

function sqliteSnapshot(sqlitePath, identityHash) {
  const file = fs.realpathSync(sqlitePath), beforeStat = fs.statSync(file), db = openReadOnly(file);
  try {
    db.exec("BEGIN");
    assertSchemaSignature(db, { source: true });
    const schemaVersion = db.prepare("SELECT value FROM lcm_embedding_state WHERE key = 'schema_version'").get();
    if (!schemaVersion || String(schemaVersion.value) !== "1") throw migrationError("UNSUPPORTED_SOURCE_SCHEMA", "SQLite schema version");
    const profile = sourceProfile(db, identityHash);
    if (!profile) throw new Error("SQLite source profile not found");
    const profiles = db.prepare("SELECT * FROM lcm_embedding_profile WHERE identity_hash = ?").all(identityHash);
    if (profiles.length !== 1) throw new Error("SQLite source profile is ambiguous");
    const vectors = db.prepare("SELECT embedded_id, vec FROM lcm_embedding_vectors WHERE identity_hash = ? ORDER BY embedded_id COLLATE BINARY").all(identityHash);
    const metadata = db.prepare("SELECT * FROM lcm_embedding_meta WHERE identity_hash = ? ORDER BY embedded_id COLLATE BINARY").all(identityHash);
    const metaById = new Map(metadata.map(row => [String(row.embedded_id), row]));
    if (metaById.size !== metadata.length || metadata.length !== vectors.length) throw new Error("SQLite metadata/vector ID set mismatch");
    const records = vectors.map(row => {
      const id = String(row.embedded_id), bytes = Buffer.from(row.vec), meta = metaById.get(id);
      if (!meta || !Number.isSafeInteger(Number(profile.dim)) || bytes.length !== Number(profile.dim) * 4) throw new Error("SQLite source schema/vector width mismatch: " + id);
      for (let i = 0; i < bytes.length; i += 4) if (!Number.isFinite(bytes.readFloatLE(i))) throw new Error("SQLite source contains non-finite vector: " + id);
      return { id, bytes: bytes.length, sha256: sha(bytes), metadata: Object.fromEntries(["embedded_id","embedded_kind","identity_hash","embedded_at","source_token_count","archived","cache_epoch"].map(key => [key, meta[key]])) };
    });
    const stats = db.prepare("SELECT COUNT(*) AS entries, COALESCE(SUM(LENGTH(vec)),0) AS bytes FROM lcm_embedding_vectors WHERE identity_hash = ?").get(identityHash);
    const profileData = Object.fromEntries(["identity_hash","provider","model_name","revision","dim","dtype","byteorder","task","registered_at","active","archived_at","data_version","cache_generation"].map(key => [key, profile[key] ?? null]));
    const afterProfile = sourceProfile(db, identityHash), afterStats = db.prepare("SELECT COUNT(*) AS entries, COALESCE(SUM(LENGTH(vec)),0) AS bytes FROM lcm_embedding_vectors WHERE identity_hash = ?").get(identityHash), afterStat = fs.statSync(file);
    const sourceVersion = Number(profile.data_version);
    if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 0 || Number(stats.entries) !== records.length || Number(stats.bytes) !== records.reduce((n, row) => n + row.bytes, 0) || Number(afterStats.entries) !== Number(stats.entries) || Number(afterStats.bytes) !== Number(stats.bytes) || !equal(profileData, Object.fromEntries(["identity_hash","provider","model_name","revision","dim","dtype","byteorder","task","registered_at","active","archived_at","data_version","cache_generation"].map(key => [key, afterProfile?.[key] ?? null]))) || beforeStat.dev !== afterStat.dev || beforeStat.ino !== afterStat.ino || beforeStat.size !== afterStat.size || beforeStat.mtimeMs !== afterStat.mtimeMs) throw new Error("SQLite source changed during snapshot");
    db.exec("COMMIT");
    const snapshotSha256 = sha(Buffer.from(JSON.stringify([profileData, records]), "utf8"));
    return { profile: profileData, records, entries: records.length, rawVectorBytes: Number(stats.bytes), sourceVersion, snapshotSha256, sourceFingerprint: [beforeStat.dev, beforeStat.ino, beforeStat.size, beforeStat.mtimeMs] };
  } finally { db.close(); }
}

export function previewSqliteToRedisMigration({ sqlitePath, identityHash, targetAvailableBytes, redisMemoryBudgetBytes, hostAvailableThresholdBytes, serverPolicyEvidence, overheadRatio = 0.2 }) {
  if (!Number.isSafeInteger(targetAvailableBytes) || targetAvailableBytes < 0) throw new Error("targetAvailableBytes is required for migration preflight");
  if (!Number.isSafeInteger(redisMemoryBudgetBytes) || redisMemoryBudgetBytes <= 0) throw new Error("redisMemoryBudgetBytes must come from verified Redis INFO/CONFIG evidence");
  if (!Number.isSafeInteger(hostAvailableThresholdBytes) || hostAvailableThresholdBytes <= 0) throw new Error("hostAvailableThresholdBytes must come from verified host capacity evidence");
  if (serverPolicyEvidence?.maxmemoryPolicy !== "noeviction" || serverPolicyEvidence?.persistenceVerified !== true || !Number.isSafeInteger(serverPolicyEvidence?.configuredMaxMemoryBytes) || serverPolicyEvidence.configuredMaxMemoryBytes <= 0) throw new Error("Redis migration requires noeviction and persistence evidence plus configured maxmemory");
  if (redisMemoryBudgetBytes > serverPolicyEvidence.configuredMaxMemoryBytes) throw new Error("redisMemoryBudgetBytes exceeds evidenced Redis maxmemory");
  const db = openReadOnly(sqlitePath);
  try {
    const snapshot = sqliteSnapshot(sqlitePath, identityHash), entries = snapshot.entries, bytes = snapshot.rawVectorBytes, requiredBytes = Math.ceil(bytes * (1 + overheadRatio) + entries * 512);
    return { ...snapshot, identityHash, estimatedRequiredBytes: requiredBytes, overheadRatio, targetAvailableBytes, redisMemoryBudgetBytes, hostAvailableThresholdBytes, serverPolicyEvidence: { maxmemoryPolicy: serverPolicyEvidence.maxmemoryPolicy, persistenceVerified: serverPolicyEvidence.persistenceVerified, configuredMaxMemoryBytes: serverPolicyEvidence.configuredMaxMemoryBytes }, capacityOk: targetAvailableBytes >= requiredBytes && redisMemoryBudgetBytes >= requiredBytes && hostAvailableThresholdBytes >= requiredBytes, recommendation: targetAvailableBytes < requiredBytes ? "refuse-insufficient-host-available" : redisMemoryBudgetBytes < requiredBytes ? "refuse-redis-memory-budget" : hostAvailableThresholdBytes < requiredBytes ? "refuse-host-availability-threshold" : "capacity-ok" };
  } finally { db.close(); }
}

const forwardPlanKey = id => "migration:sqlite-to-redis:" + id + ":plan";
const forwardCursorKey = id => "migration:sqlite-to-redis:" + id + ":cursor";
const forwardPlanId = plan => sha(Buffer.from(JSON.stringify([plan.version, plan.direction, plan.identityHash, plan.sourcePath, plan.sourceFingerprint, plan.sourceVersion, plan.snapshotSha256, plan.targetKey, plan.estimatedRequiredBytes, plan.overheadRatio, plan.targetAvailableBytes, plan.redisMemoryBudgetBytes, plan.hostAvailableThresholdBytes, plan.serverPolicyEvidence]), "utf8"));
/** Freeze one offline SQLite snapshot for import into an empty Redis namespace.
 * This journal supports retry/resume of this snapshot only; it is not dual-write
 * or continuous bidirectional synchronization. Quiesce writers before planning.
 */
export function planSqliteToRedisMigration({ sqlitePath, targetKey, ...capacity }) {
  const preview = previewSqliteToRedisMigration({ sqlitePath, identityHash: capacity.identityHash, ...capacity });
  if (!targetKey || typeof targetKey !== "string") throw new TypeError("targetKey is required to bind an isolated Redis target");
  const plan = { version: 1, direction: "sqlite-to-redis", identityHash: capacity.identityHash, sourcePath: fs.realpathSync(sqlitePath), sourceFingerprint: preview.sourceFingerprint, sourceVersion: preview.sourceVersion, profile: preview.profile, records: preview.records, entries: preview.entries, rawVectorBytes: preview.rawVectorBytes, snapshotSha256: preview.snapshotSha256, targetKey, estimatedRequiredBytes: preview.estimatedRequiredBytes, overheadRatio: preview.overheadRatio, targetAvailableBytes: preview.targetAvailableBytes, redisMemoryBudgetBytes: preview.redisMemoryBudgetBytes, hostAvailableThresholdBytes: preview.hostAvailableThresholdBytes, serverPolicyEvidence: preview.serverPolicyEvidence };
  return { ...plan, planId: forwardPlanId(plan), capacityOk: preview.capacityOk, recommendation: preview.recommendation };
}
function validateForwardPlan(plan) {
  if (!plan || plan.version !== 1 || plan.direction !== "sqlite-to-redis" || plan.planId !== forwardPlanId(plan) || plan.identityHash !== plan.profile?.identity_hash || plan.snapshotSha256 !== snapshotDigest(plan.profile, plan.records) || plan.records.length !== plan.entries || plan.records.reduce((n, row) => n + row.bytes, 0) !== plan.rawVectorBytes || !plan.targetKey || !Number.isFinite(plan.overheadRatio) || plan.overheadRatio < 0 || plan.estimatedRequiredBytes !== Math.ceil(plan.rawVectorBytes * (1 + plan.overheadRatio) + plan.entries * 512) || plan.serverPolicyEvidence?.maxmemoryPolicy !== "noeviction" || plan.serverPolicyEvidence?.persistenceVerified !== true || plan.redisMemoryBudgetBytes > plan.serverPolicyEvidence.configuredMaxMemoryBytes || plan.capacityOk !== (plan.targetAvailableBytes >= plan.estimatedRequiredBytes && plan.redisMemoryBudgetBytes >= plan.estimatedRequiredBytes && plan.hostAvailableThresholdBytes >= plan.estimatedRequiredBytes)) throw migrationError("MIGRATION_PLAN_MISMATCH");
}
export async function migrateSqliteVectorsToRedis({ sqlitePath, identityHash, targetStore, plan, cursor = null, batchSize = 128, targetAvailableBytes, redisMemoryBudgetBytes, hostAvailableThresholdBytes, serverPolicyEvidence, overheadRatio = 0.2, onProgress = () => {} }) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error("batchSize must be positive");
  if (!targetStore || targetStore.identity !== identityHash || typeof targetStore.importVectorRecord !== "function") throw new Error("target store identity/import contract mismatch");
  const preview = plan ? plan : planSqliteToRedisMigration({ sqlitePath, identityHash, targetKey: targetStore.migrationTargetKey, targetAvailableBytes, redisMemoryBudgetBytes, hostAvailableThresholdBytes, serverPolicyEvidence, overheadRatio });
  validateForwardPlan(preview);
  if (preview.identityHash !== identityHash || preview.targetKey !== targetStore.migrationTargetKey) throw migrationError("MIGRATION_PLAN_MISMATCH");
  if (!preview.capacityOk) throw migrationError("CAPACITY_INSUFFICIENT", "Redis migration refused by capacity preflight; estimated " + preview.estimatedRequiredBytes + " bytes required");
  if (!Number.isSafeInteger(targetAvailableBytes ?? preview.targetAvailableBytes) || (targetAvailableBytes ?? preview.targetAvailableBytes) < preview.estimatedRequiredBytes) throw migrationError("CAPACITY_INSUFFICIENT");
  const fresh = sqliteSnapshot(sqlitePath, identityHash);
  if (fresh.snapshotSha256 !== preview.snapshotSha256 || fresh.sourceVersion !== preview.sourceVersion || !equal(fresh.sourceFingerprint, preview.sourceFingerprint)) throw migrationError("SOURCE_CHANGED");
  for (const method of ["claimMigration", "importMigrationRecord", "completeMigration", "getState", "setState"]) if (typeof targetStore[method] !== "function") throw new TypeError("targetStore lacks atomic snapshot migration API: " + method);
  const pKey = forwardPlanKey(preview.planId), cKey = forwardCursorKey(preview.planId), stored = await targetStore.getState(pKey);
  if (stored && stored !== JSON.stringify(preview)) throw migrationError("MIGRATION_PLAN_MISMATCH", "target already owns another plan");
  await targetStore.claimMigration(preview.planId, preview.profile);
  await targetStore.setState(pKey, JSON.stringify(preview));
  const storedCursor = await targetStore.getState(cKey) ?? "";
  if (cursor !== null && cursor !== storedCursor) throw migrationError("MIGRATION_PLAN_MISMATCH", "caller cursor differs from durable journal");
  if (storedCursor && !preview.records.some(record => record.id === storedCursor)) throw migrationError("TARGET_CHANGED", "invalid durable cursor");
  const db = openReadOnly(sqlitePath); let last = storedCursor, copied = 0;
  try {
    const profile = sourceProfile(db, identityHash); if (!profile) throw migrationError("SOURCE_CHANGED");
    const page = db.prepare("SELECT embedded_id, vec FROM lcm_embedding_vectors WHERE identity_hash = ? AND embedded_id > ? ORDER BY embedded_id COLLATE BINARY LIMIT ?");
    while (true) {
      const rows = page.all(identityHash, last, batchSize); if (!rows.length) break;
      for (const row of rows) {
        const id = String(row.embedded_id), bytes = Buffer.from(row.vec), expected = preview.records.find(record => record.id === id);
        const meta = db.prepare("SELECT * FROM lcm_embedding_meta WHERE identity_hash = ? AND embedded_id = ?").get(identityHash, id);
        if (!expected || sha(bytes) !== expected.sha256 || !meta) throw migrationError("SOURCE_CHANGED", id);
        await targetStore.importMigrationRecord(preview.planId, id, bytes, meta);
        const verify = await targetStore.readBytesById(id), verifyMeta = await targetStore.readMeta(id);
        if (!verify || sha(verify) !== expected.sha256 || !equal(normalizeMeta(verifyMeta, id, identityHash), expected.metadata)) throw migrationError("TARGET_CHANGED", id);
        last = id; copied++; await targetStore.setState(cKey, last); await onProgress({ copied, cursor: last });
      }
    }
    const verification = await verifySqliteRedisMigration({ sqlitePath, identityHash, targetStore, plan: preview });
    if (!verification.ok) throw migrationError("VERIFY_FAILED", verification.reason ?? "full target mismatch");
    await targetStore.setState(cKey, last);
    if (!await targetStore.completeMigration(preview.planId)) throw migrationError("TARGET_CHANGED", "Redis migration ownership marker changed");
    return { ...preview, copied, cursor: last, complete: true, verification };
  } finally { db.close(); }
}
export async function resumeSqliteToRedisMigration(options) { return migrateSqliteVectorsToRedis(options); }

export async function verifySqliteRedisMigration({ sqlitePath, identityHash, targetStore, plan }) {
  try {
    const source = sqliteSnapshot(sqlitePath, identityHash), targetProfile = await targetStore.profile();
    const profileFields = ["identity_hash","provider","model_name","revision","dim","dtype","byteorder","task","registered_at","active","archived_at","data_version","cache_generation"];
    if (!targetProfile || profileFields.some(key => String(targetProfile[key] ?? "") !== String(source.profile[key] ?? ""))) return { ok: false, reason: "profile mismatch", entries: 0, bytes: 0 };
    if (plan && (validateForwardPlan(plan), source.snapshotSha256 !== plan.snapshotSha256 || source.sourceVersion !== plan.sourceVersion)) return { ok: false, reason: "SOURCE_CHANGED", entries: source.entries, bytes: source.rawVectorBytes };
    const ids = [...await targetStore.allEmbeddedIds()].sort(), metaIds = [...await targetStore.allMetaIds()].sort(), expectedIds = source.records.map(row => row.id);
    if (!equal(ids, expectedIds) || !equal(metaIds, expectedIds)) return { ok: false, reason: "target ID/metadata set mismatch", entries: source.entries, bytes: source.rawVectorBytes };
    for (const record of source.records) {
      const expected = record, src = sourceRecordFromSqlite(sqlitePath, identityHash, record.id), dst = await targetStore.readBytesById(record.id), metadata = await targetStore.readMeta(record.id);
      if (!dst || sha(dst) !== expected.sha256 || !src.equals(Buffer.from(dst)) || !equal(normalizeMeta(metadata, record.id, identityHash), record.metadata)) return { ok: false, reason: "record mismatch " + record.id, entries: source.entries, bytes: source.rawVectorBytes };
    }
    const targetStats = await targetStore.storeStats();
    return { ok: targetStats.entries === source.entries && targetStats.bytes === source.rawVectorBytes, entries: source.entries, bytes: source.rawVectorBytes, sha256: source.snapshotSha256, targetEntries: targetStats.entries, targetBytes: targetStats.bytes };
  } catch (error) { return { ok: false, reason: error.message }; }
}
function sourceRecordFromSqlite(sqlitePath, identityHash, id) {
  const db = openReadOnly(sqlitePath);
  try { const row = db.prepare("SELECT vec FROM lcm_embedding_vectors WHERE identity_hash = ? AND embedded_id = ?").get(identityHash, id); if (!row) throw migrationError("SOURCE_CHANGED", id); return Buffer.from(row.vec); } finally { db.close(); }
}

const SCHEMA = [
  "CREATE TABLE lcm_embedding_profile (identity_hash TEXT PRIMARY KEY, provider TEXT NOT NULL, model_name TEXT NOT NULL, revision TEXT NOT NULL DEFAULT '', dim INTEGER, dtype TEXT NOT NULL DEFAULT 'float32', byteorder TEXT NOT NULL DEFAULT 'little', task TEXT NOT NULL DEFAULT 'retrieval', registered_at TEXT, active INTEGER DEFAULT 1, archived_at TEXT NULL, data_version INTEGER NOT NULL DEFAULT 0, cache_generation INTEGER NOT NULL DEFAULT 0);",
  "CREATE INDEX idx_lcm_embedding_profile_model ON lcm_embedding_profile(model_name, provider);",
  "CREATE TABLE lcm_embedding_meta (embedded_id TEXT, embedded_kind TEXT DEFAULT 'text', identity_hash TEXT, embedded_at TEXT, source_token_count INTEGER, archived INTEGER DEFAULT 0, cache_epoch INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(embedded_id, identity_hash));",
  "CREATE INDEX idx_lcm_embedding_meta_identity_embedded_at ON lcm_embedding_meta(identity_hash, embedded_at DESC) WHERE archived = 0;",
  "CREATE TABLE lcm_embedding_vectors (embedded_id TEXT, identity_hash TEXT, vec BLOB NOT NULL, PRIMARY KEY(embedded_id, identity_hash));",
  "CREATE TABLE lcm_embedding_state (key TEXT PRIMARY KEY, value TEXT);",
  "INSERT INTO lcm_embedding_state(key, value) VALUES ('schema_version', '1');"
].join("\n");

const PROFILE_FIELDS = ["identity_hash", "provider", "model_name", "revision", "dim", "dtype", "byteorder", "task", "registered_at", "active", "archived_at", "data_version", "cache_generation"];
const META_FIELDS = ["embedded_id", "embedded_kind", "identity_hash", "embedded_at", "source_token_count", "archived", "cache_epoch"];
const TARGET_COLUMNS = { lcm_embedding_profile: PROFILE_FIELDS, lcm_embedding_meta: META_FIELDS, lcm_embedding_vectors: ["embedded_id", "identity_hash", "vec"], lcm_embedding_state: ["key", "value"] };
const reverseStateKey = identity => "migration:redis-to-sqlite:" + identity;
const identityOf = sourceStore => String(sourceStore?.identityHash ?? sourceStore?.identity ?? "");
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function migrationError(code, detail = "") { const error = new Error(code + (detail ? ": " + detail : "")); error.code = code; return error; }
function integer(value, name, minimum = 0) {
  if (value === "" || value === null || value === undefined || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) throw migrationError("INVALID_SOURCE", name + " must be an integer >= " + minimum);
  return Number(value);
}
function knownFields(value, fields, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw migrationError("INVALID_SOURCE", label + " missing");
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw migrationError("UNSUPPORTED_SOURCE_SCHEMA", label + "." + key);
}
function normalizeProfile(value, identity) {
  knownFields(value, PROFILE_FIELDS, "profile");
  if (String(value.identity_hash ?? "") !== identity) throw migrationError("SOURCE_IDENTITY_MISMATCH");
  for (const key of ["provider", "model_name", "revision", "dtype", "byteorder", "task"]) if (typeof value[key] !== "string") throw migrationError("INVALID_SOURCE", "profile." + key + " missing");
  if (value.dtype !== "float32" || value.byteorder !== "little") throw migrationError("UNSUPPORTED_SOURCE_SCHEMA", "only float32/little can be restored without conversion");
  const p = { identity_hash: identity, provider: value.provider, model_name: value.model_name, revision: value.revision, dim: integer(value.dim, "profile.dim", 1), dtype: value.dtype, byteorder: value.byteorder, task: value.task, registered_at: value.registered_at ?? null, active: integer(value.active ?? 1, "profile.active"), archived_at: value.archived_at ?? null, data_version: integer(value.data_version, "profile.data_version"), cache_generation: integer(value.cache_generation ?? 0, "profile.cache_generation") };
  if (p.active > 1) throw migrationError("INVALID_SOURCE", "profile.active");
  return p;
}
function normalizeMeta(value, id, identity) {
  knownFields(value, META_FIELDS, "metadata " + id);
  if (value.embedded_id !== id || value.identity_hash !== identity) throw migrationError("SOURCE_IDENTITY_MISMATCH", "metadata " + id);
  const meta = { embedded_id: id, embedded_kind: value.embedded_kind ?? "text", identity_hash: identity, embedded_at: value.embedded_at ?? null, source_token_count: value.source_token_count === "" ? "" : value.source_token_count == null ? null : integer(value.source_token_count, "source_token_count"), archived: integer(value.archived ?? 0, "archived"), cache_epoch: integer(value.cache_epoch ?? 0, "cache_epoch") };
  if (meta.archived > 1) throw migrationError("INVALID_SOURCE", "metadata.archived");
  return meta;
}
function sourceContract(source) {
  if (!identityOf(source)) throw migrationError("SOURCE_IDENTITY_MISSING");
  for (const method of ["storeStats", "profile", "allEmbeddedIds", "allMetaIds", "readBytesById", "readMeta"]) if (typeof source[method] !== "function") throw new TypeError("sourceStore must expose " + method);
}
async function sourceHeader(source) {
  const profile = normalizeProfile(await source.profile(), identityOf(source)), stats = await source.storeStats();
  if (typeof source.storeVersion === "function" && Number(await source.storeVersion()) !== profile.data_version) throw migrationError("SOURCE_CHANGED", "profile version differs from store version");
  return { profile, entries: integer(stats.entries, "stats.entries"), bytes: integer(stats.bytes, "stats.bytes") };
}
async function sourceRecord(source, id, profile) {
  const raw = await source.readBytesById(id);
  if (!(raw instanceof Uint8Array) || raw.byteLength !== profile.dim * 4) throw migrationError("INVALID_SOURCE", "vector width/bytes " + id);
  const bytes = Buffer.from(raw), metadata = normalizeMeta(await source.readMeta(id), id, profile.identity_hash);
  return { bytes, record: { id, bytes: bytes.length, sha256: sha(bytes), metadata } };
}
const snapshotDigest = (profile, records) => sha(Buffer.from(JSON.stringify([profile, records]), "utf8"));
async function snapshotSource(source) {
  sourceContract(source);
  const before = await sourceHeader(source), ids = [...await source.allEmbeddedIds()].sort(), metaIds = [...await source.allMetaIds()].sort();
  if (!equal(ids, metaIds)) throw migrationError("UNSUPPORTED_SOURCE_SCHEMA", "metadata-only or vector-only rows cannot be silently omitted");
  if (ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length || ids.length !== before.entries) throw migrationError("SOURCE_CHANGED", "source IDs/stats disagree");
  const records = []; let bytes = 0;
  for (const id of ids) { const item = await sourceRecord(source, id, before.profile); records.push(item.record); bytes += item.bytes.length; }
  const after = await sourceHeader(source), afterIds = [...await source.allEmbeddedIds()].sort(), afterMetaIds = [...await source.allMetaIds()].sort();
  if (!equal(before, after) || !equal(ids, afterIds) || !equal(ids, afterMetaIds) || bytes !== before.bytes) throw migrationError("SOURCE_CHANGED", "source changed while planning/verifying");
  return { profile: before.profile, records, entries: ids.length, rawVectorBytes: bytes, sourceVersion: before.profile.data_version, snapshotSha256: snapshotDigest(before.profile, records) };
}
async function assertSourceHeader(source, plan) {
  const header = await sourceHeader(source);
  if (!equal(header.profile, plan.profile) || header.entries !== plan.entries || header.bytes !== plan.rawVectorBytes) throw migrationError("SOURCE_CHANGED", "refuse mixed versions; quiesce writers and plan a NEW SQLite target");
}
function fingerprint(file) { const stat = fs.lstatSync(file); return [stat.dev, stat.ino]; }
function assertPathIdentity(file, expected, expectedDirectory) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) {
    throw migrationError("TARGET_CHANGED", "target disappeared during migration: " + error.message);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || !equal([stat.dev, stat.ino], expected) || (expectedDirectory && !equal(assertPrivateTargetDirectory(file), expectedDirectory))) {
    throw migrationError("TARGET_CHANGED", "target path identity changed during migration");
  }
}
function inspectTarget(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return { exists: false, empty: true }; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) throw migrationError("TARGET_NOT_EMPTY", "target must be a regular file, not a symlink");
  for (const suffix of ["-wal", "-shm", "-journal"]) if (fs.existsSync(file + suffix)) throw migrationError("TARGET_IN_USE", "SQLite sidecar present");
  const db = openReadOnly(file);
  try {
    const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
    return { exists: true, empty: objects.length === 0, objects, fingerprint: fingerprint(file), identity: fingerprint(file) };
  } catch (error) { throw migrationError("TARGET_NOT_EMPTY", error.message); } finally { db.close(); }
}
function assertPrivateTargetDirectory(file) {
  // node:sqlite accepts a pathname, not an already-open descriptor. We bind the
  // directory and file in a caller-owned 0700 directory to exclude other-user
  // path replacement. Same-UID hostile mutation is outside this API's threat
  // model; shared/untrusted directories are rejected rather than claiming an
  // impossible path-level atomic-open guarantee.
  const dir = path.dirname(path.resolve(file)), stat = fs.statSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw migrationError("UNSAFE_TARGET_DIRECTORY", "target must be in a caller-owned private 0700 directory; pathname ABA protection does not cover hostile/shared directories");
  return [stat.dev, stat.ino];
}
function freeBytes(file) { const stat = fs.statfsSync(path.dirname(file), { bigint: true }); const available = stat.bavail * stat.bsize; return Number(available > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : available); }
function checkCapacity(file, required, available) {
  if (!Number.isSafeInteger(available) || available < 0) throw new TypeError("targetAvailableBytes must be a non-negative safe integer");
  const actual = freeBytes(file);
  if (available < required || actual < required) throw migrationError("CAPACITY_INSUFFICIENT", "required " + required + ", budget " + available + ", filesystem available " + actual);
}
function planId(plan) { return sha(Buffer.from(JSON.stringify([plan.version, plan.direction, plan.identityHash, plan.targetPath, plan.snapshotSha256, plan.estimatedRequiredBytes, plan.targetAvailableBytes, plan.allowExistingEmptyTarget, plan.initialTargetFingerprint, plan.targetDirectoryFingerprint]), "utf8")); }
function validatePlan(plan) {
  if (!plan || plan.version !== 1 || plan.direction !== "redis-to-sqlite" || !Array.isArray(plan.records) || plan.targetPath !== path.resolve(plan.targetPath) || plan.planId !== planId(plan) || plan.snapshotSha256 !== snapshotDigest(plan.profile, plan.records) || plan.records.length !== plan.entries || plan.records.reduce((n, row) => n + row.bytes, 0) !== plan.rawVectorBytes || !equal(plan.records.map(row => row.id), [...new Set(plan.records.map(row => row.id))].sort()) || !Number.isSafeInteger(plan.profile?.dim) || plan.profile.dim < 1 || plan.profile.dtype !== "float32" || plan.profile.byteorder !== "little") throw migrationError("MIGRATION_PLAN_MISMATCH");
  for (const record of plan.records) {
    if (!record || typeof record.id !== "string" || !record.id || record.bytes !== plan.profile.dim * 4 || !/^[0-9a-f]{64}$/u.test(record.sha256)) throw migrationError("MIGRATION_PLAN_MISMATCH", "record schema");
    normalizeMeta(record.metadata, record.id, plan.identityHash);
  }
}

/** Read-only snapshot plan. This is an offline rollback/export, NOT two-way sync.
 * Quiesce Redis writers. Incremental merging into old SQLite files is refused:
 * after Redis changes, plan a fresh target instead of mixing source versions.
 */
export async function planRedisToSqliteMigration({ sourceStore, targetPath, targetAvailableBytes, overheadRatio = 0.2, allowExistingEmptyTarget = false }) {
  if (typeof targetPath !== "string" || !targetPath) throw new TypeError("targetPath is required");
  if (!Number.isFinite(overheadRatio) || overheadRatio < 0) throw new TypeError("overheadRatio must be non-negative");
  const file = path.join(fs.realpathSync(path.dirname(path.resolve(targetPath))), path.basename(targetPath)), targetDirectoryFingerprint = assertPrivateTargetDirectory(file), target = inspectTarget(file);
  if (target.exists && !target.empty) throw migrationError("TARGET_NOT_EMPTY", "never overwrite an initialized/production SQLite store");
  if (target.exists && !allowExistingEmptyTarget) throw migrationError("TARGET_EXISTS", "explicit allowExistingEmptyTarget is required");
  const snapshot = await snapshotSource(sourceStore);
  const metadataBytes = Buffer.byteLength(JSON.stringify(snapshot.profile)) + Buffer.byteLength(JSON.stringify(snapshot.records));
  const required = Math.ceil(65536 + (snapshot.rawVectorBytes + metadataBytes) * (2 + overheadRatio) + snapshot.entries * 1024);
  checkCapacity(file, required, targetAvailableBytes);
  const plan = { version: 1, direction: "redis-to-sqlite", identityHash: identityOf(sourceStore), targetPath: file, ...snapshot, estimatedRequiredBytes: required, targetAvailableBytes, allowExistingEmptyTarget: allowExistingEmptyTarget === true, initialTargetFingerprint: target.fingerprint ?? null, targetDirectoryFingerprint };
  return { ...plan, planId: planId(plan) };
}
function getMarker(db, plan) {
  let row;
  try { row = db.prepare("SELECT value FROM lcm_embedding_state WHERE key = ?").get(reverseStateKey(plan.identityHash)); } catch { throw migrationError("TARGET_NOT_EMPTY", "not a target owned by this migration"); }
  if (!row) throw migrationError("TARGET_NOT_EMPTY", "not a target owned by this migration");
  let marker;
  try { marker = JSON.parse(row.value); } catch { throw migrationError("TARGET_CHANGED", "invalid migration marker"); }
  if (marker.planId !== plan.planId) throw migrationError("MIGRATION_PLAN_MISMATCH", "target belongs to another snapshot");
  if (!Number.isSafeInteger(marker.copied) || marker.copied < 0 || marker.copied > plan.entries || marker.cursor !== (marker.copied ? plan.records[marker.copied - 1].id : "") || (marker.complete && marker.copied !== plan.entries)) throw migrationError("TARGET_CHANGED", "invalid cursor");
  return marker;
}
function putMarker(db, plan, marker) { db.prepare("INSERT OR REPLACE INTO lcm_embedding_state(key, value) VALUES (?, ?)").run(reverseStateKey(plan.identityHash), JSON.stringify(marker)); }
function putProfile(db, profile) {
  db.prepare("INSERT INTO lcm_embedding_profile(" + PROFILE_FIELDS.join(",") + ") VALUES (" + PROFILE_FIELDS.map(() => "?").join(",") + ")").run(...PROFILE_FIELDS.map(key => profile[key]));
}
function assertTarget(db, plan, marker) {
  const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
  const allowed = new Set([...Object.keys(TARGET_COLUMNS), "idx_lcm_embedding_profile_model", "idx_lcm_embedding_meta_identity_embedded_at"]);
  if (objects.some(row => !allowed.has(row.name) || !["table", "index"].includes(row.type))) throw migrationError("TARGET_CHANGED", "unexpected SQLite schema");
  if (objects.filter(row => ["table", "index"].includes(row.type)).length !== allowed.size) {
    const actualNames = new Set(objects.map(row => row.name));
    if ([...allowed].some(name => !actualNames.has(name))) {
      // Required index omissions are reported by the PRAGMA signature below.
      const missingOnlyIndexes = [...allowed].filter(name => !actualNames.has(name)).every(name => name.startsWith("idx_"));
      if (!missingOnlyIndexes) throw migrationError("TARGET_CHANGED", "unexpected SQLite schema");
    }
  }
  assertSchemaSignature(db);
  const profiles = db.prepare("SELECT * FROM lcm_embedding_profile").all();
  if (profiles.length !== 1 || !equal(normalizeProfile(profiles[0], plan.identityHash), plan.profile)) throw migrationError("TARGET_CHANGED", "profile");
  const states = db.prepare("SELECT key, value FROM lcm_embedding_state").all();
  if (states.length !== 2 || !states.some(row => row.key === "schema_version" && row.value === "1")) throw migrationError("TARGET_CHANGED", "state");
  const vectors = db.prepare("SELECT embedded_id, identity_hash, vec FROM lcm_embedding_vectors ORDER BY embedded_id COLLATE BINARY").all();
  const metas = db.prepare("SELECT * FROM lcm_embedding_meta ORDER BY embedded_id COLLATE BINARY").all();
  if (vectors.length !== marker.copied || metas.length !== marker.copied) throw migrationError("TARGET_CHANGED", "row count");
  const byId = new Map(vectors.map(row => [row.embedded_id, row])), byMeta = new Map(metas.map(row => [row.embedded_id, row]));
  for (const record of plan.records.slice(0, marker.copied)) {
    const row = byId.get(record.id), meta = byMeta.get(record.id);
    if (!row || row.identity_hash !== plan.identityHash || Buffer.from(row.vec).length !== record.bytes || sha(row.vec) !== record.sha256 || !meta || !equal(normalizeMeta(meta, record.id, plan.identityHash), record.metadata)) throw migrationError("TARGET_CHANGED", "vector/metadata checksum " + record.id);
  }
}
const TABLE_SIGNATURE = {
  lcm_embedding_profile: [
    ["identity_hash", "TEXT", 0, null, 1], ["provider", "TEXT", 1, null, 0], ["model_name", "TEXT", 1, null, 0], ["revision", "TEXT", 1, "''", 0], ["dim", "INTEGER", 0, null, 0], ["dtype", "TEXT", 1, "'float32'", 0], ["byteorder", "TEXT", 1, "'little'", 0], ["task", "TEXT", 1, "'retrieval'", 0], ["registered_at", "TEXT", 0, null, 0], ["active", "INTEGER", 0, "1", 0], ["archived_at", "TEXT", 0, null, 0], ["data_version", "INTEGER", 1, "0", 0], ["cache_generation", "INTEGER", 1, "0", 0]
  ],
  lcm_embedding_meta: [
    ["embedded_id", "TEXT", 0, null, 1], ["embedded_kind", "TEXT", 0, "'text'", 0], ["identity_hash", "TEXT", 0, null, 2], ["embedded_at", "TEXT", 0, null, 0], ["source_token_count", "INTEGER", 0, null, 0], ["archived", "INTEGER", 0, "0", 0], ["cache_epoch", "INTEGER", 1, "0", 0]
  ],
  lcm_embedding_vectors: [["embedded_id", "TEXT", 0, null, 1], ["identity_hash", "TEXT", 0, null, 2], ["vec", "BLOB", 1, null, 0]],
  lcm_embedding_state: [["key", "TEXT", 0, null, 1], ["value", "TEXT", 0, null, 0]]
};
const INDEX_SIGNATURE = {
  lcm_embedding_profile: [{name: "idx_lcm_embedding_profile_model", unique: 0, origin: "c", partial: 0, xinfo: [["model_name", 2, 0, 1], ["provider", 1, 0, 1], [null, -1, 0, 0]]}, {name: "sqlite_autoindex", unique: 1, origin: "pk", partial: 0, xinfo: [["identity_hash", 0, 0, 1], [null, -1, 0, 0]]}],
  lcm_embedding_meta: [{name: "idx_lcm_embedding_meta_identity_embedded_at", unique: 0, origin: "c", partial: 1, xinfo: [["identity_hash", 2, 0, 1], ["embedded_at", 3, 1, 1], [null, -1, 0, 0]]}, {name: "sqlite_autoindex", unique: 1, origin: "pk", partial: 0, xinfo: [["embedded_id", 0, 0, 1], ["identity_hash", 2, 0, 1], [null, -1, 0, 0]]}],
  lcm_embedding_vectors: [{name: "sqlite_autoindex", unique: 1, origin: "pk", partial: 0, xinfo: [["embedded_id", 0, 0, 1], ["identity_hash", 1, 0, 1], [null, -1, 0, 0]]}],
  lcm_embedding_state: [{name: "sqlite_autoindex", unique: 1, origin: "pk", partial: 0, xinfo: [["key", 0, 0, 1], [null, -1, 0, 0]]}]
};
function assertSchemaSignature(db, { source = false } = {}) {
  for (const [table, expectedColumns] of Object.entries(TABLE_SIGNATURE)) {
    const columns = db.prepare("PRAGMA table_info(" + table + ")").all().map(row => [String(row.name), String(row.type), Number(row.notnull), row.dflt_value === null ? null : String(row.dflt_value), Number(row.pk)]);
    if (!equal(columns, expectedColumns)) throw migrationError("TARGET_CHANGED", "schema table_info " + table);
    const indexes = db.prepare("PRAGMA index_list(" + table + ")").all().map(row => ({name: String(row.name), unique: Number(row.unique), origin: String(row.origin), partial: Number(row.partial)}));
    const expectedIndexes = INDEX_SIGNATURE[table];
    if (indexes.length !== expectedIndexes.length) throw migrationError("TARGET_CHANGED", "schema index_list " + table);
    for (const expected of expectedIndexes) {
      const actual = expected.name === "sqlite_autoindex" ? indexes.find(row => row.origin === "pk" && /^sqlite_autoindex_/.test(row.name)) : indexes.find(row => row.name === expected.name);
      if (!actual || actual.unique !== expected.unique || actual.origin !== expected.origin || actual.partial !== expected.partial) throw migrationError("TARGET_CHANGED", "schema index_list " + table);
      const xinfo = db.prepare("PRAGMA index_xinfo(\"" + actual.name.replaceAll("\"", "\"\"") + "\")").all().map(row => [row.name === null ? null : String(row.name), Number(row.cid), Number(row.desc), Number(row.key)]);
      if (!equal(xinfo, expected.xinfo)) throw migrationError("TARGET_CHANGED", "schema index_xinfo " + table + "." + actual.name);
      const collations = db.prepare("PRAGMA index_xinfo(\"" + actual.name.replaceAll("\"", "\"\"") + "\")").all().map(row => String(row.coll));
      if (collations.some(collation => collation !== "BINARY")) throw migrationError("TARGET_CHANGED", "schema index_xinfo collation " + table + "." + actual.name);
      if (expected.origin === "c") {
        // Migration-owned indexes must retain the exact generated definition.
        // partial=1 alone cannot distinguish WHERE archived=0 from archived=1.
        const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = ?").get(actual.name, table)?.sql;
        const requiredSql = SCHEMA.split(";").map(statement => statement.trim()).find(statement => statement.startsWith("CREATE INDEX " + expected.name + " "));
        if (source) {
          if (expected.name === "idx_lcm_embedding_meta_identity_embedded_at" && !/\bWHERE\s+archived\s*=\s*0\b/iu.test(sql ?? "")) throw migrationError("UNSUPPORTED_SOURCE_SCHEMA", "metadata index predicate");
        } else if (!requiredSql || sql !== requiredSql) throw migrationError("TARGET_CHANGED", "schema index_sql " + table + "." + actual.name);
      }
    }
  }
}
function openTarget(plan) {
  if (!equal(assertPrivateTargetDirectory(plan.targetPath), plan.targetDirectoryFingerprint)) throw migrationError("TARGET_CHANGED", "private target directory identity changed");
  const current = inspectTarget(plan.targetPath);
  let fresh = !current.exists;
  let targetIdentity = current.identity ?? null;
  if (current.exists && current.empty) {
    if (!plan.allowExistingEmptyTarget || !equal(current.fingerprint, plan.initialTargetFingerprint)) throw migrationError("TARGET_EXISTS", "target appeared/changed after planning");
    fresh = true;
  } else if (current.exists) {
    const reader = openReadOnly(plan.targetPath);
    try {
      const marker = getMarker(reader, plan);
      if (!marker.targetIdentity || !equal(marker.targetIdentity, targetIdentity)) throw migrationError("TARGET_CHANGED", "target inode differs from migration marker");
    } finally { reader.close(); }
  }
  if (!current.exists) {
    let fd;
    try { fd = fs.openSync(plan.targetPath, "wx", 0o600); targetIdentity = fingerprintFromFd(fd); }
    catch (error) { throw migrationError("TARGET_CHANGED", "target appeared during atomic create: " + error.message); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint);
  }
  const db = new DatabaseSync(plan.targetPath);
  try {
    // node:sqlite opens by pathname, not by our wx/fstat descriptor. These
    // Node sqlite opens by pathname; the private 0700 caller-owned directory
    // is the trust boundary that excludes hostile pathname replacement.
    assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint);
    db.exec("BEGIN IMMEDIATE");
    let marker;
    if (fresh) {
      if (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get().n !== 0) throw migrationError("TARGET_CHANGED", "not empty at initialization");
      db.exec(SCHEMA); putProfile(db, plan.profile);
      marker = { planId: plan.planId, targetIdentity, targetDirectoryIdentity: plan.targetDirectoryFingerprint, cursor: "", copied: 0, complete: false }; putMarker(db, plan, marker);
    } else { marker = getMarker(db, plan); assertTarget(db, plan, marker); }
    db.exec("COMMIT");
    assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint);
    return { db, marker, targetIdentity };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} db.close(); throw error; }
}
function fingerprintFromFd(fd) { const stat = fs.fstatSync(fd); return [stat.dev, stat.ino]; }

/** Apply or resume the SAME immutable source snapshot. Vector + metadata + cursor
 * commit together, so crashes never skip an unverified row. Never writes Redis.
 */
export async function applyRedisToSqliteMigration({ sourceStore, plan, batchSize = 128, targetAvailableBytes = plan?.targetAvailableBytes, onProgress = () => {} }) {
  validatePlan(plan); sourceContract(sourceStore);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new TypeError("batchSize must be positive");
  if (identityOf(sourceStore) !== plan.identityHash) throw migrationError("SOURCE_IDENTITY_MISMATCH");
  checkCapacity(plan.targetPath, plan.estimatedRequiredBytes, targetAvailableBytes);
  await assertSourceHeader(sourceStore, plan);
  const current = await snapshotSource(sourceStore);
  if (current.snapshotSha256 !== plan.snapshotSha256) throw migrationError("SOURCE_CHANGED", "snapshot digest");
  const { db, marker: initial, targetIdentity } = openTarget(plan); let marker = initial, copied = 0;
  try {
    for (let start = marker.copied; start < plan.records.length; start += batchSize) {
      checkCapacity(plan.targetPath, plan.estimatedRequiredBytes, targetAvailableBytes);
      assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint);
      await assertSourceHeader(sourceStore, plan);
      for (const expected of plan.records.slice(start, start + batchSize)) {
        const actual = await sourceRecord(sourceStore, expected.id, plan.profile);
        if (!equal(actual.record, expected)) throw migrationError("SOURCE_CHANGED", "record " + expected.id);
        const next = { ...marker, copied: marker.copied + 1, cursor: expected.id, complete: false };
        db.exec("BEGIN IMMEDIATE");
        try {
          assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint);
          if (!equal(getMarker(db, plan), marker)) throw migrationError("TARGET_CHANGED", "migration cursor");
          db.prepare("INSERT INTO lcm_embedding_vectors(embedded_id, identity_hash, vec) VALUES (?, ?, ?)").run(expected.id, plan.identityHash, actual.bytes);
          db.prepare("INSERT INTO lcm_embedding_meta(" + META_FIELDS.join(",") + ") VALUES (" + META_FIELDS.map(() => "?").join(",") + ")").run(...META_FIELDS.map(key => expected.metadata[key]));
          const written = db.prepare("SELECT vec FROM lcm_embedding_vectors WHERE embedded_id = ? AND identity_hash = ?").get(expected.id, plan.identityHash);
          if (sha(written.vec) !== expected.sha256) throw migrationError("VECTOR_CHECKSUM_MISMATCH", expected.id);
          putMarker(db, plan, next); db.exec("COMMIT"); assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint); marker = next;
        } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
        copied++; await onProgress({ copied, totalCopied: marker.copied, cursor: marker.cursor });
      }
      assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint);
      await assertSourceHeader(sourceStore, plan);
    }
    const finalSource = await snapshotSource(sourceStore);
    if (finalSource.snapshotSha256 !== plan.snapshotSha256) throw migrationError("SOURCE_CHANGED", "final snapshot");
    assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint); db.exec("BEGIN IMMEDIATE");
    try { assertTarget(db, plan, marker); marker = { ...marker, complete: true }; putMarker(db, plan, marker); db.exec("COMMIT"); } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
    assertPathIdentity(plan.targetPath, targetIdentity, plan.targetDirectoryFingerprint);
    return { identityHash: plan.identityHash, targetPath: plan.targetPath, planId: plan.planId, copied, cursor: marker.cursor, complete: true, verification: { ok: true, entries: plan.entries, bytes: plan.rawVectorBytes, sha256: plan.snapshotSha256, targetEntries: plan.entries, targetBytes: plan.rawVectorBytes } };
  } finally { db.close(); }
}

export async function resumeRedisToSqliteMigration(options) { return applyRedisToSqliteMigration(options); }

/** Full read-only verification against current Redis bytes/profile/metadata.
 * Pass the original plan to also require its exact version and snapshot digest.
 * Verification always requires the inode originally bound by marker.targetIdentity;
 * an identical copy at another inode is not the same migration target.
 * Path identity checks retain the same narrow pathname ABA limitation as apply.
 */
export async function verifyRedisSqliteMigration({ sourceStore, targetPath, identityHash = identityOf(sourceStore), plan }) {
  let db;
  try {
    if (identityOf(sourceStore) !== identityHash) throw migrationError("SOURCE_IDENTITY_MISMATCH");
    const snapshot = await snapshotSource(sourceStore);
    const file = plan?.targetPath ?? path.resolve(targetPath);
    if (plan) { validatePlan(plan); if (plan.identityHash !== identityHash || snapshot.snapshotSha256 !== plan.snapshotSha256) throw migrationError("SOURCE_CHANGED"); }
    const inspected = inspectTarget(file); db = openReadOnly(file);
    const dirIdentity = assertPrivateTargetDirectory(file);
    if (plan && !equal(dirIdentity, plan.targetDirectoryFingerprint)) throw migrationError("TARGET_CHANGED", "private target directory identity changed");
    assertPathIdentity(file, inspected.identity, dirIdentity);
    const check = plan ?? { ...snapshot, identityHash };
    const raw = db.prepare("SELECT value FROM lcm_embedding_state WHERE key = ?").get(reverseStateKey(identityHash));
    if (!raw) throw migrationError("TARGET_NOT_EMPTY", "migration marker missing");
    const marker = JSON.parse(raw.value);
    if (!marker.targetIdentity || !equal(marker.targetIdentity, inspected.identity) || !equal(marker.targetDirectoryIdentity, dirIdentity)) throw migrationError("TARGET_CHANGED", "target inode/directory differs from migration marker");
    if (plan) getMarker(db, plan);
    if (!marker.complete || marker.copied !== snapshot.entries || marker.cursor !== (snapshot.records.at(-1)?.id ?? "")) throw migrationError("MIGRATION_INCOMPLETE");
    assertTarget(db, check, marker);
    const after = await snapshotSource(sourceStore);
    if (after.snapshotSha256 !== snapshot.snapshotSha256) throw migrationError("SOURCE_CHANGED", "during verification");
    assertPathIdentity(file, inspected.identity, dirIdentity);
    return { ok: true, entries: snapshot.entries, bytes: snapshot.rawVectorBytes, sha256: snapshot.snapshotSha256, targetEntries: snapshot.entries, targetBytes: snapshot.rawVectorBytes };
  } catch (error) { return { ok: false, reason: error.message }; } finally { db?.close(); }
}
