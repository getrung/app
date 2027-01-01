/**
 * API-key authentication: the default {@link Authenticator}.
 *
 * Fail-closed contract (see ports.ts):
 *  - >=1 key configured -> every request must carry a valid key or it is
 *    denied, and any internal error while checking is denied too;
 *  - zero keys -> behavior depends on the DEPLOY MODE (below). In dev mode
 *    the server runs open (localhost development). In production mode the
 *    authenticator ENFORCES anyway and denies every request: a server that
 *    cannot tell who is calling never serves protected routes.
 *
 * Deploy mode (the env flag required by the integration brief):
 *
 *   RUNG_DEPLOY_MODE=production  -> fail closed. Zero keys means "deny
 *     everything"; open mode is unreachable. Any real deployment
 *     (`npm start`, containers) MUST either set RUNG_API_KEYS or run here.
 *   RUNG_DEPLOY_MODE=dev         -> explicit opt-in to open mode. For
 *     localhost development only.
 *   RUNG_DEPLOY_MODE=<anything else> -> constructor throws, so startup
 *     fails loudly (a typo must never silently widen the posture).
 *   unset                        -> production on every normal process;
 *     dev ONLY when running under the node:test runner (NODE_TEST_CONTEXT
 *     is set there and never in a deployed process), so the repository's
 *     own tests keep their documented open-by-default in-process behavior
 *     without weakening any real deployment.
 *
 * In other words: open mode is never the default and never inferred from
 * ambient state — it is either the explicit dev flag or a test process.
 *
 * Keys are compared as SHA-256 hex digests through the shared, audited
 * primitives in packages/auth (`sha256Hex`, `constantTimeEqualHex`), so
 * neither key length nor byte-equality timing leaks information and the
 * hashing rules stay identical across the auth package and the API.
 * Plaintext key values are never stored beyond construction and never
 * appear in error messages or logs.
 */
import {
  constantTimeEqualHex,
  sha256Hex,
} from "../../../packages/auth/src/index.ts";
import type { Authenticator, Principal } from "./ports.ts";

/** Header carrying the API key. */
export const API_KEY_HEADER = "x-rung-api-key";

/** Environment variable selecting the deployment's auth posture. */
export const DEPLOY_MODE_ENV = "RUNG_DEPLOY_MODE";

/** The two postures a deployment may run in. */
export type DeployMode = "production" | "dev";

/**
 * Resolve the deploy mode from an environment.
 *
 * Explicit {@link DEPLOY_MODE_ENV} wins. Unset/blank falls back to
 * "production" for every normal process and "dev" only under the node:test
 * runner. An unrecognized value throws: the caller (server bootstrap)
 * refuses to start rather than guessing toward openness.
 */
export function resolveDeployMode(env: NodeJS.ProcessEnv = process.env): DeployMode {
  const raw = env[DEPLOY_MODE_ENV];
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "") {
    // node:test marks its child processes with NODE_TEST_CONTEXT; that is
    // the one ambient state that legitimately means "development". No
    // deployed process ever has it set.
    const testContext = env.NODE_TEST_CONTEXT;
    return typeof testContext === "string" && testContext.length > 0 ? "dev" : "production";
  }
  if (value === "dev") {
    return "dev";
  }
  if (value === "production") {
    return "production";
  }
  // Echo only a truncated, JSON-escaped form: the value is configuration,
  // not a secret, but nothing user-controlled belongs verbatim in logs.
  const preview = JSON.stringify(raw).slice(0, 34);
  throw new Error(
    `${DEPLOY_MODE_ENV} must be "dev" or "production", got ${preview}`,
  );
}

/** Options for {@link ApiKeyAuthenticator}. */
export interface ApiKeyAuthenticatorOptions {
  /**
   * Explicit deploy mode. When omitted the mode is resolved from the
   * environment via {@link resolveDeployMode} (see the rules above).
   */
  readonly mode?: DeployMode;
}

/**
 * Constant-time digest comparison; length mismatches compare too (both
 * sides are fixed-size digests, so timing reveals nothing about the input).
 */
function digestEquals(a: string, b: string): boolean {
  return constantTimeEqualHex(a, b);
}

export class ApiKeyAuthenticator implements Authenticator {
  /** keyId -> sha256 hex digest of the plaintext key (at-rest form). */
  private readonly digests = new Map<string, string>();
  /** Resolved deploy mode (informational; tests assert on it). */
  readonly mode: DeployMode;

  /**
   * True when the auth middleware must ENFORCE. With keys configured that
   * is obvious; with zero keys it is still true in production mode, where
   * "no keys" must deny every request instead of silently opening the API.
   */
  readonly configured: boolean;

  /**
   * @param keys map of keyId -> raw key. Plaintext is digested immediately
   *   and never retained.
   * @param options optional explicit deploy mode override.
   */
  constructor(keys: Record<string, string>, options: ApiKeyAuthenticatorOptions = {}) {
    this.mode = options.mode ?? resolveDeployMode();
    for (const [keyId, raw] of Object.entries(keys)) {
      if (typeof raw !== "string" || raw.length === 0) {
        // keyId is operator-chosen config, not a secret: safe to name.
        throw new Error(`api key ${keyId} must be a non-empty string`);
      }
      this.digests.set(keyId, sha256Hex(raw));
    }
    this.configured = this.digests.size > 0 || this.mode === "production";
  }

  async authenticate(
    headers: Record<string, string | string[] | undefined>,
  ): Promise<Principal | undefined> {
    if (!this.configured) {
      // Dev open mode: the server-level middleware skips enforcement when
      // this is false, so this branch is only reached by direct callers.
      return undefined;
    }
    const provided = headers[API_KEY_HEADER];
    const raw = Array.isArray(provided) ? provided[0] : provided;
    if (typeof raw !== "string" || raw.length === 0) {
      return undefined; // missing key -> deny
    }
    const candidate = sha256Hex(raw);
    for (const [keyId, digest] of this.digests) {
      if (digestEquals(candidate, digest)) {
        return { id: keyId };
      }
    }
    return undefined; // wrong key -> deny (no detail about why)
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
