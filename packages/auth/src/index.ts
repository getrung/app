/**
 * Rung auth package: public exports.
 *
 * Zero-dependency authentication primitives for the Rung backend:
 * - API keys (generate / hash-at-rest / prefix lookup / revoke / scopes)
 * - wallet challenge-response (nonce issue / expire / single-use, ed25519)
 * - signed session tokens (expiry, revoke list)
 * - token-bucket rate limiter (per key or IP)
 * - constant-time comparison helpers
 *
 * No network access, no persistent storage, no plaintext secrets at rest.
 */
export {
  AuthError,
  type AuthErrorCode,
} from "./errors.ts";
export {
  AuthKeys,
  KEY_SCOPES,
  KEY_SECRET_PREFIX,
  type ApiKeyPublic,
  type AuthKeysOptions,
  type CreatedKey,
  type KeyScope,
} from "./api-keys.ts";
export {
  CHALLENGE_TTL_MS_DEFAULT,
  CHALLENGE_TTL_MS_MAX,
  WalletChallenges,
  buildMessage,
  isValidEd25519PublicKeyHex,
  type IssuedChallenge,
  type VerifiedChallenge,
  type WalletChallengesOptions,
} from "./challenge.ts";
export {
  SESSION_SCOPES,
  SESSION_TTL_MS_MAX,
  SESSION_TTL_MS_MIN,
  Sessions,
  type IssuedSession,
  type SessionClaims,
  type SessionScope,
  type SessionsOptions,
} from "./sessions.ts";
export {
  RateLimiter,
  type BucketSnapshot,
  type RateLimiterOptions,
} from "./rate-limit.ts";
export {
  FakeClock,
  randomId,
  type Clock,
  type IdGenerator,
} from "./clock.ts";
export {
  SECRET_BYTES,
  constantTimeEqualHex,
  buffersEqualConstantTime,
  generateSecret,
  redactSecret,
  sha256Hex,
} from "./util.ts";
