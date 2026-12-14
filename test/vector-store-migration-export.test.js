import assert from "node:assert/strict";
import test from "node:test";
import * as migration from "dsh-lcm/vector-store-migration";
test("package consumer can import programmatic migration API", () => {
  for (const name of ["previewSqliteToRedisMigration", "migrateSqliteVectorsToRedis", "verifySqliteRedisMigration", "planRedisToSqliteMigration", "applyRedisToSqliteMigration", "resumeRedisToSqliteMigration", "verifyRedisSqliteMigration"]) assert.equal(typeof migration[name], "function", name);
});
