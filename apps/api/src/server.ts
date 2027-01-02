/**
 * Rung backend API server.
 *
 * Zero-dependency node:http server bound to 127.0.0.1 only. JSON only.
 * Every error body carries a typed code: {error:{code,message,requestId}}.
 * No chain calls — must NOT be exposed publicly as-is.
 *
 * Lane 6: ladders CRUD + stored check-in plan/record + heir recoverable
 * status + readiness/metrics, and cross-cutting middleware: request id,
 * security headers, CORS allowlist, rate limiting, and a fail-closed API-key
 * auth port (open mode until keys are configured/injected).
 * Port wiring for real stores/auth/notifier/jobs is documented in README.md.
 */
import http from "node:http";
import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ValidationError,
  parseJsonBody,
  rejectUnknownFields,
  requireField,
  requireNonNegativeInt,
  requirePositiveInt,
  requireNonEmptyString,
  requireString,
  requireArray,
  requireDistinctIndexArray,
} from "./validate.ts";
import type { ApiErrorCode } from "./validate.ts";
import { getCore, type CoreSurface, type MicroNoid } from "./core-adapter.ts";
import { summarizeCheckin, unknownCompletedIndexes, planCheckin } from "./checkin.ts";
import { filterDiscovery } from "./discovery.ts";
import { isRungError } from "./core-errors.ts";
import { StoreError, type Authenticator, type CheckinSignatureVerifier, type JobQueue, type LadderStore, type Notifier } from "./ports.ts";
import { MldsaCheckinVerifier, type MldsaKeyGrant } from "../../../packages/mldsa/src/index.ts";
import { InMemoryLadderStore, PersistentLadderStore } from "./store.ts";
import { InMemoryJobQueue, InMemoryNotifier, resolveLadderStoreFromEnv } from "./defaults.ts";
import { API_KEY_HEADER, ApiKeyAuthenticator } from "./auth.ts";
import { importPublicKey } from "../../../packages/mldsa/src/keys.ts";
import { DEFAULT_RATE_LIMIT, RateLimiter, type RateLimitOptions } from "./ratelimit.ts";
import { Metrics } from "./metrics.ts";
import { startIntegrations, type IntegrationsHandle } from "./integrations.ts";
import type { RungView } from "../../../packages/jobs/src/domain.ts";
import {
  buildLadderPlan,
  createLadder,
  getLadder,
  ladderCheckinPlan,
  ladderHeirStatus,
  listLadders,
  recordCheckin,
  type LadderDeps,
} from "./ladders.ts";

/** API version reported by /health. */
export const API_VERSION = "0.2.0";

/** Hard cap on request body size, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** Nominal blocks per day on Parano1d (documented estimate basis). */
export const NOMINAL_BLOCKS_PER_DAY = 2880;

/**
 * Wall-clock interval between integration scheduler ticks in the wired
 * server (the timer only decides WHEN a tick fires; the tick's height still
 * comes from the read-only chain poll, so chain-free runs fail soft and
 * never advance the schedule). Interval jobs default to one fire every 288
 * ticks (~144 nominal minutes), so polling at a nominal minute keeps every
 * default schedule within one interval of its planned cadence.
 */
export const INTEGRATION_TICK_INTERVAL_MS = 60_000;

/** Header that authenticates a request when auth is configured. */
export { API_KEY_HEADER };

interface ErrorBody {
  error: { code: ApiErrorCode; message: string; requestId?: string };
}

interface HealthBody {
  ok: true;
  service: "rung-api";
  version: string;
}

interface ReadyBody {
  ok: boolean;
  ready: boolean;
  checks: { store: "ok" | "error"; auth: "configured" | "open" };
}

/** Fixed security headers applied to every response, including errors. */
export const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: ApiErrorCode,
  message: string,
  extraHeaders: Record<string, string> = {},
  requestId?: string,
): void {
  const body: ErrorBody = requestId === undefined
    ? { error: { code, message } }
    : { error: { code, message, requestId } };
  sendJson(res, status, body, extraHeaders);
}

/** Map a thrown error to a (status, typed code) pair without leaking internals. */
function mapError(err: unknown): { status: number; code: ApiErrorCode; message: string } {
  if (err instanceof ValidationError) {
    const status = STATUS_BY_CODE[err.code] ?? 400;
    return { status, code: err.code, message: err.message };
  }
  // Store-level lookup/conflict failures map to typed client errors; storage
  // internals stay behind the typed message.
  if (err instanceof StoreError) {
    return {
      status: err.code === "NOT_FOUND" ? 404 : 409,
      code: err.code,
      message: err.message,
    };
  }
  // Only verified core errors (RungError with a typed code) are surfaced to
  // the client as VALIDATION. Anything else carrying a `code` property —
  // native loader errors like ERR_MODULE_NOT_FOUND included — must fall
  // through to the generic 500 so filesystem paths or internals never leak.
  if (isRungError(err)) {
    return { status: 400, code: "VALIDATION", message: err.message };
  }
  // Unknown failures must never leak stack traces or internals.
  return { status: 500, code: "INTERNAL", message: "internal error" };
}

/** HTTP status for every API error code (used by mapError). */
const STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  VALIDATION: 400,
  BAD_JSON: 400,
  TOO_LARGE: 413,
  METHOD_NOT_ALLOWED: 405,
  NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  UNAVAILABLE: 503,
  INTERNAL: 500,
};

// ---------------------------------------------------------------------------
// Handlers (stateless surface — unchanged shapes)
// ---------------------------------------------------------------------------

interface CheckinRequestBody {
  terms: unknown;
  currentHeight: number;
  completedIndexes: number[];
}

const CHECKIN_FIELDS = ["terms", "currentHeight", "completedIndexes"] as const;

async function handleCheckinPlan(
  _core: CoreSurface,
  body: Record<string, unknown>,
): unknown {
  rejectUnknownFields(body, CHECKIN_FIELDS);
  requireField(body, "terms");
  const currentHeight = requireNonNegativeInt(body, "currentHeight");
  const completedIndexes = requireDistinctIndexArray(body, "completedIndexes");
  const terms = requireArray(body, "terms");

  // Terms are plain JSON here (no class instances cross the wire); validate
  // shape strictly before handing them to the check-in planner.
  for (const term of terms) {
    if (term === null || typeof term !== "object" || Array.isArray(term)) {
      throw new ValidationError("VALIDATION", "each term must be an object");
    }
    const t = term as Record<string, unknown>;
    rejectUnknownFields(
      t,
      ["index", "payer", "payee", "expiryHeight", "maxFeeMicroNoid", "amountMicroNoid"],
    );
    requireNonNegativeInt(t, "index");
    requireNonEmptyString(t, "payer");
    requireNonEmptyString(t, "payee");
    requireNonNegativeInt(t, "expiryHeight");
    requirePositiveInt(t, "maxFeeMicroNoid");
    requirePositiveInt(t, "amountMicroNoid");
  }

  // Fail closed on resume state that references rungs this ladder does not
  // have: silently ignoring it would hide a mis-synced caller ledger.
  const unknown = unknownCompletedIndexes(terms, completedIndexes);
  if (unknown.length > 0) {
    throw new ValidationError(
      "VALIDATION",
      `completedIndexes not present in terms: ${unknown.join(", ")}`,
    );
  }

  const actions = planCheckin(terms, currentHeight, completedIndexes);
  return {
    currentHeight,
    completedIndexes,
    actions,
    summary: summarizeCheckin(actions),
  };
}

interface DiscoveryCandidate {
  instanceId: string;
  amountMicroNoid: number;
  maxFeeMicroNoid: number;
  payer: string;
  payee: string;
  expiryHeight: number;
  creationMarker?: string;
}

interface DiscoveryRequestBody {
  candidates: unknown[];
  expected: {
    amountMicroNoid: number;
    maxFeeMicroNoid: number;
    payer?: string;
    payee?: string;
    expiryToleranceBlocks?: number;
    expiryHeights?: number[];
    requireCreationMarker?: boolean;
  };
}

const DISCOVERY_FIELDS = ["candidates", "expected"] as const;
const EXPECTED_FIELDS = [
  "amountMicroNoid",
  "maxFeeMicroNoid",
  "payer",
  "payee",
  "expiryToleranceBlocks",
  "expiryHeights",
  "requireCreationMarker",
] as const;
const CANDIDATE_FIELDS = [
  "instanceId",
  "amountMicroNoid",
  "maxFeeMicroNoid",
  "payer",
  "payee",
  "expiryHeight",
  "creationMarker",
] as const;

function handleDiscoveryFilter(
  body: Record<string, unknown>,
): unknown {
  rejectUnknownFields(body, DISCOVERY_FIELDS);
  requireField(body, "expected");
  const candidates = requireArray(body, "candidates");
  const expectedRaw = body.expected;
  if (expectedRaw === null || typeof expectedRaw !== "object" || Array.isArray(expectedRaw)) {
    throw new ValidationError("VALIDATION", "expected must be an object");
  }
  const expectedObj = expectedRaw as Record<string, unknown>;
  rejectUnknownFields(expectedObj, EXPECTED_FIELDS);

  const parsedCandidates: DiscoveryCandidate[] = candidates.map((c, i) => {
    if (c === null || typeof c !== "object" || Array.isArray(c)) {
      throw new ValidationError("VALIDATION", `candidate ${i} must be an object`);
    }
    const obj = c as Record<string, unknown>;
    rejectUnknownFields(obj, CANDIDATE_FIELDS);
    const payer = requireNonEmptyString(obj, "payer");
    const payee = requireNonEmptyString(obj, "payee");
    // instanceId may be empty and amounts may be zero: those are screenable
    // candidate properties the filter reports per candidate (invalid-id /
    // dust), not batch-fatal caller errors. Type violations still reject.
    const instanceId = requireString(obj, "instanceId");
    return {
      instanceId,
      amountMicroNoid: requireNonNegativeInt(obj, "amountMicroNoid"),
      maxFeeMicroNoid: requireNonNegativeInt(obj, "maxFeeMicroNoid"),
      payer,
      payee,
      expiryHeight: requireNonNegativeInt(obj, "expiryHeight"),
      // A supplied marker is type-checked (blank is the filter's business);
      // an absent marker stays absent so requireCreationMarker can reject it.
      creationMarker: "creationMarker" in obj && obj.creationMarker !== undefined
        ? requireString(obj, "creationMarker")
        : undefined,
    };
  });

  const expected: DiscoveryRequestBody["expected"] = {
    amountMicroNoid: requirePositiveInt(expectedObj, "amountMicroNoid"),
    maxFeeMicroNoid: requirePositiveInt(expectedObj, "maxFeeMicroNoid"),
  };
  if ("payer" in expectedObj && expectedObj.payer !== undefined) {
    expected.payer = requireNonEmptyString(expectedObj, "payer");
  }
  if ("payee" in expectedObj && expectedObj.payee !== undefined) {
    expected.payee = requireNonEmptyString(expectedObj, "payee");
  }
  if ("expiryToleranceBlocks" in expectedObj && expectedObj.expiryToleranceBlocks !== undefined) {
    expected.expiryToleranceBlocks = requireNonNegativeInt(expectedObj, "expiryToleranceBlocks");
  }
  if ("expiryHeights" in expectedObj && expectedObj.expiryHeights !== undefined) {
    const heights = requireArray(expectedObj, "expiryHeights");
    const parsed: number[] = [];
    for (const h of heights) {
      if (typeof h !== "number" || !Number.isSafeInteger(h) || h < 0) {
        throw new ValidationError("VALIDATION", "expiryHeights must be non-negative integers");
      }
      parsed.push(h);
    }
    expected.expiryHeights = parsed;
  }
  if (
    "requireCreationMarker" in expectedObj &&
    expectedObj.requireCreationMarker !== undefined
  ) {
    if (typeof expectedObj.requireCreationMarker !== "boolean") {
      throw new ValidationError("VALIDATION", "requireCreationMarker must be a boolean");
    }
    expected.requireCreationMarker = expectedObj.requireCreationMarker;
  }

  return filterDiscovery(parsedCandidates, expected);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const KNOWN_PATHS = new Set([
  "/health",
  "/readyz",
  "/metrics",
  "/ladder/plan",
  "/ladder/checkin-plan",
  "/ladders",
  "/discovery/filter",
]);

/** /ladders/{id} plus its sub-resources; id is a conservative slug. */
const LADDER_PATH = /^\/ladders\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(\/(checkin-plan|checkins|heir))?$/;

/**
 * Paths that skip rate limiting: probes plus /metrics (an unthrottled
 * metrics endpoint would let quota exhaustion blind the operator; it is
 * still auth-protected when auth is configured). /health and /readyz also
 * return before the auth middleware, so probes work unauthenticated.
 */
const RATE_EXEMPT_PATHS = new Set(["/health", "/readyz", "/metrics"]);

/**
 * Read the request body without `for await`: throwing out of the async
 * iterator destroys the stream (and with it the socket), which would cost a
 * still-uploading client its 413 response. Event-based reading keeps the
 * socket alive: on over-limit we just pause, respond, then drain.
 */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.pause();
      reject(err);
    };
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        fail(new ValidationError("TOO_LARGE", "request body exceeds 64 KiB"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

/** Parsed ?height= query value; undefined when absent, validated when present. */
function parseHeightQuery(url: URL): number | undefined {
  const raw = url.searchParams.get("height");
  if (raw === null) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new ValidationError("VALIDATION", "height must be a non-negative integer");
  }
  const height = Number(raw);
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new ValidationError("VALIDATION", "height must be a non-negative integer");
  }
  return height;
}

export interface RequestHandlerOptions {
  /** Core surface override (tests inject a spec-faithful double here). */
  core?: CoreSurface;
  /** Ladder store port. Default: in-memory (process-local, non-durable). */
  store?: LadderStore;
  /** Notification sink port. Default: bounded in-memory ring buffer. */
  notifier?: Notifier;
  /** Job queue port (the API only enqueues). Default: in-memory queue. */
  jobs?: JobQueue;
  /**
   * Authentication. Default: ApiKeyAuthenticator with zero keys = OPEN mode
   * (localhost dev). Provide `{ apiKeys: { keyId: secret } }` or a custom
   * Authenticator to enforce it; enforcement is fail-closed.
   */
  auth?: Authenticator | { apiKeys: Record<string, string> };
  /** CORS allowlist of exact origins. Default: empty (no cross-origin use). */
  allowedOrigins?: readonly string[];
  /** Rate limit options. Default: 120 req / 60 s per client. */
  rateLimit?: Partial<RateLimitOptions>;
  /**
   * Metrics instance override. Default: a fresh Metrics. The host injects
   * its own when it needs a handle into the same counters — the entrypoint
   * uses this to attach the integration subsystem's status to /metrics
   * without reaching into the handler's internals (the provider call is the
   * documented Metrics.setIntegrationProvider).
   */
  metrics?: Metrics;
  /**
   * ML-DSA check-in signature authorization. Provide either a
   * {@link CheckinSignatureVerifier} or `{ keys: { keyId: publicKeyHex } }`
   * (built into a fail-closed registry verifier from packages/mldsa).
   *
   * UNSET means the layer is disabled and check-ins behave exactly as
   * before — a deployment decision made explicitly, never a fallback. When
   * set, every recorded check-in must carry a valid ML-DSA (FIPS 204)
   * signature over the exact ladder/rung/actor/height being acted on;
   * missing, malformed or invalid proofs are denied before any state
   * changes.
   */
  checkinSignatures?: CheckinSignatureVerifier | {
    keys: Record<string, string | MldsaKeyGrant>;
  };
}

/** Normalize the injected/constructed auth into an Authenticator. */
function resolveAuth(auth: RequestHandlerOptions["auth"]): Authenticator {
  if (auth === undefined) {
    return new ApiKeyAuthenticator({});
  }
  if ("authenticate" in auth && typeof auth.authenticate === "function") {
    return auth as Authenticator;
  }
  if ("apiKeys" in auth && auth.apiKeys !== null && typeof auth.apiKeys === "object") {
    return new ApiKeyAuthenticator(auth.apiKeys);
  }
  throw new Error("auth option must be an Authenticator or { apiKeys }");
}

/**
 * Normalize the ML-DSA check-in signature option into a verifier, or leave
 * it undefined when the layer is deliberately disabled. A malformed config
 * (bad key hex, zero keys) must STOP startup, not degrade into denials.
 */
function resolveCheckinSignatures(
  checkinSignatures: RequestHandlerOptions["checkinSignatures"],
): CheckinSignatureVerifier | undefined {
  if (checkinSignatures === undefined) {
    return undefined;
  }
  if (
    "verify" in checkinSignatures &&
    typeof (checkinSignatures as CheckinSignatureVerifier).verify === "function"
  ) {
    return checkinSignatures as CheckinSignatureVerifier;
  }
  if ("keys" in checkinSignatures && checkinSignatures.keys !== null && typeof checkinSignatures.keys === "object") {
    return new MldsaCheckinVerifier({ publicKeys: checkinSignatures.keys });
  }
  throw new Error("checkinSignatures option must be a CheckinSignatureVerifier or { keys }");
}

/** Build the request handler; injectable ports make server logic testable. */
export function createRequestHandler(options: RequestHandlerOptions = {}) {
  const store = options.store ?? new InMemoryLadderStore();
  const notifier = options.notifier ?? new InMemoryNotifier();
  const jobs = options.jobs ?? new InMemoryJobQueue();
  const auth = resolveAuth(options.auth);
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const limiter = new RateLimiter(options.rateLimit ?? {});
  // Separate limiter for DENIED authentication attempts, keyed only by
  // remote address (no principal exists). Without it, key brute-forcing
  // would never consume any quota: auth returns before the main limiter.
  const preAuthLimiter = new RateLimiter(options.rateLimit ?? {});
  const metrics = options.metrics ?? new Metrics();
  const checkinSignatures = resolveCheckinSignatures(options.checkinSignatures);

  const deps = (): LadderDeps => ({
    // Resolved per request by the caller; stored handlers receive it lazily.
    core: undefined as unknown as CoreSurface,
    store,
    notifier,
    jobs,
    nowMs: () => Date.now(),
    newId: () => `lddr-${crypto.randomUUID()}`,
    ...(checkinSignatures !== undefined ? { checkinSignatures } : {}),
  });
  let cachedCore: CoreSurface | undefined;

  const handler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    let observedStatus = 0;
    let observedPath = "unrouted";
    /** The parsed route path (no query) for metrics labels in catch paths. */
    let routePath: string | undefined;
    const track = (status: number, path: string): void => {
      observedStatus = status;
      observedPath = path;
    };
    const requestId = crypto.randomUUID();
    /** Request-scoped error sender: every typed error body carries requestId. */
    const fail = (
      status: number,
      code: ApiErrorCode,
      message: string,
      extraHeaders: Record<string, string> = {},
    ): void => {
      // Before routing resolves there is no path to label; use the code as a
      // stable label (e.g. "NOT_FOUND") so metrics never record an empty one.
      if (routePath === undefined) {
        track(status, code);
      } else {
        track(status, routePath);
      }
      sendError(res, status, code, message, extraHeaders, requestId);
    };
    try {
      // Security headers + request id on EVERY response from this point,
      // including error paths (setHeader merges with later writeHead calls).
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        res.setHeader(name, value);
      }
      res.setHeader("x-request-id", requestId);

      // Malformed request targets (e.g. "//") throw here; that must stay
      // inside the error boundary or a single bad request kills the process.
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        fail(400, "VALIDATION", "malformed request target");
        return;
      }
      const path = url.pathname;
      // Metrics labels must never include query strings: catch paths would
      // otherwise create one label per distinct query value.
      routePath = path;
      const method = req.method ?? "GET";

      // ---- CORS allowlist -------------------------------------------------
      const origin = req.headers.origin;
      const originAllowed =
        typeof origin === "string" && origin.length > 0 && allowedOrigins.has(origin);
      if (originAllowed) {
        res.setHeader("access-control-allow-origin", origin as string);
        res.setHeader("vary", "Origin");
      }

      // Preflight: browsers send OPTIONS without credentials, so this runs
      // before auth and rate limiting.
      if (method === "OPTIONS") {
        if (originAllowed) {
          track(204, path);
          res.writeHead(204, {
            "access-control-allow-methods": "GET, POST, OPTIONS",
            "access-control-allow-headers": `content-type, ${API_KEY_HEADER}`,
            "access-control-max-age": "600",
          });
          res.end();
        } else {
          fail(403, "FORBIDDEN", "origin not allowed");
        }
        return;
      }

      if (!KNOWN_PATHS.has(path) && !LADDER_PATH.test(path)) {
        fail(404, "NOT_FOUND", "unknown path");
        return;
      }

      if (path === "/health") {
        if (method !== "GET") {
          fail(405, "METHOD_NOT_ALLOWED", "use GET for this path");
          return;
        }
        const body: HealthBody = { ok: true, service: "rung-api", version: API_VERSION };
        track(200, path);
        sendJson(res, 200, body);
        return;
      }

      // ---- Readiness (public: orchestrators probe it unauthenticated) -----
      if (path === "/readyz") {
        if (method !== "GET") {
          fail(405, "METHOD_NOT_ALLOWED", "use GET for this path");
          return;
        }
        const authMode: ReadyBody["checks"]["auth"] =
          !(auth instanceof ApiKeyAuthenticator) || auth.configured
            ? "configured"
            : "open";
        const body: ReadyBody = {
          ok: true,
          ready: true,
          checks: { store: "ok", auth: authMode },
        };
        try {
          await store.healthCheck();
        } catch {
          body.ok = false;
          body.ready = false;
          body.checks.store = "error";
          track(503, path);
          sendJson(res, 503, body);
          return;
        }
        track(200, path);
        sendJson(res, 200, body);
        return;
      }

      // ---- Auth middleware (fail-closed when configured) ------------------
      // /health and /readyz returned above, so every request that reaches
      // this point is authenticated when auth is enforcing. Auth runs BEFORE
      // rate limiting so the limiter can key on the API key id; an
      // unauthenticated flood still hits the limiter (auth lookup is cheap,
      // in-memory, and itself bounded).
      const authEnforcing =
        !(auth instanceof ApiKeyAuthenticator) || auth.configured;
      let principalId: string | undefined;
      if (authEnforcing) {
        let failure: "denied" | "error" | undefined;
        try {
          const principal = await auth.authenticate(req.headers);
          failure = principal === undefined ? "denied" : undefined;
          principalId = principal?.id;
        } catch {
          // Fail closed: any authenticator failure denies the request, and it
          // is reported as INTERNAL (not 401) so a broken auth backend stays
          // distinguishable from a client with a bad key.
          failure = "error";
        }
        if (failure !== undefined) {
          // Denied attempts must still consume a bounded per-ADDRESS quota
          // (CWE-307): otherwise key brute-forcing would never be throttled.
          const addrKey = preAuthLimiter.keyFor(
            undefined,
            req.socket.remoteAddress,
            req.headers as Record<string, string | string[] | undefined>,
          );
          const preAuth = preAuthLimiter.hit(addrKey);
          if (!preAuth.allowed) {
            fail(429, "RATE_LIMITED", "too many rejected authentication attempts", {
              "retry-after": String(preAuth.retryAfterSeconds),
            });
            return;
          }
          if (failure === "error") {
            fail(500, "INTERNAL", "authentication failed");
            return;
          }
          fail(401, "UNAUTHORIZED", `missing or invalid ${API_KEY_HEADER} header`);
          return;
        }
      }

      // ---- Rate limiting (per key id, else per remote address) ------------
      if (!RATE_EXEMPT_PATHS.has(path)) {
        const decision = limiter.check(
          req as { socket: { remoteAddress?: string | undefined }; headers: typeof req.headers },
          principalId,
        );
        if (!decision.allowed) {
          fail(429, "RATE_LIMITED", "rate limit exceeded, slow down", {
            "retry-after": String(decision.retryAfterSeconds),
          });
          return;
        }
      }

      // ---- Method gate -----------------------------------------------------
      // Body-carrying routes are POST-only; read routes are GET-only.
      const ladderMatch = LADDER_PATH.exec(path);
      const ladderSub = ladderMatch?.[2];
      const isBodyRoute =
        path === "/ladder/plan" ||
        path === "/ladder/checkin-plan" ||
        path === "/discovery/filter" ||
        path === "/ladders" ||
        ladderSub === "/checkin-plan" ||
        ladderSub === "/checkins";
      const isReadRoute =
        path === "/metrics" ||
        path === "/ladders" ||
        (ladderMatch !== null && ladderMatch !== undefined && (ladderSub === undefined || ladderSub === "/heir"));
      if (!isBodyRoute && !isReadRoute) {
        fail(404, "NOT_FOUND", "unknown path");
        return;
      }
      // /ladders accepts both POST (create) and GET (list); every other
      // route is strictly one of the two.
      if (isBodyRoute && isReadRoute) {
        if (method !== "POST" && method !== "GET") {
          fail(405, "METHOD_NOT_ALLOWED", "use GET or POST for this path");
          return;
        }
      } else if (isBodyRoute && method !== "POST") {
        fail(405, "METHOD_NOT_ALLOWED", "use POST for this path");
        return;
      } else if (isReadRoute && method !== "GET") {
        fail(405, "METHOD_NOT_ALLOWED", "use GET for this path");
        return;
      }

      // Exact media-type match (parameters like charset=utf-8 are fine;
      // lookalikes such as application/jsonp are not). Only checked when a
      // body will actually be read (POST on a body route).
      if (isBodyRoute && method === "POST") {
        const contentType = req.headers["content-type"] ?? "";
        const mediaType = contentType.split(";", 1)[0]!.trim().toLowerCase();
        if (mediaType !== "application/json") {
          fail(415, "VALIDATION", "content-type must be application/json");
          return;
        }
      }

      const core = cachedCore ?? options.core ?? (await getCore());
      cachedCore = core;

      let result: unknown;
      let resultStatus = 200;
      if (path === "/ladder/plan") {
        const raw = await readBody(req);
        result = buildLadderPlan(core, parseJsonBody(raw));
      } else if (path === "/ladder/checkin-plan") {
        const raw = await readBody(req);
        result = await handleCheckinPlan(core, parseJsonBody(raw));
      } else if (path === "/discovery/filter") {
        const raw = await readBody(req);
        result = handleDiscoveryFilter(parseJsonBody(raw));
      } else if (path === "/metrics") {
        result = metrics.snapshot();
      } else if (path === "/ladders" && method === "POST") {
        const raw = await readBody(req);
        const created = await createLadder({ ...deps(), core }, parseJsonBody(raw));
        result = created.body;
        resultStatus = created.status;
      } else if (path === "/ladders" && method === "GET") {
        result = await listLadders(store);
      } else {
        const match = ladderMatch!;
        const id = match[1]!;
        const sub = match[2];
        if (sub === undefined) {
          if (method !== "GET") {
            fail(405, "METHOD_NOT_ALLOWED", "use GET for this path");
            return;
          }
          result = await getLadder(store, id, parseHeightQuery(url));
        } else if (sub === "/checkin-plan") {
          const raw = await readBody(req);
          result = await ladderCheckinPlan(store, id, parseJsonBody(raw));
        } else if (sub === "/checkins") {
          const raw = await readBody(req);
          const d = { ...deps(), core };
          result = await recordCheckin(d, id, parseJsonBody(raw));
        } else {
          // /heir: height query is REQUIRED (recoverability is time-bound).
          const height = parseHeightQuery(url);
          if (height === undefined) {
            throw new ValidationError("VALIDATION", "missing query parameter: height");
          }
          result = await ladderHeirStatus(store, id, height);
        }
      }

      track(resultStatus, path);
      sendJson(res, resultStatus, result);
    } catch (err) {
      const mapped = mapError(err);
      if (mapped.code === "TOO_LARGE") {
        // Drain whatever is still in flight so the socket stays sane, then
        // answer 413 with a closed connection (an unconsumed body would
        // otherwise desync keep-alive framing).
        track(mapped.status, routePath ?? observedPath);
        req.resume();
        const payload = JSON.stringify({
          error: { code: mapped.code, message: mapped.message, requestId },
        });
        res.writeHead(mapped.status, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          "cache-control": "no-store",
          connection: "close",
        });
        res.end(payload);
        return;
      }
      fail(mapped.status, mapped.code, mapped.message);
    } finally {
      // Errors thrown between route detection and the first tracked response
      // default to the mapped status they produced.
      metrics.observe(req, observedStatus || 500, observedPath);
    }
  };
  // Last-resort rejection boundary: nothing a client sends may reject the
  // handler promise unhandled (that would terminate the process).
  return (req: IncomingMessage, res: ServerResponse): void => {
    handler(req, res).catch(() => {
      try {
        if (!res.headersSent) {
          sendError(res, 500, "INTERNAL", "internal error");
        } else {
          res.destroy();
        }
      } catch {
        // socket already gone; nothing left to do
      }
    });
  };
}

/** Start the server bound to 127.0.0.1. port 0 => OS-assigned ephemeral port. */
export function startServer(options: RequestHandlerOptions & { port?: number } = {}) {
  // The Metrics instance must be created HERE so the host can hold it (the
  // entrypoint attaches the integration status provider through it) while
  // the handler records into the same one.
  const metrics = options.metrics ?? new Metrics();
  const handler = createRequestHandler({ ...options, metrics });
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  // Do not let a slow client hold the process open forever.
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return new Promise<{
    server: http.Server;
    port: number;
    close: () => Promise<void>;
    /** The handler's Metrics instance (the host may attach an integration provider). */
    metrics: Metrics;
  }>(
    (resolve, reject) => {
      const port = options.port ?? 0;
      // Bind failures (EADDRINUSE, EACCES) must reject this promise, not
      // crash the process through an unhandled 'error' event.
      const onListenError = (err: Error): void => {
        reject(err);
      };
      server.once("error", onListenError);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", onListenError);
        const address = server.address();
        const boundPort =
          address !== null && typeof address === "object" ? address.port : port;
        resolve({
          server,
          port: boundPort,
          close: () =>
            new Promise<void>((res, rej) => {
              server.close((err) => (err ? rej(err) : res()));
            }),
          metrics,
        });
      });
    },
  );
}

// Direct-run entrypoint: `node --experimental-strip-types src/server.ts`.
// Test files import { startServer } instead and never hit this branch.
//
// Startup is the coordinator glue (merge of the integration lanes) and is
// fail-closed end to end: any misconfiguration — malformed RUNG_API_KEYS, an
// unusable ladder store (RUNG_STORE_DIR), a bad deploy mode or backend
// value — stops the process with exit code 1 instead of degrading. Nothing
// is served until every component resolved.
//
//   1. parse RUNG_API_KEYS / RUNG_CORS_ORIGINS (refuses malformed values);
//   2. resolve the ladder store from the environment (RUNG_STORE_DIR /
//      RUNG_STORE_BACKEND) via resolveLadderStoreFromEnv BEFORE startServer,
//      failing closed on store errors;
//   3. start the notify/jobs/ops/chain integration subsystem
//      (startIntegrations) and attach its status to /metrics;
//   4. bind the API;
//   5. shut everything down gracefully on SIGTERM/SIGINT (SIGTERM is the
//      container stop signal): stop accepting connections, wait for the
//      integration subsystem to settle, exit 0 (1 on shutdown failure).
if (process.argv[1] !== undefined && process.argv[1].endsWith("server.ts")) {
  void runEntrypoint();
}

/**
 * Collect the rung snapshots the integration jobs evaluate, across every
 * ladder in the store. Plain structural data only (see packages/jobs
 * RungView); the store's own validation has already checked the shapes.
 */
function collectRungViews(store: LadderStore): Promise<readonly RungView[]> {
  return store.list().then((ladders) =>
    ladders.flatMap((ladder) =>
      ladder.rungs.map((rung) => ({
        index: rung.index,
        expiryHeight: rung.term.expiryHeight,
        amountMicroNoid: rung.term.amountMicroNoid,
        status: rung.status,
      })),
    ),
  );
}

async function runEntrypoint(): Promise<void> {
  const die = (message: string): never => {
    console.error(`rung-api failed to start: ${message}`);
    process.exit(1);
  };

  // ---- 1. Authentication + CORS configuration ------------------------------
  const port = Number(process.env.RUNG_API_PORT ?? "8787");
  // Open mode ONLY when RUNG_API_KEYS is absent/blank. A set-but-unparseable
  // value must STOP startup (fail closed): silently falling back to open mode
  // would expose every ladder route to whoever can reach the loopback API.
  // Format: comma-separated "keyId:secret" pairs; empty segments, missing
  // separators, empty ids/secret and duplicate ids are all fatal. Error
  // messages echo only the KEY-ID half (an operator-chosen identifier);
  // anything that could be a secret is redacted — a real credential must
  // never reach the startup log (CWE-532).
  const describeKeyEntry = (pair: string): string => {
    const sep = pair.indexOf(":");
    // A whole entry with no ':' at all may be a bare secret typed without
    // its id, so it is redacted entirely; with a separator, only the part
    // before it (the id) is shown.
    return sep === -1
      ? "<redacted: no ':' separator>"
      : `${JSON.stringify(pair.slice(0, sep))}:***`;
  };
  const apiKeys: Record<string, string> = {};
  const rawKeys = process.env.RUNG_API_KEYS;
  if (rawKeys !== undefined && rawKeys.trim().length > 0) {
    let entryNumber = 0;
    for (const segment of rawKeys.split(",")) {
      entryNumber += 1;
      const pair = segment.trim();
      const idx = pair.indexOf(":");
      if (pair.length === 0 || idx <= 0 || idx === pair.length - 1) {
        die(
          `invalid RUNG_API_KEYS: malformed entry #${entryNumber} ` +
            `${describeKeyEntry(pair)} (expected keyId:secret)`,
        );
      }
      const keyId = pair.slice(0, idx).trim();
      const secret = pair.slice(idx + 1).trim();
      if (keyId.length === 0 || secret.length === 0) {
        die(
          `invalid RUNG_API_KEYS: malformed entry #${entryNumber} ` +
            `${describeKeyEntry(pair)} (keyId and secret must be non-empty)`,
        );
      }
      if (keyId in apiKeys) {
        die(`invalid RUNG_API_KEYS: duplicate key id "${keyId}"`);
      }
      apiKeys[keyId] = secret;
    }
  }
  const allowedOrigins = (process.env.RUNG_CORS_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

  // ---- 1b. ML-DSA check-in signature keys (quantum-safe authorization) ----
  // Absent/blank = the layer is DISABLED (explicit deployment decision;
  // check-ins behave as before). When set, every recorded check-in must
  // carry a valid ML-DSA (FIPS 204) signature over the exact ladder/rung/
  // actor/height being acted on. Format: comma-separated "keyId:publicKeyHex"
  // pairs of ML-DSA-65 PUBLIC keys — these are registry entries, NOT
  // secrets, so echoing the id in an error is safe; a malformed value stops
  // startup (fail closed) exactly like a malformed RUNG_API_KEYS. Env keys
  // are unscoped (every ladder, both actors); per-ladder/per-actor grants
  // need the programmatic startServer option. Duplicates are checked with
  // Object.hasOwn on a prototype-free map so ids like "constructor" or
  // "__proto__" are accepted once and only once.
  let checkinSignatureKeys: Record<string, string> | undefined;
  const rawCheckinKeys = process.env.RUNG_CHECKIN_MLDSA_KEYS;
  if (rawCheckinKeys !== undefined && rawCheckinKeys.trim().length > 0) {
    const keys: Record<string, string> = Object.create(null);
    for (const segment of rawCheckinKeys.split(",")) {
      const pair = segment.trim();
      const idx = pair.indexOf(":");
      if (pair.length === 0 || idx <= 0 || idx === pair.length - 1) {
        die(`invalid RUNG_CHECKIN_MLDSA_KEYS: malformed entry "${pair}" (expected keyId:publicKeyHex)`);
      }
      const keyId = pair.slice(0, idx).trim();
      const publicKeyHex = pair.slice(idx + 1).trim();
      if (keyId.length === 0 || publicKeyHex.length === 0) {
        die(`invalid RUNG_CHECKIN_MLDSA_KEYS: keyId and publicKeyHex must be non-empty`);
      }
      if (Object.hasOwn(keys, keyId)) {
        die(`invalid RUNG_CHECKIN_MLDSA_KEYS: duplicate key id "${keyId}"`);
      }
      // Parse eagerly so a bad key stops startup instead of denying every
      // later check-in with a confusing verification failure.
      try {
        importPublicKey(publicKeyHex);
      } catch (err) {
        die(`invalid RUNG_CHECKIN_MLDSA_KEYS: key "${keyId}": ${
          err instanceof Error ? err.message : String(err)
        }`);
      }
      keys[keyId] = publicKeyHex;
    }
    checkinSignatureKeys = keys;
  }

  // ---- 2. Ladder store from the environment (fail closed) ------------------
  // Always resolved BEFORE startServer; a rejection exits 1. With
  // RUNG_STORE_DIR set this opens the durable persistent store (a corrupt
  // store that no backup can recover refuses to start). With both vars unset
  // a non-test process also refuses: silently serving non-durable ladders is
  // the exact failure this resolution exists to prevent.
  const resolved = await resolveLadderStoreFromEnv().catch((err: unknown) =>
    die(`failed to resolve the ladder store from the environment: ${
      err instanceof Error ? err.message : String(err)
    }`),
  );
  // The entrypoint must know which backend it got: the persistent store's
  // directory is an operational fact worth one log line; in-memory is the
  // explicit dev/test escape hatch and must be loud so nobody mistakes it
  // for durability.
  if (resolved.store instanceof PersistentLadderStore) {
    console.log(`rung-api ladder store: persistent (${resolved.dir})`);
  } else {
    console.log("rung-api ladder store: in-memory (non-durable; data dies with the process)");
  }

  // ---- 3. Integrations (notify / jobs / ops / chain) -----------------------
  // Ticks are block heights fed by the chain adapter's read-only status poll
  // (loopback-only, fails soft when no node is up); the wall-clock timer
  // below drives one tick every INTEGRATION_TICK_INTERVAL_MS (timer ticks are
  // coalesced inside the handle), so scheduler jobs, snapshot refreshes and
  // notify drains actually run in the wired server. Both notify channels
  // start DISABLED (fail closed): events stay queued until delivery is
  // configured. Rung snapshots come from the same store the API serves; the
  // initial one is read BEFORE the subsystem starts so the first evaluation
  // sees the ladders already on disk (a startup store failure exits 1 like
  // any other fail-closed start error). The loadRungs port is synchronous —
  // it serves the latest completed snapshot and kicks off the next async
  // refresh in the background.
  //
  // SCOPE (documented limitation of this glue): the integration subsystem
  // is per-ladder-shaped — one handle models ONE ladder domain under its
  // configured `ladderId` (default "default"), and every dedupe key
  // (`checkin-reminder:<ladder>:<height>`, `rung-expired:<ladder>:...`)
  // is namespaced by that id. This wiring feeds ALL stored ladders into
  // one aggregate handle: reminder/expiry/recoverable semantics stay
  // correct at the aggregate level (earliest funded expiry, expired rungs,
  // recoverable set are computed over the whole snapshot), but two
  // ladders whose rungs share an index AND an expiry height collide on
  // the expiry dedupe key and produce ONE event for both, and per-ladder
  // event attribution is lost. Per-ladder scheduling (one handle per
  // stored ladder, lifecycle-managed as ladders come and go) is the
  // follow-up work that removes this — see apps/api/src/integrations.ts's
  // own notes on multi-handle store sharing.
  const initialRungs = await collectRungViews(resolved.store).catch((err: unknown) =>
    die(`failed to load the initial ladder snapshot: ${
      err instanceof Error ? err.message : String(err)
    }`),
  );
  const loadedRungs: RungView[] = [...initialRungs];
  let integrations: IntegrationsHandle;
  try {
    integrations = startIntegrations({
      timerMs: INTEGRATION_TICK_INTERVAL_MS,
      loadRungs: () => {
        void collectRungViews(resolved.store).then(
          (rungs) => {
            loadedRungs.length = 0;
            loadedRungs.push(...rungs);
          },
          (err: unknown) => {
            // Snapshot-refresh failures must not reject into the void (they
            // happen inside a job tick): degrade to the last good snapshot
            // and let the ops logger record it.
            integrations.logger.errorFrom("integrations.load_rungs_failed", err, {});
          },
        );
        return loadedRungs;
      },
    });
  } catch (err) {
    die(err instanceof Error ? err.message : String(err));
  }

  // ---- 4. HTTP server -------------------------------------------------------
  // The parsed keys go into the ApiKeyAuthenticator unconditionally: with
  // zero keys the constructor still resolves the deploy mode (production on
  // any real process) and enforces, denying every protected route — the
  // int2 fail-closed contract. Passing nothing here would build the same
  // authenticator implicitly; passing it explicitly keeps the env wiring
  // visible at the entrypoint.
  const started = await startServer({
    port: Number.isSafeInteger(port) && port > 0 ? port : 0,
    store: resolved.store,
    auth: { apiKeys },
    allowedOrigins,
    ...(checkinSignatureKeys !== undefined ? { checkinSignatures: { keys: checkinSignatureKeys } } : {}),
  }).catch((err: unknown) =>
    die(err instanceof Error ? err.message : String(err)),
  );

  // ---- 5. Integration status on /metrics ------------------------------------
  // The request handler builds its own Metrics instance, so the snapshot is
  // attached through startServer's injectable one. The provider is the
  // documented one-liner (see apps/api/src/metrics.ts): a throwing provider
  // is swallowed and the key omitted, so a broken status can never take
  // /metrics down. `metricsText` is not embedded: the integration registry
  // only reports series AFTER the first observation, and the two states must
  // not disagree inside one document.
  started.metrics.setIntegrationProvider(() => integrations.status());

  // Never log secrets; the bind address is the only operational fact.
  console.log(`rung-api listening on 127.0.0.1:${started.port}`);

  // ---- 6. Graceful shutdown (SIGTERM is the container stop signal) ----------
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return; // second signal waits for the first shutdown
    shuttingDown = true;
    console.log(`rung-api ${signal} received; shutting down`);
    // Bounded: a hung close (a request wedged past its own timeouts) must
    // not keep the container stopping forever. On timeout the process is
    // killed from outside anyway; a non-zero exit here reports it honestly.
    const force = setTimeout(() => {
      console.error("rung-api shutdown timed out after 10s; forcing exit");
      process.exit(1);
    }, 10_000);
    force.unref();
    try {
      // Stop accepting connections, then let the integration subsystem
      // drain its in-flight tick (scheduler + notify) before exit.
      await Promise.all([started.close(), integrations.stop()]);
      process.exitCode = 0;
    } catch (err) {
      console.error(
        `rung-api shutdown failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    }
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}
