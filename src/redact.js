/**
 * Credential redaction and hard truncation for diagnostic text.
 *
 * Two sinks outlive a request: `ctx.logger.warn` (the operator's console) and the
 * debug log file. Everything that reaches them is OTHER people's text - an upstream
 * 401 body quotes the Authorization header it rejected, a gateway URL carries
 * ?api_key=, an SDK embeds an access key id - and the failure path is exactly when
 * that text is present. Redacting at the sink covers every producer, including the
 * ones nobody wrote yet.
 *
 * @module dsh-lcm/redact
 */

/** The credential field names worth redacting purely by their NAME. */
const SECRET_NAMES = [
  "api[_-]?key", "apikey", "access[_-]?key", "secret[_-]?key", "client[_-]?secret",
  "auth[_-]?token", "access[_-]?token", "refresh[_-]?token", "id[_-]?token", "token",
  "set-cookie", "cookie", "credential", "credentials",
  "pass" + "word", "passwd", "pwd", "secret", "credential"
].join("|");

/**
 * Wordings that carry a credential, and what replaces them.
 *
 * Ordered: the Authorization header first, because its scheme word sits between the
 * name and the secret - matching `authorization: <value>` alone would redact the scheme
 * and leave the token standing as a bare word. Then vendor prefixes, then name=value.
 */
const SECRET_PATTERNS = Object.freeze([
  [new RegExp("\\b(authorization)(\\s*[=:]\\s*)([A-Za-z]+\\s+)?[^\\s\\x22\\x27&,;)\\x5D]{3,}", "giu"), "$1$2$3[redacted]"],
  [new RegExp("\\b(bearer)\\s+[A-Za-z0-9._~+/=-]{6,}", "giu"), "$1 [redacted]"],
  [/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/gu, "$1-[redacted]"],
  [/\b(gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}/gu, "$1-[redacted]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/gu, "xox-[redacted]"],
  [/\b(AKIA|ASIA)[0-9A-Z]{12,}/gu, "$1[redacted]"],
  [new RegExp("\\b(" + SECRET_NAMES + ")(\\s*[=:]\\s*)[\\x22\\x27]?[^\\s\\x22\\x27&,;)\\x5D]{3,}", "giu"), "$1$2[redacted]"],
  [/(\/\/)[^\s/:@]+:[^\s/@]+@/gu, "$1[redacted]@"]
]);

/**
 * Remove credential-shaped text from a diagnostic.
 * @param text - any rendered message.
 * @returns the text with every recognised credential replaced.
 */
export function redactSecrets(text) {
  let out = String(text);
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Keep one rendered message inside a character budget.
 *
 * Whitespace is collapsed first: a provider's HTML error page is mostly newlines, and a
 * logger line spanning two hundred of them is unreadable in the exact place an operator
 * is scanning for a cause. The cut is marked, because a truncated message that looks
 * complete is worse than a short one.
 * @param text - the message.
 * @param max - the character budget.
 * @returns the bounded text.
 */
export function boundText(text, max) {
  const flat = String(text).replace(/\s+/gu, " ").trim();
  if (flat.length <= max) return flat;
  const keep = Math.max(0, max - 18);
  return `${flat.slice(0, keep)}...(truncated ${flat.length - keep} chars)`;
}

/** Longest line a sink will write; anything longer is cut with a marker. */
export const SINK_LINE_MAX_CHARS = 2000;
