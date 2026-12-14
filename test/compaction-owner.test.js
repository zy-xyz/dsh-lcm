import assert from "node:assert/strict";
import test from "node:test";
import { compactionForAgent } from "../src/compaction-owner.js";

const host = { name: "host" };
const preset = { name: "preset" };
function agentWith(registry, provider = host) {
  return { ctx: { get: name => name === "agentPresets" ? registry : provider } };
}

test("retained preset service wins over a visible host provider", () => {
  let queried;
  const agent = agentWith({ serviceFor: (caller, name) => { queried = [caller, name]; return preset; }, composedPreset: () => "ptc" });
  assert.equal(compactionForAgent(agent), preset);
  assert.deepEqual(queried, [agent, "compaction"]);
});

test("a composed preset with no service never falls back to the host", () => {
  const agent = agentWith({ serviceFor: () => undefined, composedPreset: () => "no-compaction" });
  assert.equal(compactionForAgent(agent), undefined);
});

test("no-preset composition retains the ordinary host fallback", () => {
  assert.equal(compactionForAgent(agentWith(undefined)), host);
  assert.equal(compactionForAgent(agentWith({ serviceFor: () => undefined, composedPreset: () => undefined })), host);
});

test("null preset provider is absent and does not grant host ownership", () => {
  assert.equal(compactionForAgent(agentWith({ serviceFor: () => null, composedPreset: () => "empty" })), undefined);
});

test("missing, broken and throwing owner capabilities fail closed", () => {
  for (const agent of [undefined, {}, { ctx: {} }, { ctx: { get() { throw Error("missing"); } } },
    agentWith({ serviceFor() { throw Error("preset failed"); } }),
    agentWith({ serviceFor: () => undefined, composedPreset() { throw Error("binding failed"); } })]) {
    assert.equal(compactionForAgent(agent), undefined);
  }
});
