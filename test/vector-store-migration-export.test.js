import assert from "node:assert/strict";
import test from "node:test";
import * as migration from "dsh-lcm/vector-store-migration";
test("package consumer can import programmatic migration API",()=>{assert.equal(typeof migration.previewSqliteToRedisMigration,"function");assert.equal(typeof migration.migrateSqliteVectorsToRedis,"function");assert.equal(typeof migration.verifySqliteRedisMigration,"function");});
