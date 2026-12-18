import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

// The one YAML package verified in the canonical installed DSH dependency tree (t46/t50).
export const SUPPORTED_YAML_VERSION = '2.9.1';
export const TRUSTED_YAML_SHA256 = Object.freeze({
  'package.json': '1c6441703d8204a23ded0d37ddf57c3b69d821dc392f20852d1f605bb9b8861c',
  'dist/index.js': '2d58984e0ae80de4acbd8f009fab332f5ce77d9e1a5f138a3058a0ada6567fb9',
  'dist/schema/tags.js': 'dba2f42d4dbe8cc8b13f662fd97d253da2da5567e71c47115305efede5a888f2',
  'dist/schema/core/bool.js': '9fa696b1efc38cf8c73a398f30d9f9841658aa5afd0b7a6b0822947c3991ba7a',
  'dist/schema/core/float.js': '139e3964f0e626ad3741500faf51d855ff98eafa2d9e7523cac06260e4515382',
  'dist/schema/core/int.js': 'f0e474254f6877d5dd23bb57017980931ab333a7eaa3d33872247a80d11f754d',
  'dist/schema/core/schema.js': '481d7c64817b40090d519fb65bd83730dadd4c6baec1440b9bf85d29e52c046e',
});

// Fail before profile creation if the staged YAML is truncated, redirected, or changed.
export const REQUIRED_RC3_STAGING_FILES = Object.freeze([
  'yaml/package.json',
  'yaml/dist/index.js',
  'yaml/dist/schema/tags.js',
  'yaml/dist/schema/core/bool.js',
  'yaml/dist/schema/core/float.js',
  'yaml/dist/schema/core/int.js',
  'yaml/dist/schema/core/schema.js',
]);

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

export function assertDependencyIntegrity(dependencyRoot) {
  const root = path.resolve(dependencyRoot);
  const missing = [];
  let realRoot;
  try {
    const rootStat = lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('invalid root');
    realRoot = realpathSync(root);
  } catch {
    throw stagingError(['<root>']);
  }

  for (const relative of REQUIRED_RC3_STAGING_FILES) {
    if (!isRegularContainedFile(root, realRoot, relative)) missing.push(relative);
  }
  if (missing.length) throw stagingError(missing);

  let manifest;
  try { manifest = JSON.parse(readFileSync(path.join(root, 'yaml/package.json'), 'utf8')); }
  catch { throw provenanceError(['yaml/package.json']); }
  if (manifest.name !== 'yaml' || manifest.version !== SUPPORTED_YAML_VERSION) throw provenanceError(['yaml/package.json']);

  const mismatched = [];
  for (const [relative, expected] of Object.entries(TRUSTED_YAML_SHA256)) {
    const fullRelative = `yaml/${relative}`;
    if (!isRegularContainedFile(root, realRoot, fullRelative)) { mismatched.push(fullRelative); continue; }
    try {
      if (hash(readFileSync(path.join(root, fullRelative))) !== expected) mismatched.push(fullRelative);
    } catch { mismatched.push(fullRelative); }
  }
  if (mismatched.length) throw provenanceError(mismatched);
  return { checked: REQUIRED_RC3_STAGING_FILES.length, yamlVersion: manifest.version, yamlSha256: { ...TRUSTED_YAML_SHA256 } };
}

function isRegularContainedFile(root, realRoot, relative) {
  const parts = relative.split('/');
  let cursor = root;
  for (let index = 0; index < parts.length; index++) {
    cursor = path.join(cursor, parts[index]);
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) return false;
      if (index < parts.length - 1 && !stat.isDirectory()) return false;
      if (index === parts.length - 1 && !stat.isFile()) return false;
      if (!isContained(realRoot, realpathSync(cursor))) return false;
    } catch { return false; }
  }
  return true;
}

function stagingError(missing) {
  const error = new Error('RC3 dependency staging incomplete: unsafe or missing required module files (' + missing.join(', ') + ')');
  error.code = 'DSH_RC3_STAGING_INCOMPLETE';
  error.missing = missing;
  return error;
}
function provenanceError(mismatch) {
  const error = new Error('RC3 YAML provenance does not match the supported canonical manifest (' + mismatch.join(', ') + ')');
  error.code = 'DSH_RC3_STAGING_PROVENANCE_INVALID';
  error.mismatch = mismatch;
  return error;
}
