#!/usr/bin/env node
// Repeatable DSH 0.3.0-rc.1 profile boot smoke test. All home/profile/session
// state lives below a fresh OS temp directory and is removed in finally.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function runLegacyProfileCli({ argv = process.argv.slice(2), spawnWorker = spawnSync } = {}) {
if (argv[0] !== '--run-profile' || !([1, 3].includes(argv.length)) || (argv.length === 3 && argv[1] !== '--worker')) {
  return { status: 2, message: 'REFUSED: legacy RC1 profile runner requires explicit --run-profile authorization; importing or default invocation never boots a profile.' };
}
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rcRoot = path.resolve(process.env.DSH_RC1_NODE_MODULES || '/home/agent/workspaces/dsh-rc1-probe/node_modules');
// The supervisor owns temporary files even if DSH's bounded shutdown forcibly
// exits the worker on timeout/disposal failure. Missing post-shutdown markers
// fail the test: an early process.exit(0) cannot masquerade as successful cleanup.
if (argv[1] !== '--worker') {
  const ownedTemp = mkdtempSync(path.join(tmpdir(), 'dsh-lcm-integration-'));
  let status = 1;
  try {
    const child = spawnWorker(process.execPath, [fileURLToPath(import.meta.url), '--run-profile', '--worker', ownedTemp], {
      cwd: ownedTemp, timeout: 60000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', DSH_RC1_NODE_MODULES: rcRoot },
    });
    process.stdout.write(child.stdout || '');
    process.stderr.write(child.stderr || '');
    if (child.error) throw child.error;
    assert.equal(child.signal, null, 'worker terminates normally without retained services');
    assert.equal(child.status, 0, 'worker assertions and shutdown pass');
    assert.match(child.stdout, /PASS awaited profile shutdown returned/);
    assert.match(child.stdout, /PASS cleanup:/);
    status = 0;
  } catch (error) { console.error(error?.stack || String(error)); }
  finally {
    rmSync(ownedTemp, { recursive: true, force: true });
    assert.equal(existsSync(ownedTemp), false, 'supervisor independently verifies removal');
    console.log('PASS supervisor cleanup: worker exited; temporary tree removed');
  }
  return { status };
}
const dshManifest = JSON.parse(readFileSync(path.join(rcRoot, '@deepseek-ai/dsh/package.json'), 'utf8'));
if (dshManifest.version !== '0.3.0-rc.1') throw new Error(`Expected DSH 0.3.0-rc.1, found ${dshManifest.version}`);
const temp = argv[2];
assert.ok(path.isAbsolute(temp) && path.basename(temp).startsWith('dsh-lcm-integration-'), 'supervisor supplies its exact temporary tree');
const tempModules = path.join(temp, 'node_modules');
const plugin = path.join(temp, 'plugin');
const home = path.join(temp, 'home');
const cwd = path.join(temp, 'cwd');
const profileDir = path.join(home, 'profiles', 'lcm-integration');
const oldEnv = { ...process.env };
const oldCwd = process.cwd();
const originalFetch = globalThis.fetch;
let shutdown;
let engine;
let handle;
let agent;
let foregroundRelease;
let workerAbort;
let resultCode = 1;

function installDependencyView() {
  mkdirSync(path.join(tempModules, '@deepseek-ai'), { recursive: true });
  for (const name of readdirSync(path.join(rcRoot, '@deepseek-ai'))) {
    symlinkSync(path.join(rcRoot, '@deepseek-ai', name), path.join(tempModules, '@deepseek-ai', name), 'dir');
  }
  mkdirSync(plugin);
  for (const relative of ['package.json', 'cordis.patch.yml', 'src', 'gate']) {
    cpSync(path.join(repo, relative), path.join(plugin, relative), { recursive: true });
  }
  symlinkSync(plugin, path.join(tempModules, '@deepseek-ai', 'dsh-lcm'), 'dir');
  symlinkSync(plugin, path.join(tempModules, 'dsh-lcm'), 'dir');
  for (const name of readdirSync(rcRoot)) {
    if (name === '@deepseek-ai') continue;
    symlinkSync(path.join(rcRoot, name), path.join(tempModules, name), 'dir');
  }
}

try {
  installDependencyView();
  for (const key of Object.keys(process.env)) delete process.env[key];
  process.env.PATH = oldEnv.PATH || '/usr/bin:/bin';
  process.env.HOME = home;
  process.env.DSH_HOME = home;
  process.env.DSH_TELEMETRY_DISABLED = '1';
  process.env.OTEL_SDK_DISABLED = 'true';
  process.env.XDG_CONFIG_HOME = path.join(home, 'config');
  process.env.XDG_CACHE_HOME = path.join(home, 'cache');
  mkdirSync(cwd);
  process.chdir(cwd);
  // A hard fail rather than a real paid/network request if a test path escapes
  // the disabled-provider patch. Summary tests later use an explicit fake.
  globalThis.fetch = async () => { throw new Error('network disabled by dsh-lcm integration test'); };
  mkdirSync(profileDir, { recursive: true });
  symlinkSync(tempModules, path.join(profileDir, 'node_modules'), 'dir');
  writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-lcm-integration', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-lcm'] } },
  }, null, 2));
  writeFileSync(path.join(profileDir, 'cordis.patch.yml'), [
    '- id: command-compact',
    '  disabled: true',
    '- id: compaction-basic',
    '  disabled: true',
    '- id: credentials',
    '  disabled: true',
    '- id: authorization',
    '  disabled: true',
    '- id: deepseek-account',
    '  disabled: true',
    '- id: deepseek-auth',
    '  disabled: true',
    '- id: llm-deepseek',
    '  disabled: true',
    '- id: llm-deepseek-account',
    '  disabled: true',
    '- id: session-telemetry-otel',
    '  disabled: true',
    '- id: compaction-lcm',
    '  config:',
    '    auto: false',
    '    contextThresholdRatios: { below128k: 0.8, from128kTo256k: 0.8, from256kTo512k: 0.8, from512k: 0.75 }',
    '    backgroundLeafPrep: false',
    '    vectorEnabled: false',
    '    summarizationProvider: test-transport',
    '    summarizationModel: test-summary',
    '    retainTokens: 300',
    '    summaryFloorTokens: 512',
    '    leafSpanTokens: 5000',
    '    leafConcurrency: 2',
    '- id: web-search-deepseek',
    '  disabled: true',
    '- id: web-deepseek-api',
    '  disabled: true',
  ].join('\n') + '\n');
  const requireFromRC = createRequire(import.meta.url);
  const profileBootPath = requireFromRC.resolve('@deepseek-ai/dsh/profile-boot', { paths: [tempModules] });
  const { runProfile } = await import(pathToFileURL(profileBootPath));
  const { createLaunchEnvironmentSnapshot } = await import(pathToFileURL(requireFromRC.resolve('@deepseek-ai/dsh-launch-environment', { paths: [tempModules] })));
  const { createSystemMessage, createUserMessage, createAssistantMessage, LlmAdapter } = await import(pathToFileURL(requireFromRC.resolve('@deepseek-ai/dsh-llm', { paths: [tempModules] })));
  const { symbols } = await import(pathToFileURL(requireFromRC.resolve('@deepseek-ai/cordis', { paths: [tempModules] })));
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]);
  const booted = await runProfile({ profile: 'lcm-integration', environment, patchFiles: [], args: [] });
  shutdown = booted.shutdown;
  const ctx = booted.ctx;
  engine = ctx.get('compaction')[symbols.original];
  assert.ok(engine, 'test obtains the concrete LCM provider behind Cordis trace proxy');
  assert.ok(ctx.get('compaction'), 'real DSH root context mounts LCM compaction');
  assert.ok(ctx.get('commands'), 'real DSH command registry is mounted');
  const foregroundStarted = Promise.withResolvers();
  foregroundRelease = Promise.withResolvers();
  workerAbort = new AbortController();
  let foregroundCalls = 0;
  let summaryCalls = 0;
  class TestAdapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 }, maxTokens: 4096 }; }
    async *stream(options) {
      assert.equal(options.provider, 'test-transport', 'only in-process test transport is used');
      const summary = options.model === 'test-summary';
      if (summary) summaryCalls++;
      else { foregroundCalls++; foregroundStarted.resolve(); await foregroundRelease.promise; }
      const text = summary ? 'Integration summary preserves the original fixture goal and its unique recovery marker.' : 'Foreground test finished.';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['test-transport'], new TestAdapter());
  const seed = readFileSync(path.join(repo, 'test/fixtures/dsh-integration-session.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const push = (type, data, surface = false) => { const seq = seed.length; seed.push({ type, data, seq, time: 1790000000000 + seq, ...(surface ? { surfaceOp: 'append' } : {}) }); };
  for (let turn = 2; turn <= 9; turn++) {
    push('turn/start', { turn });
    push('user/message', createUserMessage({ content: [{ type: 'text', text: `ORIGINAL_INTEGRATION_NEEDLE_${turn} ` + 'fixture question context '.repeat(600) }], source: { kind: 'user' } }), true);
    push('step/start', { turn, step: 1 });
    push('assistant/message', { message: createAssistantMessage({ content: [{ type: 'text', text: 'fixture response detail '.repeat(600) }], source: { kind: 'model', provider: 'test-transport', model: 'test-model' } }), turn, step: 1, stream: [] }, true);
    push('step/end', { turn, step: 1 });
    push('turn/end', { turn, reason: { kind: 'completed' } });
  }
  handle = await ctx.agents.create({ sessionId: 'dsh-lcm-integration-session', seed, meta: { cwd }, agentOptions: { provider: 'test-transport', model: 'test-model', maxTokens: 256 } });
  agent = handle.agent;
  assert.equal(engine.config.auto, false);
  const rawSession = agent.session[symbols.original] ?? agent.session;
  const originalAppend = rawSession.append;
  const atomicAppends = [];
  const summaryCallsAtAppend = [];
  rawSession.append = function (...args) {
    const result = Reflect.apply(originalAppend, this, args);
    if (Array.isArray(args[0]) && args[0].some((row) => row[0] === 'compaction/summary')) { atomicAppends.push(result); summaryCallsAtAppend.push(summaryCalls); }
    return result;
  };
  let flushWithSummaries = 0;
  ctx.on('session/flush', (session) => {
    if (session.id === agent.session.id && session.snapshotEvents().some((row) => row.type === 'compaction/summary')) flushWithSummaries++;
  });
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Begin the foreground turn and hold until test releases the adapter.' }], source: { kind: 'user' } }));
  await Promise.race([foregroundStarted.promise, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('foreground start timeout')), 10000); timer.unref(); })]);
  assert.equal(agent.status, 'running', 'real Agent is busy while /compact is accepted');
  assert.throws(() => engine.compactNow(agent, workerAbort.signal), (error) => error?.code === 'busy', 'compactNow remains idle-only');
  const descriptors = ctx.commands.list(agent);
  assert.equal(descriptors.filter((entry) => entry.name === 'compact').length, 1, 'exactly one /compact command is registered');
  const commandExecution = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal);
  assert.equal(commandExecution?.result.kind, 'success', 'real command registry executes /compact');
  assert.match(commandExecution?.result.text ?? '', /accepted|queued|compaction/i);
  console.log('COMMAND_RECEIPT', JSON.stringify(commandExecution.result));
  assert.equal(engine.manualBackgroundRequests.get(agent.id)?.commandId, commandExecution.commandId, 'accepted request remains queued with the real command id');
  // Controlled adapter keeps the real foreground turn open while off-surface
  // preparation settles. A bounded event-loop drain observes readiness; it never
  // invokes a private commit method or synthesizes an agent/pre-step event.
  const readyDeadline = Date.now() + 15000;
  while (engine.backgroundJobs.get(agent.id)?.atomicBatch === undefined) {
    if (!engine.manualBackgroundRequests.has(agent.id)) throw new Error('manual request ended before batch ready');
    if (Date.now() > readyDeadline) throw new Error('background batch ready timeout');
    await new Promise((resolve) => setImmediate(resolve));
  }
  const readyBatch = engine.backgroundJobs.get(agent.id).atomicBatch;
  const readyLeaves = readyBatch.plan.length;
  assert.ok(readyLeaves > 1, 'prepares a multi-leaf batch');
  assert.equal(agent.status, 'running', 'preparation finishes while real foreground is busy');
  assert.equal(agent.session.snapshotEvents().filter((row) => row.type === 'compaction/summary').length, 0, 'background readiness alone never publishes a surface replacement');
  const preparedCalls = summaryCalls;
  foregroundRelease.resolve();
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue after the queued compaction request.' }], source: { kind: 'user' } }));
  await agent.whenIdle();
  const summaries = agent.session.snapshotEvents().filter((row) => row.type === 'compaction/summary');
  assert.equal(summaries.length, readyLeaves, 'next real pre-step commits every prepared leaf');
  assert.equal(atomicAppends.length, 1, 'one Session.append(array) publishes the whole ready batch');
  assert.equal(atomicAppends[0].length, 4 * readyLeaves, 'each leaf transaction has start/summary/replacement/end');
  for (let index = 0; index < atomicAppends[0].length; index += 4) {
    const transaction = atomicAppends[0].slice(index, index + 4);
    assert.deepEqual(transaction.map((row) => row.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
    assert.equal(transaction[0].data.sourceCommandId, commandExecution.commandId);
    assert.equal(transaction[1].data.sourceCommandId, commandExecution.commandId);
    assert.equal(transaction[3].data.sourceCommandId, commandExecution.commandId);
    assert.equal(transaction[2].surfaceOp.op, 'replace');
  }
  assert.ok(flushWithSummaries > 0, 'real session/flush occurs after checkpoint append');
  const durable = await ctx.sessionData.open(agent.id, { mode: 'read' });
  const durableEvents = await durable.readEvents();
  assert.deepEqual(durableEvents.filter((row) => row.type === 'compaction/summary').map((row) => row.data.compactionId), summaries.map((row) => row.data.compactionId), 'real JSONL reopen includes every committed summary');
  for (const transactionEvent of atomicAppends[0]) assert.deepEqual(durableEvents[transactionEvent.seq], JSON.parse(JSON.stringify(transactionEvent)), 'reopened JSONL contains exact committed event payload and source command identity');
  assert.ok(atomicAppends[0][0].data.turn > 9, 'commit is owned by a new real foreground turn, not seed or idle maintenance');
  assert.equal(summaryCallsAtAppend[0], preparedCalls, 'atomic commit itself reuses ready bodies without another summary call');
  const recoveredSeq = summaries.flatMap((row) => row.data.shadowedSeqs).find((seq) => seed[seq]?.type === 'user/message' && seed[seq].data.content[0].text.includes('ORIGINAL_INTEGRATION_NEEDLE_'));
  assert.ok(Number.isSafeInteger(recoveredSeq), 'a unique original fixture event was shadowed');
  assert.ok(!agent.session.surface.nodes.includes(recoveredSeq), 'original is absent from current surface');
  const { defineRecallTool } = await import(pathToFileURL(path.join(plugin, 'src/tool.js')));
  const recall = defineRecallTool({ maxRecallTokens: 32768, maxSearchHits: 10 });
  ctx.tools.register(recall);
  const recalled = await ctx.tools.execute({ agent, signal: workerAbort.signal, calls: [{ type: 'tool-call', id: 'integration-recall', name: 'lcm_expand', arguments: JSON.stringify({ type: 'seq', id: String(recoveredSeq), maxTokens: 32768 }) }] });
  assert.equal(recalled.results[0]?.result.isError, false, 'real tool executor reports recall success');
  assert.ok(JSON.stringify(recalled.results).includes(seed[recoveredSeq].data.content[0].text), 'registered recall tool returns the exact full original text after surface compaction');
  console.log('COMMIT_EVIDENCE', JSON.stringify({ leaves: readyLeaves, atomicAppends: atomicAppends.length, transactionEvents: atomicAppends[0].length, sourceCommandId: commandExecution.commandId, flushWithSummaries, durableSummaries: summaries.length }));
  console.log('RECALL_EVIDENCE', JSON.stringify({ shadowedSeq: recoveredSeq, exactOriginalChars: seed[recoveredSeq].data.content[0].text.length, toolError: recalled.results[0].result.isError }));
  console.log('PASS auto=false busy preparation -> real pre-step atomic append + sourceCommandId + JSONL reopen + original recall');
  console.log('PASS compactNow busy refusal');
  console.log('TRANSPORT_CALLS', JSON.stringify({ foregroundCalls, summaryCalls }));
  assert.ok(summaryCalls > 0, 'queued /compact performed actual background summary transport');
  console.log('PASS real runProfile boot + dsh-lcm load (DSH 0.3.0-rc.1)');
  console.log('PASS real commands.list/execute /compact path (unique registration + accepted result)');
  resultCode = 0;
} catch (error) {
  console.error(error?.stack || String(error));
} finally {
  // Release blocked transport and abort before any dispose/shutdown can wait on it.
  foregroundRelease?.resolve();
  workerAbort?.abort(new Error('integration worker teardown'));
  try { agent?.cancel({ kind: 'disposed' }); } catch (error) { console.error('agent cancel failed:', error?.stack || String(error)); resultCode = 1; }
  try { await handle?.dispose(); } catch (error) { console.error('agent dispose failed:', error?.stack || String(error)); resultCode = 1; }
  // Root plugin disposal cancels its detached manual job and clears its request map.
  globalThis.fetch = originalFetch;
  try {
    await shutdown?.shutdown(resultCode);
    if (shutdown) console.log('PASS awaited profile shutdown returned');
  } catch (error) { console.error('shutdown failed:', error?.stack || String(error)); resultCode = 1; }
  if (engine) {
    const remaining = { jobs: engine.backgroundJobs?.size ?? 0, manualRequests: engine.manualBackgroundRequests?.size ?? 0, passes: engine.backgroundPasses?.size ?? 0 };
    console.log('BACKGROUND_AFTER_SHUTDOWN', JSON.stringify(remaining));
    assert.deepEqual(remaining, { jobs: 0, manualRequests: 0, passes: 0 }, 'root LCM disposal clears manual job/request and active pass maps');
    console.log('PASS root shutdown cancelled and cleared background job/request/pass state');
  }
  process.chdir(oldCwd);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, oldEnv);
  rmSync(temp, { recursive: true, force: true });
  assert.equal(existsSync(temp), false, 'temporary DSH_HOME and dependencies removed');
  if (resultCode === 0) console.log('PASS cleanup: temporary home/profile/source snapshot/dependencies removed; source checkout untouched');
}
return { status: resultCode };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runLegacyProfileCli();
  if (result.message) console.error(result.message);
  process.exitCode = result.status;
}
