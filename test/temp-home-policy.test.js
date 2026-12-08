// ── the temp-home trust boundary ───────────────────────────────────────────
// The preload deletes a directory on exit. Everything here is about making sure the
// directory it deletes is one it created: an inherited root is only used when it is
// inside the OS temp directory, carries this suite's prefix, and is really a
// directory — and even then the ROOT is never removed by a process that merely
// inherited it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { TEMP_HOME_PREFIX, trustedInheritedRoot } from "./temp-home-policy.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = path.resolve(os.tmpdir());
/** A stat stand-in: every path in these cases is virtual, nothing touches the disk. */
const dir = () => ({ isDirectory: () => true });
const file = () => ({ isDirectory: () => false });
const missing = () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); };

test("a root this suite could have created is accepted", () => {
  const candidate = path.join(TMP, TEMP_HOME_PREFIX + "abc123");
  assert.equal(trustedInheritedRoot(candidate, { tmpdir: TMP, stat: dir }), candidate);
});

test("the temp directory itself is never a root", () => {
  assert.equal(trustedInheritedRoot(TMP, { tmpdir: TMP, stat: dir }), null);
  assert.equal(trustedInheritedRoot(TMP + path.sep, { tmpdir: TMP, stat: dir }), null);
});

test("a path outside the temp directory is refused", () => {
  for (const hostile of ["/etc", "/home/agent/.dsh", path.join(TMP, "..", "etc")]) {
    assert.equal(trustedInheritedRoot(hostile, { tmpdir: TMP, stat: dir }), null, "must refuse " + hostile);
  }
});

test("a temp path without the suite prefix is refused", () => {
  assert.equal(trustedInheritedRoot(path.join(TMP, "somebody-elses-dir"), { tmpdir: TMP, stat: dir }), null);
  // Traversal that normalizes OUT of the prefix is refused too: the check runs on the
  // RESOLVED path, not on the string that was handed in.
  assert.equal(trustedInheritedRoot(path.join(TMP, TEMP_HOME_PREFIX + "..", "evil"), { tmpdir: TMP, stat: dir }), null);
});

test("a root that is not an existing directory is refused", () => {
  const candidate = path.join(TMP, TEMP_HOME_PREFIX + "gone");
  assert.equal(trustedInheritedRoot(candidate, { tmpdir: TMP, stat: file }), null);
  assert.equal(trustedInheritedRoot(candidate, { tmpdir: TMP, stat: missing }), null);
  assert.equal(trustedInheritedRoot(candidate, { tmpdir: TMP, stat: () => { throw new Error("EPERM"); } }), null);
});

test("a non-string is refused instead of being coerced", () => {
  for (const value of [undefined, null, "", 42, {}, []]) {
    assert.equal(trustedInheritedRoot(value, { tmpdir: TMP, stat: dir }), null);
  }
});

test("the preload trusts the policy and only removes a root it created", () => {
  // Source contract: the two properties the runtime depends on, pinned where a
  // refactor would have to see them.
  const source = fs.readFileSync(path.join(ROOT, "test", "setup-temp-home.mjs"), "utf8");
  assert.match(source, /trustedInheritedRoot\(process\.env\.DSH_LCM_TEST_HOME_ROOT\)/u, "the inherited root goes through the policy");
  const removals = source.split("\n").filter((line) => line.includes("rmSync(root"));
  assert.equal(removals.length, 1, "one place removes a root, got " + removals.length);
  assert.ok(removals[0].includes("if (owned &&"), "and it is gated on ownership: " + removals[0].trim());
  assert.match(source, /mkdtempSync\(path\.join\(parent, "p" \+ process\.pid/u, "the per-process home is created by us, not adopted");
});

test("a hostile inherited root is replaced, not used", () => {
  // Behavioral, and it never writes near the hostile path: the child only PRINTS what
  // it decided. /etc is chosen because it is never a temp home and is not writable here.
  const preload = path.join(ROOT, "test", "setup-temp-home.mjs");
  const script = "process.stdout.write(JSON.stringify({home:process.env.DSH_HOME,root:process.env.DSH_LCM_TEST_HOME_ROOT}))";
  const out = execFileSync(process.execPath, ["--import", preload, "-e", script], {
    env: { ...process.env, DSH_LCM_TEST_HOME_ROOT: "/etc" },
    encoding: "utf8"
  }).trim();
  const decided = JSON.parse(out);
  assert.equal(decided.root.startsWith(TMP + path.sep), true, "the root is a fresh temp directory, got " + decided.root);
  assert.equal(path.basename(decided.root).startsWith(TEMP_HOME_PREFIX), true);
  assert.equal(decided.home.startsWith(decided.root + path.sep), true, "the home lives under that root");
  assert.notEqual(decided.root, "/etc", "/etc must never be adopted");
});
