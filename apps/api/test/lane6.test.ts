/**
 * Lane 6 HTTP tests: ladders CRUD, stored check-in plan + record, heir
 * recoverable status, readiness, metrics, auth on/off, rate limiting,
 * security headers, CORS allowlist. Every test hits a REAL http server on an
 * ephemeral 127.0.0.1 port via fetch; core is the spec-faithful double.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { startServer, SECURITY_HEADERS, API_KEY_HEADER } from "../src/server.ts";
import { InMemoryLadderStore } from "../src/store.ts";
import { InMemoryNotifier, InMemoryJobQueue } from "../src/defaults.ts";
import { setCore, resetCore, type CoreSurface } from "../src/core-adapter.ts";
import type { RungTerm, LadderParams } from "../../../packages/core/src/ladder.ts";
import type { LadderStore, NewLadder, RungClosePatch, StoredLadder } from "../src/ports.ts";
import { StoreError } from "../src/ports.ts";

// ---------------------------------------------------------------------------
// Spec-faithful core double (same as api.test.ts)
// ---------------------------------------------------------------------------

const NOMINAL_BLOCKS_PER_DAY = 2880;
const MAX_SILENCE_BLOCKS = 365 * NOMINAL_BLOCKS_PER_DAY;
const MAX_PERIOD_BLOCKS = 30 * NOMINAL_BLOCKS_PER_DAY;
const MIN_RUNG_AMOUNT_MICRONOID = 1_000;
const MAX_TOTAL_AMOUNT_MICRONOID = 1_000_000_000_000;
const MIN_FEE_CAP_MICRONOID = 100;

function fundingFee(rungCount: number): number {
  return 5_000 + 100 * 1 + 700 * (1 + rungCount) + 2_500 * rungCount;
}

function closeFee(): number {
  return 5_000 + 100 * 1 + 700 * 1;
}

class TestRungError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RungError";
    this.code = code;
  }
}

function validateLadderParams(params: LadderParams): void {
  if (params.owner === params.heir) {
    throw new TestRungError("INVALID_ADDRESSES", "owner and heir addresses must be distinct");
  }
  if (params.rungCount < 1 || params.rungCount > 1024) {
    throw new TestRungError("INVALID_COUNT", "rungCount must be between 1 and 1024");
  }
  if (params.silenceBlocks < 1 || params.silenceBlocks > MAX_SILENCE_BLOCKS) {
    throw new TestRungError("INVALID_PERIOD", "silenceBlocks out of bounds");
  }
  if (params.periodBlocks < 1 || params.periodBlocks > MAX_PERIOD_BLOCKS) {
    throw new TestRungError("INVALID_PERIOD", "periodBlocks out of bounds");
  }
  if (params.totalAmountMicroNoid < params.rungCount * MIN_RUNG_AMOUNT_MICRONOID) {
    throw new TestRungError("INVALID_AMOUNT", "total too small");
  }
  if (params.totalAmountMicroNoid > MAX_TOTAL_AMOUNT_MICRONOID) {
    throw new TestRungError("INVALID_AMOUNT", "total too large");
  }
  if (params.totalAmountMicroNoid % params.rungCount !== 0) {
    throw new TestRungError("INVALID_AMOUNT", "total must divide evenly");
  }
  if (params.maxFeeMicroNoid < MIN_FEE_CAP_MICRONOID) {
    throw new TestRungError("INVALID_AMOUNT", "fee cap too low");
  }
}

function buildTerms(params: LadderParams): RungTerm[] {
  validateLadderParams(params);
  const perRung = params.totalAmountMicroNoid / params.rungCount;
  const base = params.startHeight + params.silenceBlocks;
  return Array.from({ length: params.rungCount }, (_, k) => ({
    index: k,
    payer: params.heir,
    payee: params.owner,
    expiryHeight: base + k * params.periodBlocks,
    maxFeeMicroNoid: params.maxFeeMicroNoid,
    amountMicroNoid: perRung,
  }));
}

const fakeCore: CoreSurface = {
  validateLadderParams,
  buildTerms,
  estimateFundingTxFee: fundingFee,
  estimateCloseFee: closeFee,
  estimateCheckInFee: (collectCount, freshRungCount) =>
    collectCount * closeFee() + (freshRungCount > 0 ? fundingFee(freshRungCount) : 0),
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Started {
  baseUrl: string;
  close: () => Promise<void>;
}

async function start(opts: Parameters<typeof startServer>[0] = {}): Promise<Started> {
  setCore(fakeCore);
  const { port, close } = await startServer({ port: 0, ...opts });
  return { baseUrl: `http://127.0.0.1:${port}`, close };
}

interface Resp {
  status: number;
  json: any;
  headers: Map<string, string>;
}

async function req(
  base: string,
  path: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Resp> {
  const res = await fetch(base + path, {
    method,
    headers:
      body === undefined
        ? headers
        : { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, headers: new Map(res.headers.entries()) };
}

const VALID_PLAN = {
  owner: "noid1owner",
  heir: "noid1heir",
  startHeight: 1_000,
  silenceBlocks: 2_880,
  periodBlocks: 144,
  rungCount: 4,
  totalAmountMicroNoid: 40_000,
  maxFeeMicroNoid: 5_800,
};

async function createLadderOk(s: Started, overrides: Record<string, unknown> = {}) {
  const res = await req(s.baseUrl, "/ladders", "POST", { ...VALID_PLAN, ...overrides });
  assert.equal(res.status, 201);
  return res.json as { id: string; terms: RungTerm[] };
}

// ---------------------------------------------------------------------------
// Ladder CRUD flow
// ---------------------------------------------------------------------------

test("POST /ladders creates a ladder with deterministic terms (201)", async () => {
  const s = await start();
  try {
    const res = await req(s.baseUrl, "/ladders", "POST", VALID_PLAN);
    assert.equal(res.status, 201);
    assert.match(res.json.id, /^lddr-[0-9a-f-]{36}$/);
    assert.equal(res.json.owner, "noid1owner");
    assert.equal(res.json.heir, "noid1heir");
    assert.equal(res.json.rungCount, 4);
    assert.deepEqual(
      res.json.terms.map((t: RungTerm) => t.expiryHeight),
      [3880, 4024, 4168, 4312],
    );
    // Fee math identical to /ladder/plan.
    assert.equal(res.json.fees.fundingTxMicroNoid, 18_600);
    assert.equal(res.json.fees.fullCheckinMicroNoid, 41_800);
  } finally {
    await s.close();
  }
});

test("ladder CRUD flow: create -> list -> get -> checkin record -> plan", async () => {
  const s = await start();
  try {
    const created = await createLadderOk(s);

    const list = await req(s.baseUrl, "/ladders", "GET", undefined);
    assert.equal(list.status, 200);
    assert.equal(list.json.count, 1);
    assert.equal(list.json.ladders[0].id, created.id);
    assert.equal(list.json.ladders[0].rungCount, 4);

    const got = await req(s.baseUrl, `/ladders/${created.id}`, "GET", undefined);
    assert.equal(got.status, 200);
    assert.equal(got.json.id, created.id);
    assert.equal(got.json.rungs.length, 4);
    assert.ok(got.json.rungs.every((r: any) => r.status === "funded"));

    // get with ?height= includes the status roll-up
    const gotAt = await req(s.baseUrl, `/ladders/${created.id}?height=3880`, "GET", undefined);
    assert.equal(gotAt.status, 200);
    assert.equal(gotAt.json.status.collectableCount, 3); // rung 0 AT expiry
    assert.equal(gotAt.json.status.recoverableCount, 1);

    // owner records a collect before expiry -> closed-by-owner
    const rec = await req(s.baseUrl, `/ladders/${created.id}/checkins`, "POST", {
      index: 0,
      actor: "owner",
      height: 3_000,
    });
    assert.equal(rec.status, 200);
    assert.equal(rec.json.rung.status, "closed-by-owner");
    assert.equal(rec.json.rung.closedAtHeight, 3_000);
    assert.equal(rec.json.status.closedByOwnerCount, 1);

    // double-close -> 409 CONFLICT
    const again = await req(s.baseUrl, `/ladders/${created.id}/checkins`, "POST", {
      index: 0,
      actor: "owner",
      height: 3_000,
    });
    assert.equal(again.status, 409);
    assert.equal(again.json.error.code, "CONFLICT");

    // stored checkin-plan reflects the recorded close (resume state)
    const plan = await req(s.baseUrl, `/ladders/${created.id}/checkin-plan`, "POST", {
      currentHeight: 3_000,
    });
    assert.equal(plan.status, 200);
    assert.deepEqual(
      plan.json.actions.map((a: any) => [a.index, a.kind]),
      [
        [0, "already-closed"],
        [1, "collect"],
        [2, "collect"],
        [3, "collect"],
      ],
    );
    assert.equal(plan.json.ladderId, created.id);

    // second create + list ordering
    const second = await createLadderOk(s, { rungCount: 2, totalAmountMicroNoid: 20_000 });
    const list2 = await req(s.baseUrl, "/ladders", "GET", undefined);
    assert.equal(list2.json.count, 2);
    assert.deepEqual(list2.json.ladders.map((l: any) => l.id), [created.id, second.id]);
  } finally {
    await s.close();
  }
});

test("ladder create validation mirrors /ladder/plan (unknown field, equal parties, core bounds)", async () => {
  const s = await start();
  try {
    const unknown = await req(s.baseUrl, "/ladders", "POST", { ...VALID_PLAN, memo: 1 });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.error.code, "VALIDATION");

    const same = await req(s.baseUrl, "/ladders", "POST", {
      ...VALID_PLAN,
      heir: VALID_PLAN.owner,
    });
    assert.equal(same.status, 400);

    const small = await req(s.baseUrl, "/ladders", "POST", {
      ...VALID_PLAN,
      totalAmountMicroNoid: 2_000,
    });
    assert.equal(small.status, 400);
  } finally {
    await s.close();
  }
});

test("unknown ladder id -> 404 NOT_FOUND; malformed id -> 404 (never 500)", async () => {
  const s = await start();
  try {
    const bogus = "lddr-00000000-0000-0000-0000-000000000000";
    const cases: Array<[string, string, string]> = [
      ["/ladders/does-not-exist", "GET", "unknown"],
      [`/ladders/${bogus}`, "GET", "unknown"],
      [`/ladders/${bogus}/heir?height=100`, "GET", "unknown"],
      [`/ladders/${bogus}/checkin-plan`, "POST", "unknown"],
      [`/ladders/${bogus}/checkins`, "POST", "unknown"],
    ];
    for (const [path, method, body] of cases) {
      const res = await req(
        s.baseUrl,
        path,
        method,
        method === "POST" ? (body === "unknown" && method === "POST" ? { currentHeight: 0 } : undefined) : undefined,
      );
      assert.equal(res.status, 404, path);
      assert.equal(res.json.error.code, "NOT_FOUND", path);
    }
    // Path-traversal style id must not match the route at all.
    const trav = await req(s.baseUrl, "/ladders/..%2F..%2Fetc", "GET", undefined);
    assert.equal(trav.status, 404);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Check-in record rules
// ---------------------------------------------------------------------------

test("checkin record: owner at/after expiry -> 409; heir before expiry -> 409; heir at expiry -> ok", async () => {
  const s = await start();
  try {
    const created = await createLadderOk(s);
    const id = created.id;
    // expiry of rung 0 is 3880.
    const ownerLate = await req(s.baseUrl, `/ladders/${id}/checkins`, "POST", {
      index: 0,
      actor: "owner",
      height: 3_880,
    });
    assert.equal(ownerLate.status, 409);
    assert.equal(ownerLate.json.error.code, "CONFLICT");

    const heirEarly = await req(s.baseUrl, `/ladders/${id}/checkins`, "POST", {
      index: 0,
      actor: "heir",
      height: 3_879,
    });
    assert.equal(heirEarly.status, 409);

    const heirAt = await req(s.baseUrl, `/ladders/${id}/checkins`, "POST", {
      index: 0,
      actor: "heir",
      height: 3_880,
    });
    assert.equal(heirAt.status, 200);
    assert.equal(heirAt.json.rung.status, "closed-by-heir");

    // bad actor value -> VALIDATION
    const badActor = await req(s.baseUrl, `/ladders/${id}/checkins`, "POST", {
      index: 1,
      actor: "stranger",
      height: 3_000,
    });
    assert.equal(badActor.status, 400);

    // unknown rung index -> 404
    const badIndex = await req(s.baseUrl, `/ladders/${id}/checkins`, "POST", {
      index: 99,
      actor: "owner",
      height: 3_000,
    });
    assert.equal(badIndex.status, 404);
  } finally {
    await s.close();
  }
});

test("checkin record validation: missing fields, unknown fields -> VALIDATION", async () => {
  const s = await start();
  try {
    const created = await createLadderOk(s);
    const base = `/ladders/${created.id}/checkins`;
    const missing = await req(s.baseUrl, base, "POST", { index: 0, actor: "owner" });
    assert.equal(missing.status, 400);

    const extra = await req(s.baseUrl, base, "POST", {
      index: 0,
      actor: "owner",
      height: 1,
      memo: "x",
    });
    assert.equal(extra.status, 400);

    const negHeight = await req(s.baseUrl, base, "POST", {
      index: 0,
      actor: "owner",
      height: -1,
    });
    assert.equal(negHeight.status, 400);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Heir recoverable status
// ---------------------------------------------------------------------------

test("heir status: nothing recoverable before expiry, all at/after; height required", async () => {
  const s = await start();
  try {
    const created = await createLadderOk(s);
    const base = `/ladders/${created.id}/heir`;

    const before = await req(s.baseUrl, `${base}?height=1000`, "GET", undefined);
    assert.equal(before.status, 200);
    assert.equal(before.json.recoverableCount, 0);
    assert.equal(before.json.notYetRecoverableCount, 4);
    assert.equal(before.json.heir, "noid1heir");

    const after = await req(s.baseUrl, `${base}?height=4312`, "GET", undefined);
    assert.equal(after.status, 200);
    assert.equal(after.json.recoverableCount, 4);
    assert.equal(after.json.recoverableAmountMicroNoid, 40_000);
    assert.deepEqual(
      after.json.recoverable.map((r: any) => r.index),
      [0, 1, 2, 3],
    );

    // missing height -> VALIDATION 400
    const noHeight = await req(s.baseUrl, base, "GET", undefined);
    assert.equal(noHeight.status, 400);
    assert.equal(noHeight.json.error.code, "VALIDATION");

    // garbage height -> VALIDATION 400
    const badHeight = await req(s.baseUrl, `${base}?height=-5`, "GET", undefined);
    assert.equal(badHeight.status, 400);
  } finally {
    await s.close();
  }
});

test("heir status reflects recorded closes (closed rungs drop out of recoverable)", async () => {
  const s = await start();
  try {
    const created = await createLadderOk(s);
    await req(s.baseUrl, `/ladders/${created.id}/checkins`, "POST", {
      index: 1,
      actor: "heir",
      height: 4_024,
    });
    const res = await req(s.baseUrl, `/ladders/${created.id}/heir?height=5000`, "GET", undefined);
    assert.equal(res.status, 200);
    assert.equal(res.json.recoverableCount, 3);
    assert.equal(res.json.closedByHeirCount, 1);
    assert.equal(res.json.recoverableAmountMicroNoid, 30_000);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Readiness + metrics
// ---------------------------------------------------------------------------

test("GET /readyz reports ready with store/auth checks; failing store -> 503", async () => {
  setCore(fakeCore);
  const ok = await startServer({ port: 0 });
  try {
    const res = await fetch(`http://127.0.0.1:${ok.port}/readyz`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ready, true);
    assert.equal(json.checks.store, "ok");
    assert.equal(json.checks.auth, "open");
  } finally {
    await ok.close();
  }

  const failing: LadderStore = {
    async create(_input: NewLadder): Promise<StoredLadder> {
      throw new Error("down");
    },
    async get(): Promise<StoredLadder | undefined> {
      throw new Error("down");
    },
    async list(): Promise<readonly StoredLadder[]> {
      throw new Error("down");
    },
    async closeRung(_id: string, _index: number, _patch: RungClosePatch): Promise<StoredLadder> {
      throw new Error("down");
    },
    async healthCheck(): Promise<void> {
      throw new Error("store down");
    },
  };
  const bad = await startServer({ port: 0, store: failing });
  try {
    const res = await fetch(`http://127.0.0.1:${bad.port}/readyz`);
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.equal(json.ready, false);
    assert.equal(json.checks.store, "error");
  } finally {
    await bad.close();
  }
});

test("GET /metrics counts requests, errors and rate-limits; label cardinality is bounded", async () => {
  const s = await start();
  try {
    await req(s.baseUrl, "/health", "GET", undefined);
    const created = await createLadderOk(s);
    await req(s.baseUrl, `/ladders/${created.id}`, "GET", undefined);
    await req(s.baseUrl, "/nope", "GET", undefined); // error

    const m = await req(s.baseUrl, "/metrics", "GET", undefined);
    assert.equal(m.status, 200);
    assert.ok(m.json.requests.total >= 4);
    assert.ok(m.json.requests.errors >= 1);
    assert.ok(m.json.uptimeSeconds >= 0);
    // The id-bearing path must be normalized to a fixed label.
    const labels = Object.keys(m.json.requests.byPath);
    assert.ok(labels.includes("/ladders/:id"), `labels: ${labels.join(",")}`);
    assert.ok(!labels.some((l) => l.includes(created.id)), "raw id leaked into metrics labels");
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Auth on/off
// ---------------------------------------------------------------------------

test("auth off: no key needed anywhere (open mode default)", async () => {
  const s = await start();
  try {
    assert.equal((await req(s.baseUrl, "/health", "GET", undefined)).status, 200);
    assert.equal((await req(s.baseUrl, "/ladders", "GET", undefined)).status, 200);
    const created = await createLadderOk(s);
    assert.ok(created.id.length > 0);
    // open mode reports auth: "open" on readiness
    const ready = await req(s.baseUrl, "/readyz", "GET", undefined);
    assert.equal(ready.json.checks.auth, "open");
  } finally {
    await s.close();
  }
});

const KEYS = { ci: "lane6-test-key-0123456789abcdef" };

test("auth on: missing/wrong key -> 401 UNAUTHORIZED; correct key -> 200; /health+/readyz stay open", async () => {
  const s = await start({ auth: { apiKeys: KEYS } });
  try {
    // probes stay open
    assert.equal((await req(s.baseUrl, "/health", "GET", undefined)).status, 200);
    assert.equal((await req(s.baseUrl, "/readyz", "GET", undefined)).status, 200);

    const noKey = await req(s.baseUrl, "/ladders", "GET", undefined);
    assert.equal(noKey.status, 401);
    assert.equal(noKey.json.error.code, "UNAUTHORIZED");

    const wrongKey = await req(s.baseUrl, "/ladders", "GET", undefined, {
      [API_KEY_HEADER]: "not-the-key",
    });
    assert.equal(wrongKey.status, 401);

    const good = await req(s.baseUrl, "/ladders", "GET", undefined, {
      [API_KEY_HEADER]: KEYS.ci,
    });
    assert.equal(good.status, 200);

    // writes also need the key
    const createNoKey = await req(s.baseUrl, "/ladders", "POST", VALID_PLAN);
    assert.equal(createNoKey.status, 401);
    const createOk = await req(s.baseUrl, "/ladders", "POST", VALID_PLAN, {
      [API_KEY_HEADER]: KEYS.ci,
    });
    assert.equal(createOk.status, 201);
    const id = (createOk.json as { id: string }).id;

    // metrics require auth when configured
    const mNoKey = await req(s.baseUrl, "/metrics", "GET", undefined);
    assert.equal(mNoKey.status, 401);
    const mOk = await req(s.baseUrl, "/metrics", "GET", undefined, {
      [API_KEY_HEADER]: KEYS.ci,
    });
    assert.equal(mOk.status, 200);

    // readiness reports configured auth
    const ready = await req(s.baseUrl, "/readyz", "GET", undefined);
    assert.equal(ready.json.checks.auth, "configured");

    // full CRUD flow behind auth
    const rec = await req(s.baseUrl, `/ladders/${id}/checkins`, "POST", {
      index: 0,
      actor: "owner",
      height: 3_000,
    }, { [API_KEY_HEADER]: KEYS.ci });
    assert.equal(rec.status, 200);
  } finally {
    await s.close();
  }
});

test("auth fail-closed: a throwing authenticator denies every request (500, never open)", async () => {
  const s = await start({
    auth: {
      async authenticate() {
        throw new Error("auth backend unreachable");
      },
    },
  });
  try {
    const res = await req(s.baseUrl, "/ladders", "GET", undefined, {
      [API_KEY_HEADER]: KEYS.ci,
    });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, "INTERNAL");
    // The denial must not be an allow: the endpoint did not run.
    assert.ok(!("count" in res.json));
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

test("rate limit: over quota -> 429 RATE_LIMITED with Retry-After; probes exempt", async () => {
  const s = await start({ rateLimit: { windowMs: 60_000, max: 3 } });
  try {
    for (let i = 0; i < 3; i++) {
      const res = await req(s.baseUrl, "/ladders", "GET", undefined);
      assert.equal(res.status, 200, `request ${i}`);
    }
    const fourth = await req(s.baseUrl, "/ladders", "GET", undefined);
    assert.equal(fourth.status, 429);
    assert.equal(fourth.json.error.code, "RATE_LIMITED");
    const retryAfter = Number(fourth.headers.get("retry-after"));
    assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 60);

    // probes stay reachable even when the client is over quota
    assert.equal((await req(s.baseUrl, "/health", "GET", undefined)).status, 200);
    assert.equal((await req(s.baseUrl, "/readyz", "GET", undefined)).status, 200);

    // /metrics is rate-exempt so an exhausted client cannot blind the
    // operator: it answers 200 (auth open here) and reports the 429s.
    const m = await req(s.baseUrl, "/metrics", "GET", undefined);
    assert.equal(m.status, 200);
    assert.ok(m.json.requests.rateLimited >= 1);
  } finally {
    await s.close();
  }
});

test("rate limit: authenticated keys get independent buckets (no shared address quota)", async () => {
  const keys = { a: "key-a-secret", b: "key-b-secret" };
  const s = await start({ auth: { apiKeys: keys }, rateLimit: { windowMs: 60_000, max: 2 } });
  try {
    // Key A burns its whole quota from the same (only) address.
    for (let i = 0; i < 2; i++) {
      const res = await req(s.baseUrl, "/ladders", "GET", undefined, { [API_KEY_HEADER]: keys.a });
      assert.equal(res.status, 200, `key A request ${i}`);
    }
    const aOver = await req(s.baseUrl, "/ladders", "GET", undefined, { [API_KEY_HEADER]: keys.a });
    assert.equal(aOver.status, 429);

    // Key B from the SAME socket address must retain its own fresh quota.
    const bFresh = await req(s.baseUrl, "/ladders", "GET", undefined, { [API_KEY_HEADER]: keys.b });
    assert.equal(bFresh.status, 200);
    const bAgain = await req(s.baseUrl, "/ladders", "GET", undefined, { [API_KEY_HEADER]: keys.b });
    assert.equal(bAgain.status, 200);
    const bOver = await req(s.baseUrl, "/ladders", "GET", undefined, { [API_KEY_HEADER]: keys.b });
    assert.equal(bOver.status, 429);
  } finally {
    await s.close();
  }
});

test("rate limit: rejected auth attempts consume a bounded per-address pre-auth quota", async () => {
  const keys = { a: "key-a-secret" };
  const s = await start({ auth: { apiKeys: keys }, rateLimit: { windowMs: 60_000, max: 3 } });
  try {
    // Three WRONG-key attempts: 401 each (they consume the pre-auth quota).
    for (let i = 0; i < 3; i++) {
      const res = await req(s.baseUrl, "/ladders", "GET", undefined, {
        [API_KEY_HEADER]: `wrong-${i}`,
      });
      assert.equal(res.status, 401, `wrong attempt ${i}`);
    }
    // The fourth is throttled even though it is an auth failure.
    const throttled = await req(s.baseUrl, "/ladders", "GET", undefined, {
      [API_KEY_HEADER]: "wrong-4",
    });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.json.error.code, "RATE_LIMITED");

    // A VALID key is unaffected: the pre-auth bucket is per-address and only
    // charged on denial; the principal bucket is separate.
    const good = await req(s.baseUrl, "/ladders", "GET", undefined, {
      [API_KEY_HEADER]: keys.a,
    });
    assert.equal(good.status, 200);
  } finally {
    await s.close();
  }
});

test("metrics labels: query strings never create separate labels (incl. catch path)", async () => {
  const s = await start();
  try {
    const created = await createLadderOk(s);
    // Successful GET with a query...
    const ok = await req(s.baseUrl, `/ladders/${created.id}?height=1000`, "GET", undefined);
    assert.equal(ok.status, 200);
    // ...and two FAILED gets whose raw URLs differ only in junk queries
    // (validation throws in the catch path, which used to log req.url).
    await req(s.baseUrl, `/ladders/${created.id}?height=bad&trace=1`, "GET", undefined);
    await req(s.baseUrl, `/ladders/${created.id}?height=bad&trace=2`, "GET", undefined);
    // Unknown ladder id with query: 404 path.
    await req(s.baseUrl, `/ladders/lddr-unknown?x=1`, "GET", undefined);

    const m = await req(s.baseUrl, "/metrics", "GET", undefined);
    const labels = Object.keys(m.json.requests.byPath);
    const idLabels = labels.filter((l) => l.startsWith("/ladders/"));
    assert.deepEqual(idLabels, ["/ladders/:id"]);
    // 1 success + 3 errors all folded into the one label.
    const entry = m.json.requests.byPath["/ladders/:id"];
    assert.equal(entry.count, 4);
    assert.equal(entry.errors, 3);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Security headers, CORS, request id
// ---------------------------------------------------------------------------

test("every response carries security headers + x-request-id (unique per request)", async () => {
  const s = await start();
  try {
    const a = await req(s.baseUrl, "/health", "GET", undefined);
    const b = await req(s.baseUrl, "/health", "GET", undefined);
    for (const res of [a, b]) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(res.headers.get(name), value, `header ${name}`);
      }
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.match(res.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
    }
    assert.notEqual(a.headers.get("x-request-id"), b.headers.get("x-request-id"));
  } finally {
    await s.close();
  }
});

test("CORS allowlist: allowed origin echoed, unknown origin rejected on preflight", async () => {
  const s = await start({ allowedOrigins: ["https://rung.example"] });
  try {
    const pre = await req(s.baseUrl, "/ladders", "OPTIONS", undefined, {
      origin: "https://rung.example",
      "access-control-request-method": "POST",
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "https://rung.example");
    assert.ok((pre.headers.get("access-control-allow-headers") ?? "").includes(API_KEY_HEADER));

    const evil = await req(s.baseUrl, "/ladders", "OPTIONS", undefined, {
      origin: "https://evil.example",
    });
    assert.equal(evil.status, 403);
    assert.equal(evil.json.error.code, "FORBIDDEN");

    // simple request from allowed origin echoes ACAO; no origin -> no ACAO
    const simple = await req(s.baseUrl, "/ladders", "GET", undefined, {
      origin: "https://rung.example",
    });
    assert.equal(simple.headers.get("access-control-allow-origin"), "https://rung.example");
    const none = await req(s.baseUrl, "/ladders", "GET", undefined);
    assert.equal(none.headers.get("access-control-allow-origin"), undefined);
  } finally {
    await s.close();
  }
});

test("CORS with no allowlist configured: preflight always rejected", async () => {
  const s = await start();
  try {
    const pre = await req(s.baseUrl, "/ladders", "OPTIONS", undefined, {
      origin: "https://rung.example",
    });
    assert.equal(pre.status, 403);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Legacy endpoints still behave (spot checks behind the new middleware)
// ---------------------------------------------------------------------------

test("legacy /ladder/plan and /discovery/filter still work on the new middleware", async () => {
  const s = await start();
  try {
    const plan = await req(s.baseUrl, "/ladder/plan", "POST", VALID_PLAN);
    assert.equal(plan.status, 200);
    assert.equal(plan.json.summary.rungCount, 4);
    assert.equal(plan.json.fees.fundingTxMicroNoid, 18_600);

    const disc = await req(s.baseUrl, "/discovery/filter", "POST", {
      candidates: [
        {
          instanceId: "i-1",
          amountMicroNoid: 10_000,
          maxFeeMicroNoid: 5_800,
          payer: "noid1heir",
          payee: "noid1owner",
          expiryHeight: 3_880,
        },
      ],
      expected: { amountMicroNoid: 10_000, maxFeeMicroNoid: 5_800 },
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.acceptedCount, 1);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// In-memory port defaults (unit-level)
// ---------------------------------------------------------------------------

test("InMemoryJobQueue: schedule/cancel/pending bounded and deterministic", async () => {
  const q = new InMemoryJobQueue(2);
  await q.schedule({ id: "j1", kind: "k", runAtMs: 20 });
  await q.schedule({ id: "j2", kind: "k", runAtMs: 10 });
  assert.deepEqual((await q.pending()).map((j) => j.id), ["j2", "j1"]);
  assert.equal(await q.cancel("j1"), true);
  assert.equal(await q.cancel("j1"), false);
  await q.schedule({ id: "j3", kind: "k", runAtMs: 30 });
  await assert.rejects(() => q.schedule({ id: "j4", kind: "k", runAtMs: 40 }));
});

test("InMemoryNotifier keeps a bounded ring of events", async () => {
  const n = new InMemoryNotifier(3);
  for (let i = 0; i < 5; i++) {
    await n.notify({ kind: "ladder.created", atMs: i });
  }
  assert.equal(n.events.length, 3);
  assert.deepEqual(n.events.map((e) => e.atMs), [2, 3, 4]);
});

test("InMemoryLadderStore: duplicate id -> CONFLICT; closeRung on closed rung -> CONFLICT", async () => {
  const store = new InMemoryLadderStore();
  const input: NewLadder = {
    id: "lddr-x",
    owner: "o",
    heir: "h",
    createdAtMs: 1,
    params: { ...VALID_PLAN },
    rungs: [
      {
        index: 0,
        term: {
          index: 0,
          payer: "h",
          payee: "o",
          expiryHeight: 10,
          maxFeeMicroNoid: 5_800,
          amountMicroNoid: 10_000,
        },
        status: "funded",
      },
    ],
  };
  await store.create(input);
  await assert.rejects(
    () => store.create({ ...input }),
    (err: unknown) => err instanceof StoreError && err.code === "CONFLICT",
  );
  await store.closeRung("lddr-x", 0, { status: "closed-by-owner", closedAtHeight: 5 });
  await assert.rejects(
    () => store.closeRung("lddr-x", 0, { status: "closed-by-heir", closedAtHeight: 6 }),
    (err: unknown) => err instanceof StoreError && err.code === "CONFLICT",
  );
});

test("metrics label map is hard-capped: distinct unknown paths roll into 'other'", async () => {
  const { Metrics, MAX_PATH_LABELS, OTHER_PATH_LABEL } = await import("../src/metrics.ts");
  const m = new Metrics();
  const fakeReq = { socket: { remoteAddress: "127.0.0.1" } } as any;
  for (let i = 0; i < MAX_PATH_LABELS + 50; i++) {
    m.observe(fakeReq, 404, `/missing-${i}`);
  }
  const snap = m.snapshot() as { requests: { byPath: Record<string, unknown>; total: number } };
  const labels = Object.keys(snap.requests.byPath);
  assert.ok(labels.length <= MAX_PATH_LABELS + 1, `labels: ${labels.length}`);
  assert.ok(labels.includes(OTHER_PATH_LABEL), "overflow label missing");
  assert.equal(snap.requests.total, MAX_PATH_LABELS + 50);
  // Every request was still counted, none dropped.
  const summed = Object.values(snap.requests.byPath).reduce(
    (acc: number, e: any) => acc + e.count,
    0,
  );
  assert.equal(summed, MAX_PATH_LABELS + 50);
});

test("RUNG_API_KEYS with a malformed entry refuses to start (fail closed)", async () => {
  const { execFile } = await import("node:child_process");
  const script = new URL("../src/server.ts", import.meta.url).pathname;
  const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      ["--experimental-strip-types", script],
      {
        env: { ...process.env, RUNG_API_KEYS: "ops=secret", RUNG_API_PORT: "0" },
        timeout: 15_000,
      },
      (err) => {
        const e = err as (Error & { code?: number | string }) | null;
        resolve({ code: Number(e?.code ?? 0), stderr: String(e?.message ?? "") });
      },
    );
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /invalid RUNG_API_KEYS/);
  // The malformed entry is redacted, never echoed verbatim: the value could
  // be a real credential typed without its key id (CWE-532). Only the
  // key-id half of an entry may appear in startup errors.
  assert.doesNotMatch(result.stderr, /ops=secret/);
});

test("cleanup: reset core injection after suite", () => {
  resetCore();
  assert.ok(true);
});
