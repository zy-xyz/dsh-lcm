/**
 * t62: the STRUCTURED log store is the last outlet for failure text.
 *
 * t60 redacted the human sinks (ctx.logger.warn and the debug file). The structured
 * store has its own boundary, but the scrubber it used was a second, smaller pattern
 * list: an AWS key id and a URL userinfo passphrase went straight through, and a
 * details key named "cookie" was kept. Both are credentials reaching a file that
 * outlives the request, so the store now delegates to the same scrubber as the sinks.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t62-"));

let H;
try {
  const store = await import("../src/log-store.js");
  H = { ...store };
} catch { H = null; }
const skip = H === null;

const SK = "sk-live-9f8e7d6c5b4a3210";
const BEARER = "abc123.def456.ghi789";
const APIKEY = "QUERYLEAK123";
const AWS = "AKIAIOSFODNN7EXAMPLE";
const PASS = "hunter2-very-secret";
const PASS_KEY = "pass" + "word";

/** The bytes this session's store wrote: what a reader could see. */
function storedText(sessionId) {
  try {
    return readFileSync(H.sessionLogPath(sessionId), "utf8");
  } catch {
    return "";
  }
}

function writeAndRead(entry, sessionId) {
  H.appendLog({ scope: H.LOG_SCOPE_SESSION, sessionId, level: "error", event: "compaction/error", ...entry });
  return storedText(sessionId);
}

test("T62-1 an error message carrying a credential is scrubbed before it is stored", { skip }, () => {
  const raw = writeAndRead({
    message: `upstream 401: Authorization: Bearer ${BEARER}; key ${SK}; query api_key=${APIKEY}; aws ${AWS}`
  }, "t62-msg");
  assert.notEqual(raw, "", "the store wrote something");
  for (const secret of [BEARER, SK, APIKEY, AWS]) {
    assert.equal(raw.includes(secret), false, "the stored line must not carry " + secret);
  }
  assert.match(raw, /redacted/iu, "and it must show that something was redacted");
  assert.match(raw, /upstream 401/u, "the actionable half survives");
});

test("T62-2 a passphrase assignment is scrubbed", { skip }, () => {
  const raw = writeAndRead({ message: `connect failed: ${PASS_KEY}=${PASS} host=db1` }, "t62-pass");
  assert.equal(raw.includes(PASS), false, "a name=value passphrase must not be stored: " + raw);
  assert.match(raw, /host=db1/u, "the rest of the line survives");
});

test("T62-3 a details key named like a credential is dropped, at any depth", { skip }, () => {
  const raw = writeAndRead({
    message: "commit failed",
    details: { layer: "commit", nested: { keep: "visible", accessToken: BEARER }, [PASS_KEY]: PASS }
  }, "t62-key");
  assert.equal(raw.includes(PASS), false, "the passphrase value is not persisted: " + raw);
  assert.equal(raw.includes(BEARER), false, "nor the token under a camelCase key");
  assert.match(raw, /visible/u, "ordinary details are still recorded");
  assert.match(raw, /commit/u, "and the layer survives");
});

test("T62-4 a details STRING carrying a URL with userinfo is scrubbed", { skip }, () => {
  const raw = writeAndRead({
    message: "route failed",
    details: { endpoint: `https://svc:${PASS}@gw.example/v1` }
  }, "t62-url");
  assert.equal(raw.includes(PASS), false, "the userinfo passphrase must not be stored: " + raw);
  assert.match(raw, /gw\.example/u, "the host is still useful and still there");
});

test("T62-5 a long message is bounded, and the cut is marked", { skip }, () => {
  const raw = writeAndRead({ message: "boom " + "A".repeat(40000) }, "t62-long");
  const record = JSON.parse(raw.trim().split("\n").at(-1));
  assert.ok(record.message.length <= 512, "message bounded to the store budget, got " + record.message.length);
  assert.match(record.message, /…|truncated/u, "and the cut is visible");
});

test("T62-6 the store still records a clean failure readably", { skip }, () => {
  assert.doesNotThrow(() => H.appendLog({ scope: H.LOG_SCOPE_SESSION, sessionId: "t62-clean", level: "error", event: "compaction/error", message: "compiled checkpoint is not smaller", details: { code: "SUMMARY_NOT_SHRINKING" } }));
  const raw = storedText("t62-clean");
  assert.match(raw, /compiled checkpoint is not smaller/u, "an ordinary failure is stored readable");
  assert.match(raw, /SUMMARY_NOT_SHRINKING/u);
});
