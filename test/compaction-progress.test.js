// ── the folded compaction row's second line ───────────────────────────────
// The host owns the folded row itself (dsh-client-ui-chat's CompactionItem) and its
// keyed slot holds one renderer per node kind, so this plugin cannot append to that
// row. What it CAN do is contribute a node of its own under a different kind, next
// to the same checkpoint — provided it never claims the events the host's command
// and compaction Definitions need. That is the property this file pins, and it pins
// it by dispatching real events through both definitions, not by calling the parser.
//
// The browser half cannot be imported by `node --test`, and the host Definitions are
// TypeScript under node_modules, which node refuses to strip. So the parser and the
// Definition are extracted VERBATIM from client.js, and the host side is represented
// by stand-ins whose match rules are asserted against the installed host source in
// the last test — a copy that drifts is caught there rather than passing silently.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");

/**
 * The progress block, evaluated as written.
 * @returns the block's exports plus a React-element stub.
 */
function loadProgressBlock() {
  const start = CLIENT.indexOf("const PROGRESS_KIND =");
  assert.notEqual(start, -1, "the progress block must exist");
  const end = CLIENT.indexOf("// ── end compaction progress marker", start);
  assert.notEqual(end, -1, "and declare its end");
  const source = CLIENT.slice(start, end);
  // `h` is React.createElement and PLUGIN is the plugin id; both are closure
  // references in the bundle, so they arrive as parameters here.
  const factory = new Function("h", "PLUGIN",
    source + "\nreturn { PROGRESS_KIND, PROGRESS_PREFIX, summaryTextOf, parseCompactionProgress,"
    + " createProgressDefinition, reclaimedText, CompactionProgressRow, PROGRESS_CSS,"
    + " installProgressStyle };");
  return factory(element, "lcm-insight");
}

/** A plain-object stand-in for React.createElement. */
function element(type, props, ...children) {
  const flat = [];
  for (const child of children) {
    if (Array.isArray(child)) flat.push(...child.flat(4));
    else flat.push(child);
  }
  return { type, props: props ?? {}, children: flat };
}

const block = loadProgressBlock();

// ── 1: the marker the engine writes ────────────────────────────────────────

const MARKER = "手动压缩进度：已压 3/约 12 片；累计用时 41s；累计回收 ~18.5k tokens；剩余原文保留";

test("the engine's marker line parses field by field", () => {
  const progress = block.parseCompactionProgress("## 目标与约束\n- 压缩上下文\n" + MARKER + "\n- 其余正文");
  assert.notEqual(progress, null);
  assert.equal(progress.done, 3);
  assert.equal(progress.estimate, 12);
  assert.equal(progress.seconds, 41);
  assert.equal(progress.reclaimed, 18.5);
  assert.equal(progress.reclaimedUnit, "k", "the engine's own unit is kept, not rescaled");
  assert.equal(progress.keepsOriginal, true);
  assert.equal(progress.raw, MARKER, "the raw line rides along for the tooltip");
});

test("the marker as the engine writes it for real parses", () => {
  // Byte-for-byte the template in src/index.js (the manual budget's progress line):
  // no space after 约, a space before 片, an unformatted token count, a trailing 。
  // A regex tuned to a hand-typed sample would pass the test above and fail here.
  const real = "手动压缩进度：已压 2/约14 片；累计用时 0s；累计回收 ~2048 tokens；剩余原文保留。";
  const progress = block.parseCompactionProgress("## 目标与约束\n- x\n" + real);
  assert.notEqual(progress, null);
  assert.equal(progress.done, 2);
  assert.equal(progress.estimate, 14);
  assert.equal(progress.seconds, 0, "a zero-second pass is a number, not a missing field");
  assert.equal(progress.reclaimed, 2048);
  assert.equal(progress.reclaimedUnit, "", "a plain token count carries no unit");
  assert.equal(progress.keepsOriginal, true, "the trailing 。 does not hide the flag");
  assert.equal(block.reclaimedText(progress), "~2048");
});

test("a summary without a marker produces no row at all", () => {
  // An ordinary checkpoint — no sweep, no /compact — must stay exactly as it was.
  assert.equal(block.parseCompactionProgress("## 目标与约束\n- 压缩上下文"), null);
  assert.equal(block.parseCompactionProgress(""), null);
  assert.equal(block.parseCompactionProgress(null), null);
  assert.equal(block.parseCompactionProgress(undefined), null);
});

test("the automatic sweep's marker parses, and says it is automatic", () => {
  // Byte-for-byte the template in src/index.js (the sweep's progress line). The
  // automatic sweep now writes one too, and the row must say WHICH pass it belongs
  // to: the two are different operators (a threshold crossing vs. an explicit
  // /compact) reading the same checkpoint list.
  const real = "自动压缩进度：已压 2/约5 片；累计用时 0s；累计回收 ~20000 tokens；剩余原文保留。";
  const progress = block.parseCompactionProgress("## 目标与约束\n- x\n" + real);
  assert.notEqual(progress, null);
  assert.equal(progress.mode, "auto", "an automatic sweep's marker is marked as such");
  assert.equal(progress.done, 2);
  assert.equal(progress.estimate, 5);
  assert.equal(progress.reclaimed, 20000);
  assert.equal(progress.keepsOriginal, true);
  // The manual line keeps its own mode, so neither is mistaken for the other.
  const manual = block.parseCompactionProgress(MARKER);
  assert.equal(manual.mode, "manual");
  // Only a LEADING marker counts: a checkpoint that merely quotes one mid-body is
  // prose about compaction, not its progress.
  assert.equal(block.parseCompactionProgress("- 参考：自动压缩进度：已压 2/约5 片"), null);
});

test("extended progress keeps committed, estimated total, and prepared counts separate", () => {
  const marker = "自动压缩进度：已压 3/约8 片（另有 2 片已准备）；累计用时 45s；累计回收 ~26000 tokens（估算）；剩余原文保留。";
  const progress = block.parseCompactionProgress(marker);
  assert.equal(progress.done, 3, "the committed/progress number comes from the explicit 已压 field");
  assert.equal(progress.estimate, 8, "the round total remains the engine's own approximate plan");
  assert.equal(progress.prepared, 2, "prepared work remains a separate value, never added to done again");
  const shown = texts(renderRow(progress)).join(" ");
  assert.match(shown, /已替换 3/u);
  assert.match(shown, /约 8/u);
  assert.match(shown, /已准备 2/u);
  assert.match(shown, /持久化未确认/u);
  assert.doesNotMatch(shown, /已提交|成功|已持久化|完成/u);
});

test("absent denominator and prepared clause stay unknown", () => {
  const progress = block.parseCompactionProgress("自动压缩进度：累计用时 8s");
  assert.equal(progress.done, null);
  assert.equal(progress.estimate, null, "no total is inferred when the marker omits it");
  assert.equal(progress.prepared, null, "no prepared count is inferred when omitted");
});

test("an incomplete count pair preserves only its explicit fields", () => {
  const noTotal = block.parseCompactionProgress("自动压缩进度：已压 4 片（另有 2 片已准备）");
  assert.equal(noTotal.done, 4);
  assert.equal(noTotal.estimate, null);
  assert.equal(noTotal.prepared, 2);
  const shown = texts(renderRow(noTotal)).join(" ");
  assert.match(shown, /已替换 4/u);
  assert.match(shown, /计划 未知/u);
  assert.doesNotMatch(shown, /null|undefined|NaN/);
  const noDone = block.parseCompactionProgress("自动压缩进度：已压 ?/约8 片（另有 2 片已准备）");
  assert.equal(noDone.done, null);
  assert.equal(noDone.estimate, 8);
  assert.match(texts(renderRow(noDone)).join(" "), /计划 约 8/u);
  assert.doesNotMatch(texts(renderRow(noDone)).join(" "), /已替换|已提交/u);
  const onlyPrepared = block.parseCompactionProgress("自动压缩进度：另有 0 片已准备");
  assert.equal(onlyPrepared.done, null);
  assert.equal(onlyPrepared.estimate, null);
  assert.match(texts(renderRow(onlyPrepared)).join(" "), /已准备 0/u);
});

test("a partial marker still shows what it has", () => {
  // The line may grow or lose a field; losing one must not lose the row.
  const onlyPair = block.parseCompactionProgress("手动压缩进度：已压 5/约 20 片");
  assert.equal(onlyPair.done, 5);
  assert.equal(onlyPair.seconds, null);
  assert.equal(onlyPair.reclaimed, null);
  assert.equal(onlyPair.keepsOriginal, false);
  assert.equal(onlyPair.prepared, null, "legacy markers do not invent a prepared count");

  const onlyTime = block.parseCompactionProgress("手动压缩进度：累计用时 7.5s");
  assert.equal(onlyTime.seconds, 7.5);
  assert.equal(onlyTime.done, null);

  // A marker with no numbers is noise, not a row.
  assert.equal(block.parseCompactionProgress("手动压缩进度：无"), null);
});

test("the summary text is joined from its text blocks only", () => {
  const data = { summary: [{ type: "text", text: "a" }, { type: "thinking", text: "zzz" }, { type: "text", text: "b" }] };
  assert.equal(block.summaryTextOf(data), "ab");
  assert.equal(block.summaryTextOf({}), "");
  assert.equal(block.summaryTextOf(null), "");
});

// ── 2: dispatch through the host's Definitions ─────────────────────────────

const COMPACT_KIND = "compact-checkpoint";

/** The event shape the engine writes for one manual compaction. */
function manualCompactionEvents(id, text, options = {}) {
  const events = [
    { type: "command/run", seq: 10, time: 1, data: { commandId: "c1", name: "compact", args: "" } },
    { type: "compaction/start", seq: 11, time: 2, data: { compactionId: id, sourceCommandId: "c1" } },
    { type: "compaction/summary", seq: 12, time: 3, data: { compactionId: id, sourceCommandId: "c1", summary: [{ type: "text", text }], shadowedSeqs: [7, 8, 9], shadowedTokenCount: 24000 } }
  ];
  if (options.checkpoint !== false) {
    events.push({
      type: "user/message", seq: 13, time: 4,
      // A checkpoint is a REPLACEMENT surface event. The harness marker is the
      // top-level `surfaceOp` (dsh-session's isReplacementSurfaceEvent reads it), and
      // the body carries content BLOCKS -- a bare string is not a surface message, so
      // the host's own recognizer would reject the fixture and silently fall back to
      // the command-only card.
      surfaceOp: "replace",
      sourceEventSeqs: [11, 12],
      data: { content: [{ type: "text", text: "(compacted)" }], source: { kind: COMPACT_KIND, compactionId: id, sourceCommandId: "c1" } }
    });
  }
  return events;
}

/** The event shape for one automatic compaction: same events, no command identity. */
function automaticCompactionEvents(id, text) {
  return [
    { type: "compaction/start", seq: 20, time: 5, data: { compactionId: id } },
    { type: "compaction/summary", seq: 21, time: 6, data: { compactionId: id, summary: [{ type: "text", text }], shadowedSeqs: [17, 18], shadowedTokenCount: 24000 } },
    { type: "user/message", seq: 22, time: 7, surfaceOp: "replace", sourceEventSeqs: [20, 21], data: { content: [{ type: "text", text: "(compacted)" }], source: { kind: COMPACT_KIND, compactionId: id } } }
  ];
}

/**
 * The host's command lifecycle Definition, reduced to what decides ownership.
 *
 * Mirrors dsh-client-ui-chat src/client/conversation-nodes/command.ts: it starts on
 * `command/run`, follows `command/done`, and folds a compaction checkpoint that
 * carries `sourceCommandId` into the same card.
 */
const hostCommandDefinition = {
  kind: "manual-compaction",
  target: "chat",
  match(event) {
    if (event.type === "command/run") return { id: event.data.commandId, role: "start" };
    if (event.type === "command/done") return { id: event.data.commandId, role: "update" };
    // Measured on the shipped Definition: the command card owns EVERY event that
    // carries its identity — `compaction/start`, `compaction/summary` and the
    // replacement checkpoint alike — not just the command envelope. That breadth is
    // exactly what a claim from another Definition would take away.
    const source = event.data?.source;
    const commandId = event.data?.sourceCommandId ?? source?.sourceCommandId;
    if (typeof commandId !== "string" || commandId === "") return null;
    return { id: commandId, role: "update" };
  },
  start: () => ({ command: true }),
  // The host publishes this card only once the checkpoint has landed, which is why
  // a summary without its replacement message shows no card.
  update: (context, match) => ({ ...context.state, checkpoint: match.event.type === "user/message" ? true : context.state?.checkpoint }),
  buildViewNode: (context) => (context.state?.checkpoint !== true ? null : {
    key: context.key, kind: "manual-compaction", id: context.id, target: "chat",
    anchorSeq: context.matches[0].seq, location: context.matches[0].location,
    visibility: "visible", data: { command: context.state }
  })
};

/**
 * The host's automatic compaction Definition, reduced the same way.
 *
 * Mirrors compaction.ts, whose match skips every event carrying `sourceCommandId`
 * — that skip is what leaves manual compactions to the command card.
 */
const hostCompactionDefinition = {
  kind: "compaction",
  target: "chat",
  match(event) {
    if (event.type === "user/message") {
      const source = event.data?.source;
      if (source?.kind !== COMPACT_KIND || source.sourceCommandId !== undefined) return null;
      return { id: source.compactionId, role: "update" };
    }
    if (event.type === "compaction/start" || event.type === "compaction/summary") {
      if (event.data?.sourceCommandId !== undefined) return null;
      const id = event.data?.compactionId;
      return typeof id === "string" ? { id, role: event.type === "compaction/start" ? "start" : "update" } : null;
    }
    return null;
  },
  start: () => ({ marker: true }),
  update: (context) => context.state,
  buildViewNode: (context) => (context.state === undefined ? null : {
    key: context.key, kind: "compaction", id: context.id, target: "chat",
    anchorSeq: context.matches[context.matches.length - 1].seq, location: context.matches[0].location,
    visibility: "visible", data: { shadowedItemCount: 2, shadowedTokenCount: 24000 }
  })
};

/**
 * Dispatch events through a set of Definitions, following the documented rules:
 * every Definition matches each event; a claim (`exclusive`) suppresses the other
 * Definitions of that target; Contexts are keyed by (kind, id); `start` initializes
 * and every later match — including another start — calls `update`; a Context with
 * no State publishes nothing.
 * @param definitions - Definitions to register, in registration order.
 * @param events - Session events in log order.
 * @returns the published Chat nodes.
 */
function assemble(definitions, events) {
  const contexts = new Map();
  for (const event of events) {
    const matches = [];
    for (const definition of definitions) {
      const match = definition.match(event);
      if (match !== null && match !== undefined) matches.push({ definition, match });
    }
    const claimed = new Set(matches.filter(({ match }) => match.exclusive === true).map(({ definition }) => definition.target));
    for (const { definition, match } of matches) {
      if (match.exclusive !== true && claimed.has(definition.target)) continue;
      // The host's own key format (conversationContextKey): "<kind length>:<kind><id>".
      // Used here too, so a published key is comparable across both backends.
      const key = definition.kind.length + ":" + definition.kind + match.id;
      let context = contexts.get(key);
      if (context === undefined) {
        if (match.role !== "start") continue;
        context = {
          kind: definition.kind, id: match.id, key, state: undefined, matches: [],
          start: { event, seq: event.seq, location: { kind: "step", turn: { turn: 1 }, step: { step: 1 } } }
        };
        contexts.set(key, context);
      }
      const located = { event, seq: event.seq, location: { kind: "step", turn: { turn: 1 }, step: { step: 1 } } };
      context.matches.push(located);
      context.state = match.role === "start" && context.state === undefined
        ? definition.start(event)
        : definition.update(context, located);
    }
  }
  const nodes = [];
  for (const context of contexts.values()) {
    if (context.state === undefined) continue;
    const definition = definitions.find((candidate) => candidate.kind === context.kind);
    const node = definition.buildViewNode(context);
    if (node !== null && node !== undefined) nodes.push(node);
  }
  return nodes;
}

const ours = () => block.createProgressDefinition();

// ── the installed pipeline ─────────────────────────────────────────────────
// A stand-in is only a model of the host. The real proof is running the SHIPPED
// code: the installed `dsh-client-ui-chat` bundle supplies the host's own node
// Definitions, and `dsh-client-ui-conversation` supplies the real
// ConversationEventRegistry and ConversationNodeAssembler plus the real Chat view
// builder. Nothing is patched: the bundles are evaluated in a sandbox with a fake
// module registry, which is exactly how the browser loads them.
//
// Absent that (a checkout without the profile installed, a machine without a
// React copy to load the bundles) the same assertions run against the stand-ins
// below, and one test reports which backend actually ran so nobody mistakes the
// model for the pipeline.

/**
 * Find a React installation the client bundles can be loaded against.
 * @returns the module path, or null when none is present.
 */
function findReact() {
  const explicit = process.env.DSH_REACT_PATH;
  if (typeof explicit === "string") return fs.existsSync(explicit) ? explicit : null;
  // Deliberately a short, explicit search: a client bundle needs only React itself,
  // and the app inlines everything else. Missing React means the stand-in backend,
  // never a silent guess at a path.
  const roots = ["/home/agent/.dsh/vendor", "/home/agent/.dsh/profiles"];
  for (const root of roots) {
    let packages;
    try { packages = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of packages) {
      if (entry.isDirectory() !== true) continue;
      const pnpm = path.join(root, entry.name, "node_modules/.pnpm");
      let versions;
      try { versions = fs.readdirSync(pnpm, { withFileTypes: true }); } catch { continue; }
      for (const version of versions) {
        if (version.isDirectory() !== true || version.name.startsWith("react@") !== true) continue;
        const candidate = path.join(pnpm, version.name, "node_modules/react/index.js");
        if (fs.existsSync(candidate)) return candidate;
      }
      const plain = path.join(root, entry.name, "node_modules/react/index.js");
      if (fs.existsSync(plain)) return plain;
    }
  }
  return null;
}

/**
 * Evaluate one installed client bundle and hand back its module exports.
 *
 * The bundle is a browser script: it registers a factory with
 * `window.__ModuleLoader__`. A fake loader captures the registration and the
 * factory runs with a `require` that returns the real React and permissive stubs
 * for the packages the app inlines at build time.
 * @param file - absolute path to `lib/client.js`.
 * @returns the module exports.
 */
function loadClientBundle(file) {
  const source = fs.readFileSync(file, "utf8");
  let registration = null;
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { registration = value; } } },
    console, process, setTimeout, clearTimeout, queueMicrotask,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: file });
  if (registration === null) throw new Error(file + " did not register a factory");
  const reactRequire = createRequire(installed.react);
  const react = reactRequire("react");
  // A permissive stand-in for a package the app inlines: any property resolves,
  // any call returns another stand-in. It exists so the bundle's module scope can
  // initialise; nothing under test reads through it.
  const universal = (name) => {
    const target = function () {};
    return new Proxy(target, {
      get(_unused, property) {
        if (property === "__esModule") return true;
        if (property === "then") return undefined;
        if (property === Symbol.toStringTag) return "Module";
        if (property === Symbol.iterator) return function* () {};
        if (property === "prototype") return target.prototype;
        return universal(name + "." + String(property));
      },
      set() { return true; },
      has() { return true; },
      construct() { return universal(name + "#instance"); },
      apply() { return universal(name + "()"); },
    });
  };
  // Cordis' Service is a BASE CLASS the registries extend and stamp with a tracking
  // symbol, so it cannot be a stand-in: the property key would be coerced.
  class Service {}
  Service.tracker = Symbol.for("cordis.service.tracker");
  const cache = new Map();
  const real = {
    react: () => react,
    "react/jsx-runtime": () => reactRequire("react/jsx-runtime"),
    "@deepseek-ai/cordis": () => ({ Service, default: { Service }, __esModule: true }),
  };
  const req = (specifier) => {
    if (real[specifier] !== undefined) return real[specifier]();
    if (!cache.has(specifier)) cache.set(specifier, universal(specifier));
    return cache.get(specifier);
  };
  // Two bundle-loader hooks the app supplies.
  req.asset = (reference) => "asset:" + reference;
  req.async = async () => ({});
  return registration.factory(req);
}

/** Where the installed bundles and their React come from, resolved once. */
const installed = (() => {
  const profile = process.env.DSH_PROFILE_ROOT ?? "/home/agent/.dsh/profiles/web";
  const base = path.join(profile, "node_modules/@deepseek-ai");
  const files = {
    chat: path.join(base, "dsh-client-ui-chat/lib/client.js"),
    conversation: path.join(base, "dsh-client-ui-conversation/lib/client.js"),
  };
  const react = findReact();
  if (!fs.existsSync(files.chat) || !fs.existsSync(files.conversation)) {
    return { reason: "the dsh-client-ui-chat / dsh-client-ui-conversation bundles are not installed beside this checkout", react };
  }
  if (react === null) return { reason: "no React installation was found to load the client bundles against", react };
  return { files, react };
})();

/**
 * The host's OWN contributions, captured by running its `apply`.
 *
 * `apply` registers the node Definitions and the Chat view builder through the
 * context, so a recording context is the only seam needed — and it means the
 * Definitions under test are the shipped ones, not a transcription of them.
 * @returns `{ definitions, views, fallbacks }`.
 */
function hostContributions(chatExports) {
  const definitions = [];
  const views = [];
  const fallbacks = [];
  const context = {
    effect(fn) { try { const value = typeof fn === "function" ? fn() : undefined; if (typeof value === "function") void value; } catch { /* a service the audit does not provide */ } return () => {}; },
    get() { return undefined; },
    logger: new Proxy({}, { get: () => () => {} }),
    slots: {
      inject(_name, fn) { try { fn(); } catch { /* render registrations need a browser */ } return () => {}; },
      register() { return () => {}; },
      registerFactory() { return () => {}; },
      entriesOfSlot() { return []; },
      subscribe() { return () => {}; },
    },
    locale: { register() { return () => {}; }, bind() { return (key) => key; } },
    // The host Definitions close over this context and call MORE of it at dispatch
    // time (for example `inspectSystemPrompt`), so anything unmodelled answers as a
    // no-op instead of crashing the audit: the registries below are the only surface
    // this test asserts about.
    uiConversation: new Proxy({
      events: {
        register(definition) { definitions.push(definition); return () => {}; },
        registerFallback(definition) { fallbacks.push(definition); return () => {}; },
        forEvent() { return []; },
      },
      views: { register(definition) { views.push(definition); return () => {}; }, entries() { return []; } },
      interactions: {},
    }, {
      get(target, property) {
        if (property in target) return target[property];
        return () => undefined;
      },
    }),
    sessions: new Proxy({}, { get() { return () => undefined; } }),
    configForms: { register() { return () => {}; } },
    commands: { register() { return () => {}; } },
  };
  // `apply` reaches a service this audit does not model partway through; every
  // contribution registered before that point is already in the arrays above.
  try { chatExports.apply(context); } catch { /* expected: the browser-only tail */ }
  return { definitions, views, fallbacks };
}

/**
 * Run the real pipeline: installed Definitions, installed registry, installed
 * assembler, installed Chat view builder.
 * @param events - Session events in log order.
 * @returns `{ source: 'installed', order, nodes, hostKinds }`.
 */
function openInstalledPipeline(events) {
  const chatExports = loadClientBundle(installed.files.chat);
  const conversationExports = loadClientBundle(installed.files.conversation);
  const { definitions, views } = hostContributions(chatExports);
  const effect = (fn) => { try { const value = typeof fn === "function" ? fn() : undefined; if (typeof value === "function") void value; } catch { /* no session */ } return () => {}; };
  const registry = new conversationExports.ConversationEventRegistry({ effect });
  // Only the two Definitions whose OWNERSHIP this audit is about are registered.
  // The other fourteen project rows (system prompt, tool calls, ...) and read live
  // services a node test cannot model; registering them would test the harness's
  // ability to fake those services, not this plugin's contract. Their presence in
  // the bundle is asserted separately, so the real bundle is still proven to run.
  const relevant = definitions.filter((definition) => definition.kind === "command" || definition.kind === "compaction");
  assert.equal(relevant.length, 2, "the host owns both the command card and the automatic marker");
  for (const definition of relevant) registry.register(definition);
  registry.register(ours());
  const assembler = new conversationExports.ConversationNodeAssembler(registry, { entries: () => views });
  assembler.replaceWindow(events.map((event) => ({ event })), false);
  assembler.activateTarget("chat");
  return {
    assembler,
    hostKinds: definitions.map((definition) => definition.kind),
    /**
     * Read the published Chat snapshot.
     * @returns `{ order, nodes }`.
     */
    read() {
      assembler.flush();
      const snapshot = assembler.snapshot("chat");
      assert.notEqual(snapshot, undefined, "the installed view builder must publish a Chat snapshot");
      return { order: snapshot.order, nodes: [...snapshot.nodes.values()] };
    },
  };
}

/**
 * Build the installed pipeline, read it once, and hand back the result.
 * @param events - Session events in log order.
 * @returns `{ source: 'installed', order, nodes, hostKinds }`.
 */
function runInstalled(events) {
  const pipeline = openInstalledPipeline(events);
  const { order, nodes } = pipeline.read();
  return { source: "installed", order, nodes, hostKinds: pipeline.hostKinds };
}

/**
 * The same shape, produced by the stand-ins below.
 * @param events - Session events in log order.
 * @returns `{ source: 'stand-in', order, nodes, hostKinds }`.
 */
function runStandIn(events) {
  const nodes = assemble([hostCommandDefinition, hostCompactionDefinition, ours()], events);
  // Same ordering rule the installed Chat builder applies: numeric anchor order.
  const order = nodes.slice().sort((left, right) => left.anchorSeq - right.anchorSeq).map((node) => node.key);
  return { source: "stand-in", order, nodes, hostKinds: [hostCommandDefinition.kind, hostCompactionDefinition.kind] };
}

/**
 * Run whichever backend is available, preferring the installed one.
 * @param events - Session events in log order.
 * @returns the run, with `source` naming the backend.
 */
function runPipeline(events) {
  return installed.reason === undefined ? runInstalled(events) : runStandIn(events);
}

test("the pipeline under test is the installed one when it is available", () => {
  // Stated as its own assertion: every other test in this section passes on the
  // stand-ins, and a reader must be able to tell which backend produced a green run.
  if (installed.reason !== undefined) {
    assert.equal(runPipeline([]).source, "stand-in");
    return;
  }
  const run = runPipeline(manualCompactionEvents("probe", MARKER));
  assert.equal(run.source, "installed", "the shipped bundles supply the Definitions and the assembler");
  // The host's own kinds are what the audit ran — not a copy of them.
  for (const kind of ["command", "compaction", "turn-process", "assistant-step"]) {
    assert.ok(run.hostKinds.includes(kind), "the installed chat bundle registered " + kind);
  }
});


test("a manual compaction keeps its command card AND gains the progress row", () => {
  const run = runPipeline(manualCompactionEvents("cmp-1", MARKER));
  const kinds = run.nodes.map((node) => node.kind).sort();
  // The command card is the host's: our Definition must not have taken the summary
  // or the checkpoint away from it.
  assert.deepEqual(kinds, ["lcm-compaction-progress", "manual-compaction"]);
  const progress = run.nodes.find((node) => node.kind === "lcm-compaction-progress");
  assert.equal(progress.data.progress.done, 3);
  assert.equal(progress.target, "chat");
  assert.equal(progress.visibility, "visible");
  // A FRACTIONAL anchor, which is the host's own idiom rather than an invented
  // ordering trick: the installed chat bundle publishes its turn-process row at
  // `seq - 0.1` and its turn tail at `seq + 0.1` (CHAT_SYNTHETIC_SEQ_OFFSETS), and
  // the real assembler and Chat builder pass such a value through untouched.
  assert.equal(progress.anchorSeq, 13.1);
  // Order, not just presence: the strip must land AFTER the host's folded row.
  const folded = run.nodes.find((node) => node.kind === "manual-compaction");
  const oursAt = run.order.indexOf(progress.key);
  const hostAt = run.order.indexOf(folded.key);
  assert.ok(hostAt >= 0, "the host's folded row is in the published order");
  assert.ok(oursAt > hostAt, "and the progress strip follows it");
});

test("an automatic compaction keeps the host's card AND gains the progress row", () => {
  // The automatic sweep writes a marker too now. The host's `compaction` row owns the
  // events (our Definition declares no claim), so both must be published — the same
  // non-exclusive property the manual case pins.
  const autoMarker = "自动压缩进度：已压 2/约5 片；累计用时 30s；累计回收 ~20000 tokens；剩余原文保留。";
  const run = runPipeline(automaticCompactionEvents("cmp-2", "## 目标与约束\n- 压缩上下文\n" + autoMarker));
  const kinds = run.nodes.map((node) => node.kind).sort();
  assert.deepEqual(kinds, ["compaction", "lcm-compaction-progress"], "the host row survives beside ours");
  const progress = run.nodes.find((node) => node.kind === "lcm-compaction-progress");
  assert.equal(progress.data.progress.mode, "auto", "and the row knows which pass wrote it");
  assert.equal(progress.data.progress.done, 2);
  assert.equal(progress.anchorSeq, 22.1, "anchored just after the checkpoint the sweep landed");
  const hostAt = run.order.indexOf(run.nodes.find((node) => node.kind === "compaction").key);
  assert.ok(hostAt >= 0, "the host's folded row is in the published order");
  assert.ok(run.order.indexOf(progress.key) > hostAt, "and the strip follows it");
});

test("an ordinary automatic summary without a marker is untouched: no progress row", () => {
  // Not every automatic checkpoint is a sweep step: a pass that wrote no marker (a
  // retry-budget model switch, or any pre-marker history) must render exactly as the
  // host always did, with nothing of ours attached.
  const run = runPipeline(automaticCompactionEvents("cmp-2b", "## 目标与约束\n- 压缩上下文"));
  assert.deepEqual(run.nodes.map((node) => node.kind), ["compaction"]);
});

test("a summary without its replacement checkpoint is not shown as completed", () => {
  // A summary is prepared work. Without the replacement event, no completed
  // checkpoint exists, so the progress row must not claim its “已压” count.
  const run = runPipeline(manualCompactionEvents("cmp-3", MARKER, { checkpoint: false }));
  const progress = run.nodes.find((node) => node.kind === "lcm-compaction-progress");
  assert.equal(progress, undefined);
  // The host's own card follows the COMMAND lifecycle and is not this plugin's to
  // gate: whatever it publishes with no checkpoint, we add exactly one row and never
  // a second command card.
  assert.equal(run.nodes.filter((node) => node.kind === "manual-compaction").length <= 1, true);
});

test("preparing and failed attempts never publish completed counts", () => {
  const prepared = manualCompactionEvents("cmp-pending", MARKER, { checkpoint: false });
  const failed = [...prepared, { type: "compaction/end", seq: 13, data: { compactionId: "cmp-pending", error: "commit failed" } }];
  for (const events of [prepared.slice(0, 2), prepared, failed]) {
    assert.equal(runPipeline(events).nodes.some((node) => node.kind === block.PROGRESS_KIND), false);
  }
});

test("replacement without explicit matching source provenance cannot promote a marker", () => {
  const good = manualCompactionEvents("cmp-no-provenance", MARKER);
  const replacement = good.at(-1);
  const variants = [
    { ...replacement, sourceEventSeqs: undefined },
    { ...replacement, sourceEventSeqs: null },
    { ...replacement, sourceEventSeqs: "11,12" },
    { ...replacement, sourceEventSeqs: [11, 999] }
  ];
  for (const invalid of variants) {
    const events = [...good.slice(0, -1), invalid];
    assert.equal(runPipeline(events).nodes.some((node) => node.kind === block.PROGRESS_KIND), false,
      "invalid or non-matching provenance cannot confirm the pending summary: " + String(invalid.sourceEventSeqs));
  }
  const valid = runPipeline(good).nodes.find((node) => node.kind === block.PROGRESS_KIND);
  assert.ok(valid, "a replacement explicitly citing the marker summary still displays progress");
  assert.equal(valid.data.progress.done, 3);
});

test("replacement states only the in-memory fact and never implies persistence", () => {
  const events = manualCompactionEvents("cmp-memory-only", MARKER);
  const noEnd = runPipeline(events).nodes.find((node) => node.kind === block.PROGRESS_KIND);
  assert.ok(noEnd);
  const noEndText = texts(renderProgressNode(noEnd)).join(" ");
  assert.equal(noEnd.data.persistenceUnconfirmed, true);
  assert.equal(noEnd.data.failed, false);
  assert.match(noEndText, /已替换/u);
  assert.match(noEndText, /持久化未确认/u);
  assert.doesNotMatch(noEndText, /已提交|成功|已持久化|完成/u);

  const endWithoutError = [...events, { type: "compaction/end", seq: 14, data: { compactionId: "cmp-memory-only" } }];
  const ended = runPipeline(endWithoutError).nodes.find((node) => node.kind === block.PROGRESS_KIND);
  assert.equal(ended.data.failed, false, "end without error is not flush-success evidence");
  assert.equal(ended.data.persistenceUnconfirmed, true);
  assert.doesNotMatch(texts(renderProgressNode(ended)).join(" "), /已提交|成功|已持久化|完成/u);
});

test("same-id end errors mark failure before or after replacement, never success", () => {
  const withReplacement = manualCompactionEvents("cmp-fail-after", MARKER);
  const errorAfter = [...withReplacement, { type: "compaction/end", seq: 14, data: { compactionId: "cmp-fail-after", error: "flush failed" } }];
  const after = runPipeline(errorAfter).nodes.find((node) => node.kind === block.PROGRESS_KIND);
  assert.ok(after);
  assert.equal(after.data.failed, true);
  assert.equal(after.data.persistenceUnconfirmed, true);
  assert.match(texts(renderProgressNode(after)).join(" "), /压缩失败.*持久化未确认/u);
  assert.doesNotMatch(texts(renderProgressNode(after)).join(" "), /已提交|成功|已持久化|完成/u);

  const started = manualCompactionEvents("cmp-fail-before", MARKER, { checkpoint: false });
  const errorBefore = [...started, { type: "compaction/end", seq: 13, data: { compactionId: "cmp-fail-before", error: "commit failed" } }];
  assert.equal(runPipeline(errorBefore).nodes.some((node) => node.kind === block.PROGRESS_KIND), false, "an error without replacement cannot promote the pending marker");
  const laterReplacement = [...errorBefore, {
    type: "user/message", seq: 14, time: 5, surfaceOp: "replace",
    sourceEventSeqs: [11, 12],
    data: { content: [{ type: "text", text: "(compacted)" }], source: { kind: COMPACT_KIND, compactionId: "cmp-fail-before", sourceCommandId: "c1" } }
  }];
  const before = runPipeline(laterReplacement).nodes.find((node) => node.kind === block.PROGRESS_KIND);
  assert.ok(before);
  assert.equal(before.data.failed, true);
  assert.equal(before.data.persistenceUnconfirmed, true);
  assert.match(texts(renderProgressNode(before)).join(" "), /压缩失败.*持久化未确认/u);
});

test("checkpoint replay uses marker snapshots without accumulating them", () => {
  const first = "自动压缩进度：已压 3/约8 片（另有 2 片已准备）";
  const next = "自动压缩进度：已压 4/约8 片（另有 1 片已准备）";
  const one = automaticCompactionEvents("cmp-snapshot-1", first);
  const two = automaticCompactionEvents("cmp-snapshot-2", next).map((event) => ({ ...event, seq: event.seq + 10, ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs.map((seq) => seq + 10) }) }));
  const events = [...one, ...two];
  for (const replay of [events, events]) {
    const nodes = runPipeline(replay).nodes.filter((node) => node.kind === block.PROGRESS_KIND);
    assert.deepEqual(nodes.map((node) => [node.data.progress.done, node.data.progress.estimate, node.data.progress.prepared]), [[3, 8, 2], [4, 8, 1]]);
  }
  const complete = block.parseCompactionProgress("手动压缩进度：已压 8/约8 片");
  assert.equal(complete.prepared, null, "equal counts cannot invent zero prepared work");
  assert.doesNotMatch(texts(renderRow(complete)).join(" "), /完成|100%/u, "an estimated total is not an exact completion signal");
});

test("the Definition never claims, and its kind is not the host's", () => {
  const definition = ours();
  // A claim is the one way a plugin Definition can silently disable the host's own
  // row for the same events. This one has no claim field at all.
  assert.equal("exclusive" in definition, false, "no claim is declared");
  assert.equal(definition.kind, block.PROGRESS_KIND);
  assert.notEqual(definition.kind, "compaction", "the host owns that key");
  assert.notEqual(definition.kind, "manual-compaction");
  assert.equal(definition.target, "chat");
  // Every match it produces is a plain {id, role}.
  const events = manualCompactionEvents("cmp-4", MARKER);
  assert.deepEqual(definition.match(events[1]), { id: "cmp-4", role: "start" }, "the start event opens the Context");
  const summary = definition.match(events[2]);
  assert.deepEqual(summary, { id: "cmp-4", role: "update" }, "the marker is read on the summary");
  assert.equal(summary.exclusive, undefined);
});

// ── 3: what the row actually renders ───────────────────────────────────────

/** Flatten a rendered tree into the strings it shows. */
function texts(node, out = []) {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) texts(child, out); return out; }
  // A <style> child is CSS, not copy: counting its "0%" as visible text would make
  // the no-percentage assertion meaningless.
  if (typeof node === "object" && node.type !== "style") texts(node.children, out);
  return out;
}

/** Every element in a rendered tree. */
function elements(node, out = []) {
  if (node === null || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const child of node) elements(child, out); return out; }
  out.push(node);
  elements(node.children, out);
  return out;
}

function renderRow(progress, t = (key) => key) {
  return block.CompactionProgressRow({ node: { data: { progress } }, t });
}

function renderProgressNode(node, t = (key) => key) {
  return block.CompactionProgressRow({ node, t });
}

test("the row states the numbers and never a proportion", () => {
  const progress = block.parseCompactionProgress(MARKER);
  const tree = renderRow(progress);
  const shown = texts(tree).join(" ");
  assert.match(shown, /3/, "the finished slice count");
  assert.match(shown, /12/, "the estimated total");
  assert.match(shown, /41s/, "the elapsed time");
  assert.match(shown, /~18\.5k/, "the reclaimed tokens keep the engine's unit");
  assert.match(shown, /剩余原文保留/u);
  // The estimate is labelled as one, and the row never claims completion.
  assert.match(shown, /估计|estimate/u);
  const flat = elements(tree);
  assert.equal(flat.some((node) => node.props.role === "progressbar"), false, "no progress bar");
  assert.equal(flat.some((node) => String(node.props.width ?? "").includes("%")), false, "no width proportion");
  assert.equal(shown.includes("%"), false, "and no percentage anywhere in the text");
  assert.equal(shown.includes("完成"), false, "the estimate moving means this is not a completion claim");
  assert.equal(elements(tree).some((node) => node.type === "style"), false, "and no stylesheet rides in the row");
  // The raw engine line is the tooltip, so a reader can check the parse.
  assert.equal(flat.find((node) => node.props["data-compaction-progress"] === "true").props.title, MARKER);
});

test("the row labels an automatic sweep and a manual pass differently", () => {
  // Same numbers, different operator: the label is the only thing that says which
  // pass produced the checkpoint, so it must follow the marker, not the locale alone.
  const auto = block.parseCompactionProgress("自动压缩进度：已压 2/约5 片；累计用时 30s；累计回收 ~20000 tokens；剩余原文保留。");
  const autoShown = texts(renderRow(auto, (key) => (key === "progressLabelAuto" ? "自动压缩" : key))).join(" ");
  assert.match(autoShown, /自动压缩/u, "the automatic marker renders the automatic label");
  assert.doesNotMatch(autoShown, /手动压缩/u);

  const manual = block.parseCompactionProgress(MARKER);
  const manualShown = texts(renderRow(manual, (key) => (key === "progressLabel" ? "手动压缩" : key))).join(" ");
  assert.match(manualShown, /手动压缩/u, "and the manual marker keeps its own");
  const active = block.parseCompactionProgress("主动压缩进度：已压 2/约3 片；累计回收 ~18134 tokens（估算）；剩余原文保留。");
  assert.equal(active.mode, "proactive");
  assert.deepEqual([active.done, active.estimate, active.reclaimed], [2, 3, 18134]);
  const shownActive = texts(renderRow(active)).join(" ");
  assert.match(shownActive, /主动压缩/u);
  assert.doesNotMatch(shownActive, /自动压缩|手动压缩/u);
});

test("a partial row renders only what it has", () => {
  const onlyPair = renderRow(block.parseCompactionProgress("手动压缩进度：已压 5/约 20 片"));
  const shown = texts(onlyPair).join(" ");
  assert.match(shown, /5/);
  assert.match(shown, /20/);
  assert.doesNotMatch(shown, /用时|time/u, "no time chip when the engine did not report one");
  assert.doesNotMatch(shown, /剩余原文保留/u);

  // Nothing to show at all: no row, rather than an empty strip.
  assert.equal(renderRow(null), null);
  assert.equal(renderRow({ raw: "x", done: null, estimate: null, prepared: null, seconds: null, reclaimed: null, keepsOriginal: false }), null);
});

test("localized seats are used when they resolve, and the Chinese copy otherwise", () => {
  // A host that hands the row another locale's seat must not print raw keys.
  // A seat that resolves the same keys the bundle registers, as another locale
  // would: everything the row prints then comes from the seat.
  const english = {
    progressLabel: "Manual compaction",
    progressDoneLabel: "replaced",
    progressPreparedLabel: "prepared",
    progressPlanLabel: "planned",
    progressUnknown: "unknown",
    progressPersistenceUnconfirmed: "persistence unconfirmed",
    progressFailed: "compaction failed",
    progressUnit: " slices",
    progressAbout: "~",
    progressEstimateTag: "estimate",
    progressTimeLabel: "time",
    progressReclaimedLabel: "reclaimed",
    progressKeeps: "keeps original"
  };
  const seat = (key) => english[key] ?? key;
  const shown = texts(renderRow(block.parseCompactionProgress(MARKER), seat)).join(" ");
  assert.match(shown, /keeps original/u, "a resolved key wins");
  // Nothing Chinese survives a fully resolved seat: the qualifier is a key too.
  assert.doesNotMatch(shown, /[\u4e00-\u9fff]/u, "no Chinese copy leaks into another locale");
  assert.match(shown, /片|slices/u, "an unresolved key falls back to the bundled copy, never to the key name");
  const throwing = () => { throw new Error("no locale"); };
  assert.match(texts(renderRow(block.parseCompactionProgress(MARKER), throwing)).join(" "), /剩余原文保留/u);
});

// ── 4: the copy is the one the installed host actually behaves like ────────

test("the host stand-ins agree with the installed host Definitions", () => {
  // The strongest drift check available without a browser: run the SAME probe events
  // through the stand-ins used above and through the shipped Definitions, and require
  // identical match results. A host change that moves ownership — say, the command
  // card no longer claiming a manual summary — fails here instead of shipping a
  // second row that duplicates or silently replaces the host's.
  if (installed.reason !== undefined) {
    assert.equal(runPipeline([]).source, "stand-in");
    return;
  }
  const chatExports = loadClientBundle(installed.files.chat);
  const { definitions } = hostContributions(chatExports);
  const realCommand = definitions.find((definition) => definition.kind === "command");
  const realCompaction = definitions.find((definition) => definition.kind === "compaction");
  assert.notEqual(realCommand, undefined, "the shipped bundle still registers the command Definition");
  assert.notEqual(realCompaction, undefined, "and the compaction Definition");

  const probes = [
    ...manualCompactionEvents("cmp-9", MARKER),
    ...automaticCompactionEvents("cmp-8", "## 目标与约束\n- 压缩上下文")
  ];
  // The command Definition's Context id is the command identity, not the compaction
  // id, so only the SHAPE of its answer is comparable; the compaction Definition's id
  // is directly comparable.
  for (const event of probes) {
    const shippedCommand = realCommand.match(event);
    const standInCommand = hostCommandDefinition.match(event);
    assert.equal(shippedCommand === null, standInCommand === null,
      event.type + ": the command Definition agrees on whether it claims this event");
    if (shippedCommand !== null && standInCommand !== null) {
      assert.equal(shippedCommand.role, standInCommand.role, event.type + ": same lifecycle role");
    }
    // Compared field by field: the shipped Definition returns its own object shape
    // (a different prototype), so a strict deep-equal would fail on identity while
    // the answer is identical.
    const shippedCompaction = realCompaction.match(event);
    const standInCompaction = hostCompactionDefinition.match(event);
    assert.deepEqual(
      shippedCompaction === null ? null : { ...shippedCompaction },
      standInCompaction === null ? null : { ...standInCompaction },
      event.type + ": the compaction Definition matches the stand-in exactly"
    );
  }
});

test("the anchor survives the window update paths the engine actually uses", () => {
  // A row is only correct if it holds up on the paths the engine drives, not just on
  // one complete window: a live APPEND (one more event at the tail) and a PREPEND
  // (one older page arriving later). Both are documented behaviours of the installed
  // assembler, and both are exercised here against it rather than against a model.
  if (installed.reason !== undefined) return;
  const base = [
    { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } },
    ...manualCompactionEvents("cmp-w", MARKER)
  ];
  const pipeline = openInstalledPipeline(base);
  const first = pipeline.read();
  const row = first.nodes.find((node) => node.kind === "lcm-compaction-progress");
  assert.notEqual(row, undefined, "the first window publishes the row");
  const key = row.key;
  assert.equal(row.anchorSeq, 13.1);

  // APPEND: the engine hands one new event to the tail. The row must update in
  // place — same Context key, same anchor, new numbers — rather than being dropped
  // and rebuilt (a rebuilt row would remount and replay its entry animation).
  const updated = "手动压缩进度：已压 7/约12 片；累计用时 95s；累计回收 ~31k tokens；剩余原文保留。";
  pipeline.assembler.append({
    event: {
      type: "compaction/summary", seq: 15, time: 6,
      data: { compactionId: "cmp-w", sourceCommandId: "c1", summary: [{ type: "text", text: updated }], shadowedSeqs: [7, 8, 9], shadowedTokenCount: 24000 }
    }
  });
  const afterAppend = pipeline.read();
  const appended = afterAppend.nodes.find((node) => node.kind === "lcm-compaction-progress");
  assert.notEqual(appended, undefined, "the row survives an append");
  assert.equal(appended.key, key, "and keeps its identity, so React does not remount it");
  assert.equal(appended.anchorSeq, 13.1, "the anchor is the landed checkpoint, not the newer summary");
  assert.equal(appended.data.progress.done, 3, "an unpaired newer summary cannot overwrite the last completed count");
  assert.equal(appended.data.progress.seconds, 41);

  // A same-id but older replacement only names the prior summary and therefore
  // cannot promote this newer marker.
  pipeline.assembler.append({ event: {
    type: "user/message", seq: 16, time: 7, surfaceOp: "replace",
    sourceEventSeqs: [11, 12],
    data: { content: [{ type: "text", text: "(older replacement)" }], source: { kind: COMPACT_KIND, compactionId: "cmp-w", sourceCommandId: "c1" } }
  } });
  const afterOldReplacement = pipeline.read().nodes.find((node) => node.kind === "lcm-compaction-progress");
  assert.equal(afterOldReplacement.data.progress.done, 3, "a replacement of an older summary cannot promote the newer marker");
  // Once the matching replacement checkpoint lands, and only then, pending
  // progress becomes the new in-memory replacement snapshot.
  pipeline.assembler.append({ event: {
    type: "user/message", seq: 17, time: 8, surfaceOp: "replace",
    sourceEventSeqs: [11, 12, 15],
    data: { content: [{ type: "text", text: "(compacted)" }], source: { kind: COMPACT_KIND, compactionId: "cmp-w", sourceCommandId: "c1" } }
  } });
  const afterReplacement = pipeline.read();
  const replaced = afterReplacement.nodes.find((node) => node.kind === "lcm-compaction-progress");
  assert.notEqual(replaced, undefined);
  assert.equal(replaced.key, key);
  assert.equal(replaced.anchorSeq, 17.1);
  assert.equal(replaced.data.progress.done, 7);
  assert.equal(replaced.data.progress.seconds, 95);

  // PREPEND: an older page arrives. The row must keep its key; a changed key would
  // scroll the transcript to a row that no longer exists.
  pipeline.assembler.prepend([
    { event: { type: "turn/start", seq: -8, time: 0, data: { turn: 0 } } },
    { event: { type: "user/message", seq: -7, time: 0, surfaceOp: "append", data: { content: [{ type: "text", text: "older" }] } } }
  ], true);
  const afterPrepend = pipeline.read();
  const prepended = afterPrepend.nodes.find((node) => node.kind === "lcm-compaction-progress");
  assert.notEqual(prepended, undefined, "the row survives a prepend");
  assert.equal(prepended.key, key, "with the same key");
  assert.equal(prepended.data.progress.done, 7);
});

test("the panel's radii are two different tokens, and only the card moves in dark", () => {
  // Measured acceptance note: a `.lcmi-stat` tile is 8 px and a `.lcmi-card` is
  // 12 px (10 px in the dark theme). Saying "every card is 12 px" is wrong, so the
  // distinction is pinned rather than left to prose.
  assert.match(CLIENT, /--lcmi-radius-card: 12px;/u, "the card token is 12");
  assert.match(CLIENT, /--lcmi-radius-tile: 8px;/u, "the tile token is 8");
  // Stats and cards each name their own token; neither borrows the other's.
  const stat = CLIENT.slice(CLIENT.indexOf(".lcmi-stat {"), CLIENT.indexOf(".lcmi-stat {") + 320);
  assert.match(stat, /border-radius: var\(--lcmi-radius-tile\)/u, "a stat tile is 8 px, not 12");
  const card = CLIENT.slice(CLIENT.indexOf(".lcmi-card {"), CLIENT.indexOf(".lcmi-card {") + 220);
  assert.match(card, /border-radius: var\(--lcmi-radius-card\)/u, "a card is 12 px");
  // The dark override must move ONLY the card token: tiles stay 8 px.
  const dark = CLIENT.slice(CLIENT.indexOf("[data-ds-dark-theme]"), CLIENT.indexOf("[data-ds-dark-theme]") + 160);
  assert.match(dark, /--lcmi-radius-card: 10px/u, "dark cards are 10 px");
  assert.doesNotMatch(dark, /--lcmi-radius-tile/u, "the dark override must not touch the tile token");
});

test("the host stand-ins match the installed host source", () => {
  // The stand-ins above are a copy, and a copy drifts. These assertions read the
  // installed packages so the copy cannot quietly stop describing them: if the host
  // changes who owns a manual summary, this test fails here instead of shipping a
  // second row that duplicates or replaces the host's.
  const profile = process.env.DSH_PROFILE_ROOT ?? "/home/agent/.dsh/profiles/web";
  const chatSrc = path.join(profile, "node_modules/@deepseek-ai/dsh-client-ui-chat/src/client");
  const compactionSrc = fs.readFileSync(path.join(chatSrc, "conversation-nodes/compaction.ts"), "utf8");
  const commandSrc = fs.readFileSync(path.join(chatSrc, "conversation-nodes/command.ts"), "utf8");
  // The host's automatic Definition skips command-owned events...
  assert.match(compactionSrc, /sourceCommandId !== undefined\) return null/u,
    "the host's compaction Definition still leaves manual compactions to the command card");
  // ...and the command Definition is the one that folds the checkpoint.
  assert.match(commandSrc, /sourceCommandId\?: CommandId/u, "the command card reads the command identity");
  // The renderer registration key this plugin must not take.
  const renderers = fs.readFileSync(path.join(chatSrc, "chat/register-node-renderers.ts"), "utf8");
  assert.match(renderers, /key: 'compaction'/u, "the host owns the compaction key");
  assert.match(renderers, /key: 'manual-compaction'/u, "and the manual-compaction key");
});

test("the panel's motion vocabulary is dsh-context's, not a second one", () => {
  // Narrow, source-level assertions: these are the values measured out of the
  // installed dsh-context client bundle, and they are the ones this panel shares.
  assert.match(CLIENT, /--lcmi-ease: cubic-bezier\(\.4, 0, \.2, 1\)/u, "one ease curve");
  assert.match(CLIENT, /lcmi-stacked-in \.4s var\(--lcmi-ease\) calc\(var\(--lcmi-i, 0\) \* 40ms\) backwards/u,
    "stacked columns step 40 ms apart and fill backwards");
  assert.match(CLIENT, /lcmi-bar-in \.35s var\(--lcmi-ease\) calc\(var\(--lcmi-i, 0\) \* 15ms\) backwards/u,
    "bars step 15 ms apart");
  assert.match(CLIENT, /lcmi-donut-in \.45s var\(--lcmi-ease\) backwards/u, "the donut draws once");
  // Stagger is capped, so a long series does not wait seconds for its last bar.
  assert.equal((CLIENT.match(/'--lcmi-i': Math\.min\(i, 8\)/gu) ?? []).length, 2, "both chart families cap the index");
  // Reduced motion covers transitions and hover transforms, not only keyframes.
  assert.match(CLIENT, /prefers-reduced-motion: reduce\)[\s\S]{0,400}transition: none !important/u,
    "reduced motion disables transitions too");
  assert.match(CLIENT, /prefers-reduced-motion: reduce\)[\s\S]{0,600}box-shadow: var\(--lcmi-shadow-tile, none\)/u,
    "and the hover lift");
  // State colours are host tokens; the misspelled alias must be gone.
  assert.doesNotMatch(CLIENT, /--dsw-alias-state-warning-primary/u, "that token does not exist in the host");
  assert.match(CLIENT, /var\(--dsw-alias-state-warn-primary/u, "the real warn token is used");
  assert.match(CLIENT, /background: var\(--dsw-alias-state-success-primary, #3fa89b\)/u,
    "coverage is a state, painted with the success token");
  // The row's own stylesheet is scoped to its own class and honours the same rules.
  assert.match(block.PROGRESS_CSS, /@media \(prefers-reduced-motion: reduce\)/u);
  // Installed ONCE per document and owned by this plugin: a copy per compaction row
  // would grow with the session, and an unowned sheet would outlive an unload.
  assert.match(CLIENT, /function installProgressStyle\(\)/u, "one installer");
  assert.match(CLIENT, /style\.setAttribute\('data-plugin', PLUGIN\)/u, "the sheet is owned, so unload removes it");
  assert.match(CLIENT, /ctx\.effect\(\(\) => installProgressStyle\(\)\)/u, "and its lifetime is the plugin's");
  assert.equal(CLIENT.includes("h('style', { 'data-plugin': PLUGIN + '-progress' }"), false,
    "the row itself carries no stylesheet");
  assert.match(block.PROGRESS_CSS, /var\(--ds-transition-duration, \.2s\) var\(--ds-ease-in-out, ease-in-out\)/u);
  assert.doesNotMatch(block.PROGRESS_CSS, /#[0-9a-f]{6}/iu, "no literal colours: tokens only");
});
