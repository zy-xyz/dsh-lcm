// ── every test process gets a throwaway DSH_HOME ──────────────────────────
// The plugin writes structured logs under `<DSH_HOME>/lcm-logs` and persists its live
// config overlay under `<DSH_HOME>/lcm-live.json`. A test that constructs an engine,
// calls `applyLive`, or exercises a route therefore writes REAL files — and before this
// preload it wrote them into the machine's own `~/.dsh`, which is both a privacy leak
// (test session ids in the operator's profile) and a source of order-dependent tests.
//
// Loaded with `--import` from `npm test`, it runs in the runner AND (through execArgv)
// in every per-file child. Each process gets its OWN directory, created by
// `mkdtempSync` — so it is provably ours — and removes only what it created.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TEMP_HOME_PREFIX, trustedInheritedRoot } from "./temp-home-policy.mjs";

/** An inherited root is used only when the trust policy accepts it AND it exists. */
const inheritedRoot = trustedInheritedRoot(process.env.DSH_LCM_TEST_HOME_ROOT);
/**
 * The root this RUN belongs to.
 *
 * `owned` is what the cleanup keys on: a root this process created may be removed; a
 * root it merely inherited may not, because "the runner created it" is not something
 * this process can verify. A rejected or missing root is replaced with a fresh
 * `mkdtemp`, which is unique to this run by construction.
 */
let root = inheritedRoot;
let owned = false;
if (root === null) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_HOME_PREFIX));
  owned = true;
}
process.env.DSH_LCM_TEST_HOME_ROOT = root;

/**
 * This process's own home, created here so the cleanup owns it.
 *
 * `mkdtemp` rather than `mkdir`: the suffix makes the directory one nobody else can
 * have created, so deleting it can never remove a stranger's files even when the root
 * itself was inherited.
 */
function ownHome(parent) {
  return fs.mkdtempSync(path.join(parent, "p" + process.pid + "-"));
}
let mine;
try {
  mine = ownHome(root);
} catch {
  // An inherited root that exists but is not writable: replace it with our own.
  root = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_HOME_PREFIX));
  owned = true;
  process.env.DSH_LCM_TEST_HOME_ROOT = root;
  mine = ownHome(root);
}

// Unconditionally, and not by inheriting: a shell may export DSH_HOME pointing at the
// operator's real profile, and inheriting that is exactly how test entries ended up in
// ~/.dsh/lcm-logs. A test that wants its own home still just sets it after this runs.
process.env.DSH_HOME = mine;

/** Remove what this process created. Never throws: exit handlers must not. */
function cleanup() {
  try {
    fs.rmSync(mine, { recursive: true, force: true });
    // Only the creator removes the root: a worker that removed it would delete the
    // homes of the workers still running — and, for an inherited root, something this
    // process cannot prove it owns.
    if (owned && process.env.DSH_LCM_TEST_HOME_ROOT === root) fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* a leftover temp directory is not worth a failed run */
  }
}
process.on("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { cleanup(); process.exit(128 + (signal === "SIGINT" ? 2 : 15)); });
}
