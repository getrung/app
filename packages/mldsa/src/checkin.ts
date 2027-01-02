/**
 * Sign and verify a check-in authorization payload with ML-DSA (FIPS 204).
 *
 * A check-in is an owner's "I'm alive" action that closes rungs and re-funds
 * a ladder. This module authorizes exactly that decision: the holder of the
 * owner's ML-DSA secret signs a canonical payload binding EVERY field the
 * server acts on (ladder, rung index, actor, block height), and the server
 * verifies it against a registered public key before mutating any state.
 *
 * Canonical payload (deterministic, covered byte-for-byte by the signature):
 *   `rung-checkin/v1 mldsa65 ladder:<id> rung:<index> actor:<actor> height:<height>`
 *
 * Every field is inside the signed bytes, so none of them can be swapped
 * post-signature: a signature for rung 2 cannot be replayed for rung 3, a
 * signature at height 100 cannot be replayed claiming height 200, and an
 * owner signature cannot be reused by the heir (the actor is bound too).
 *
 * Signatures are pure ML-DSA (no external pre-hashing), matching FIPS 204
 * §5.4 "Pure ML-DSA.Sign". Verification is constant-work where the library
 * allows it; a failed verify returns/throws a typed failure without any
 * timing-dependent branching on the payload bytes.
 */
import crypto from "node:crypto";
import { MldsaError } from "./errors.ts";
import { importPublicKey, importSecretKey } from "./keys.ts";

/** The fields a check-in signature binds. */
export interface CheckinPayload {
  /** Ladder identifier (must match the ladder being checked in). */
  ladderId: string;
  /** Rung index the signature authorizes closing. */
  index: number;
  /** Which role is acting: "owner" (check-in) or "heir" (recovery). */
  actor: "owner" | "heir";
  /** Block height the check-in is asserted at. */
  height: number;
}

/** Build the deterministic canonical payload string. */
export function buildCheckinPayload(payload: CheckinPayload): string {
  assertPayloadShape(payload);
  return (
    `rung-checkin/v1 mldsa65 ladder:${payload.ladderId} ` +
    `rung:${payload.index} actor:${payload.actor} height:${payload.height}`
  );
}

/**
 * Sign a check-in payload with an ML-DSA secret key.
 *
 * @param secretKeyHex hex PKCS#8 DER of the ML-DSA-65 secret key.
 * @returns base64 (standard alphabet, padded) of the 3309-byte signature.
 */
export function signCheckin(payload: CheckinPayload, secretKeyHex: string): string {
  const message = buildCheckinPayload(payload);
  const key = importSecretKey(secretKeyHex);
  return crypto.sign(null, Buffer.from(message, "utf8"), key).toString("base64");
}

/**
 * Verify a check-in signature against a registered ML-DSA public key.
 *
 * @returns true when the signature is valid for this exact payload.
 *   MALFORMED errors are thrown for caller bugs (bad encodings); a
 *   well-formed but invalid signature (tampered payload, wrong key, forged
 *   or classical signature) is a `false`, never an exception.
 */
export function verifyCheckin(
  payload: CheckinPayload,
  publicKeyHex: string,
  signatureBase64: string,
): boolean {
  return verifyCheckinWithKey(payload, importPublicKey(publicKeyHex), signatureBase64);
}

/**
 * Verify against an already-parsed ML-DSA public KeyObject (server-side
 * registries keep parsed keys; this avoids re-parsing on every request).
 * Same outcome contract as {@link verifyCheckin}.
 */
export function verifyCheckinWithKey(
  payload: CheckinPayload,
  publicKey: crypto.KeyObject,
  signatureBase64: string,
): boolean {
  const message = buildCheckinPayload(payload);
  const signature = base64ToBytes(signatureBase64);
  return crypto.verify(null, Buffer.from(message, "utf8"), publicKey, signature);
}

/** Same checks as the canonical builder, without building the string. */
function assertPayloadShape(payload: CheckinPayload): void {
  if (payload === null || typeof payload !== "object") {
    throw new MldsaError("MALFORMED", "payload must be an object");
  }
  if (typeof payload.ladderId !== "string" || payload.ladderId.length === 0 || payload.ladderId.length > 128) {
    throw new MldsaError("MALFORMED", "ladderId must be 1-128 chars");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(payload.ladderId)) {
    throw new MldsaError("MALFORMED", "ladderId must be url-safe");
  }
  if (!Number.isSafeInteger(payload.index) || payload.index < 0) {
    throw new MldsaError("MALFORMED", "index must be a non-negative integer");
  }
  if (payload.actor !== "owner" && payload.actor !== "heir") {
    throw new MldsaError("MALFORMED", 'actor must be "owner" or "heir"');
  }
  if (!Number.isSafeInteger(payload.height) || payload.height < 0) {
    throw new MldsaError("MALFORMED", "height must be a non-negative integer");
  }
}

/**
 * Standard base64 shape with RFC 4648 §4 final-quantum validation: the
 * length minus padding must be 2, 3 or 4 mod 4, and padding may only
 * complete the final quantum ("A", "AAAA=" etc. are rejected even though
 * Node's decoder would tolerate them). Valid unpadded encodings are
 * accepted.
 */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function isValidBase64Signature(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || !BASE64_RE.test(value)) {
    return false;
  }
  const padding = value.length - value.replace(/=+$/, "").length;
  const dataLen = value.length - padding;
  const finalQuantum = dataLen % 4;
  // 0 mod 4 with padding, 1 mod 4 (impossible), or padding that does not
  // exactly complete the final quantum are all invalid.
  if (padding > 0 && (finalQuantum === 0 || finalQuantum === 1)) {
    return false;
  }
  if (padding > 1 && finalQuantum !== 2) {
    return false; // "=="" only legal after a 2-char final quantum
  }
  if (finalQuantum === 1) {
    return false; // a 1-char trailing quantum can never be valid
  }
  return true;
}

function base64ToBytes(value: string): Buffer {
  if (!isValidBase64Signature(value)) {
    throw new MldsaError("MALFORMED", "signature must be base64");
  }
  return Buffer.from(value, "base64");
}
