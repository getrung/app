/**
 * Rung backend API server.
 *
 * Zero-dependency node:http server bound to 127.0.0.1 only. JSON only.
 * Every error body carries a typed code: {error:{code,message}}.
 * No chain calls, no auth yet — must NOT be exposed publicly as-is.
 */
import http from "node:http";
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
import { planCheckin, summarizeCheckin, unknownCompletedIndexes } from "./checkin.ts";
import type { CheckinAction } from "./checkin.ts";
import { filterDiscovery } from "./discovery.ts";
import { isRungError } from "./core-errors.ts";

/** API version reported by /health. */
export const API_VERSION = "0.1.0";

/** Hard cap on request body size, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** Nominal blocks per day on Parano1d (documented estimate basis). */
export const NOMINAL_BLOCKS_PER_DAY = 2880;

interface ErrorBody {
  error: { code: ApiErrorCode; message: string };
}

interface HealthBody {
  ok: true;
  service: "rung-api";
  version: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: ApiErrorCode,
  message: string,
): void {
  const body: ErrorBody = { error: { code, message } };
  sendJson(res, status, body);
}

/** Map a thrown error to a (status, typed code) pair without leaking internals. */
function mapError(err: unknown): { status: number; code: ApiErrorCode; message: string } {
  if (err instanceof ValidationError) {
    const status = err.code === "TOO_LARGE" ? 413 : 400;
    return { status, code: err.code, message: err.message };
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

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

interface PlanRequestBody {
  owner: string;
  heir: string;
  startHeight: number;
  silenceBlocks: number;
  periodBlocks: number;
  rungCount: number;
  totalAmountMicroNoid: number;
  maxFeeMicroNoid: number;
}

const PLAN_FIELDS = [
  "owner",
  "heir",
  "startHeight",
  "silenceBlocks",
  "periodBlocks",
  "rungCount",
  "totalAmountMicroNoid",
  "maxFeeMicroNoid",
] as const;

async function handleLadderPlan(
  core: CoreSurface,
  body: Record<string, unknown>,
): unknown {
  rejectUnknownFields(body, PLAN_FIELDS);
  const params: PlanRequestBody = {
    owner: requireNonEmptyString(body, "owner"),
    heir: requireNonEmptyString(body, "heir"),
    startHeight: requireNonNegativeInt(body, "startHeight"),
    silenceBlocks: requirePositiveInt(body, "silenceBlocks"),
    periodBlocks: requirePositiveInt(body, "periodBlocks"),
    rungCount: requirePositiveInt(body, "rungCount"),
    totalAmountMicroNoid: requireNonNegativeInt(body, "totalAmountMicroNoid"),
    maxFeeMicroNoid: requirePositiveInt(body, "maxFeeMicroNoid"),
  };
  // Distinct non-empty owner/heir: checked here and again by core.
  if (params.owner === params.heir) {
    throw new ValidationError("VALIDATION", "owner and heir must be distinct");
  }

  // Delegate all numeric bounds to core so one source of truth governs.
  core.validateLadderParams(params);

  const terms = core.buildTerms(params);
  const fundingFee = core.estimateFundingTxFee(params.rungCount);
  const closeFee = core.estimateCloseFee();
  // A full check-in = collect every still-live rung (one close tx each) then
  // fund the fresh ladder in one tx. Without real ladder state the plan can
  // only assume the worst case: all N rungs still live and collectable.
  const checkinFee = core.estimateCheckInFee(params.rungCount, params.rungCount);

  return {
    terms,
    fees: {
      // All fee numbers are estimates from the lane-1 fee formula
      // (5,000/tx + 100/input + 700/output + 2,500 per net new slot).
      fundingTxMicroNoid: fundingFee,
      closeOneRungMicroNoid: closeFee,
      fullCheckinMicroNoid: checkinFee,
    },
    summary: {
      rungCount: params.rungCount,
      perRungAmountMicroNoid: params.totalAmountMicroNoid / params.rungCount,
      firstExpiryHeight: terms[0]!.expiryHeight,
      lastExpiryHeight: terms[terms.length - 1]!.expiryHeight,
      nominalDaysToLastExpiry: Math.ceil(
        (terms[terms.length - 1]!.expiryHeight - params.startHeight) /
          NOMINAL_BLOCKS_PER_DAY,
      ),
    },
  };
}

interface CheckinRequestBody {
  terms: unknown;
  currentHeight: number;
  completedIndexes: number[];
}

const CHECKIN_FIELDS = ["terms", "currentHeight", "completedIndexes"] as const;

async function handleCheckinPlan(
  core: CoreSurface,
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

  void core; // core surface kept for symmetry; planning is pure JSON math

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

async function handleDiscoveryFilter(
  core: CoreSurface,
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
  void core; // discovery filtering is pure JSON math against expected terms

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

const KNOWN_PATHS = new Set(["/health", "/ladder/plan", "/ladder/checkin-plan", "/discovery/filter"]);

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

export interface RequestHandlerOptions {
  /** Core surface override (tests inject a spec-faithful double here). */
  core?: CoreSurface;
}

/** Build the request handler; injectable core makes server logic testable. */
export function createRequestHandler(options: RequestHandlerOptions = {}) {
  const handler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    try {
      // Malformed request targets (e.g. "//") throw here; that must stay
      // inside the error boundary or a single bad request kills the process.
      let path: string;
      try {
        path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        sendError(res, 400, "VALIDATION", "malformed request target");
        return;
      }
      const method = req.method ?? "GET";

      if (!KNOWN_PATHS.has(path)) {
        sendError(res, 404, "NOT_FOUND", "unknown path");
        return;
      }

      if (path === "/health") {
        if (method !== "GET") {
          sendError(res, 405, "METHOD_NOT_ALLOWED", "use GET for this path");
          return;
        }
        const body: HealthBody = { ok: true, service: "rung-api", version: API_VERSION };
        sendJson(res, 200, body);
        return;
      }

      // All remaining paths are POST-only.
      if (method !== "POST") {
        sendError(res, 405, "METHOD_NOT_ALLOWED", "use POST for this path");
        return;
      }

      // Exact media-type match (parameters like charset=utf-8 are fine;
      // lookalikes such as application/jsonp are not).
      const contentType = req.headers["content-type"] ?? "";
      const mediaType = contentType.split(";", 1)[0]!.trim().toLowerCase();
      if (mediaType !== "application/json") {
        sendError(res, 415, "VALIDATION", "content-type must be application/json");
        return;
      }

      const raw = await readBody(req);
      const body = parseJsonBody(raw);

      const core = options.core ?? (await getCore());
      let result: unknown;
      if (path === "/ladder/plan") {
        result = await handleLadderPlan(core, body);
      } else if (path === "/ladder/checkin-plan") {
        result = await handleCheckinPlan(core, body);
      } else if (path === "/discovery/filter") {
        result = await handleDiscoveryFilter(core, body);
      } else {
        sendError(res, 404, "NOT_FOUND", "unknown path");
        return;
      }
      sendJson(res, 200, result);
    } catch (err) {
      const mapped = mapError(err);
      if (mapped.code === "TOO_LARGE") {
        // Drain whatever is still in flight so the socket stays sane, then
        // answer 413 with a closed connection (an unconsumed body would
        // otherwise desync keep-alive framing).
        req.resume();
        const payload = JSON.stringify({ error: { code: mapped.code, message: mapped.message } });
        res.writeHead(mapped.status, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          "cache-control": "no-store",
          connection: "close",
        });
        res.end(payload);
        return;
      }
      sendError(res, mapped.status, mapped.code, mapped.message);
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
  const handler = createRequestHandler(options);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  // Do not let a slow client hold the process open forever.
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return new Promise<{ server: http.Server; port: number; close: () => Promise<void> }>(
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
        });
      });
    },
  );
}

// Direct-run entrypoint: `node --experimental-strip-types src/server.ts`.
// Test files import { startServer } instead and never hit this branch.
if (process.argv[1] !== undefined && process.argv[1].endsWith("server.ts")) {
  const port = Number(process.env.RUNG_API_PORT ?? "8787");
  startServer({ port: Number.isSafeInteger(port) && port > 0 ? port : 0 })
    .then(({ port: bound }) => {
      // Never log secrets; the bind address is the only operational fact.
      console.log(`rung-api listening on 127.0.0.1:${bound}`);
    })
    .catch((err: unknown) => {
      console.error(
        `rung-api failed to start: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    });
}
