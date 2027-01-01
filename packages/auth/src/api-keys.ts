/**
 * API key management for the Rung auth package.
 *
 * Keys are generated as `rk_live_<32 bytes hex>`; only the sha256 digest is
 * stored. Lookup is O(1) via a digest-keyed map, with an optional prefix
 * index so callers can iterate candidate ids by the public key prefix
 * without ever holding the plaintext. Revocation is permanent and recorded
 * with a timestamp. Scopes are checked at verification time.
 *
 * Plaintext secrets exist only in the return value of {@link createKey} and
 * are never stored, logged, or included in error messages.
 */
import { AuthError } from "./errors.ts";
import { generateSecret, sha256Hex } from "./util.ts";
import type { Clock } from "./clock.ts";

/** The three scopes a key may hold. `admin` implies `read` + `write`. */
export const KEY_SCOPES = ["read", "write", "admin"] as const;
export type KeyScope = (typeof KEY_SCOPES)[number];

/** Public, non-secret identity of an API key (safe to expose anywhere). */
export interface ApiKeyPublic {
  id: string;
  /** First characters of the plaintext key, for operator identification. */
  prefix: string;
  scopes: KeyScope[];
  /** Issuer-chosen label, never secret. */
  label: string;
  createdAtMs: number;
  expiresAtMs: number | null;
  revokedAtMs: number | null;
}

/** Internal record: what the store keeps at rest. No plaintext key here. */
interface ApiKeyRecord extends ApiKeyPublic {
  /** sha256 hex digest of the plaintext key — the lookup key and at-rest form. */
  hash: string;
}

/** What {@link AuthKeys.createKey} returns. `secret` is shown exactly once. */
export interface CreatedKey {
  key: ApiKeyPublic;
  /** The plaintext key. The store does NOT keep a copy of this. */
  secret: string;
}

/** Hard limits to keep store size and label lengths bounded. */
const MAX_LABEL_CHARS = 128;
const MAX_KEYS = 10_000;
/** A key id is always 24 hex chars; anything else is a lookup miss. */
const KEY_ID_LENGTH = 24;

export interface AuthKeysOptions {
  clock?: Clock;
}

/** Prefix all generated keys carry (non-secret). */
export const KEY_SECRET_PREFIX = "rk_live_";

export class AuthKeys {
  private readonly byHash = new Map<string, ApiKeyRecord>();
  private readonly byId = new Map<string, ApiKeyRecord>();
  private readonly clock: Clock;

  constructor(options: AuthKeysOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
  }

  /**
   * Generate a new key. The plaintext secret is returned once; only its
   * digest is retained.
   */
  createKey(input: {
    label: string;
    scopes: KeyScope[];
    /** Optional absolute expiry in ms since epoch; null/absent = never. */
    expiresAtMs?: number | null;
    /** Optional explicit id (tests use this); must be KEY_ID_LENGTH hex. */
    id?: string;
    /** Optional explicit secret (tests use this); raw secret WITHOUT prefix. */
    secret?: string;
  }): CreatedKey {
    const label = requireLabel(input.label);
    const scopes = requireScopes(input.scopes);
    let expiresAtMs: number | null = null;
    if (input.expiresAtMs !== undefined && input.expiresAtMs !== null) {
      if (typeof input.expiresAtMs !== "number" || !Number.isFinite(input.expiresAtMs)) {
        throw new AuthError("VALIDATION", "expiresAtMs must be a finite number or null");
      }
      expiresAtMs = input.expiresAtMs;
    }
    if (this.byHash.size >= MAX_KEYS) {
      throw new AuthError("VALIDATION", `too many keys (limit ${MAX_KEYS})`);
    }

    let id: string;
    let hash: string;
    let prefix: string;
    // Plaintext, scoped to this function only; leaves via the return value.
    let material: string;
    if (input.id !== undefined || input.secret !== undefined) {
      // Deterministic mode (tests): both halves must be supplied together.
      if (input.id === undefined || input.secret === undefined) {
        throw new AuthError("VALIDATION", "id and secret must be supplied together");
      }
      id = requireKeyId(input.id);
      material = input.secret;
      if (typeof material !== "string" || material.length < 16) {
        throw new AuthError("VALIDATION", "secret must be at least 16 chars");
      }
      hash = sha256Hex(material);
      prefix = (KEY_SECRET_PREFIX + material).slice(0, KEY_SECRET_PREFIX.length + 8);
    } else {
      const generated = generateSecret();
      material = generated.secret;
      hash = generated.hash;
      id = generated.secret.slice(0, 8) + hash.slice(0, 16);
      prefix = (KEY_SECRET_PREFIX + generated.secret).slice(
        0,
        KEY_SECRET_PREFIX.length + 8,
      );
    }
    if (this.byId.has(id)) {
      throw new AuthError("VALIDATION", "key id already exists");
    }
    // The digest is the primary index: the same material under a different
    // id would silently re-point verification (and revocation) at whichever
    // record won the write. Reject before either map is touched.
    const existingHashOwner = this.byHash.get(hash);
    if (existingHashOwner !== undefined && existingHashOwner.id !== id) {
      throw new AuthError("VALIDATION", "key material already registered under a different id");
    }

    const record: ApiKeyRecord = {
      id,
      prefix,
      scopes,
      label,
      createdAtMs: Math.floor(this.clock()),
      expiresAtMs,
      revokedAtMs: null,
      hash,
    };
    this.byHash.set(hash, record);
    this.byId.set(id, record);

    return {
      key: publicOf(record),
      // The full plaintext (prefix + secret material). The store keeps only
      // the digest; this is the single point where the secret leaves.
      secret: KEY_SECRET_PREFIX + material,
    };
  }

  /**
   * Verify a presented plaintext key. Returns the public key view on
   * success; throws NOT_FOUND / REVOKED / EXPIRED / AUTH_FAILED otherwise.
   */
  verify(presented: string): ApiKeyPublic {
    if (typeof presented !== "string" || presented.length === 0) {
      throw new AuthError("AUTH_FAILED", "missing key");
    }
    if (!presented.startsWith(KEY_SECRET_PREFIX)) {
      // Wrong shape: do not hash-and-lookup, just fail generically.
      throw new AuthError("AUTH_FAILED", "invalid key");
    }
    const hash = sha256Hex(presented.slice(KEY_SECRET_PREFIX.length));
    const record = this.byHash.get(hash);
    if (record === undefined) {
      throw new AuthError("AUTH_FAILED", "invalid key");
    }
    this.assertUsable(record);
    return publicOf(record);
  }

  /**
   * Resolve a key id (NOT the plaintext) to its public view, checking the
   * same usability rules. Used by prefix listing and revocation paths.
   */
  getById(id: string): ApiKeyPublic {
    const record = this.byId.get(requireKeyId(id));
    if (record === undefined) {
      throw new AuthError("NOT_FOUND", "unknown key id");
    }
    this.assertUsable(record);
    return publicOf(record);
  }

  /**
   * List public key views whose prefix starts with `prefix`. Prefix lookup
   * never touches plaintext secrets.
   */
  listByPrefix(prefix: string): ApiKeyPublic[] {
    if (typeof prefix !== "string") {
      throw new AuthError("VALIDATION", "prefix must be a string");
    }
    const out: ApiKeyPublic[] = [];
    for (const record of this.byId.values()) {
      if (record.prefix.startsWith(prefix)) {
        out.push(publicOf(record));
      }
    }
    out.sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : 1));
    return out;
  }

  /** List every key (public views), sorted by creation time. */
  listAll(): ApiKeyPublic[] {
    return this.listByPrefix("");
  }

  /** Revoke permanently. Idempotent: revoking twice keeps the first time. */
  revoke(id: string): ApiKeyPublic {
    const record = this.byId.get(requireKeyId(id));
    if (record === undefined) {
      throw new AuthError("NOT_FOUND", "unknown key id");
    }
    if (record.revokedAtMs === null) {
      record.revokedAtMs = Math.floor(this.clock());
    }
    return publicOf(record);
  }

  /** True when the key exists and is currently usable (not revoked/expired). */
  isUsable(id: string): boolean {
    const record = this.byId.get(id);
    if (record === undefined) {
      return false;
    }
    try {
      this.assertUsable(record);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether `required` scope is granted by the key's scope set. */
  static hasScope(key: ApiKeyPublic, required: KeyScope): boolean {
    return key.scopes.includes("admin") || key.scopes.includes(required);
  }

  private assertUsable(record: ApiKeyRecord): void {
    if (record.revokedAtMs !== null) {
      throw new AuthError("REVOKED", "key has been revoked");
    }
    if (record.expiresAtMs !== null && this.clock() >= record.expiresAtMs) {
      throw new AuthError("EXPIRED", "key has expired");
    }
  }
}

function publicOf(record: ApiKeyRecord): ApiKeyPublic {
  return {
    id: record.id,
    prefix: record.prefix,
    scopes: [...record.scopes],
    label: record.label,
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
    revokedAtMs: record.revokedAtMs,
  };
}

function requireLabel(label: unknown): string {
  if (typeof label !== "string" || label.length === 0 || label.length > MAX_LABEL_CHARS) {
    throw new AuthError("VALIDATION", `label must be 1-${MAX_LABEL_CHARS} chars`);
  }
  return label;
}

function requireScopes(scopes: unknown): KeyScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new AuthError("VALIDATION", "scopes must be a non-empty array");
  }
  const unique = new Set<string>();
  for (const scope of scopes) {
    if (typeof scope !== "string" || !(KEY_SCOPES as readonly string[]).includes(scope)) {
      throw new AuthError("VALIDATION", `unknown scope: ${String(scope)}`);
    }
    unique.add(scope);
  }
  return [...unique] as KeyScope[];
}

function requireKeyId(id: string): string {
  if (typeof id !== "string" || id.length !== KEY_ID_LENGTH || !/^[0-9a-f]+$/.test(id)) {
    throw new AuthError("VALIDATION", `key id must be ${KEY_ID_LENGTH} hex chars`);
  }
  return id;
}
