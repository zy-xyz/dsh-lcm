import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, renameSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openVectorStore, writeVector, embeddedIdOf } from "../src/vector-store.js";
import { makeRedisVectorStore } from "../src/redis-vector-store.js";
import { fakeRedisStore } from "./fake-redis-store.js";
import { migrateSqliteVectorsToRedis, planSqliteToRedisMigration, resumeSqliteToRedisMigration, previewSqliteToRedisMigration, verifySqliteRedisMigration, planRedisToSqliteMigration, applyRedisToSqliteMigration, resumeRedisToSqliteMigration, verifyRedisSqliteMigration } from "../src/vector-store-migration.js";
const serverPolicyEvidence={maxmemoryPolicy:"noeviction",persistenceVerified:true,configuredMaxMemoryBytes:1000000};
const fakeRedis = () => fakeRedisStore();

test("migration preview rejects insufficient capacity before writing",async()=>{const dir=await mkdtemp(join(tmpdir(),"lcm-migrate-"));const cfg={cacheDir:dir,dim:2,model:"m"},s=openVectorStore(cfg);try{writeVector(s,"a",Float32Array.from([1,2]));const id=s.identity;const plan=previewSqliteToRedisMigration({sqlitePath:s.file,identityHash:id,targetAvailableBytes:1,redisMemoryBudgetBytes:1000000,hostAvailableThresholdBytes:1000000,serverPolicyEvidence});assert.equal(plan.capacityOk,false);const target=makeRedisVectorStore({redis:fakeRedis(),databasePath:s.file,identityHash:id,dim:2,model:"m"});await assert.rejects(migrateSqliteVectorsToRedis({sqlitePath:s.file,identityHash:id,targetStore:target,targetAvailableBytes:1,redisMemoryBudgetBytes:1000000,hostAvailableThresholdBytes:1000000,serverPolicyEvidence}),/migration refused/u);assert.equal((await target.allEmbeddedIds()).size,0);await target.close();}finally{s.db.close();await rm(dir,{recursive:true,force:true});}});

test("migration copies exact bytes, resumes by immutable plan and verifies idempotently",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"lcm-migrate-")),cfg={cacheDir:dir,dim:2,model:"m"},s=openVectorStore(cfg),id=s.identity;
  const target=makeRedisVectorStore({redis:fakeRedis(),databasePath:s.file,identityHash:id,dim:2,model:"m"});
  try{
    for(const [t,v] of [["a",[1,2]],["b",[3,4]],["c",[5,6]]])writeVector(s,t,Float32Array.from(v),7);
    const plan=planSqliteToRedisMigration({sqlitePath:s.file,identityHash:id,targetKey:target.migrationTargetKey,targetAvailableBytes:100000,redisMemoryBudgetBytes:100000,hostAvailableThresholdBytes:100000,serverPolicyEvidence});
    await assert.rejects(migrateSqliteVectorsToRedis({sqlitePath:s.file,identityHash:id,targetStore:target,plan,batchSize:1,onProgress:({copied})=>{if(copied===1)throw Error("crash");}}),/crash/u);
    const result=await resumeSqliteToRedisMigration({sqlitePath:s.file,identityHash:id,targetStore:target,plan,batchSize:1});
    assert.equal(result.complete,true);assert.equal(result.copied,2);
    assert.deepEqual(await verifySqliteRedisMigration({sqlitePath:s.file,identityHash:id,targetStore:target,plan}),{ok:true,entries:3,bytes:24,sha256:result.verification.sha256,targetEntries:3,targetBytes:24});
    const again=await resumeSqliteToRedisMigration({sqlitePath:s.file,identityHash:id,targetStore:target,plan,batchSize:2});
    assert.equal(again.complete,true);assert.equal((await target.allEmbeddedIds()).size,3);
  }finally{await target.close();s.db.close();await rm(dir,{recursive:true,force:true});}
});

test("forward plan is immutable and rejects source drift before resuming",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"lcm-forward-drift-")),s=openVectorStore({cacheDir:dir,dim:2,model:"m"}),id=s.identity;
  const target=makeRedisVectorStore({redis:fakeRedis(),databasePath:s.file,identityHash:id,dim:2,model:"m"});
  try{
    writeVector(s,"a",Float32Array.from([1,2]),3);
    const plan=planSqliteToRedisMigration({sqlitePath:s.file,identityHash:id,targetKey:target.migrationTargetKey,targetAvailableBytes:100000,redisMemoryBudgetBytes:100000,hostAvailableThresholdBytes:100000,serverPolicyEvidence});
    const forged={...plan,targetAvailableBytes:0};
    await assert.rejects(migrateSqliteVectorsToRedis({sqlitePath:s.file,identityHash:id,targetStore:target,plan:forged}),/MIGRATION_PLAN_MISMATCH/u);
    writeVector(s,"b",Float32Array.from([3,4]),3);
    await assert.rejects(resumeSqliteToRedisMigration({sqlitePath:s.file,identityHash:id,targetStore:target,plan}),/SOURCE_CHANGED/u);
    assert.equal((await target.allEmbeddedIds()).size,0);
  }finally{await target.close();s.db.close();await rm(dir,{recursive:true,force:true});}
});

test("Redis-to-SQLite reverse migration plans, resumes, verifies bytes and metadata, and is idempotent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-"));
  const cfg = { cacheDir: dir, dim: 2, model: "m" }, sqlite = openVectorStore(cfg);
  const id = sqlite.identity;
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: sqlite.file, identityHash: id, dim: 2, model: "m" });
  const targetPath = join(dir, "reverse.sqlite");
  try {
    writeVector(sqlite, "a", Float32Array.from([1, 2]), 7);
    writeVector(sqlite, "b", Float32Array.from([3, 4]), 9);
    const profile = sqlite.db.prepare("SELECT * FROM lcm_embedding_profile WHERE identity_hash = ?").get(id);
    await source.registerProfile(profile);
    for (const text of ["a", "b"]) {
      const bytes = sqlite.db.prepare("SELECT vec FROM lcm_embedding_vectors WHERE embedded_id = ? AND identity_hash = ?").get(embeddedIdOf(text), id).vec;
      const meta = sqlite.db.prepare("SELECT embedded_kind, embedded_at, source_token_count, archived FROM lcm_embedding_meta WHERE embedded_id = ? AND identity_hash = ?").get(embeddedIdOf(text), id);
      await source.importVectorRecord(embeddedIdOf(text), bytes, { ...meta, identity_hash: id });
    }
    const plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
    assert.equal(plan.entries, 2);
    await assert.rejects(applyRedisToSqliteMigration({ sourceStore: source, plan, batchSize: 1, onProgress: ({ copied }) => { if (copied === 1) throw Error("stop"); } }), /stop/u);
    assert.deepEqual(await source.storeStats(), { entries: 2, bytes: 16 });
    const resumed = await resumeRedisToSqliteMigration({ sourceStore: source, plan, batchSize: 1 });
    assert.equal(resumed.complete, true);
    const checked = await verifyRedisSqliteMigration({ sourceStore: source, targetPath, identityHash: id });
    assert.equal(checked.ok, true);
    assert.equal(checked.targetEntries, 2);
    assert.deepEqual(await source.allEmbeddedIds(), new Set([embeddedIdOf("a"), embeddedIdOf("b")]));
    const db = new DatabaseSync(targetPath, { readOnly: true });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM lcm_embedding_profile WHERE identity_hash = ?").get(id).n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM lcm_embedding_meta WHERE identity_hash = ?").get(id).n, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM lcm_embedding_vectors WHERE identity_hash = ?").get(id).n, 2);
    assert.deepEqual(Buffer.from(db.prepare("SELECT vec FROM lcm_embedding_vectors WHERE embedded_id = ? AND identity_hash = ?").get(embeddedIdOf("a"), id).vec), Buffer.from([0,0,128,63,0,0,0,64]));
    db.close();
    const again = await applyRedisToSqliteMigration({ sourceStore: source, plan });
    assert.equal(again.complete, true);
    assert.equal(existsSync(targetPath), true);
  } finally {
    await source.close();
    sqlite.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Redis-to-SQLite reverse migration refuses insufficient capacity and existing non-empty targets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-gate-"));
  const sqlite = openVectorStore({ cacheDir: dir, dim: 2, model: "m" });
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: sqlite.file, identityHash: sqlite.identity, dim: 2, model: "m" });
  const targetPath = join(dir, "reverse.sqlite");
  try {
    writeVector(sqlite, "a", Float32Array.from([1, 2]), 1);
    await source.registerProfile(sqlite.db.prepare("SELECT * FROM lcm_embedding_profile WHERE identity_hash = ?").get(sqlite.identity));
    const bytes = sqlite.db.prepare("SELECT vec FROM lcm_embedding_vectors LIMIT 1").get().vec;
    await source.importVectorRecord(embeddedIdOf("a"), bytes, {});
    await assert.rejects(planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 1 }), /CAPACITY_INSUFFICIENT/u);
    assert.equal(existsSync(targetPath), false);
    const existing = openVectorStore({ cacheDir: dir, dim: 2, model: "existing" });
    const existingPath = existing.file;
    try {
      await assert.rejects(planRedisToSqliteMigration({ sourceStore: source, targetPath: existingPath, targetAvailableBytes: 100000 }), /TARGET_NOT_EMPTY|TARGET_IN_USE/u);
    } finally { existing.db.close(); }
  } finally {
    await source.close();
    sqlite.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("reverse migration rejects changed Redis versions rather than mixing rollback snapshots", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-version-"));
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
  try {
    await source.registerProfile();
    await source.writeVector("a", Float32Array.from([1, 2]), 3);
    const targetPath = join(dir, "reverse.sqlite");
    const plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
    await source.writeVector("b", Float32Array.from([3, 4]), 4);
    await assert.rejects(applyRedisToSqliteMigration({ sourceStore: source, plan }), /SOURCE_CHANGED/u);
    assert.equal(existsSync(targetPath), false);
    const current = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
    await applyRedisToSqliteMigration({ sourceStore: source, plan: current });
    await source.writeVector("c", Float32Array.from([5, 6]), 5);
    await assert.rejects(resumeRedisToSqliteMigration({ sourceStore: source, plan: current }), /SOURCE_CHANGED/u);
    await assert.rejects(planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 }), /TARGET_NOT_EMPTY/u);
  } finally { await source.close(); await rm(dir, { recursive: true, force: true }); }
});

test("reverse migration checks apply capacity and refuses an existing empty file unless explicitly allowed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-empty-"));
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
  try {
    await source.registerProfile();
    await source.writeVector("a", Float32Array.from([1, 2]), 3);
    const targetPath = join(dir, "reverse.sqlite");
    const empty = new DatabaseSync(targetPath); empty.close();
    await assert.rejects(planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 }), /TARGET_EXISTS/u);
    const plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000, allowExistingEmptyTarget: true });
    await assert.rejects(applyRedisToSqliteMigration({ sourceStore: source, plan, targetAvailableBytes: 1 }), /CAPACITY_INSUFFICIENT/u);
    const db = new DatabaseSync(targetPath, { readOnly: true });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get().n, 0); db.close();
    const result = await applyRedisToSqliteMigration({ sourceStore: source, plan });
    assert.equal(result.complete, true);
  } finally { await source.close(); await rm(dir, { recursive: true, force: true }); }
});
test("reverse migration resumes after cursor/row crash window without duplicate vectors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-crash-window-"));
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
  try {
    await source.registerProfile(); await source.writeVector("a", Float32Array.from([1, 2]), 3); await source.writeVector("b", Float32Array.from([3, 4]), 4);
    const targetPath = join(dir, "reverse.sqlite"), plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
    const original = source.readMeta.bind(source); let throwOnce = true;
    source.readMeta = async id => { if (id !== [...await source.allEmbeddedIds()].sort()[1] && throwOnce) { throwOnce = false; throw Error("simulated restart before next row"); } return original(id); };
    await assert.rejects(applyRedisToSqliteMigration({ sourceStore: source, plan, batchSize: 1 }), /simulated restart/u);
    source.readMeta = original;
    const resumed = await resumeRedisToSqliteMigration({ sourceStore: source, plan, batchSize: 1 });
    assert.equal(resumed.complete, true);
    const db = new DatabaseSync(targetPath, { readOnly: true });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM lcm_embedding_vectors").get().n, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM lcm_embedding_meta").get().n, 2);
    db.close();
  } finally { await source.close(); await rm(dir, { recursive: true, force: true }); }
});

test("reverse migration rejects existing files with non-target schemas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-schema-"));
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
  try {
    await source.registerProfile(); await source.writeVector("a", Float32Array.from([1, 2]), 3);
    const targetPath = join(dir, "reverse.sqlite"), db = new DatabaseSync(targetPath);
    db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)"); db.close();
    await assert.rejects(planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000, allowExistingEmptyTarget: true }), /TARGET_NOT_EMPTY/u);
  } finally { await source.close(); await rm(dir, { recursive: true, force: true }); }
});

test("reverse migration fails closed when target path is swapped after open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-race-"));
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
  try {
    await source.registerProfile();
    await source.writeVector("a", Float32Array.from([1, 2]), 3);
    await source.writeVector("b", Float32Array.from([3, 4]), 4);
    const targetPath = join(dir, "reverse.sqlite"), movedPath = join(dir, "moved.sqlite");
    const plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
    await assert.rejects(applyRedisToSqliteMigration({ sourceStore: source, plan, batchSize: 1, onProgress: ({ copied }) => {
      if (copied === 1) { renameSync(targetPath, movedPath); new DatabaseSync(targetPath).close(); }
    } }), /TARGET_CHANGED|TARGET_EXISTS/u);
  } finally { await source.close(); await rm(dir, { recursive: true, force: true }); }
});

test("reverse migration preserves target identity error after a committed row", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-post-commit-swap-"));
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
  const originalExec = DatabaseSync.prototype.exec;
  try {
    await source.registerProfile();
    await source.writeVector("a", Float32Array.from([1, 2]), 3);
    const targetPath = join(dir, "reverse.sqlite"), movedPath = join(dir, "moved.sqlite");
    const plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
    let commits = 0;
    DatabaseSync.prototype.exec = function (sql) {
      const result = originalExec.call(this, sql);
      if (sql === "COMMIT" && ++commits === 2) {
        renameSync(targetPath, movedPath);
        new DatabaseSync(targetPath).close();
      }
      return result;
    };
    await assert.rejects(applyRedisToSqliteMigration({ sourceStore: source, plan }), /TARGET_CHANGED: target path identity changed/u);
  } finally {
    DatabaseSync.prototype.exec = originalExec;
    await source.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("reverse migration verification rejects a tampered index signature", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-tamper-"));
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
  try {
    await source.registerProfile();
    await source.writeVector("a", Float32Array.from([1, 2]), 3);
    const targetPath = join(dir, "reverse.sqlite"), plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
    await applyRedisToSqliteMigration({ sourceStore: source, plan });
    const db = new DatabaseSync(targetPath); db.exec("DROP INDEX idx_lcm_embedding_profile_model"); db.close();
    const checked = await verifyRedisSqliteMigration({ sourceStore: source, targetPath, identityHash: source.identity, plan });
    assert.equal(checked.ok, false);
    assert.match(checked.reason, /schema index_list|schema index_xinfo/u);
  } finally { await source.close(); await rm(dir, { recursive: true, force: true }); }
});

for (const [label, collation, archived] of [["collation", " COLLATE NOCASE", 0], ["predicate", "", 1], ["collation and predicate", " COLLATE NOCASE", 1]]) {
  test("reverse migration rejects same-name index replacement with changed " + label, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-index-"));
    const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
    try {
      await source.registerProfile(); await source.writeVector("a", Float32Array.from([1, 2]), 3);
      const targetPath = join(dir, "reverse.sqlite"), plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
      await applyRedisToSqliteMigration({ sourceStore: source, plan });
      const db = new DatabaseSync(targetPath);
      db.exec("DROP INDEX idx_lcm_embedding_meta_identity_embedded_at; CREATE INDEX idx_lcm_embedding_meta_identity_embedded_at ON lcm_embedding_meta(identity_hash" + collation + ", embedded_at DESC) WHERE archived = " + archived);
      db.close();
      for (const verifyPlan of [undefined, plan]) {
        const checked = await verifyRedisSqliteMigration({ sourceStore: source, targetPath, plan: verifyPlan });
        assert.equal(checked.ok, false, label);
        assert.match(checked.reason, /TARGET_CHANGED: schema index_/u);
      }
      await assert.rejects(resumeRedisToSqliteMigration({ sourceStore: source, plan }), /TARGET_CHANGED: schema index_/u);
    } finally { await source.close(); await rm(dir, { recursive: true, force: true }); }
  });
}

test("reverse migration verification requires marker target inode, not only identical copied bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-reverse-verify-inode-"));
  const source = makeRedisVectorStore({ redis: fakeRedis(), databasePath: "fake-redis-source", identityHash: "identity", dim: 2, model: "m" });
  try {
    await source.registerProfile(); await source.writeVector("a", Float32Array.from([1, 2]), 3);
    const targetPath = join(dir, "reverse.sqlite"), replacementPath = join(dir, "replacement.sqlite");
    const plan = await planRedisToSqliteMigration({ sourceStore: source, targetPath, targetAvailableBytes: 100000 });
    await applyRedisToSqliteMigration({ sourceStore: source, plan });
    copyFileSync(targetPath, replacementPath); renameSync(replacementPath, targetPath);
    for (const verifyPlan of [undefined, plan]) {
      const checked = await verifyRedisSqliteMigration({ sourceStore: source, targetPath, plan: verifyPlan });
      assert.equal(checked.ok, false);
      assert.match(checked.reason, /TARGET_CHANGED: target inode\/directory differs from migration marker/u);
    }
  } finally { await source.close(); await rm(dir, { recursive: true, force: true }); }
});

test("reverse snapshot refuses metadata-only Redis rows instead of silently dropping them", async () => {
  const dir=await mkdtemp(join(tmpdir(),"lcm-reverse-meta-only-")),source=makeRedisVectorStore({redis:fakeRedis(),databasePath:"isolated-meta-source",identityHash:"identity",dim:2,model:"m"});
  try {
    await source.registerProfile(); await source.writeVector("a",Float32Array.from([1,2]),1);
    const normal=source.allMetaIds.bind(source); source.allMetaIds=async()=>new Set([...await normal(),"metadata-without-vector"]);
    await assert.rejects(planRedisToSqliteMigration({sourceStore:source,targetPath:join(dir,"target.sqlite"),targetAvailableBytes:100000}),/UNSUPPORTED_SOURCE_SCHEMA/u);
    assert.equal(existsSync(join(dir,"target.sqlite")),false);
  } finally { await source.close(); await rm(dir,{recursive:true,force:true}); }
});

test("reverse snapshot rejects a target path in a shared non-private directory", async () => {
  const source=makeRedisVectorStore({redis:fakeRedis(),databasePath:"isolated-path-source",identityHash:"identity",dim:2,model:"m"});
  try {
    await source.registerProfile(); await source.writeVector("a",Float32Array.from([1,2]),1);
    await assert.rejects(planRedisToSqliteMigration({sourceStore:source,targetPath:join(tmpdir(),"lcm-unsafe-target.sqlite"),targetAvailableBytes:100000}),/UNSAFE_TARGET_DIRECTORY/u);
  } finally { await source.close(); }
});
