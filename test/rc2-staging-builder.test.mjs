import assert from 'node:assert/strict';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRc3Staging } from '../scripts/prepare-rc3-staging.mjs';
import { assertDependencyIntegrity, REQUIRED_RC3_STAGING_FILES } from '../scripts/redis-staging-integrity.mjs';

const RC3 = '0.3.0-rc.3';
const INSTALLED_DSH = process.env.DSH_INSTALL_DIR || '/home/agent/.hermes-web-ui/coding-agent/npm/lib/node_modules/@deepseek-ai/dsh';
const CANONICAL_YAML = path.join(INSTALLED_DSH, 'node_modules/yaml');
const PEERS = ['@deepseek-ai/dsh-compaction', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-token-meter', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-util-values'];
const LF = String.fromCharCode(10);

function packageFixture(directory, name, version, extra = {}) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version, ...extra }));
  return directory;
}
function sourcesFixture() {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'dsh-lcm-rc3-builder-test-'));
  const dsh = packageFixture(path.join(temp, 'installation', 'dsh'), '@deepseek-ai/dsh', RC3, { optionalDependencies: { redis: '^5.12.0' } });
  const modules = path.join(dsh, 'node_modules');
  mkdirSync(path.join(modules, 'yaml'), { recursive: true });
  for (const relative of REQUIRED_RC3_STAGING_FILES.filter(file => file.startsWith('yaml/'))) {
    const suffix = relative.slice('yaml/'.length); const target = path.join(modules, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(CANONICAL_YAML, suffix), target);
  }
  for (const name of PEERS) packageFixture(path.join(modules, ...name.split('/')), name, RC3);
  packageFixture(path.join(modules, '@deepseek-ai', 'dsh-base'), '@deepseek-ai/dsh-base', RC3);
  const redis = packageFixture(path.join(temp, 'profile-modules', 'redis'), 'redis', '5.12.5');
  const redisClient = packageFixture(path.join(temp, 'profile-modules', '@redis', 'client'), '@redis/client', '5.12.5');
  return { temp, dsh, sources: { dsh: { source: dsh }, redisClosure: [{ name: 'redis', version: '5.12.5', source: redis }, { name: '@redis/client', version: '5.12.5', source: redisClient }] } };
}
function removeTree(directory) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) removeTree(child);
  }
  try { rmSync(directory, { recursive: true, force: true }); } catch {}
}

test('fresh builder copies a complete RC3 view and preserves nested YAML core', () => {
  const fixture = sourcesFixture(); const destination = path.join(fixture.temp, 'fresh-stage');
  try {
    const result = buildRc3Staging({ sources: fixture.sources, destination });
    const dependencyRoot = path.join(destination, 'node_modules');
    assert.equal(result.dshVersion, RC3); assert.equal(result.redisVersion, '5.12.5');
    assert.equal(assertDependencyIntegrity(dependencyRoot).checked, REQUIRED_RC3_STAGING_FILES.length);
    for (const relative of ['yaml/dist/schema/core/bool.js', 'yaml/dist/schema/core/float.js', 'yaml/dist/schema/core/int.js', 'yaml/dist/schema/core/schema.js']) {
      assert.deepEqual(readFileSync(path.join(dependencyRoot, relative)), readFileSync(path.join(CANONICAL_YAML, relative.slice('yaml/'.length))));
    }
    assert.equal(JSON.parse(readFileSync(path.join(dependencyRoot, 'redis/package.json'), 'utf8')).version, '5.12.5');
    assert.equal(JSON.parse(readFileSync(path.join(dependencyRoot, '@redis/client/package.json'), 'utf8')).version, '5.12.5');
    assert.equal(lstatSync(path.join(dependencyRoot, 'yaml/dist/schema/core/bool.js')).isSymbolicLink(), false);
  } finally { removeTree(fixture.temp); }
});

test('legacy basename filter fixture omits nested core while the path-aware builder retains it', () => {
  const fixture = sourcesFixture(); const legacy = path.join(fixture.temp, 'legacy'); const fresh = path.join(fixture.temp, 'fresh');
  function legacyCopy(from, to) {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (['.git', '.npmrc', '.yarnrc', 'core'].includes(entry.name) || entry.name.startsWith('.env')) continue;
      const a = path.join(from, entry.name), b = path.join(to, entry.name);
      if (entry.isDirectory()) legacyCopy(a, b); else copyFileSync(a, b);
    }
  }
  try {
    const sourceModules = path.join(fixture.dsh, 'node_modules'); legacyCopy(sourceModules, legacy);
    assert.equal(existsSync(path.join(legacy, 'yaml/dist/schema/core')), false);
    assert.throws(() => assertDependencyIntegrity(legacy), error => error.code === 'DSH_RC3_STAGING_INCOMPLETE');
    buildRc3Staging({ sources: fixture.sources, destination: fresh });
    assert.equal(existsSync(path.join(fresh, 'node_modules/yaml/dist/schema/core/schema.js')), true);
  } finally { removeTree(fixture.temp); }
});

test('builder refuses an existing destination instead of overwriting it', () => {
  const fixture = sourcesFixture(); const destination = path.join(fixture.temp, 'existing'); mkdirSync(destination);
  try { assert.throws(() => buildRc3Staging({ sources: fixture.sources, destination }), error => error.code === 'STAGING_DESTINATION_EXISTS'); }
  finally { removeTree(fixture.temp); }
});

test('builder rejects RC2 DSH or peer sources and removes partial output', () => {
  const fixture = sourcesFixture(); const destination = path.join(fixture.temp, 'rc2-rejected');
  const dshManifest = path.join(fixture.dsh, 'package.json');
  try {
    const manifest = JSON.parse(readFileSync(dshManifest, 'utf8'));
    writeFileSync(dshManifest, JSON.stringify({ ...manifest, version: '0.3.0-rc.2' }));
    assert.throws(() => buildRc3Staging({ sources: fixture.sources, destination }), error => error.code === 'STAGING_DSH_VERSION_MISMATCH');
    writeFileSync(dshManifest, JSON.stringify(manifest));
    const peerManifest = path.join(fixture.dsh, 'node_modules/@deepseek-ai/dsh-tools/package.json');
    writeFileSync(peerManifest, JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '0.3.0-rc.2' }));
    assert.throws(() => buildRc3Staging({ sources: fixture.sources, destination }), error => error.code === 'STAGING_PEER_VERSION_MISMATCH');
    assert.equal(existsSync(destination), false);
  } finally { removeTree(fixture.temp); }
});

test('builder default destination is fresh and failed builds remove partial output', () => {
  const fixture = sourcesFixture();
  try {
    const result = buildRc3Staging({ sources: fixture.sources });
    assert.equal(assertDependencyIntegrity(result.dependencyRoot).checked, REQUIRED_RC3_STAGING_FILES.length);
    removeTree(result.stageRoot);
    const destination = path.join(fixture.temp, 'partial');
    rmSync(path.join(fixture.dsh, 'node_modules/yaml/dist/schema/core/bool.js'));
    assert.throws(() => buildRc3Staging({ sources: fixture.sources, destination }), error => error.code === 'DSH_RC3_STAGING_INCOMPLETE');
    assert.equal(existsSync(destination), false, 'failed builder removes only its own newly-created target');
  } finally { removeTree(fixture.temp); }
});
