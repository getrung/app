/**
 * API-key authentication: the default {@link Authenticator}.
 *
 * Fail-closed contract (see ports.ts):
 *  - constructed with zero keys -> the authenticator is "not configured" and
 *    the server runs open (localhost dev mode); this is a deployment decision
 *    made explicitly by NOT providing keys, never a runtime fallback;
 *  - constructed with >=1 key -> every request must carry a valid key or it
 *    is denied, and any internal error while checking is denied too.
 *
 * Keys are compared as SHA-256 digests with timingSafeEqual so neither key
 * length nor byte-equality timing leaks information.
 */
import crypto from "node:crypto";
import type { Authenticator, Principal } from "./ports.ts";

/** Header carrying the API key. */
export const API_KEY_HEADER = "x-rung-api-key";

/** True when the two digests match in constant time. */
function digestEquals(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export class ApiKeyAuthenticator implements Authenticator {
  private readonly digests = new Map<string, Buffer>(); // keyId -> sha256(key)
  readonly configured: boolean;

  /**
   * @param keys map of keyId -> raw key. At least one entry means "auth is
   *   enforced". Empty map means "auth not configured" (open mode).
   */
  constructor(keys: Record<string, string>) {
    for (const [keyId, raw] of Object.entries(keys)) {
      if (typeof raw !== "string" || raw.length === 0) {
        throw new Error(`api key ${keyId} must be a non-empty string`);
      }
      this.digests.set(keyId, crypto.createHash("sha256").update(raw, "utf8").digest());
    }
    this.configured = this.digests.size > 0;
  }

  async authenticate(
    headers: Record<string, string | string[] | undefined>,
  ): Promise<Principal | undefined> {
    if (!this.configured) {
      // Not configured: the server-level middleware decides open vs closed.
      return undefined;
    }
    const provided = headers[API_KEY_HEADER];
    const raw = Array.isArray(provided) ? provided[0] : provided;
    if (typeof raw !== "string" || raw.length === 0) {
      return undefined; // missing key -> deny
    }
    const candidate = crypto.createHash("sha256").update(raw, "utf8").digest();
    for (const [keyId, digest] of this.digests) {
      if (digestEquals(candidate, digest)) {
        return { id: keyId };
      }
    }
    return undefined; // wrong key -> deny
  }
}

/** Header names are lower-cased by node:http; normalize array values anyway. */
export function headerString(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first : undefined;
}
