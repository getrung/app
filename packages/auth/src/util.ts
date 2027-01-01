/**
 * Shared secret-handling primitives for the Rung auth package.
 *
 * Rules enforced here and everywhere in this package:
 * - At rest, only sha256 digests of API keys and session tokens are stored.
 * - Generation uses node:crypto CSPRNG only (no Math.random anywhere).
 * - Comparisons use `timingSafeEqual` on fixed-length digests (never on
 *   attacker-controlled variable-length input directly).
 * - Redaction: any string handed to logs/reports goes through
 *   {@link redactSecret}, which keeps only a short prefix.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Byte length of freshly generated key/token secrets. */
export const SECRET_BYTES = 32;

/** Prefix of a generated secret, exposed for prefix lookup / display. */
export const SECRET_PREFIX_CHARS = 12;

/** Length of the hex-encoded secret (64 chars for 32 bytes). */
export const SECRET_HEX_LENGTH = SECRET_BYTES * 2;

/** Never-log marker substituted for any secret material. */
const REDACTED = "[redacted]";

/**
 * Generate a cryptographically random secret, hex-encoded.
 *
 * Returns the raw secret (to be shown once to the caller) plus its sha256
 * digest and display prefix for storage.
 */
export function generateSecret(): { secret: string; hash: string; prefix: string } {
  const secret = randomBytes(SECRET_BYTES).toString("hex");
  return { secret, hash: sha256Hex(secret), prefix: secret.slice(0, SECRET_PREFIX_CHARS) };
}

/** sha256 of a UTF-8 string, hex-encoded. Used for all at-rest digests. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Constant-time comparison of two hex strings of equal declared length.
 *
 * `timingSafeEqual` throws on length mismatch (itself a timing leak), so both
 * sides are first hashed to fixed 32-byte digests. Comparing digests is
 * constant time and collision-safe for our purposes.
 */
export function constantTimeEqualHex(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }
  // Hash both sides to fixed 32-byte digests: timingSafeEqual requires equal
  // lengths, and comparing digest buffers keeps the work constant regardless
  // of how long the inputs are or whether they are even valid hex.
  return timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

/** sha256 digest of a string as a 32-byte buffer. */
function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Compile-time-checked convenience wrapper over timingSafeEqual (buffers). */
export function buffersEqualConstantTime(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    // Same total work as a same-length compare would do for this length.
    return timingSafeEqual(a, a) && false;
  }
  return timingSafeEqual(a, b);
}

/**
 * Redact a possibly-secret string for logs: keep a fixed 4-char prefix plus
 * an ellipsis, or the literal "[redacted]" for empty/short values.
 */
export function redactSecret(value: string | undefined | null): string {
  if (typeof value !== "string" || value.length < SECRET_PREFIX_CHARS) {
    return REDACTED;
  }
  return `${value.slice(0, 4)}…`;
}
