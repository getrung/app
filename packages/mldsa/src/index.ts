/**
 * Rung ML-DSA package: public exports.
 *
 * Quantum-safe (NIST FIPS 204, ML-DSA-65) authorization for the check-in /
 * claim layer only. Scope boundary: this protects WHO can authorize a
 * check-in or heir claim — it does not make the rung chain itself
 * post-quantum; chain-level signatures are out of scope here.
 *
 * Zero dependencies; ML-DSA comes from node:crypto (Node 24+, OpenSSL 3.5+).
 * No network access, no persistent storage, no secret material at rest.
 */
export {
  MldsaError,
  type MldsaErrorCode,
} from "./errors.ts";
export {
  MLDSA_PARAMETER_SET,
  MLDSA_PUBLIC_KEY_BYTES,
  MLDSA_SECRET_KEY_BYTES,
  MLDSA_SIGNATURE_BYTES,
  generateMldsaKeyPair,
  exportPublicKeyHex,
  exportSecretKeyHex,
  importPublicKey,
  importSecretKey,
  type MldsaKeyPair,
} from "./keys.ts";
export {
  buildCheckinPayload,
  signCheckin,
  verifyCheckin,
  verifyCheckinWithKey,
  type CheckinPayload,
} from "./checkin.ts";
export {
  MldsaCheckinVerifier,
  type MldsaCheckinVerifierOptions,
} from "./registry.ts";
