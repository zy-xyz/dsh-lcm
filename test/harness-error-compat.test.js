import assert from "node:assert/strict";
import test from "node:test";

const llm = await import("@deepseek-ai/dsh-llm");
const optionalError = await import("@deepseek-ai/dsh-error").catch(() => null);

test("HarnessError remains a public dsh-llm export", async () => {
  assert.equal(typeof llm.HarnessError, "function");
  const error = new llm.HarnessError("fixture", "FIXTURE");
  assert.ok(error instanceof Error);
  assert.equal(error.code, "FIXTURE");
  assert.equal(llm.HarnessError, (await import("@deepseek-ai/dsh-llm")).HarnessError);
  if (optionalError !== null) assert.equal(llm.HarnessError, optionalError.HarnessError);
});
