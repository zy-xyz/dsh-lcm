import assert from "node:assert/strict";
import test from "node:test";
import { registerToolCompat } from "../src/tool-compat.js";

const definition = Object.freeze({ name: "lcm_expand", execute() {} });

test("0.2 legacy executor surface keeps registering through ctx.tools", () => {
  const calls = [];
  const dispose = () => calls.push("dispose");
  const tools = {
    register(tool) { calls.push(["register", tool]); return dispose; },
    setExecutor() { calls.push(["executor"]); },
    definitions() { return []; }
  };

  assert.equal(registerToolCompat({ tools }, definition), dispose);
  assert.deepEqual(calls, [["register", definition]]);
});

test("0.3 composable native/PTC roots receive ordinary scoped contributions only", () => {
  for (const selectedRoot of ["native", "ptc"]) {
    const calls = [];
    const tools = {
      register(tool) { calls.push(["register", tool, selectedRoot]); return () => {}; },
      setRoot() { calls.push(["setRoot"]); },
      setHosts() { calls.push(["setHosts"]); },
      getAll() { return [definition]; }
    };

    registerToolCompat({ tools }, definition);
    assert.deepEqual(calls, [["register", definition, selectedRoot]], "adapter must not replace the host-selected official root");
  }
});

test("unknown tool APIs fail closed instead of guessing a 0.3 contract", () => {
  assert.throws(() => registerToolCompat({ tools: { add() {} } }, definition), /unsupported DSH tools API/u);
  assert.throws(() => registerToolCompat({ tools: { register() {}, setRoot() {} } }, definition), /incomplete composable root registry/u);
});
