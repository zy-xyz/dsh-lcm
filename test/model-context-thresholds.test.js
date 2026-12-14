import assert from "node:assert/strict";
import test from "node:test";

import {
  CONFIG_KEYS,
  resolveConfig,
  resolveContextThresholdRatio,
  resolveTargetPolicy,
  resolveCompactSpec
} from "../src/config.js";

const ROUTE = { provider: "p", model: "m" };

test("context capacity selects four exhaustive ratio buckets", () => {
  const config = resolveConfig();
  assert.deepEqual(config.contextThresholdRatios, { below128k: 0.8, from128kTo256k: 0.8, from256kTo512k: 0.8, from512k: 0.75 });
  assert.equal(resolveContextThresholdRatio(127999, config.contextThresholdRatios), 0.8);
  assert.equal(resolveContextThresholdRatio(128000, config.contextThresholdRatios), 0.8);
  assert.equal(resolveContextThresholdRatio(255999, config.contextThresholdRatios), 0.8);
  assert.equal(resolveContextThresholdRatio(256000, config.contextThresholdRatios), 0.8);
  assert.equal(resolveContextThresholdRatio(511999, config.contextThresholdRatios), 0.8);
  assert.equal(resolveContextThresholdRatio(512000, config.contextThresholdRatios), 0.75);
  assert.equal(resolveContextThresholdRatio(1000000, config.contextThresholdRatios), 0.75);
  assert.equal(resolveContextThresholdRatio(1000001, config.contextThresholdRatios), 0.75);
});

test("the 512K exact boundary belongs to the from512k tier", () => {
  const config = resolveConfig();
  assert.equal(resolveContextThresholdRatio(512000, config.contextThresholdRatios), 0.75);
  const policy = resolveTargetPolicy(config, ROUTE);
  assert.equal(policy.thresholdRatio, undefined, "there is no legacy global fallback");
  assert.equal(resolveCompactSpec(policy, 512000, 0).thresholdRatio, 0.75);
});

test("one exact route resolves against different window buckets, with route override precedence", () => {
  const base = resolveTargetPolicy(resolveConfig(), ROUTE);
  assert.equal(resolveCompactSpec(base, 127999).thresholdRatio, 0.8);
  assert.equal(resolveCompactSpec(base, 512000).thresholdRatio, 0.75);
  const config = resolveConfig({ modelPolicies: [{ ...ROUTE, thresholdRatio: 0.6 }] });
  const policy = resolveTargetPolicy(config, ROUTE);
  assert.equal(resolveCompactSpec(policy, 131072).thresholdRatio, 0.6);
  assert.equal(resolveCompactSpec(policy, 524288).thresholdRatio, 0.6);
  assert.equal(resolveCompactSpec(policy, 1048576).thresholdRatio, 0.6);
});

const DEFAULT_RATIOS = { below128k: 0.8, from128kTo256k: 0.8, from256kTo512k: 0.8, from512k: 0.75 };

test("omitted table and every combination of omitted tiers resolve default ratios", () => {
  assert.deepEqual(resolveConfig({}).contextThresholdRatios, DEFAULT_RATIOS);
  const keys = Object.keys(DEFAULT_RATIOS);
  for (let mask = 0; mask < 16; mask += 1) {
    const supplied = Object.fromEntries(keys.filter((_, i) => mask & (1 << i)).map((key) => [key, 0.6]));
    assert.deepEqual(resolveConfig({ contextThresholdRatios: supplied }).contextThresholdRatios,
      { ...DEFAULT_RATIOS, ...supplied }, "provided tier mask " + mask);
    assert.deepEqual(supplied, Object.fromEntries(keys.filter((_, i) => mask & (1 << i)).map((key) => [key, 0.6])), "resolution must not mutate input");
  }
  assert.deepEqual(resolveConfig({ contextThresholdRatios: { from512k: undefined } }).contextThresholdRatios, DEFAULT_RATIOS);
  assert.equal(Object.isFrozen(resolveConfig({ contextThresholdRatios: {} }).contextThresholdRatios), true);
});

test("supplied bucket values and table shape remain strictly validated", () => {
  for (const key of Object.keys(DEFAULT_RATIOS)) {
    for (const bad of [0, -0.1, 1.01, NaN, Infinity, "0.8", null, false]) {
      assert.throws(() => resolveConfig({ contextThresholdRatios: { [key]: bad } }), new RegExp(key));
    }
  }
  for (const bad of [null, [], "0.8", 0.8]) {
    assert.throws(() => resolveConfig({ contextThresholdRatios: bad }), /contextThresholdRatios must be an object/u);
  }
  assert.throws(() => resolveConfig({ contextThresholdRatios: { extra: 0.4 } }), /unknown key/u);
});

test("retention validation uses completed defaults as well as supplied tiers", () => {
  assert.throws(() => resolveConfig({ contextThresholdRatios: { below128k: 0.9 }, retainRatio: 0.76 }), /retainRatio/u);
  assert.throws(() => resolveConfig({ contextThresholdRatios: { from512k: 0.04 } }), /retainRatio/u);
});

test("legacy global thresholdRatio is no longer accepted", () => {
  assert.equal(CONFIG_KEYS.has("thresholdRatio"), false);
  assert.throws(() => resolveConfig({ thresholdRatio: 0.5 }), /unknown key.*thresholdRatio/u);
});

test("threshold ratio is capped by output reservation and headroom", () => {
  const policy = resolveTargetPolicy(resolveConfig({
    contextThresholdRatios: { below128k: 0.8, from128kTo256k: 0.8, from256kTo512k: 0.8, from512k: 0.75 },
    headroomTokens: 4096, retainTokens: 1
  }), ROUTE);
  const spec = resolveCompactSpec(policy, 131072, 65536);
  assert.equal(spec.thresholdRatio, 0.8);
  assert.equal(spec.thresholdTokens, Math.floor(Math.min(131072 * 0.8, 131072 - 65536 - 4096)));
});
