/**
 * Secret/PII redaction for structured logs.
 *
 * Redaction happens on VALUES, never on structure: keys marked sensitive
 * have their values replaced by "[REDACTED]", and string values anywhere in
 * a payload that match a secret/PII pattern are masked. Nothing is dropped
 * silently — the key remains present with a redacted value so log consumers
 * can see that a field existed.
 *
 * Two layers:
 *   1. Key-based: exact keys (case-insensitive) and key SUFFIXES such as
 *      "authorization", "password", "seedPhrase". Nested keys match too
 *      ("request.headers.authorization").
 *   2. Pattern-based: bearer tokens, NOID seed phrases and address-like
 *      key material inside string values.
 *
 * Pure functions. No I/O.
 */
import { OpsError } from "./errors.ts";

/** Replacement token written for every redacted value. */
export const REDACTED = "[REDACTED]";

/**
 * Keys whose values are ALWAYS redacted, matched case-insensitively on the
 * LAST dot-separated segment of a key path (so "headers.Authorization"
 * matches "authorization"), in hyphen, underscore, snake_case and camelCase
 * spellings ("refresh-token", "refresh_token", "refreshToken" all match;
 * matching is whole-name after flattening, so "authenticatedRungs" does not
 * match "token"). Extendable per-logger via extra keys.
 */
export const SENSITIVE_KEY_NAMES: readonly string[] = [
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "cookie",
  "set-cookie",
  "password",
  "passphrase",
  "secret",
  "api-key",
  "apikey",
  "x-api-key",
  "token",
  "access-token",
  "refresh-token",
  "id-token",
  "bearer",
  "credential",
  "credentials",
  "private-key",
  "seed",
  "seed-phrase",
  "seedphrase",
  "mnemonic",
  "recovery-phrase",
  "wallet-seed",
  "privatekey",
  "auth",
];

/**
 * Keys that commonly carry PII and are redacted by default. These are
 * conservative: an operator can pass `piiKeys: []` to keep them, but the
 * default errs toward redacting.
 */
export const PII_KEY_NAMES: readonly string[] = [
  "email",
  "email-address",
  "phone",
  "phone-number",
  "tax-id",
  "national-id",
  "street-address",
  "home-address",
  "full-name",
  "social-security-number",
];

/**
 * Value patterns redacted even when the key is innocuous. Each is written
 * as a global regex; matches are replaced by [REDACTED].
 */
export const SENSITIVE_VALUE_PATTERNS: readonly { name: string; re: RegExp }[] = [
  // Bearer / token schemes ("Bearer xyz...", "Basic xyz...", "Digest xyz...").
  { name: "credential-scheme", re: /\b(?:Bearer|Basic|Digest|token)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi },
  // Key material: long hex or base64url blobs (>= 24 chars, no spaces),
  // filtered by looksLikeKeyMaterial so prose is kept.
  { name: "key-material", re: /\b[A-Za-z0-9+/=_-]{24,}\b/g },
];

/**
 * Seed phrases are 12/24 whitespace-separated BIP39-like words. Detecting
 * one inside free prose is inherently ambiguous — any 12-word lowercase
 * run qualifies, including ordinary sentences — so the value rule is
 * deliberately NARROW: the whole string value must BE the word run after
 * whitespace normalization (a seed phrase pasted into a log field, with
 * spaces OR newlines between words). Prose that surrounds a seed is still
 * caught by key-based redaction (memo/seed/phrase keys) or by an
 * operator-supplied extra key; a sentence like "the owner collected every
 * rung before expiry" must never be mangled.
 */
const SEED_WORD_RE = /^[a-z]{3,8}(?:[\s]+[a-z]{3,8}){11,}$/;

/** Result of redacting one value. */
export interface RedactionResult {
  /** The redacted copy (same shape, sensitive values replaced). */
  readonly value: unknown;
  /** Number of values replaced. */
  readonly redactions: number;
  /** Names of the rules that fired (deduplicated, first-seen order). */
  readonly rules: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalize a key's last path segment for case-insensitive matching. */
function normalizeKey(key: string): string {
  const last = key.split(".").pop() ?? key;
  // Header-style keys use hyphens; config-style keys use camelCase. Compare
  // on both hyphen/underscore-stripped lowercase forms.
  return last.toLowerCase().replace(/[_\s]+/g, "-");
}

/** The flattened form (hyphens/underscores removed) used for camelCase probes. */
function flatKey(key: string): string {
  return normalizeKey(key).replace(/-/g, "");
}

function isSensitiveKey(key: string, extra: ReadonlySet<string>): boolean {
  const norm = normalizeKey(key);
  if (SENSITIVE_KEY_NAMES.includes(norm) || PII_KEY_NAMES.includes(norm)) {
    return true;
  }
  // camelCase forms like seedPhrase, privateKey or refreshToken normalize
  // to nothing comparable directly, so also match on the flattened form of
  // every built-in list entry (refresh-token -> refreshtoken).
  const flat = flatKey(key);
  if (
    SENSITIVE_KEY_NAMES.some((name) => name.replace(/-/g, "") === flat) ||
    PII_KEY_NAMES.some((name) => name.replace(/-/g, "") === flat)
  ) {
    return true;
  }
  return extra.has(flat);
}

/** Build the extra-key set from user-supplied names (validated, lowercased). */
function extraKeySet(extraKeys: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const raw of extraKeys) {
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new OpsError("INVALID_OPS_CONFIG", "extra redact keys must be non-empty strings");
    }
    set.add(flatKey(raw));
  }
  return set;
}

/** True when a run of characters looks like key material, not prose. */
function looksLikeKeyMaterial(candidate: string): boolean {
  // Prose words contain no digits; key material (hex, base64url) almost
  // always mixes digits with letters. Require both to fire, so long
  // underscored identifiers such as refundable_payment_terms are kept.
  const hasLetter = /[A-Za-z]/.test(candidate);
  const hasDigit = /[0-9]/.test(candidate);
  return hasLetter && hasDigit;
}

/**
 * Mask pattern matches inside one string value. Returns the (possibly
 * unchanged) string plus the rule names that fired. The credential-scheme
 * and key-material rules replace each match with [REDACTED]; the
 * key-material rule fires only on digit+letter runs of 24+ characters
 * (hex/base64url blobs), never on plain prose or bare identifiers.
 */
function maskString(text: string): { value: string; rules: string[] } {
  let out = text;
  const rules: string[] = [];
  for (const { name, re } of SENSITIVE_VALUE_PATTERNS) {
    let fired = false;
    const masked = out.replace(re, (match) => {
      if (name === "key-material" && !looksLikeKeyMaterial(match)) {
        // Keep prose-like runs untouched.
        return match;
      }
      fired = true;
      return REDACTED;
    });
    if (fired) {
      rules.push(name);
      out = masked;
    }
  }
  // The seed rule applies to the WHOLE value after whitespace
  // normalization, so newline-separated 12-word phrases are caught the
  // same as space-separated ones.
  const collapsed = out.replace(/\s+/g, " ").trim();
  if (SEED_WORD_RE.test(collapsed)) {
    rules.push("seed-phrase");
    out = REDACTED;
  }
  return { value: out, rules };
}

/**
 * Redact a log payload (arbitrary JSON-serializable value).
 *
 * - Sensitive-keyed properties get `[REDACTED]` values (deep objects under
 *   a sensitive key are replaced whole, not recursed).
 * - String values anywhere are pattern-masked (bearer tokens, long key
 *   material, seed phrases).
 * - Arrays and nested objects are recursed; the returned structure shares
 *   nothing with the input.
 *
 * Throws OpsError (INVALID_OPS_CONFIG) on non-string extra keys; it never
 * throws on ordinary data — malformed data is redacted best-effort.
 */
export function redactValue(
  input: unknown,
  options: { extraKeys?: readonly string[]; maxDepth?: number } = {},
): RedactionResult {
  const extra = extraKeySet(options.extraKeys ?? []);
  const maxDepth = options.maxDepth ?? 16;
  let count = 0;
  const rulesSeen: string[] = [];
  const markRule = (name: string): void => {
    if (!rulesSeen.includes(name)) {
      rulesSeen.push(name);
    }
  };

  const walk = (value: unknown, depth: number): unknown => {
    if (depth > maxDepth) {
      // Deeper than any sane payload: fail closed rather than emit. This
      // IS a redaction — count it and tag it so the record is marked and
      // the caller can tell why content vanished.
      count += 1;
      markRule("depth-limit");
      return REDACTED;
    }
    if (typeof value === "string") {
      const { value: masked, rules } = maskString(value);
      for (const r of rules) {
        markRule(r);
      }
      if (rules.length > 0) {
        count += 1;
      }
      return masked;
    }
    if (typeof value === "function") {
      // A bare function value would survive JSON.stringify's inspection of
      // toJSON hooks and re-run inside the sink's serializer. Non-plain
      // values never reach the log as code.
      count += 1;
      markRule("callable");
      return REDACTED;
    }
    if (Array.isArray(value)) {
      // Copy into a FRESH plain array. Array subclasses inherit toJSON and
      // subclass map() re-allocates the subclass (Species), so value.map
      // would hand the sink a live serializer hook after redaction.
      const out: unknown[] = [];
      for (const item of value) {
        out.push(walk(item, depth + 1));
      }
      return out;
    }
    if (value instanceof Date) {
      // A Date is JSON-serializable via toISOString; Object.entries would
      // silently destroy it to {}. Preserve its JSON representation, and
      // pattern-mask the rendered string like any other value. An invalid
      // Date (NaN) throws from toISOString, but JSON.stringify serializes
      // it to null — follow JSON semantics instead of throwing.
      if (Number.isNaN(value.getTime())) {
        count += 1;
        markRule("invalid-date");
        return null;
      }
      const iso = value.toISOString();
      const { value: masked, rules } = maskString(iso);
      for (const r of rules) {
        markRule(r);
      }
      return masked;
    }
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value)) {
        if (isSensitiveKey(key, extra)) {
          out[key] = REDACTED;
          count += 1;
          markRule("sensitive-key");
          continue;
        }
        if (key === "toJSON" && typeof val === "function") {
          // JSON.stringify calls any surviving toJSON during serialization,
          // which would let an application serializer emit arbitrary (and
          // unredacted) content into the sink after redaction. Replace the
          // hook with a plain marker before anything is serialized.
          out[key] = REDACTED;
          count += 1;
          markRule("tojson-hook");
          continue;
        }
        out[key] = walk(val, depth + 1);
      }
      return out;
    }
    return value;
  };

  const value = walk(input, 0);
  return { value, redactions: count, rules: rulesSeen };
}

/** True when a value still contains an obviously sensitive pattern. */
export function containsSensitivePattern(text: string): boolean {
  // Same seed detection as maskString: whole-value word run after
  // whitespace normalization (spaces or newlines between words).
  if (SEED_WORD_RE.test(text.replace(/\s+/g, " ").trim())) {
    return true;
  }
  return SENSITIVE_VALUE_PATTERNS.some(({ re }) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}
