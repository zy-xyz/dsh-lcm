#!/usr/bin/env node
// Build a disposable, independent dependency view for the RC3 headless acceptance.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { assertDependencyIntegrity } from './redis-staging-integrity.mjs';

const RC3 = '0.3.0-rc.3';
const PEERS = Object.freeze([
  '@deepseek-ai/dsh-compaction', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-token-meter', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-util-values',
]);

function fail(code, message) { const error = new Error(message); error.code = code; throw error; }
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function packageNamePath(name) {
  if (typeof name !== 'string' || !name || name.startsWith('/') || name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..')) fail('STAGING_PACKAGE_NAME_INVALID', 'Invalid dependency package name');
  return path.join(...name.split('/'));
}
function readPackage(directory, expectedName) {
  let manifest;
  try { manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')); }
  catch { fail('STAGING_PACKAGE_MANIFEST_INVALID', `Missing or invalid package manifest for ${expectedName}`); }
  if (expectedName && manifest.name !== expectedName) fail('STAGING_PACKAGE_NAME_MISMATCH', `Expected package ${expectedName}`);
  return manifest;
}
function assertPlainDirectory(directory) {
  let stat;
  try { stat = lstatSync(directory); } catch { fail('STAGING_SOURCE_MISSING', 'A required staging source is missing'); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('STAGING_SOURCE_UNSAFE', 'A staging source must be a real directory');
  return realpathSync(directory);
}

/** Copy regular files only; exclusions are exact paths relative to the named source root. */
function copyTree(source, destination, { excluded = new Set(), inventory, targetRoot } = {}) {
  const sourceRoot = assertPlainDirectory(source);
  const visit = (from, to, relative) => {
    if (excluded.has(relative)) return;
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) fail('STAGING_SOURCE_SYMLINK', `Symlink in staging source: ${relative || '<root>'}`);
    if (stat.isDirectory()) {
      if (!existsSync(to)) mkdirSync(to, { recursive: true, mode: 0o700 });
      else if (!lstatSync(to).isDirectory() || lstatSync(to).isSymbolicLink()) fail('STAGING_TARGET_COLLISION', `Unsafe destination collision: ${relative}`);
      for (const entry of readdirSync(from).sort()) {
        const child = relative ? `${relative}/${entry}` : entry;
        visit(path.join(from, entry), path.join(to, entry), child);
      }
      return;
    }
    if (!stat.isFile()) fail('STAGING_SOURCE_UNSAFE', `Non-regular file in staging source: ${relative}`);
    if (existsSync(to)) {
      const existing = lstatSync(to);
      if (!existing.isFile() || existing.isSymbolicLink()) fail('STAGING_TARGET_COLLISION', `Unsafe destination collision: ${relative}`);
      const sourceBytes = readFileSync(from), targetBytes = readFileSync(to);
      if (!sourceBytes.equals(targetBytes)) fail('STAGING_PACKAGE_CONFLICT', `Conflicting dependency file: ${relative}`);
      return;
    }
    mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    copyFileSync(from, to);
    const copied = readFileSync(to);
    const sourceBytes = readFileSync(from);
    if (hash(sourceBytes) !== hash(copied)) fail('STAGING_COPY_VERIFY_FAILED', `Copied file verification failed: ${relative}`);
    const targetRelative = path.relative(targetRoot, to).split(path.sep).join('/');
    inventory.set(targetRelative, { path: targetRelative, size: copied.length, sha256: hash(copied) });
  };
  // A root relative of '.' is never filtered; only listed relative paths below are.
  for (const entry of readdirSync(sourceRoot).sort()) visit(path.join(sourceRoot, entry), path.join(destination, entry), entry);
}

function verifyRc3View(dependencyRoot) {
  const dsh = readPackage(path.join(dependencyRoot, '@deepseek-ai', 'dsh'), '@deepseek-ai/dsh');
  if (dsh.version !== RC3) fail('STAGING_DSH_VERSION_MISMATCH', 'DSH dependency source must be RC3');
  for (const name of PEERS) {
    const manifest = readPackage(path.join(dependencyRoot, packageNamePath(name)), name);
    if (manifest.version !== RC3) fail('STAGING_PEER_VERSION_MISMATCH', `RC3 peer version mismatch: ${name}`);
  }
  const redis = readPackage(path.join(dependencyRoot, 'redis'), 'redis');
  const yaml = readPackage(path.join(dependencyRoot, 'yaml'), 'yaml');
  if (!dsh.optionalDependencies?.redis) fail('STAGING_REDIS_NOT_DECLARED', 'RC3 DSH package does not declare optional Redis');
  assertDependencyIntegrity(dependencyRoot);
  return { dshVersion: dsh.version, redisVersion: redis.version, yamlVersion: yaml.version, peers: PEERS.length };
}

export function buildRc3Staging({ sources, destination }) {
  if (!sources || typeof sources !== 'object' || !sources.dsh || !Array.isArray(sources.redisClosure)) fail('STAGING_SOURCES_INVALID', 'Sources manifest must define dsh and redisClosure');
  if (destination && !path.isAbsolute(destination)) fail('STAGING_DESTINATION_INVALID', 'Destination must be absolute');
  const dshSource = path.resolve(sources.dsh.source || '');
  const dshRoot = assertPlainDirectory(dshSource);
  const dshManifest = readPackage(dshRoot, '@deepseek-ai/dsh');
  if (dshManifest.version !== RC3) fail('STAGING_DSH_VERSION_MISMATCH', 'DSH dependency source must be RC3');
  const requestedDestination = destination ? path.resolve(destination) : path.join(tmpdir(), `dsh-lcm-rc3-stage-${randomUUID()}`);
  try { lstatSync(requestedDestination); fail('STAGING_DESTINATION_EXISTS', 'Destination must be a new path'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  mkdirSync(requestedDestination, { recursive: false, mode: 0o700 });
  const rootStat = lstatSync(requestedDestination);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) fail('STAGING_DESTINATION_UNSAFE', 'Destination must be a real directory');
  const stageRoot = realpathSync(requestedDestination);
  const dependencyRoot = path.join(stageRoot, 'node_modules');
  try {
    mkdirSync(path.join(dependencyRoot, '@deepseek-ai'), { recursive: true, mode: 0o700 });
    const inventory = new Map();
    const installModules = path.join(dshRoot, 'node_modules');
    // Exclusions are exact paths relative to each source root; nested yaml/dist/schema/core is copied.
    copyTree(installModules, dependencyRoot, { excluded: new Set(['.bin', '.npmrc', '.yarnrc', '.git', '.package-lock.json']), inventory, targetRoot: dependencyRoot });
    const dshTarget = path.join(dependencyRoot, '@deepseek-ai', 'dsh');
    copyTree(dshRoot, dshTarget, { excluded: new Set(['node_modules', '.git', '.npmrc', '.yarnrc', 'core']), inventory, targetRoot: dependencyRoot });
    for (const item of sources.redisClosure) {
      if (!item || typeof item !== 'object' || !item.name || !item.source || !item.version) fail('STAGING_REDIS_CLOSURE_INVALID', 'Redis dependency closure entry is incomplete');
      const relative = packageNamePath(item.name);
      const sourcePackage = path.resolve(item.source);
      assertPlainDirectory(sourcePackage);
      const manifest = readPackage(sourcePackage, item.name);
      if (manifest.version !== item.version) fail('STAGING_REDIS_CLOSURE_VERSION_MISMATCH', `Redis closure version mismatch: ${item.name}`);
      const target = path.join(dependencyRoot, relative);
      if (existsSync(target)) {
        const current = readPackage(target, item.name);
        if (current.version !== item.version) fail('STAGING_PACKAGE_CONFLICT', `Conflicting dependency version: ${item.name}`);
      }
      copyTree(sourcePackage, target, { excluded: new Set(['.git', '.npmrc', '.yarnrc', 'core']), inventory, targetRoot: dependencyRoot });
    }
    const verified = verifyRc3View(dependencyRoot);
    return { stageRoot, dependencyRoot, files: inventory.size, bytes: [...inventory.values()].reduce((total, file) => total + file.size, 0), inventorySha256: hash(Buffer.from(JSON.stringify([...inventory.values()].sort((a, b) => a.path.localeCompare(b.path))))), ...verified };
  } catch (error) {
    rmSync(stageRoot, { recursive: true, force: true });
    throw error;
  }
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    if (!['--sources', '--destination'].includes(key) || !argv[index + 1]) fail('STAGING_ARGUMENT_INVALID', 'Usage: node scripts/prepare-rc2-staging.mjs --sources <json> [--destination <new-absolute-dir>]');
    values[key] = argv[++index];
  }
  if (!values['--sources']) fail('STAGING_ARGUMENT_INVALID', 'Usage: node scripts/prepare-rc2-staging.mjs --sources <json> [--destination <new-absolute-dir>]');
  return values;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const sourceFile = path.resolve(args['--sources']);
    const sources = JSON.parse(readFileSync(sourceFile, 'utf8'));
    const result = buildRc3Staging({ sources, destination: args['--destination'] });
    process.stdout.write(JSON.stringify({ ...result, copiedNotLinked: true, sourceReadOnly: true }) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ stage: 'staging', code: error.code || 'STAGING_BUILD_FAILED', error: error.message }) + '\n');
    process.exitCode = 1;
  }
}
