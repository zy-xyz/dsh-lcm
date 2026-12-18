import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const toolsManifest = JSON.parse(readFileSync(new URL("../node_modules/@deepseek-ai/dsh-tools/package.json", import.meta.url), "utf8"));
const SUPPORTED_RCS = ["0.3.0-rc.1", "0.3.0-rc.2", "0.3.0-rc.3"];
const isSupportedRc = SUPPORTED_RCS.includes(toolsManifest.version);
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const RC_PEERS = [
  "@deepseek-ai/dsh-compaction",
  "@deepseek-ai/dsh-llm",
  "@deepseek-ai/dsh-session",
  "@deepseek-ai/dsh-token-meter",
  "@deepseek-ai/dsh-tools",
  "@deepseek-ai/dsh-util-values"
];
const PRE_RC_RANGE = ">=0.2.2-0 <0.3.0-0 || >=0.2.3-0 <0.3.0-0 || >=0.2.4-0 <0.3.0-0 || >=0.2.5-0 <0.3.0-0";

test("each supported RC peer retains the old range and admits both verified RC targets", () => {
  assert.ok(isSupportedRc, `unsupported DSH RC fixture: ${toolsManifest.version}`);
  for (const peer of RC_PEERS) {
    const installed = JSON.parse(readFileSync(new URL(`../node_modules/${peer}/package.json`, import.meta.url), "utf8"));
    assert.equal(installed.version, toolsManifest.version, `${peer} matches the installed RC fixture`);
    assert.equal(manifest.peerDependencies[peer], `${PRE_RC_RANGE} || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3`, `${peer} supported peer tuple`);
  }
});

test("RC1/RC2 production APIs load plugin modules and schema", { skip: !isSupportedRc }, async () => {
  const [{ default: Engine }, toolModule, dshTools, llm, session, toolsPipeline, compaction, tokenMeter, utilValues] = await Promise.all([
    import("../src/index.js"),
    import("../src/tool.js"),
    import("@deepseek-ai/dsh-tools"),
    import("@deepseek-ai/dsh-llm"),
    import("@deepseek-ai/dsh-session"),
    import("@deepseek-ai/dsh-tools/pipeline"),
    import("@deepseek-ai/dsh-compaction"),
    import("@deepseek-ai/dsh-token-meter"),
    import("@deepseek-ai/dsh-util-values")
  ]);
  await import("../src/search.js");

  assert.equal(typeof Engine, "function");
  assert.equal(typeof Engine.Config, "function");
  assert.doesNotThrow(() => Engine.Config({}));
  assert.throws(() => Engine.Config({ contextThresholdRatios: { below128k: "bad" } }));
  assert.equal(typeof session.isSurfaceEligibleType, "function");
  assert.equal(typeof compaction.CompactionEngine, "function");
  assert.equal(typeof compaction.toolPairingBalancedAfter, "function");
  assert.equal(typeof llm.createUserMessage, "function");
  assert.equal(typeof llm.LlmError, "function");
  const { HarnessError } = llm;
  assert.equal(typeof tokenMeter.TokenMeter, "function");
  assert.equal(typeof utilValues.assertNever, "function");
  assert.equal(typeof utilValues.deepFreeze, "function");
  assert.equal(typeof dshTools.defineTool, "function");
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

test("RC1/RC2 compat contributions follow the host-selected Native and PTC roots", { skip: !isSupportedRc }, async () => {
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
    description: "RC1/RC2 registry contract fixture",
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
