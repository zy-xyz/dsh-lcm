// ── the temp-home trust policy ──────────────────────────────────────────────
// A test preload creates a throwaway DSH_HOME and deletes it on exit. That delete is
// the dangerous half: if an inherited `DSH_LCM_TEST_HOME_ROOT` were trusted blindly, a
// mis-set environment variable would make the suite remove a directory somebody else
// owns. So the rule is explicit and testable here, and the preload only deletes a root
// it can prove it created.
//
// Pure by design: the filesystem probe is injectable, so the tests exercise every
// branch without touching a real path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Every directory this suite creates starts with this. */
export const TEMP_HOME_PREFIX = "dsh-lcm-test-home-";

/**
 * Is an inherited root one this suite could have created?
 *
 * Four conditions, all of them things an attacker-controlled value would have to
 * forge at once: inside the OS temp directory (not equal to it), a basename carrying
 * our prefix, an existing DIRECTORY, and — checked by the caller, not here — a value
 * this process actually created.
 * @param value - the inherited `DSH_LCM_TEST_HOME_ROOT`.
 * @param options - `{ tmpdir, prefix, stat }`; the last two are for tests.
 * @returns the resolved absolute root, or null when it must not be trusted.
 */
export function trustedInheritedRoot(value, options = {}) {
  if (typeof value !== "string" || value.length === 0) return null;
  const tmpdir = path.resolve(options.tmpdir ?? os.tmpdir());
  const prefix = options.prefix ?? TEMP_HOME_PREFIX;
  const stat = options.stat ?? ((target) => fs.statSync(target));
  const resolved = path.resolve(value);
  // Inside tmpdir, and not tmpdir itself: `/tmp` must never be a root, or the cleanup
  // would be removing directories directly under the shared temp space.
  if (resolved === tmpdir) return null;
  if (!resolved.startsWith(tmpdir + path.sep)) return null;
  if (!path.basename(resolved).startsWith(prefix)) return null;
  try {
    if (!stat(resolved).isDirectory()) return null;
  } catch {
    return null;
  }
  return resolved;
}
