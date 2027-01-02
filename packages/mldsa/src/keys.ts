/**
 * ML-DSA (NIST FIPS 204) key handling for Rung check-in authorization.
 *
 * Parameter set: ML-DSA-65 (category 3) — the middle security level, matching
 * the recommendation FIPS 204 gives for general-purpose signatures. Node 24
 * implements ML-DSA natively via `node:crypto` (OpenSSL 3.5+), so this
 * package stays zero-dependency with no bundled crypto.
 *
 * Keys travel as hex of the standard SPKI (public) / PKCS#8 (secret) DER
 * encodings, so any FIPS 204 implementation can consume them. The secret key
 * lives only with the check-in client (wallet/operator side); the server
 * registry holds public keys only.
 */
import crypto from "node:crypto";
import { MldsaError } from "./errors.ts";

/** The single supported FIPS 204 parameter set. */
export const MLDSA_PARAMETER_SET = "ml-dsa-65" as const;

/** Raw ML-DSA-65 public key size in bytes (FIPS 204, category 3). */
export const MLDSA_PUBLIC_KEY_BYTES = 1952;

/** Raw ML-DSA-65 secret key size in bytes (FIPS 204, category 3). */
export const MLDSA_SECRET_KEY_BYTES = 4032;

/** Pure ML-DSA-65 signature size in bytes (FIPS 204, category 3). */
export const MLDSA_SIGNATURE_BYTES = 3309;

export interface MldsaKeyPair {
  /** Hex SPKI DER public key (registered server-side). */
  publicKeyHex: string;
  /** Hex PKCS#8 DER secret key (client side only; never leaves the signer). */
  secretKeyHex: string;
}

/**
 * Generate a fresh ML-DSA-65 keypair.
 *
 * A cryptographically secure RNG backs keygen (node:crypto), so no extra
 * entropy handling is needed here — and none is accepted, so callers cannot
 * weaken generation by passing deterministic "entropy".
 */
export function generateMldsaKeyPair(): MldsaKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync(MLDSA_PARAMETER_SET);
  return {
    publicKeyHex: exportPublicKeyHex(publicKey),
    secretKeyHex: exportSecretKeyHex(privateKey),
  };
}

/** Export an ML-DSA public KeyObject as hex SPKI DER. */
export function exportPublicKeyHex(key: crypto.KeyObject): string {
  assertKeyType(key, "public", "public key");
  return key.export({ format: "der", type: "spki" }).toString("hex");
}

/** Export an ML-DSA secret KeyObject as hex PKCS#8 DER. */
export function exportSecretKeyHex(key: crypto.KeyObject): string {
  assertKeyType(key, "private", "secret key");
  return key.export({ format: "der", type: "pkcs8" }).toString("hex");
}

/**
 * Parse a hex SPKI DER string back into an ML-DSA public KeyObject.
 *
 * Throws {@link MldsaError} with code MALFORMED on any bad input: wrong hex,
 * wrong DER shape, or a valid DER that is not ML-DSA. The type is re-checked
 * after parsing so a caller cannot smuggle in a classical key of the same
 * DER length.
 */
export function importPublicKey(hex: string): crypto.KeyObject {
  const der = hexToBytes(hex, "public key");
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw new MldsaError("MALFORMED", "public key hex is not valid SPKI DER");
  }
  if (key.asymmetricKeyType !== MLDSA_PARAMETER_SET) {
    throw new MldsaError("MALFORMED", "public key is not an ML-DSA key");
  }
  return key;
}

/**
 * Parse a hex PKCS#8 DER string back into an ML-DSA secret KeyObject.
 * Same validation contract as {@link importPublicKey}.
 */
export function importSecretKey(hex: string): crypto.KeyObject {
  const der = hexToBytes(hex, "secret key");
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } catch {
    throw new MldsaError("MALFORMED", "secret key hex is not valid PKCS#8 DER");
  }
  if (key.asymmetricKeyType !== MLDSA_PARAMETER_SET) {
    throw new MldsaError("MALFORMED", "secret key is not an ML-DSA key");
  }
  return key;
}

/**
 * Parse strict lowercase-or-mixed hex into bytes with a typed error.
 * Uppercase hex is accepted (keys are often rendered uppercased); anything
 * that is not clean hex is MALFORMED, never silently truncated.
 */
function hexToBytes(hex: string, what: string): Buffer {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0) {
    throw new MldsaError("MALFORMED", `${what} hex must be a non-empty even-length string`);
  }
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    throw new MldsaError("MALFORMED", `${what} hex contains non-hex characters`);
  }
  return Buffer.from(hex, "hex");
}

function assertKeyType(
  key: crypto.KeyObject,
  expected: "public" | "private",
  label: string,
): void {
  if (key.type !== expected) {
    throw new MldsaError("MALFORMED", `${label} must be ${expected === "public" ? "a public" : "a private"} key`);
  }
  if (key.asymmetricKeyType !== MLDSA_PARAMETER_SET) {
    throw new MldsaError("MALFORMED", `${label} must be an ${MLDSA_PARAMETER_SET} key`);
  }
}
