import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const toolsManifest = JSON.parse(readFileSync(new URL("../node_modules/@deepseek-ai/dsh-tools/package.json", import.meta.url), "utf8"));
const isRc1 = toolsManifest.version === "0.3.0-rc.1";

test("RC1 production APIs load plugin modules and schema", { skip: !isRc1 }, async () => {
  const [{ default: Engine }, toolModule, dshTools, { HarnessError }, session, toolsPipeline] = await Promise.all([
    import("../src/index.js"),
    import("../src/tool.js"),
    import("@deepseek-ai/dsh-tools"),
    import("@deepseek-ai/dsh-llm"),
    import("@deepseek-ai/dsh-session"),
    import("@deepseek-ai/dsh-tools/pipeline")
  ]);
  await import("../src/search.js");

  assert.equal(typeof Engine, "function");
  assert.equal(typeof Engine.Config, "function");
  assert.doesNotThrow(() => Engine.Config({}));
  assert.throws(() => Engine.Config({ contextThresholdRatios: { below128k: "bad" } }));
  assert.equal(typeof session.isSurfaceEligibleType, "function");
  const tool = toolModule.defineRecallTool(toolModule.resolveConfig({}), "lcm_expand");
  assert.equal(tool.name, "lcm_expand");
  assert.equal(tool.parameters.type, "object");
  assert.equal(tool.output.schema.type, "object");
  assert.deepEqual(dshTools.validateArgs({ type: { type: "string", required: true, enum: ["seq", "result", "checkpoint"] }, id: { type: "string", required: true }, maxTokens: { type: "integer" } }, { type: "seq", id: "1" }), []);
  await assert.rejects(tool.execute({ type: "seq", id: "1" }, {}), (error) =>
    error instanceof HarnessError && error.code === "RECALL_AGENT_REQUIRED");

  const { NativeToolRegistry: officialNative } = await import("@deepseek-ai/dsh-tool-registry-native");
  assert.equal(officialNative, toolsPipeline.NativeToolRegistry, "official Native preset re-exports the package registry class");
});

test("RC1 compat contributions follow the host-selected Native and PTC roots", { skip: !isRc1 }, async () => {
  const [{ Context }, { ToolsService }, { NativeToolRegistry }, { PtcToolRegistry }, { defineTool }, { registerToolCompat }] = await Promise.all([
    import("@deepseek-ai/cordis"),
    import("@deepseek-ai/dsh-tools"),
    import("@deepseek-ai/dsh-tools/pipeline"),
    import("@deepseek-ai/dsh-tool-registry-ptc"),
    import("@deepseek-ai/dsh-tools"),
    import("../src/tool-compat.js")
  ]);
  const tool = defineTool({
    name: "lcm_fixture",
    description: "RC1 registry contract fixture",
    parameters: { value: { type: "string", required: true } },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { value: { type: "string", required: true } } },
      render: (_args, result) => [{ type: "text", text: result.value }]
    },
    async execute(args) { return { value: args.value }; }
  });
  const context = () => {
    const ctx = new Context();
    ctx.provide("systemPrompt");
    ctx.set("systemPrompt", { tools() { return () => {}; }, section() { return () => {}; }, getSectionOrder() { return 1; } });
    new ToolsService(ctx);
    return ctx;
  };

  const nativeCtx = context();
  nativeCtx.tools.setRoot(new NativeToolRegistry());
  const nativeDispose = registerToolCompat(nativeCtx, tool);
  assert.equal(nativeCtx.tools.get("lcm_fixture"), tool);
  nativeDispose();
  assert.equal(nativeCtx.tools.get("lcm_fixture"), undefined);

  const ptcCtx = context();
  const ptc = new PtcToolRegistry(ptcCtx, { name: "run_code" });
  ptcCtx.tools.setRoot(ptc);
  const ptcDispose = registerToolCompat(ptcCtx, tool);
  assert.deepEqual(ptcCtx.tools.getAll().map((entry) => entry.name), ["run_code"], "a PTC binding does not become a renamed model-facing preset tool");
  assert.equal(ptc.bindings().some((entry) => entry.name === "lcm_fixture"), true, "the binding is available to programs");
  ptcDispose();
  assert.equal(ptc.bindings().some((entry) => entry.name === "lcm_fixture"), false);
});
