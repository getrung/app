/**
 * Signed session tokens for the Rung auth package.
 *
 * Token shape: `rst_v1.<base64url(payload)>.<base64url(hmac)>` where payload
 * is a JSON object {sid, sub, scopes, iat, exp} and the hmac is
 * HMAC-SHA256 over `<b64(payload)>` with a key-supplied secret.
 *
 * Storage: the store keeps a digest of the full token string (sha256) plus
 * the parsed payload. The signing secret is caller-supplied and never
 * logged. Revocation is an explicit sid-list check at verify time.
 *
 * Security notes:
 * - HMAC (symmetric) is deliberate: only the server verifies sessions; no
 *   public-key verify path is needed, so no signature-malleability surface.
 * - `exp` is checked against the injected clock; expired tokens are rejected
 *   with EXPIRED and never resurrected.
 * - `sub`/`scopes` come from the token payload only after the hmac verifies;
 *   a forged payload cannot pass.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AuthError } from "./errors.ts";
import { sha256Hex } from "./util.ts";
import type { Clock } from "./clock.ts";
import type { KeyScope } from "./api-keys.ts";

/** Version tag baked into every token. */
const TOKEN_VERSION = "rst_v1";

/** Hard limits: token strings and subjects are bounded. */
const MAX_TOKEN_CHARS = 4096;
const MAX_SUBJECT_CHARS = 256;
const MAX_SESSIONS = 50_000;
const MAX_SCOPES = 16;
const SESSION_ID_LENGTH = 24;

/** Lifetime bounds, in ms. */
export const SESSION_TTL_MS_MIN = 60_000;
export const SESSION_TTL_MS_MAX = 24 * 60 * 60 * 1000;

export const SESSION_SCOPES = ["read", "write", "admin"] as const;
export type SessionScope = (typeof SESSION_SCOPES)[number];

/** Claims carried by (and inside) a session token. */
export interface SessionClaims {
  sid: string;
  sub: string;
  scopes: SessionScope[];
  /** Issued-at, ms since epoch. */
  iat: number;
  /** Expiry, ms since epoch. */
  exp: number;
}

/** What {@link Sessions.issue} returns. */
export interface IssuedSession {
  token: string;
  claims: SessionClaims;
}

/** The store's at-rest record: digest + claims. No plaintext token. */
interface SessionRecord {
  claims: SessionClaims;
  /** sha256 of the full token string; used to bind sid -> token instance. */
  tokenHash: string;
  revokedAtMs: number | null;
  /**
   * Tombstone: set the first time verify observes the token past its exp.
   * Expiry is monotone in wall time, so a token seen expired must stay dead
   * even if the clock later regresses (rewind, NTP step back).
   */
  expiredAt: boolean;
}

export interface SessionsOptions {
  clock?: Clock;
  /** Signing secret, >= 32 bytes of entropy. Never logged. */
  signingSecret?: string;
}

export class Sessions {
  private readonly bySid = new Map<string, SessionRecord>();
  private readonly clock: Clock;
  private readonly secret: string;

  constructor(options: SessionsOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    const secret = options.signingSecret ?? randomBytes(32).toString("hex");
    if (typeof secret !== "string" || secret.length < 32) {
      throw new AuthError("VALIDATION", "signingSecret must be at least 32 chars");
    }
    this.secret = secret;
  }

  /**
   * Mint a new session token for `subject` with the given scopes and TTL.
   * The plaintext token is returned once; only its digest is stored.
   */
  issue(input: {
    subject: string;
    scopes: SessionScope[];
    /** Session lifetime in ms, bounded by SESSION_TTL_MS_MIN/MAX. */
    ttlMs: number;
    /** Explicit sid override (tests). Must be SESSION_ID_LENGTH hex. */
    sid?: string;
    /** Explicit issued-at override (tests). */
    iatMs?: number;
  }): IssuedSession {
    const subject = requireSubject(input.subject);
    const scopes = requireScopes(input.scopes);
    if (!Number.isFinite(input.ttlMs) || input.ttlMs < SESSION_TTL_MS_MIN || input.ttlMs > SESSION_TTL_MS_MAX) {
      throw new AuthError(
        "VALIDATION",
        `ttlMs must be in [${SESSION_TTL_MS_MIN}, ${SESSION_TTL_MS_MAX}]`,
      );
    }
    // Reclaim expired records before enforcing the cap: without this the
    // store deadlocks once MAX_SESSIONS tokens have ever been issued, even
    // if every one of them has long since expired. Removal is permanent —
    // a swept token fails verify with NOT_FOUND even if the clock later
    // rewinds, so sweeping cannot resurrect a credential.
    this.sweepExpired();
    if (this.bySid.size >= MAX_SESSIONS) {
      throw new AuthError("VALIDATION", `too many sessions (limit ${MAX_SESSIONS})`);
    }

    const iat = typeof input.iatMs === "number" ? Math.floor(input.iatMs) : Math.floor(this.clock());
    const exp = iat + Math.floor(input.ttlMs);
    // NaN/Infinity serialize to null in JSON and huge finite values overflow
    // the safe-integer range; both would mint a token that can never verify.
    if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) {
      throw new AuthError("VALIDATION", "iatMs must be a finite safe integer");
    }
    const sid = input.sid !== undefined ? requireSid(input.sid) : randomSessionId();

    const claims: SessionClaims = { sid, sub: subject, scopes, iat, exp };
    const token = signClaims(claims, this.secret);
    this.bySid.set(sid, { claims, tokenHash: sha256Hex(token), revokedAtMs: null, expiredAt: false });
    return { token, claims };
  }

  /**
   * Verify a presented token: format, hmac, expiry, revocation. Returns the
   * claims on success.
   *
   * Error-code contract for callers: NOT_FOUND covers unknown, swept, and
   * sid-stolen tokens; REVOKED covers explicit revocation; EXPIRED covers
   * expiry. An expired token may surface as NOT_FOUND after a sweep removed
   * its record — callers must treat NOT_FOUND / EXPIRED / REVOKED identically
   * as "re-authenticate", never branch recovery on EXPIRED alone.
   */
  verify(token: string): SessionClaims {
    if (typeof token !== "string" || token.length === 0) {
      throw new AuthError("AUTH_FAILED", "missing token");
    }
    if (token.length > MAX_TOKEN_CHARS) {
      throw new AuthError("AUTH_FAILED", "token too long");
    }
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) {
      throw new AuthError("AUTH_FAILED", "malformed token");
    }
    const [, payloadB64, signatureB64] = parts as [string, string, string];
    const expected = hmac(payloadB64, this.secret);
    const provided = parseBase64Url(signatureB64);
    if (provided === null || provided.length !== expected.length || !timingSafeEqual(expected, provided)) {
      throw new AuthError("AUTH_FAILED", "bad signature");
    }
    const claims = decodeClaims(payloadB64);
    if (claims === null) {
      throw new AuthError("AUTH_FAILED", "malformed payload");
    }
    // Signature is valid and payload parsed; bind it to the stored session.
    const record = this.bySid.get(claims.sid);
    if (record === undefined) {
      throw new AuthError("NOT_FOUND", "unknown session");
    }
    // The sid must resolve to THIS exact token (digest match): a second
    // token with a replayed or forged sid cannot pass verify.
    if (record.tokenHash !== sha256Hex(token)) {
      throw new AuthError("AUTH_FAILED", "token does not match session record");
    }
    if (record.revokedAtMs !== null) {
      throw new AuthError("REVOKED", "session has been revoked");
    }
    if (record.expiredAt || this.clock() >= claims.exp) {
      // Tombstone first: a token observed past its exp can never verify again.
      record.expiredAt = true;
      throw new AuthError("EXPIRED", "session has expired");
    }
    return { ...claims, scopes: [...claims.scopes] };
  }

  /** Revoke by session id. Idempotent; records first-revocation time. */
  revoke(sid: string): void {
    const record = this.bySid.get(requireSid(sid));
    if (record === undefined) {
      throw new AuthError("NOT_FOUND", "unknown session");
    }
    if (record.revokedAtMs === null) {
      record.revokedAtMs = Math.floor(this.clock());
    }
  }

  /** Whether the sid exists and is not revoked (expiry not considered). */
  isRevoked(sid: string): boolean {
    const record = this.bySid.get(sid);
    return record !== undefined && record.revokedAtMs !== null;
  }

  /** Number of live (issued, not swept) sessions tracked. */
  size(): number {
    return this.bySid.size;
  }

  /**
   * Remove every session record whose `exp` has passed, freeing store
   * capacity. Revoked-but-unexpired records stay (they are live tombstones
   * until expiry). Removal is permanent: a swept token fails verification
   * with NOT_FOUND even if the clock later moves backward, so sweeping can
   * never resurrect an expired credential. Returns the count removed.
   */
  sweepExpired(): number {
    const nowMs = Math.floor(this.clock());
    let removed = 0;
    for (const [sid, record] of this.bySid) {
      if (nowMs >= record.claims.exp) {
        this.bySid.delete(sid);
        removed++;
      }
    }
    return removed;
  }
}

/** Sign claims: `rst_v1.<b64u(payload)>.<b64u(hmac)>`. */
function signClaims(claims: SessionClaims, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signatureB64 = hmac(payloadB64, secret).toString("base64url");
  return `${TOKEN_VERSION}.${payloadB64}.${signatureB64}`;
}

function hmac(payloadB64: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(payloadB64, "utf8").digest();
}

function decodeClaims(payloadB64: string): SessionClaims | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.sid !== "string" || typeof obj.sub !== "string") {
      return null;
    }
    if (!Array.isArray(obj.scopes) || obj.scopes.some((s) => typeof s !== "string")) {
      return null;
    }
    if (typeof obj.iat !== "number" || !Number.isSafeInteger(obj.iat)) {
      return null;
    }
    if (typeof obj.exp !== "number" || !Number.isSafeInteger(obj.exp)) {
      return null;
    }
    const scopes = (obj.scopes as unknown[]).filter(
      (s): s is SessionScope => (SESSION_SCOPES as readonly string[]).includes(s as string),
    );
    if (scopes.length !== obj.scopes.length) {
      return null;
    }
    return {
      sid: obj.sid,
      sub: obj.sub,
      scopes,
      iat: obj.iat,
      exp: obj.exp,
    };
  } catch {
    return null;
  }
}

function parseBase64Url(value: string): Buffer | null {
  try {
    const buf = Buffer.from(value, "base64url");
    // Buffer.from is lenient; require the round-trip to be exact so a
    // mangled signature cannot pass by silent re-encoding.
    if (buf.length === 0 || buf.toString("base64url") !== value) {
      return null;
    }
    return buf;
  } catch {
    return null;
  }
}

function randomSessionId(): string {
  return randomBytes(12).toString("hex");
}

function requireSid(sid: unknown): string {
  if (typeof sid !== "string" || sid.length !== SESSION_ID_LENGTH || !/^[0-9a-f]+$/.test(sid)) {
    throw new AuthError("VALIDATION", `sid must be ${SESSION_ID_LENGTH} hex chars`);
  }
  return sid;
}

function requireSubject(subject: unknown): string {
  if (typeof subject !== "string" || subject.length === 0 || subject.length > MAX_SUBJECT_CHARS) {
    throw new AuthError("VALIDATION", `subject must be 1-${MAX_SUBJECT_CHARS} chars`);
  }
  return subject;
}

function requireScopes(scopes: unknown): SessionScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > MAX_SCOPES) {
    throw new AuthError("VALIDATION", `scopes must be 1-${MAX_SCOPES} entries`);
  }
  const unique = new Set<string>();
  for (const scope of scopes) {
    if (typeof scope !== "string" || !(SESSION_SCOPES as readonly string[]).includes(scope)) {
      throw new AuthError("VALIDATION", `unknown scope: ${String(scope)}`);
    }
    unique.add(scope);
  }
  return [...unique] as SessionScope[];
}
