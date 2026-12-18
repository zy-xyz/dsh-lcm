#!/usr/bin/env node
// Regress RC1 root Agent -> PTC -> isolated preset compaction ownership. All state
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
  const ownedTemp = mkdtempSync(path.join(tmpdir(), 'dsh-lcm-root-owner-'));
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
    assert.match(child.stdout, /PASS real runProfile root Agents/);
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
assert.ok(path.isAbsolute(temp) && path.basename(temp).startsWith('dsh-lcm-root-owner-'), 'supervisor supplies its exact temporary tree');
const tempModules = path.join(temp, 'node_modules');
const plugin = path.join(temp, 'plugin');
const home = path.join(temp, 'home');
const cwd = path.join(temp, 'cwd');
const profileDir = path.join(home, 'profiles', 'lcm-root-owner');
const oldEnv = { ...process.env };
const oldCwd = process.cwd();
const originalFetch = globalThis.fetch;
let shutdown;
let engine;
let agent;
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
    '  disabled: true',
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
    '- id: agent-preset-registry',
    '  disabled: false',
    '- id: plan-mode',
    '  disabled: true',
    '- id: sandbox-policy',
    '  config: { mode: danger-full-access }',
    '- id: approval',
    '  config: { policy: never }',
    '- id: tool-lcm-expand',
    '  disabled: true',
    '- id: ptc-runtime',
    '  config: { executionMode: per-call }',
    '- insert:',
    ...['owner-a', 'owner-b'].flatMap((id, index) => [
      '    - id: preset-' + (index === 0 ? 'ptc' : 'minimal'),
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      inject: [lcmCompactionPolicy]',
      '      config: ' + JSON.stringify({ id, plugins: [
        { id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true }, config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { auto: false, retainTokens: 300, leafSpanTokens: 5000, summaryFloorTokens: 512, idleCompact: false, backgroundLeafPrep: false } }
        ] },
        { id: 'tool-registry-ptc', name: '@deepseek-ai/dsh-tool-registry-ptc' }
      ] })
    ]),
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
  const booted = await runProfile({ profile: 'lcm-root-owner', environment, patchFiles: [], args: [] });
  shutdown = booted.shutdown;
  const ctx = booted.ctx;
  assert.equal(ctx.get('compaction'), undefined, 'host realm has no compaction provider');
  ctx.llm.registerAdapter(['test-transport'], new class extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 }, maxTokens: 4096 }; }
    async *stream() { throw new Error('no LLM stream should run in owner offer tests'); }
  }());
  const seed = [];
  const push = (type, data, surface = false) => { const seq = seed.length; seed.push({ type, data, seq, time: 1790000000000 + seq, ...(surface ? { surfaceOp: 'append' } : {}) }); };
  push('system/message', { turn: 1, step: 1, message: createSystemMessage('isolated dsh-lcm integration system message') }, true);
  push('request/header', { header: { config: { provider: 'test-transport', model: 'test-model', maxTokens: 256 } }, reason: 'initial' });
  push('turn/start', { turn: 1 });
  push('user/message', createUserMessage({ content: [{ type: 'text', text: 'original integration fixture content' }], source: { kind: 'user' } }), true);
  push('step/start', { turn: 1, step: 1 });
  push('assistant/message', { message: createAssistantMessage({ content: [{ type: 'text', text: 'fixture assistant response' }], source: { kind: 'model', provider: 'test-transport', model: 'test-model' } }), turn: 1, step: 1, stream: [] }, true);
  push('step/end', { turn: 1, step: 1 });
  push('turn/end', { turn: 1, reason: { kind: 'completed' } });
  for (let turn = 2; turn <= 9; turn++) {
    push('turn/start', { turn });
    push('user/message', createUserMessage({ content: [{ type: 'text', text: `ORIGINAL_INTEGRATION_NEEDLE_${turn} ` + 'fixture question context '.repeat(600) }], source: { kind: 'user' } }), true);
    push('step/start', { turn, step: 1 });
    push('assistant/message', { message: createAssistantMessage({ content: [{ type: 'text', text: 'fixture response detail '.repeat(600) }], source: { kind: 'model', provider: 'test-transport', model: 'test-model' } }), turn, step: 1, stream: [] }, true);
    push('step/end', { turn, step: 1 });
    push('turn/end', { turn, reason: { kind: 'completed' } });
  }
  const handles = [];
  const create = async (id) => {
    const created = await ctx.agents.create({ sessionId: 'root-owner-' + id, seed, cwd, agentOptions: { provider: 'test-transport', model: 'test-model', maxTokens: 256 }, setup: async (localCtx) => { await ctx.agentPresets.mount(localCtx, id); } });
    handles.push(created); return created.agent;
  };
  try {
    const agentA = await create('owner-a');
    const agentB = await create('owner-b');
    agent = agentA;
    const ownerA = ctx.agentPresets.serviceFor(agentA, 'compaction');
    const ownerB = ctx.agentPresets.serviceFor(agentB, 'compaction');
    const unwrap = value => value?.[symbols.original] ?? value;
    engine = unwrap(ownerA);
    assert.ok(ownerA && ownerB && unwrap(ownerA) !== unwrap(ownerB), 'two retained presets have distinct providers');
    assert.equal(agentA.ctx.get('compaction'), undefined, 'root Agent remains in host Cordis realm despite preset scope parent');
    assert.equal(ctx.agentPresets.composedPreset(agentA.ctx), 'owner-a');
    assert.deepEqual(ctx.tools.getAll(agentA).map(tool => tool.name), ['run_code']);
    const invoke = async (localAgent, id) => ctx.tools.execute({ agent: localAgent, signal: new AbortController().signal, calls: [{ id, name: 'run_code', arguments: JSON.stringify({ code: "inspect(await tools.lcm_compact({action:\"offer\"}))", description: 'Isolated local owner offer' }) }] });
    const beforeA = engine.proactive.candidates.size;
    const beforeB = unwrap(ownerB).proactive.candidates.size;
    const offeredA = await invoke(agentA, 'ptc-owner-a');
    console.log('PTC_OWNER_A', JSON.stringify({ isError: offeredA.results[0].result.isError, candidates: engine.proactive.candidates.size - beforeA, foreignCandidates: unwrap(ownerB).proactive.candidates.size - beforeB }));
    assert.equal(offeredA.results[0].result.isError, false, 'PTC root Agent offer resolves its retained preset provider');
    assert.ok(engine.proactive.candidates.size > beforeA, 'only A publishes its offer');
    assert.equal(unwrap(ownerB).proactive.candidates.size, beforeB, 'B ledger is untouched by A offer');
    await assert.rejects(() => ownerB.lcmCompact({ action: 'offer' }, { agent: agentA }), error => error.code === 'ENGINE_NOT_OWNER');
    const offeredB = await invoke(agentB, 'ptc-owner-b');
    assert.equal(offeredB.results[0].result.isError, false, 'second preset gets its own provider');
    assert.equal(engine.ownsAgent(agentA), true);
    assert.equal(engine.ownsAgent(agentB), false);
    console.log('PASS real runProfile root Agents + PTC retained-preset owner routing and foreign refusal');
  } finally { for (const owned of handles.reverse()) await owned.dispose(); agent = undefined; }
  resultCode = 0;
} catch (error) {
  console.error(error?.stack || String(error));
} finally {
  try { agent?.cancel({ kind: 'disposed' }); } catch (error) { console.error('agent cancel failed:', error?.stack || String(error)); resultCode = 1; }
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
