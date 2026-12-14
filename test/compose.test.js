/**
 * Composition test: prove the bundle patch yields exactly one active
 * `ctx.compaction` engine when layered over a standard profile.
 *
 * This is the closest thing to G0.1 that can run without restarting the
 * harness: `composeEntries` is the same pure function the boot path uses, so a
 * patch that composes correctly here cannot silently mount two engines.
 *
 * Skips outside a dsh profile (where `@deepseek-ai/dsh-app-boot` is absent).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const patchPath = path.join(here, "..", "cordis.patch.yml");
import { rewriteCompactionRows } from "../gate/index.js";
import { apply as applyCommands } from "../src/command.js";

test("the bundle patch leaves exactly one active compaction engine", async (t) => {
  let boot;
  let yaml;
  try {
    boot = await import("@deepseek-ai/dsh-app-boot");
    yaml = await import("yaml");
  } catch {
    t.skip("@deepseek-ai/dsh-app-boot is only resolvable inside a dsh profile");
    return;
  }

  const ourRows = yaml.parse(fs.readFileSync(patchPath, "utf8"));
  const upstream = [
    {
      insert: [
        { id: "agent-loop", name: "@deepseek-ai/dsh-agent-loop" },
        { id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic", config: { auto: true } },
        { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" }
      ]
    }
  ];

  const composed = boot.composeEntries([upstream, ourRows]);
  // Match on the row's identity, not on the package name: the engine package is
  // called `dsh-lcm`, so a /compaction/ name test silently selects nothing and
  // the "exactly one engine" assertion passes for the wrong reason (0 !== 1).
  // The gate row (lcm-compaction-gate) provides the service the presets wait
  // on; it is not an engine, so it must not count here.
  const engines = composed.filter(
    (e) => /compaction|lcm/.test(String(e.name ?? "") + " " + String(e.id ?? "")) && !/command|tool|gate/.test(e.id)
  );
  const active = engines.filter((e) => !e.disabled);

  assert.equal(active.length, 1, "exactly one compaction engine may be active");
  assert.equal(active[0].name, "dsh-lcm", "and it is this backend");
  // `disabled: true`, not `config: {auto: false}`. Measured on a fresh headless
  // profile: `auto: false` only skips the automatic listeners — the row still
  // activates and still registers the `compaction` service, so this engine fails
  // to take the seam with "service \"compaction\" has been registered at
  // <BasicCompactionEngine>" and the profile is left with NO compaction engine at
  // all while `--dump-config` shows every row. The web profile only worked
  // because @deepseek-ai/dsh-web-app happens to disable the same row.
  assert.ok(
    engines.some((e) => e.id === "compaction-basic" && e.disabled === true),
    "the built-in summarizer is stood down for real, not merely muted"
  );
  assert.ok(
    composed.some((e) => e.id === "command-compact" && e.disabled === true),
    "the official /compact handler is disabled so dsh-lcm owns the sole registration"
  );
  assert.ok(
    composed.some((e) => e.id === "tool-lcm-expand" && !e.disabled),
    "lcm_expand/lcm_search are mounted"
  );
  assert.ok(
    composed.some((e) => e.id === "command-lcm-search" && !e.disabled),
    "/lcm-search is mounted"
  );
});

test("the patch wires the vector keys onto the row that reads them", async (t) => {
  let yaml;
  try {
    yaml = await import("yaml");
  } catch {
    t.skip("yaml is only resolvable inside a dsh profile");
    return;
  }
  const tool = await import("../src/tool.js");
  const { HYBRID_RANK_MODES } = await import("../src/search.js");
  const rows = yaml.parse(fs.readFileSync(patchPath, "utf8"))[0].insert;
  const engineRow = rows.find((row) => row.id === "compaction-lcm");
  const toolRow = rows.find((row) => row.id === "tool-lcm-expand");

  // The engine's schema declares vector* and its config resolves them, but the
  // compaction path never reads one. A key there looks enabled in --dump-config
  // while search stays lexical - the exact defect this asserts against.
  const engineVectorKeys = Object.keys(engineRow.config ?? {}).filter((key) => key.startsWith("vector"));
  assert.deepEqual(engineVectorKeys, [], "the engine row must not carry vector keys it cannot read");

  const config = toolRow.config ?? {};
  assert.equal(config.vectorEnabled, true, "the search tool row is where the layer is switched on");
  assert.ok(HYBRID_RANK_MODES.includes(config.rank), "and rank must name a vector mode, or the layer is inert");
  const resolved = tool.resolveConfig(config);
  assert.equal(resolved.enabled, true, "the tool row resolves to an enabled layer");
  assert.equal(resolved.rank, "hybrid", "hybrid keeps lexical hits the semantic window cannot see");
  assert.equal(resolved.candidateLimit, config.vectorCandidateLimit);
  assert.equal(resolved.candidateTokens, config.vectorCandidateTokens, "the token budget is the primary bound and must be explicit");
  assert.ok(Number.isInteger(resolved.candidateTokens) && resolved.candidateTokens > 0, "the bound is explicit, not a default");

  // /lcm-search is deliberately lexical (src/command.js): it must not carry a
  // rank this bundle never gives it.
  assert.equal(rows.find((row) => row.id === "command-lcm-search").config, undefined);
});


test("the official compact command override reaches nested native group rows", async (t) => {
  let boot;
  let yaml;
  try {
    boot = await import("@deepseek-ai/dsh-app-boot");
    yaml = await import("yaml");
  } catch {
    t.skip("@deepseek-ai/dsh-app-boot and yaml are only resolvable inside a dsh profile");
    return;
  }
  const ourRows = yaml.parse(fs.readFileSync(patchPath, "utf8"));
  const upstream = [{ insert: [{
    id: "preset-group",
    name: "cordis:group",
    group: true,
    config: [{ id: "command-compact", name: "@deepseek-ai/dsh-command-compact" }]
  }] }];
  const composed = boot.composeEntries([upstream, ourRows]);
  const nested = composed[0].config.find((row) => row.id === "command-compact");
  assert.equal(nested?.disabled, true, "the loader patch index walks native group children");
});


test("one active compact handler remains after host composition and preset gate rewrite", async (t) => {
  let boot;
  let yaml;
  let cordis;
  try {
    boot = await import("@deepseek-ai/dsh-app-boot");
    yaml = await import("yaml");
    cordis = await import("@deepseek-ai/cordis");
  } catch {
    t.skip("DSH composition dependencies are only resolvable inside a dsh profile");
    return;
  }

  const patchRows = yaml.parse(fs.readFileSync(patchPath, "utf8"));
  const host = boot.composeEntries([[
    { insert: [
      { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
      { id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic" }
    ] }
  ], patchRows]);
  const hostCompact = host.find((row) => row.id === "command-compact");
  assert.equal(hostCompact?.disabled, true, "the root command row is disabled by the host patch");

  const preset = rewriteCompactionRows([{
    id: "compaction",
    name: "cordis:group",
    group: true,
    isolate: { compaction: true },
    config: [
      { id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic" },
      { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
      { id: "tool-result-pruner", name: "@deepseek-ai/dsh-compaction-tool-result-pruner", config: { thresholdChars: 4096 } }
    ]
  }]);
  const presetRows = preset[0].config;
  const presetCompact = presetRows.find((row) => row.id === "command-compact");
  assert.equal(presetCompact?.disabled, true, "the dynamic preset command row is disabled by the gate");
  assert.equal(presetRows.find((row) => row.id === "compaction-lcm")?.name, "dsh-lcm");
  assert.equal(presetRows.find((row) => row.id === "tool-result-pruner")?.config.thresholdChars, 4096);

  const registered = new Map();
  const commands = {
    register(definition) {
      if (registered.has(definition.name)) throw new Error("duplicate command " + definition.name);
      registered.set(definition.name, definition);
      return () => registered.delete(definition.name);
    }
  };
  const commandCtx = { commands, effect: (callback) => callback() };
  applyCommands(commandCtx, {});
  applyCommands(commandCtx, { commandSet: "embed" });
  const activeCount = Number(hostCompact?.disabled !== true)
    + Number(presetCompact?.disabled !== true)
    + Number(registered.has("compact"));
  assert.equal(activeCount, 1, "there is exactly one active /compact handler across host, preset and LCM registrations");

  const { Context } = cordis;
  const root = new Context();
  const rootCalls = [];
  root.provide("compaction");
  root.set("compaction", { requestBackgroundCompaction: async (...args) => {
    rootCalls.push(args);
    return { accepted: true, status: "queued", sessionId: "host-session" };
  } });
  const agentScope = root.isolate("compaction");
  const scopedCalls = [];
  agentScope.provide("compaction");
  agentScope.set("compaction", { requestBackgroundCompaction: async (...args) => {
    scopedCalls.push(args);
    return { accepted: true, status: "queued", sessionId: "preset-session" };
  } });
  const agent = { session: { id: "preset-session" }, ctx: agentScope };
  const signal = new AbortController().signal;
  const result = await registered.get("compact").handler({ rawInput: "", agent, signal, commandId: "cmd-integration" });
  assert.equal(result.kind, "success");
  assert.deepEqual(scopedCalls, [[agent, signal, "cmd-integration"]], "dispatch uses the agent's isolated engine");
  assert.deepEqual(rootCalls, [], "the host engine never receives the preset-scoped request");
});
