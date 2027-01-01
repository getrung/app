/**
 * Wallet challenge-response authentication for the Rung auth package.
 *
 * Flow:
 *  1. Caller presents a wallet address; the server issues a nonce challenge
 *     bound to that address, valid for a bounded lifetime.
 *  2. The caller signs the exact challenge message with the wallet's ed25519
 *     key and returns the signature.
 *  3. Verification is single-use: the first successful (or failed-with-
 *     consumed-attempt) verification consumes the nonce; a replayed nonce is
 *     rejected even with a valid signature.
 *
 * Signing happens on the client. This package never holds private keys and
 * never signs anything — it only verifies public-key signatures over a
 * message it itself produced (so no arbitrary-message signing oracle).
 *
 * Challenge format (deterministic, covered byte-for-byte by the signature):
 *   `rung-auth/v1 challenge <address> nonce:<nonce> expires:<epochMs>`
 */
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { AuthError } from "./errors.ts";
import { constantTimeEqualHex } from "./util.ts";
import { randomId, type Clock, type IdGenerator } from "./clock.ts";

/** A pending challenge as the store keeps it. */
interface ChallengeRecord {
  address: string;
  nonce: string;
  message: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

/** What {@link WalletChallenges.issue} returns. */
export interface IssuedChallenge {
  /** Opaque challenge id used for verification calls (safe to expose). */
  challengeId: string;
  /** The exact message the wallet must sign. */
  message: string;
  /** The raw nonce, embedded in the message (public by construction). */
  nonce: string;
  /** Absolute expiry in ms since epoch. */
  expiresAtMs: number;
}

/** What {@link WalletChallenges.verify} returns on success. */
export interface VerifiedChallenge {
  address: string;
  challengeId: string;
  verifiedAtMs: number;
}

/** Limits and defaults. */
export const CHALLENGE_TTL_MS_DEFAULT = 5 * 60 * 1000;
export const CHALLENGE_TTL_MS_MAX = 15 * 60 * 1000;
const MAX_OPEN_CHALLENGES_PER_ADDRESS = 5;
const MAX_ADDRESSES = 10_000;

/** ed25519 keys are 32-byte public keys; DER signatures are ~64-72 bytes. */
export function isValidEd25519PublicKeyHex(input: unknown): input is string {
  return typeof input === "string" && /^[0-9a-f]{64}$/.test(input);
}

export interface WalletChallengesOptions {
  clock?: Clock;
  idGenerator?: IdGenerator;
  ttlMs?: number;
}

export class WalletChallenges {
  private readonly byId = new Map<string, ChallengeRecord>();
  private readonly perAddress = new Map<string, number>();
  private readonly clock: Clock;
  private readonly nextId: IdGenerator;
  private readonly ttlMs: number;

  constructor(options: WalletChallengesOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.nextId = options.idGenerator ?? randomId;
    const ttl = options.ttlMs ?? CHALLENGE_TTL_MS_DEFAULT;
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > CHALLENGE_TTL_MS_MAX) {
      throw new AuthError(
        "VALIDATION",
        `ttlMs must be in (0, ${CHALLENGE_TTL_MS_MAX}]`,
      );
    }
    this.ttlMs = ttl;
  }

  /**
   * Issue a challenge for `address`. Any pending challenge for the same
   * address is left alone; each challenge is consumed independently.
   */
  issue(address: string): IssuedChallenge {
    if (typeof address !== "string" || address.length === 0 || address.length > 256) {
      throw new AuthError("VALIDATION", "address must be 1-256 chars");
    }
    this.sweepExpired();
    const open = this.perAddress.get(address) ?? 0;
    if (open >= MAX_OPEN_CHALLENGES_PER_ADDRESS) {
      throw new AuthError(
        "VALIDATION",
        `too many open challenges for this address (limit ${MAX_OPEN_CHALLENGES_PER_ADDRESS})`,
      );
    }
    if (this.byId.size >= MAX_ADDRESSES * MAX_OPEN_CHALLENGES_PER_ADDRESS) {
      // Defensive cap so a flood of unique addresses cannot grow memory
      // unbounded even before their TTLs run out.
      throw new AuthError("VALIDATION", "challenge store full");
    }

    const nonce = this.nextId();
    const nowMs = Math.floor(this.clock());
    const expiresAtMs = nowMs + this.ttlMs;
    const message = buildMessage(address, nonce, expiresAtMs);
    const challengeId = constantTimeSafeId(this.nextId(), nonce);

    this.byId.set(challengeId, { address, nonce, message, issuedAtMs: nowMs, expiresAtMs });
    this.perAddress.set(address, open + 1);

    return { challengeId, message, nonce, expiresAtMs };
  }

  /**
   * Verify a signature over the challenge message with the wallet's public
   * key. Consumes the challenge on ANY completed verification attempt with
   * the correct message (single-use, replay-safe); leaves it in place when
   * the message does not even match the challenge.
   *
   * Expired challenges throw EXPIRED and are consumed (removed) on the way
   * out: an expired nonce must never be verifiable later.
   */
  verify(input: {
    challengeId: string;
    address: string;
    message: string;
    publicKeyHex: string;
    signatureBase64: string;
    /**
     * Optional public key the address is expected to have (server-side
     * address→key registry). When set, a valid signature by ANY OTHER key is
     * rejected instead of merely proving possession of some key.
     */
    expectedPublicKeyHex?: string;
  }): VerifiedChallenge {
    const challengeId = requireChallengeId(input.challengeId);
    const address = requireAddress(input.address);
    const message = requireMessage(input.message);
    if (!isValidEd25519PublicKeyHex(input.publicKeyHex)) {
      throw new AuthError("VALIDATION", "publicKeyHex must be 64 hex chars");
    }
    // Force the 32 raw bytes into a real ed25519 SPKI key; a hex string that
    // cannot be one is a malformed input, not a failed login.
    try {
      createPublicKeyFromRaw(Buffer.from(input.publicKeyHex, "hex"));
    } catch {
      throw new AuthError("VALIDATION", "publicKeyHex is not a valid ed25519 public key");
    }
    const signature = requireSignature(input.signatureBase64);

    const record = this.byId.get(challengeId);
    if (record === undefined) {
      // Unknown, already-consumed, or replayed challenge.
      throw new AuthError("ALREADY_USED", "unknown or consumed challenge");
    }
    if (!constantTimeEqualHex(record.message, message)) {
      // Message mismatch: challenge stays (caller may retry with the right
      // message), but the presented address must still match the challenge's.
      throw new AuthError("AUTH_FAILED", "message does not match this challenge");
    }
    if (address !== record.address) {
      throw new AuthError("AUTH_FAILED", "address does not match this challenge");
    }
    // Consume before verifying: single-use under all outcomes past this
    // point (including a bad signature) so a nonce cannot be ground on.
    this.consume(challengeId, record);

    if (this.clock() >= record.expiresAtMs) {
      throw new AuthError("EXPIRED", "challenge has expired");
    }
    const ok = verifyEd25519(message, input.publicKeyHex, signature);
    if (!ok) {
      throw new AuthError("AUTH_FAILED", "signature verification failed");
    }
    if (
      input.expectedPublicKeyHex !== undefined &&
      !constantTimeEqualHex(input.expectedPublicKeyHex, input.publicKeyHex)
    ) {
      throw new AuthError("AUTH_FAILED", "signature key does not match the registered key for this address");
    }
    return {
      address,
      challengeId,
      verifiedAtMs: Math.floor(this.clock()),
    };
  }

  /** Number of currently-stored (open or just-expired-but-unswept) challenges. */
  size(): number {
    return this.byId.size;
  }

  /** Drop expired challenges and fix up per-address counters. */
  private sweepExpired(): void {
    const nowMs = this.clock();
    for (const [id, record] of this.byId) {
      if (nowMs >= record.expiresAtMs) {
        this.consume(id, record);
      }
    }
  }

  private consume(id: string, record: ChallengeRecord): void {
    this.byId.delete(id);
    const open = this.perAddress.get(record.address) ?? 0;
    if (open <= 1) {
      this.perAddress.delete(record.address);
    } else {
      this.perAddress.set(record.address, open - 1);
    }
  }
}

/**
 * Deterministic challenge message. All three fields are inside the signed
 * bytes, so none of them can be swapped post-signature.
 */
export function buildMessage(address: string, nonce: string, expiresAtMs: number): string {
  return `rung-auth/v1 challenge ${address} nonce:${nonce} expires:${expiresAtMs}`;
}

/**
 * ed25519 verification over raw message bytes. Digests the inputs first only
 * for length safety: node's verify consumes the raw message directly here.
 */
function verifyEd25519(message: string, publicKeyHex: string, signatureBase64: string): boolean {
  try {
    const key = Buffer.from(publicKeyHex, "hex");
    const signature = Buffer.from(signatureBase64, "base64");
    if (key.length !== 32) {
      return false;
    }
    // Key type is forced to ed25519 so a caller cannot hand us an RSA key
    // parsed from the same 32 bytes.
    const keyObject = createPublicKeyFromRaw(key);
    return cryptoVerify(null, Buffer.from(message, "utf8"), keyObject, signature);
  } catch {
    // Malformed key or signature: verification failed, never a crash.
    return false;
  }
}

/**
 * Wrap a raw 32-byte ed25519 public key into a KeyObject.
 * Exported for testing so malformed-key shapes can be probed directly.
 */
export function createPublicKeyFromRaw(raw: Buffer) {
  // der: SubjectPublicKeyInfo for ed25519 (RFC 8410). No secret material.
  const derPrefix = Buffer.from("302a300506032b6570032100", "hex");
  return createPublicKey({ key: Buffer.concat([derPrefix, raw]), format: "der", type: "spki" });
}

function requireChallengeId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw new AuthError("VALIDATION", "challengeId must be 1-128 chars");
  }
  return value;
}

function requireAddress(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw new AuthError("VALIDATION", "address must be 1-256 chars");
  }
  return value;
}

function requireMessage(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    throw new AuthError("VALIDATION", "message must be 1-4096 chars");
  }
  return value;
}

/** Standard base64 shape (with optional padding); anything else is client error. */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function requireSignature(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) {
    throw new AuthError("VALIDATION", "signatureBase64 must be 1-1024 chars");
  }
  if (!BASE64_RE.test(value)) {
    throw new AuthError("VALIDATION", "signatureBase64 must be base64");
  }
  return value;
}

/**
 * A challenge id must not be derived from the nonce (otherwise verifying a
 * guessed id would leak which nonces exist). We hash id-seed + nonce so the
 * id is stable per challenge but independent of the nonce alone.
 */
function constantTimeSafeId(seed: string, nonce: string): string {
  return createHash("sha256").update(`${seed}:${nonce}`, "utf8").digest("base64url");
}
