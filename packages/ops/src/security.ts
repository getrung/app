/**
 * Security header and CORS policy builders, reusable by the API lane.
 *
 * Both builders return plain header maps — key/value pairs a server can
 * write verbatim — and enforce a deny-by-default posture:
 *  - Security headers: a fixed baseline (no-store, nosniff, frame deny,
 *    referrer policy, no power features) that callers may extend with a
 *    conservative CSP but never weaken or drop.
 *  - CORS: default deny. Origins must be configured explicitly and exactly
 *    (scheme + host + optional port, no wildcards inside a value); the
 *    preflight builder only whitelists the methods/headers the caller
 *    declares, and credentials are opt-in with the constraint that the
 *    Access-Control-Allow-Origin can never be "*" when credentials are
 *    allowed.
 *
 * Pure functions. No request parsing, no I/O — the API lane decides when
 * to apply them.
 */
import { OpsError } from "./errors.ts";

/** A header map ready to be written into a response. */
export type HeaderMap = Readonly<Record<string, string>>;

/**
 * Baseline security headers applied to every response. Values are fixed
 * here (single source of truth); callers may add to the map but the
 * builder refuses to override these keys.
 */
export function securityHeaders(): HeaderMap {
  return {
    // Never cache API responses by default; each endpoint may not opt out.
    "cache-control": "no-store",
    // Never sniff content types away from the declared one.
    "x-content-type-options": "nosniff",
    // The API is not a frame target.
    "x-frame-options": "DENY",
    // Minimize referrer leakage on outbound navigation.
    "referrer-policy": "no-referrer",
    // No privileged browser features on API responses.
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    // Mitigate protocol-level downgrade confusion on the path.
    "strict-transport-security": "max-age=31536000; includeSubDomains",
  };
}

/** Content-Security-Policy builder for the (rare) HTML-serving endpoint. */
export function contentSecurityPolicy(directives: {
  defaultSrc: readonly string[];
  /** Extra directives appended verbatim (validated shape only). */
  extra?: Readonly<Record<string, string>>;
}): string {
  if (!Array.isArray(directives.defaultSrc) || directives.defaultSrc.length === 0) {
    throw new OpsError("INVALID_POLICY_INPUT", "contentSecurityPolicy needs a non-empty defaultSrc");
  }
  const parts: string[] = [`default-src ${directives.defaultSrc.join(" ")}`];
  for (const [key, value] of Object.entries(directives.extra ?? {})) {
    if (!/^[a-z-]+$/i.test(key)) {
      throw new OpsError("INVALID_POLICY_INPUT", `invalid CSP directive name: ${key}`);
    }
    if (/\s/.test(value)) {
      throw new OpsError("INVALID_POLICY_INPUT", `invalid CSP directive value for ${key}`);
    }
    parts.push(`${key} ${value}`);
  }
  return parts.join("; ");
}

/** Verify an origin string is exactly scheme://host[:port] — no paths, no wildcard inside. */
function validOrigin(origin: string): boolean {
  if (origin === "*") {
    // A bare wildcard is a valid CORS value but only for the
    // no-credentials, allow-all case, which is checked separately.
    return true;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  // Wildcards inside a host would silently broaden the policy.
  if (url.hostname.includes("*")) {
    return false;
  }
  // Browsers serialize origins WITHOUT a trailing slash or default port;
  // the configured string must match that serialized form exactly or the
  // equality check against the Origin header can never succeed. Default
  // ports are folded away by the URL parser, so a configured host with an
  // explicit default port serializes to the bare host and the equality
  // check below rejects the configured spelling here.
  return origin === url.origin;
}

export interface CorsPolicyOptions {
  /** Allowed origins (exact strings). Empty = deny everything. */
  readonly allowedOrigins: readonly string[];
  /** Methods allowed on actual/preflight requests. Default: GET, POST, OPTIONS. */
  readonly allowedMethods?: readonly string[];
  /** Request headers allowed in preflight. Default: content-type only. */
  readonly allowedHeaders?: readonly string[];
  /** Allow credentials. Default false; forces non-wildcard origins. */
  readonly allowCredentials?: boolean;
  /** Preflight cache lifetime in seconds (0 = no Max-Age header). Default 600. */
  readonly maxAgeSeconds?: number;
}

/** A compiled CORS policy. */
export interface CorsPolicy {
  readonly allowedOrigins: readonly string[];
  readonly allowCredentials: boolean;
  readonly allowedMethods: readonly string[];
  readonly allowedHeaders: readonly string[];
  readonly maxAgeSeconds: number;
  /** CORS headers for a matched actual request (empty when denied). */
  headersFor(origin: string | undefined): HeaderMap;
  /**
   * CORS headers for a preflight (empty map = deny, respond 403 upstream).
   * `requestMethod` is Access-Control-Request-Method when the caller has
   * it; passing "OPTIONS" (the carrier's own method) or any method NOT in
   * the allowlist falls back to / is filtered by the static allowlist.
   */
  preflightHeaders(origin: string | undefined, requestMethod: string, requestHeaders: readonly string[]): HeaderMap;
}

const KNOWN_METHODS = new Set([
  "GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS",
]);

/**
 * Build a deny-by-default CORS policy. Every origin must be an exact
 * scheme://host[:port] string (or the bare "*" for the no-credentials
 * allow-all case). Anything else is rejected at build time — a typo in the
 * allowlist must fail loudly here, not silently widen the policy.
 */
export function buildCorsPolicy(options: CorsPolicyOptions): CorsPolicy {
  if (options === null || typeof options !== "object") {
    throw new OpsError("INVALID_POLICY_INPUT", "CORS options must be an object");
  }
  const origins = options.allowedOrigins;
  if (!Array.isArray(origins)) {
    throw new OpsError("INVALID_POLICY_INPUT", "allowedOrigins must be an array");
  }
  for (const origin of origins) {
    if (typeof origin !== "string" || !validOrigin(origin)) {
      throw new OpsError(
        "INVALID_POLICY_INPUT",
        `allowedOrigins entries must be exact origins (scheme://host[:port]) or "*": got ${String(origin)}`,
      );
    }
  }
  const allowCredentials = options.allowCredentials ?? false;
  if (allowCredentials && origins.includes("*")) {
    throw new OpsError(
      "INVALID_POLICY_INPUT",
      "allowCredentials cannot be combined with the wildcard origin",
    );
  }
  const methods = (options.allowedMethods ?? ["GET", "POST", "OPTIONS"]).map((m) => {
    if (typeof m !== "string" || !KNOWN_METHODS.has(m)) {
      throw new OpsError("INVALID_POLICY_INPUT", `unknown CORS method: ${String(m)}`);
    }
    return m;
  });
  if (!methods.includes("OPTIONS")) {
    // Preflight is always answered by the server, so OPTIONS is required.
    methods.push("OPTIONS");
  }
  const headers = (options.allowedHeaders ?? ["content-type"]).map((h) => {
    if (typeof h !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(h)) {
      throw new OpsError("INVALID_POLICY_INPUT", `invalid CORS header name: ${String(h)}`);
    }
    return h.toLowerCase();
  });
  const maxAgeSeconds = options.maxAgeSeconds ?? 600;
  if (typeof maxAgeSeconds !== "number" || !Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0 || maxAgeSeconds > 86_400) {
    throw new OpsError("INVALID_POLICY_INPUT", "maxAgeSeconds must be an integer between 0 and 86400");
  }

  const originAllowed = (origin: string | undefined): boolean => {
    if (typeof origin !== "string" || origin === "") {
      return false;
    }
    if (origins.includes("*")) {
      return true;
    }
    return origins.includes(origin);
  };

  const originHeader = (origin: string): string => {
    if (origins.includes("*")) {
      // With credentials off, "*" is the honest value.
      return allowCredentials ? origin : "*";
    }
    return origin;
  };

  return {
    allowedOrigins: [...origins],
    allowCredentials,
    allowedMethods: [...methods],
    allowedHeaders: [...headers],
    maxAgeSeconds,
    headersFor(origin) {
      if (!originAllowed(origin)) {
        return {};
      }
      const out: Record<string, string> = {
        "access-control-allow-origin": originHeader(origin as string),
        vary: "Origin",
      };
      if (allowCredentials) {
        out["access-control-allow-credentials"] = "true";
      }
      return out;
    },
    preflightHeaders(origin, requestMethod, requestHeaders) {
      const base = this.headersFor(origin);
      if (Object.keys(base).length === 0) {
        return {};
      }
      const method = typeof requestMethod === "string" ? requestMethod.toUpperCase() : "";
      // The preflighted method must be in the allowlist. Callers may pass
      // either Access-Control-Request-Method (the precise form) or the
      // request's own method, which on a real preflight is "OPTIONS" and
      // carries no target information — in that case fall back to the
      // static allowlist rather than denying everything (OPTIONS is the
      // preflight carrier, not a target).
      const target = methods.filter((m) => m !== "OPTIONS");
      if (method !== "OPTIONS" && !target.includes(method)) {
        return {};
      }
      // Every requested header must be covered by the static allowlist;
      // request header names are case-insensitive.
      const wanted = requestHeaders.map((h) => String(h).toLowerCase());
      const uncovered = wanted.filter((h) => !headers.includes(h));
      if (uncovered.length > 0) {
        return {};
      }
      const out: Record<string, string> = {
        ...base,
        "access-control-allow-methods": target.join(", "),
        "access-control-allow-headers": headers.join(", "),
      };
      if (maxAgeSeconds > 0) {
        out["access-control-max-age"] = String(maxAgeSeconds);
      }
      return out;
    },
  };
}
