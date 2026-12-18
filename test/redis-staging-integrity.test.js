import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertDependencyIntegrity, REQUIRED_RC3_STAGING_FILES } from '../scripts/redis-staging-integrity.mjs';

const INSTALLED_DSH = process.env.DSH_INSTALL_DIR || '/home/agent/.hermes-web-ui/coding-agent/npm/lib/node_modules/@deepseek-ai/dsh';
const CANONICAL_YAML = path.join(INSTALLED_DSH, 'node_modules/yaml');
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-lcm-staging-integrity-'));
  for (const relative of REQUIRED_RC3_STAGING_FILES) {
    const absolute = path.join(root, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    const source = path.join(CANONICAL_YAML, relative.slice('yaml/'.length));
    writeFileSync(absolute, readFileSync(source));
  }
  return root;
}
function removeTree(directory) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) removeTree(child);
  }
  try { rmSync(directory, { recursive: true, force: true }); } catch {}
}

test('accepts complete YAML dependency closure using canonical regular files', () => {
  const root = fixture();
  try { assert.equal(assertDependencyIntegrity(root).checked, REQUIRED_RC3_STAGING_FILES.length); }
  finally { removeTree(root); }
});

test('rejects missing required YAML file', () => {
  const root = fixture();
  try {
    rmSync(path.join(root, 'yaml/dist/schema/core/bool.js'));
    assert.throws(() => assertDependencyIntegrity(root), error => error.code === 'DSH_RC3_STAGING_INCOMPLETE' && error.missing.includes('yaml/dist/schema/core/bool.js'));
  } finally { removeTree(root); }
});

test('rejects required file replaced with a symlink to an external file', () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'dsh-lcm-staging-file-link-'));
  const root = fixture(); const outside = path.join(parent, 'outside.js');
  try {
    writeFileSync(outside, 'synthetic external file');
    const file = path.join(root, 'yaml/dist/schema/core/bool.js'); rmSync(file); symlinkSync(outside, file);
    assert.equal(lstatSync(file).isSymbolicLink(), true);
    assert.throws(() => assertDependencyIntegrity(root), error => error.code === 'DSH_RC3_STAGING_INCOMPLETE' && error.missing.includes('yaml/dist/schema/core/bool.js'));
  } finally { removeTree(root); removeTree(parent); }
});

test('rejects symlinked YAML parent directory resolving outside dependency root', () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'dsh-lcm-staging-parent-link-'));
  const root = fixture(); const outsideCore = path.join(parent, 'external-core'); mkdirSync(outsideCore);
  try {
    for (const name of ['bool.js', 'float.js', 'int.js', 'schema.js']) writeFileSync(path.join(outsideCore, name), `external:${name}`);
    const core = path.join(root, 'yaml/dist/schema/core'); removeTree(core); symlinkSync(outsideCore, core, 'dir');
    assert.equal(lstatSync(core).isSymbolicLink(), true);
    assert.throws(() => assertDependencyIntegrity(root), error => error.code === 'DSH_RC3_STAGING_INCOMPLETE' && ['yaml/dist/schema/core/bool.js', 'yaml/dist/schema/core/schema.js'].every(file => error.missing.includes(file)));
  } finally { removeTree(root); removeTree(parent); }
});

test('rejects required module paths replaced by directories', () => {
  const root = fixture();
  try {
    for (const relative of REQUIRED_RC3_STAGING_FILES) {
      const file = path.join(root, relative); rmSync(file); mkdirSync(file);
      assert.throws(() => assertDependencyIntegrity(root), error => error.missing.includes(relative));
      rmSync(file, { recursive: true }); writeFileSync(file, 'synthetic file');
    }
  } finally { removeTree(root); }
});

test('supervisor and worker integrity gates precede transport and profile setup', () => {
  const source = readFileSync(new URL('../scripts/dsh-redis-headless-runner.mjs', import.meta.url), 'utf8');
  const supervisor = source.slice(source.indexOf('async function superviseFinalRun()'), source.indexOf('async function runWorker('));
  const worker = source.slice(source.indexOf('async function runWorker('));
  for (const [body, later] of [[supervisor, 'const ownedRoot ='], [supervisor, 'spawn(tunnelLauncher'], [worker, 'const scopeProbe ='], [worker, 'const tempModules ='], [worker, 'await runProfile(']]) {
    const gate = body.indexOf('assertDependencyIntegrity(dependencyRoot)');
    assert.ok(gate >= 0 && body.indexOf(later) > gate, later);
  }
});
