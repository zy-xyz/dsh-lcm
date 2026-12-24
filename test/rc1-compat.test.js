import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const toolsManifestPath = new URL("../node_modules/@deepseek-ai/dsh-tools/package.json", import.meta.url);
const toolsManifest = existsSync(toolsManifestPath) ? JSON.parse(readFileSync(toolsManifestPath, "utf8")) : null;
const isSupportedDsh = toolsManifest && (toolsManifest.version === "0.4.0-alpha.1" || /^0\.3\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(toolsManifest.version));
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const DSH_PEERS = [
  "@deepseek-ai/dsh-compaction",
  "@deepseek-ai/dsh-credentials",
  "@deepseek-ai/dsh-llm",
  "@deepseek-ai/dsh-session",
  "@deepseek-ai/dsh-token-meter",
  "@deepseek-ai/dsh-tools",
  "@deepseek-ai/dsh-util-values"
];
const PRE_03_RANGE = ">=0.2.2-0 <0.3.0-0 || >=0.2.3-0 <0.3.0-0 || >=0.2.4-0 <0.3.0-0 || >=0.2.5-0 <0.3.0-0";
const DSH_03_RANGE = ">=0.3.0-0 <0.4.0-0 || 0.4.0-alpha.1";

test("DSH peer ranges admit the 0.3 line and the tested 0.4 alpha", () => {
  for (const peer of DSH_PEERS) {
    const expected = peer === "@deepseek-ai/dsh-credentials" ? DSH_03_RANGE : `${PRE_03_RANGE} || ${DSH_03_RANGE}`;
    assert.equal(manifest.peerDependencies[peer], expected, `${peer} supported range`);
  }
});

test("installed DSH fixture is supported", { skip: !toolsManifest }, () => {
  assert.ok(isSupportedDsh, `unsupported DSH fixture: ${toolsManifest.version}`);
  for (const peer of DSH_PEERS) {
    const installed = JSON.parse(readFileSync(new URL(`../node_modules/${peer}/package.json`, import.meta.url), "utf8"));
    assert.equal(installed.version, toolsManifest.version, `${peer} matches the installed DSH fixture`);
  }
});

test("DSH production APIs load plugin modules and schema", { skip: !isSupportedDsh }, async () => {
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

test("DSH compat contributions follow host-selected Native and PTC roots", { skip: !isSupportedDsh }, async () => {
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
