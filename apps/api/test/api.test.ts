/**
 * API HTTP tests. Every test hits a REAL http server on an ephemeral
 * 127.0.0.1 port via fetch. Core is injected as a spec-faithful double
 * implementing the lane-1 spec, so these tests run standalone even while
 * lane 1 is still building packages/core.
 */
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { startServer, MAX_BODY_BYTES } from "../src/server.ts";
import { setCore, resetCore, type CoreSurface } from "../src/core-adapter.ts";
import type { RungTerm, LadderParams } from "../../../packages/core/src/ladder.ts";

// ---------------------------------------------------------------------------
// Spec-faithful core double (mirrors the lane-1 spec exactly)
// ---------------------------------------------------------------------------

const NOMINAL_BLOCKS_PER_DAY = 2880;
const MAX_SILENCE_BLOCKS = 365 * NOMINAL_BLOCKS_PER_DAY;
const MAX_PERIOD_BLOCKS = 30 * NOMINAL_BLOCKS_PER_DAY;
const MIN_RUNG_AMOUNT_MICRONOID = 1_000;
const MAX_TOTAL_AMOUNT_MICRONOID = 1_000_000_000_000;
const MIN_FEE_CAP_MICRONOID = 100;

/** Kill-check fee formula: 5,000/tx + 100/input + 700/output + 2,500/slot. */
function fundingFee(rungCount: number): number {
  const inputs = 1;
  const outputs = 1 + rungCount; // change + one output per rung
  return 5_000 + 100 * inputs + 700 * outputs + 2_500 * rungCount;
}

function closeFee(): number {
  // Closing one rung: 1 input, 1 output, 0 net new slots (kill-check 5,800).
  return 5_000 + 100 * 1 + 700 * 1;
}

class TestRungError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RungError"; // spec-faithful: core errors are named RungError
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
  const perRungMin = params.rungCount * MIN_RUNG_AMOUNT_MICRONOID;
  if (params.totalAmountMicroNoid < perRungMin) {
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
  const terms: RungTerm[] = [];
  for (let k = 0; k < params.rungCount; k++) {
    terms.push({
      index: k,
      payer: params.heir,
      payee: params.owner,
      expiryHeight: base + k * params.periodBlocks,
      maxFeeMicroNoid: params.maxFeeMicroNoid,
      amountMicroNoid: perRung,
    });
  }
  return terms;
}

const fakeCore: CoreSurface = {
  validateLadderParams,
  buildTerms,
  estimateFundingTxFee: fundingFee,
  estimateCloseFee: closeFee,
  // Full check-in = one close tx per collected rung + one funding tx for the
  // fresh ladder (mirrors core's estimateCheckInFee exactly).
  estimateCheckInFee: (collectCount, freshRungCount) =>
    collectCount * closeFee() + (freshRungCount > 0 ? fundingFee(freshRungCount) : 0),
};

// ---------------------------------------------------------------------------
// Server harness
// ---------------------------------------------------------------------------

interface Started {
  baseUrl: string;
  port: number;
  close: () => Promise<void>;
}

async function start(): Promise<Started> {
  setCore(fakeCore);
  const { port, close } = await startServer({ port: 0 });
  return { baseUrl: `http://127.0.0.1:${port}`, port, close };
}

async function post(
  url: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON body: leave json undefined
  }
  return { status: res.status, json, text };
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

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

test("GET /health returns ok with service and version", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/health`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.service, "rung-api");
    assert.equal(typeof json.version, "string");
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// POST /ladder/plan — valid
// ---------------------------------------------------------------------------

test("POST /ladder/plan returns exact deterministic expiry ladder numbers", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", VALID_PLAN);
    assert.equal(status, 200);
    assert.equal(json.summary.rungCount, 4);
    assert.equal(json.summary.perRungAmountMicroNoid, 10_000);
    // base = startHeight + silenceBlocks = 1000 + 2880 = 3880
    // expiry_k = 3880 + k*144 for k = 0..3
    assert.deepEqual(
      json.terms.map((t: any) => t.expiryHeight),
      [3880, 4024, 4168, 4312],
    );
    assert.deepEqual(
      json.terms.map((t: any) => t.index),
      [0, 1, 2, 3],
    );
    for (const t of json.terms) {
      assert.equal(t.payer, "noid1heir"); // payer = heir
      assert.equal(t.payee, "noid1owner"); // payee = owner
      assert.equal(t.maxFeeMicroNoid, 5_800);
      assert.equal(t.amountMicroNoid, 10_000);
    }
    // Kill-check anchor: 10 rungs -> 37,800 (covered in its own test).
    // Here 4 rungs: 5000 + 100*1 + 700*(1+4) + 2500*4 = 18,600.
    assert.equal(json.fees.fundingTxMicroNoid, 18_600);
    assert.equal(json.fees.closeOneRungMicroNoid, 5_800);
    // Full check-in = 4 close txs + 1 funding tx: 4*5,800 + 18,600 = 41,800.
    assert.equal(json.fees.fullCheckinMicroNoid, 41_800);
  } finally {
    await s.close();
  }
});

test("POST /ladder/plan 10 rungs matches the kill-check funding fee 37800", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      rungCount: 10,
      totalAmountMicroNoid: 100_000,
    });
    assert.equal(status, 200);
    assert.equal(json.fees.fundingTxMicroNoid, 37_800);
    assert.equal(json.terms.length, 10);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// POST /ladder/plan — invalid inputs, each error code
// ---------------------------------------------------------------------------

test("plan: missing field -> VALIDATION", async () => {
  const s = await start();
  try {
    const { owner, ...rest } = VALID_PLAN;
    const { status, json } = await post(s.baseUrl, "/ladder/plan", rest);
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
    assert.match(json.error.message, /owner/);
  } finally {
    await s.close();
  }
});

test("plan: unknown top-level field -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      memo: "hello",
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
    assert.match(json.error.message, /unknown field/i);
  } finally {
    await s.close();
  }
});

test("plan: owner === heir -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      heir: VALID_PLAN.owner,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: empty owner -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      owner: "   ",
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: non-integer rungCount -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      rungCount: 2.5,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: zero rungCount -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      rungCount: 0,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: negative startHeight -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      startHeight: -1,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: zero silenceBlocks -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      silenceBlocks: 0,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: silenceBlocks over core bound -> VALIDATION (core code surfaced)", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      silenceBlocks: 365 * 2880 + 1,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: totalAmount below per-rung floor -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      totalAmountMicroNoid: 2_000, // 2 rungs x 1000 minimum = 2000, need 4000
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: totalAmount not divisible by rungCount -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      totalAmountMicroNoid: 40_001,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: fee cap below minimum -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      maxFeeMicroNoid: 99,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: rungCount above 1024 -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", {
      ...VALID_PLAN,
      rungCount: 1025,
      totalAmountMicroNoid: 1025 * 1_000,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: body not an object (array) -> VALIDATION", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[1,2,3]",
    });
    const json = await res.json();
    assert.equal(res.status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: null body -> VALIDATION", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    const json = await res.json();
    assert.equal(res.status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("plan: error body always carries error.code + error.message shape", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/plan", { rungCount: 0 });
    assert.equal(status, 400);
    assert.equal(typeof json.error.code, "string");
    assert.equal(typeof json.error.message, "string");
    assert.ok(!("stack" in json));
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Transport-level guards
// ---------------------------------------------------------------------------

test("bad JSON -> BAD_JSON", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    const json = await res.json();
    assert.equal(res.status, 400);
    assert.equal(json.error.code, "BAD_JSON");
  } finally {
    await s.close();
  }
});

test("oversized body -> TOO_LARGE (413)", async () => {
  const s = await start();
  try {
    // Build a payload just above the 64 KiB limit.
    const pad = "x".repeat(MAX_BODY_BYTES);
    const res = await fetch(`${s.baseUrl}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...VALID_PLAN, owner: pad }),
    });
    const json = await res.json();
    assert.equal(res.status, 413);
    assert.equal(json.error.code, "TOO_LARGE");
  } finally {
    await s.close();
  }
});

test("body just under the limit is not rejected as TOO_LARGE", async () => {
  const s = await start();
  try {
    // 60 KiB of padding: under the cap, so the error (if any) is not TOO_LARGE.
    const pad = "x".repeat(60 * 1024);
    const res = await fetch(`${s.baseUrl}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...VALID_PLAN, owner: pad }),
    });
    const json = await res.json();
    assert.notEqual(json.error?.code, "TOO_LARGE");
  } finally {
    await s.close();
  }
});

test("wrong content-type -> VALIDATION (415)", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(VALID_PLAN),
    });
    const json = await res.json();
    assert.equal(res.status, 415);
    assert.equal(json.error.code, "VALIDATION");
    assert.match(json.error.message, /content-type/i);
  } finally {
    await s.close();
  }
});

test("GET on POST path -> METHOD_NOT_ALLOWED (405)", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/ladder/plan`, { method: "GET" });
    const json = await res.json();
    assert.equal(res.status, 405);
    assert.equal(json.error.code, "METHOD_NOT_ALLOWED");
  } finally {
    await s.close();
  }
});

test("POST on /health -> METHOD_NOT_ALLOWED (405)", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/health`, { method: "POST" });
    const json = await res.json();
    assert.equal(res.status, 405);
    assert.equal(json.error.code, "METHOD_NOT_ALLOWED");
  } finally {
    await s.close();
  }
});

test("DELETE on known path -> METHOD_NOT_ALLOWED (405)", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/discovery/filter`, { method: "DELETE" });
    assert.equal(res.status, 405);
    const json = await res.json();
    assert.equal(json.error.code, "METHOD_NOT_ALLOWED");
  } finally {
    await s.close();
  }
});

test("unknown path -> NOT_FOUND (404)", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/nope`, { method: "GET" });
    const json = await res.json();
    assert.equal(res.status, 404);
    assert.equal(json.error.code, "NOT_FOUND");
  } finally {
    await s.close();
  }
});

test("unknown POST path -> NOT_FOUND (404)", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/ladder/nope`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const json = await res.json();
    assert.equal(res.status, 404);
    assert.equal(json.error.code, "NOT_FOUND");
  } finally {
    await s.close();
  }
});

test("malformed request target '//' answers 400 and does not kill the process", async () => {
  const s = await start();
  try {
    // Raw socket: fetch normalizes "//" client-side, hiding the server bug.
    const raw = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(s.port, "127.0.0.1");
      let out = "";
      sock.on("data", (d) => (out += d.toString()));
      sock.on("close", () => resolve(out));
      sock.on("error", reject);
      sock.on("connect", () =>
        sock.write("GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
      );
    });
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.ok(!raw.includes("internal error"));
    // The server must still be alive and serving afterwards.
    const health = await fetch(`${s.baseUrl}/health`);
    assert.equal(health.status, 200);
  } finally {
    await s.close();
  }
});

test("content-type lookalike application/jsonp -> 415", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "application/jsonp" },
      body: JSON.stringify(VALID_PLAN),
    });
    assert.equal(res.status, 415);
    assert.equal((await res.json()).error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("content-type with charset parameter accepted on a real endpoint", async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.baseUrl}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(VALID_PLAN),
    });
    assert.equal(res.status, 200);
  } finally {
    await s.close();
  }
});

test("non-core error with a code property -> INTERNAL, no internals leaked", async () => {
  const s = await start();
  try {
    // A double that throws a native-style error carrying a code property
    // (like ERR_MODULE_NOT_FOUND would) must map to generic 500, never 400.
    setCore({
      ...fakeCore,
      validateLadderParams() {
        const err = new Error("Cannot find module '/secret/path/x.ts'");
        (err as { code?: string }).code = "ERR_MODULE_NOT_FOUND";
        throw err;
      },
    });
    const { status, json } = await post(s.baseUrl, "/ladder/plan", VALID_PLAN);
    assert.equal(status, 500);
    assert.equal(json.error.code, "INTERNAL");
    assert.ok(!json.error.message.includes("/secret/path"), "path leaked");
  } finally {
    await s.close();
  }
});

test("error bodies never leak stack traces or internals", async () => {
  const s = await start();
  try {
    const { text } = await post(s.baseUrl, "/ladder/plan", "{not json");
    assert.ok(!text.includes("at "), "stack trace leaked");
    assert.ok(!text.includes("node:internal"), "internals leaked");
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// POST /ladder/checkin-plan
// ---------------------------------------------------------------------------

function termsFor(count: number, startExpiry: number, period: number, amount: number) {
  return Array.from({ length: count }, (_, k) => ({
    index: k,
    payer: "noid1heir",
    payee: "noid1owner",
    expiryHeight: startExpiry + k * period,
    maxFeeMicroNoid: 5_800,
    amountMicroNoid: amount,
  }));
}

test("checkin-plan: all collectable -> all collect actions", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(4, 5_000, 100, 10_000),
      currentHeight: 4_000,
      completedIndexes: [],
    });
    assert.equal(status, 200);
    assert.deepEqual(
      json.actions.map((a: any) => a.kind),
      ["collect", "collect", "collect", "collect"],
    );
    assert.equal(json.summary.collectCount, 4);
    assert.equal(json.summary.collectAmountMicroNoid, 40_000);
  } finally {
    await s.close();
  }
});

test("checkin-plan: expired rung -> already-expired-lost, boundary is >= expiry", async () => {
  const s = await start();
  try {
    // expiries 5000, 5100, 5200; current height 5100 => rung 1 is AT expiry
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(3, 5_000, 100, 10_000),
      currentHeight: 5_100,
      completedIndexes: [],
    });
    assert.equal(status, 200);
    // At height 5100: rung 0 (expiry 5000) expired, rung 1 (expiry 5100) is
    // exactly at the boundary (owner needs height < expiry => lost),
    // rung 2 (expiry 5200) is still collectable.
    assert.deepEqual(
      json.actions.map((a: any) => a.kind),
      ["already-expired-lost", "already-expired-lost", "collect"],
    );
    assert.equal(json.summary.alreadyExpiredLostCount, 2);
    assert.equal(json.summary.alreadyExpiredLostAmountMicroNoid, 20_000);
  } finally {
    await s.close();
  }
});

test("checkin-plan: resume with completedIndexes -> remaining actions only", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(4, 5_000, 100, 10_000),
      currentHeight: 4_000,
      completedIndexes: [0, 1],
    });
    assert.equal(status, 200);
    assert.deepEqual(
      json.actions.map((a: any) => [a.index, a.kind]),
      [
        [0, "already-closed"],
        [1, "already-closed"],
        [2, "collect"],
        [3, "collect"],
      ],
    );
    assert.equal(json.summary.collectCount, 2);
    assert.equal(json.summary.alreadyClosedCount, 2);
  } finally {
    await s.close();
  }
});

test("checkin-plan: mixed expired + closed + collect", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(5, 5_000, 100, 10_000),
      currentHeight: 5_150, // expiries 5000..5400; expired at 5150: 0 (5000), 1 (5100); 2 (5200) still live
      completedIndexes: [3],
    });
    assert.equal(status, 200);
    assert.deepEqual(
      json.actions.map((a: any) => [a.index, a.kind]),
      [
        [0, "already-expired-lost"],
        [1, "already-expired-lost"],
        [2, "collect"],
        [3, "already-closed"],
        [4, "collect"],
      ],
    );
  } finally {
    await s.close();
  }
});

test("checkin-plan: actions ordered by rung index", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(3, 5_000, 100, 10_000).reverse(),
      currentHeight: 4_000,
      completedIndexes: [],
    });
    assert.equal(status, 200);
    assert.deepEqual(
      json.actions.map((a: any) => a.index),
      [2, 1, 0], // input order preserved (terms were reversed)
    );
  } finally {
    await s.close();
  }
});

test("checkin-plan: duplicate completed index -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(2, 5_000, 100, 10_000),
      currentHeight: 4_000,
      completedIndexes: [0, 0],
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("checkin-plan: negative currentHeight -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(2, 5_000, 100, 10_000),
      currentHeight: -5,
      completedIndexes: [],
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("checkin-plan: unknown field -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(1, 5_000, 100, 10_000),
      currentHeight: 4_000,
      completedIndexes: [],
      memo: "x",
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("checkin-plan: term with unknown field -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: [{ ...termsFor(1, 5_000, 100, 10_000)[0]!, extra: 1 }],
      currentHeight: 4_000,
      completedIndexes: [],
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("checkin-plan: term missing payer -> VALIDATION", async () => {
  const s = await start();
  try {
    const t = termsFor(1, 5_000, 100, 10_000)[0]! as Record<string, unknown>;
    delete t.payer;
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: [t],
      currentHeight: 4_000,
      completedIndexes: [],
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("checkin-plan: duplicate rung index in terms -> VALIDATION (not INTERNAL)", async () => {
  const s = await start();
  try {
    const terms = termsFor(2, 5_000, 100, 10_000);
    terms[1] = { ...terms[0]!, index: 0 };
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms,
      currentHeight: 4_000,
      completedIndexes: [],
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
    assert.match(json.error.message, /duplicate rung index/i);
  } finally {
    await s.close();
  }
});

test("checkin-plan: completed index not in terms -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: termsFor(2, 5_000, 100, 10_000),
      currentHeight: 4_000,
      completedIndexes: [7],
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
    assert.match(json.error.message, /not present in terms/i);
  } finally {
    await s.close();
  }
});

test("checkin-plan: amounts summing past MAX_SAFE_INTEGER -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: [
        { ...termsFor(1, 5_000, 100, Number.MAX_SAFE_INTEGER)[0]! },
        { index: 1, payer: "noid1heir", payee: "noid1owner", expiryHeight: 5_100, maxFeeMicroNoid: 5_800, amountMicroNoid: 2 },
      ],
      currentHeight: 4_000,
      completedIndexes: [],
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
    assert.match(json.error.message, /safe integer/i);
  } finally {
    await s.close();
  }
});

test("checkin-plan: terms not an array -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/ladder/checkin-plan", {
      terms: { index: 0 },
      currentHeight: 4_000,
      completedIndexes: [],
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// POST /discovery/filter
// ---------------------------------------------------------------------------

function candidate(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    instanceId: "inst-1",
    amountMicroNoid: 10_000,
    maxFeeMicroNoid: 5_800,
    payer: "noid1heir",
    payee: "noid1owner",
    expiryHeight: 5_000,
    creationMarker: "rung-v1",
    ...overrides,
  };
}

const EXPECTED = {
  amountMicroNoid: 10_000,
  maxFeeMicroNoid: 5_800,
  payer: "noid1heir",
  payee: "noid1owner",
};

test("discovery-filter: matching candidate accepted", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [candidate()],
      expected: EXPECTED,
    });
    assert.equal(status, 200);
    assert.equal(json.acceptedCount, 1);
    assert.equal(json.rejectedCount, 0);
  } finally {
    await s.close();
  }
});

test("discovery-filter: dust amount rejected with dust-amount reason", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [candidate({ amountMicroNoid: 5 })],
      expected: { ...EXPECTED, amountMicroNoid: 5 },
    });
    assert.equal(status, 200);
    assert.equal(json.rejectedCount, 1);
    assert.ok(json.rejected[0].reasons.includes("dust-amount"));
    assert.equal(json.acceptedCount, 0);
  } finally {
    await s.close();
  }
});

test("discovery-filter: griefing candidate (wrong payer) rejected", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [candidate({ payer: "noid1attacker" })],
      expected: EXPECTED,
    });
    assert.equal(status, 200);
    assert.equal(json.rejectedCount, 1);
    assert.ok(json.rejected[0].reasons.includes("payer-mismatch"));
  } finally {
    await s.close();
  }
});

test("discovery-filter: mixed batch, counts and reasons", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [
        candidate(), // accept
        candidate({ instanceId: "inst-2", amountMicroNoid: 10 }), // dust
        candidate({ instanceId: "inst-3", payer: "noid1griefer" }), // wrong payer
        candidate({ instanceId: "inst-4", maxFeeMicroNoid: 999_999 }), // fee cap
        candidate({ instanceId: "inst-5", expiryHeight: 9_999 }), // expiry
      ],
      expected: {
        ...EXPECTED,
        expiryHeights: [5_000],
      },
    });
    assert.equal(status, 200);
    assert.equal(json.acceptedCount, 1);
    assert.equal(json.rejectedCount, 4);
    const byId = new Map(json.rejected.map((r: any) => [r.instanceId, r.reasons]));
    assert.deepEqual(byId.get("inst-2"), ["dust-amount", "amount-mismatch"]);
    assert.deepEqual(byId.get("inst-3"), ["payer-mismatch"]);
    assert.deepEqual(byId.get("inst-4"), ["fee-cap-mismatch"]);
    assert.deepEqual(byId.get("inst-5"), ["expiry-mismatch"]);
  } finally {
    await s.close();
  }
});

test("discovery-filter: expiry tolerance allows drift", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [candidate({ expiryHeight: 5_050 })],
      expected: { ...EXPECTED, expiryHeights: [5_000], expiryToleranceBlocks: 50 },
    });
    assert.equal(status, 200);
    assert.equal(json.acceptedCount, 1);
  } finally {
    await s.close();
  }
});

test("discovery-filter: requireCreationMarker rejects griefing marker-less instance", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [candidate({ creationMarker: undefined })],
      expected: { ...EXPECTED, requireCreationMarker: true },
    });
    assert.equal(status, 200);
    assert.equal(json.rejectedCount, 1);
    assert.ok(json.rejected[0].reasons.includes("missing-creation-marker"));
  } finally {
    await s.close();
  }
});

test("discovery-filter: empty expiry allowlist matches nothing (not omitted)", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [candidate()],
      expected: { ...EXPECTED, expiryHeights: [] },
    });
    assert.equal(status, 200);
    assert.equal(json.acceptedCount, 0);
    assert.ok(json.rejected[0].reasons.includes("expiry-mismatch"));
  } finally {
    await s.close();
  }
});

test("discovery-filter: batch survives a screenable candidate (empty id / zero amount)", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [
        candidate(), // accept
        candidate({ instanceId: "", expiryHeight: 9_999 }), // blank id, also expiry
        candidate({ instanceId: "inst-dust", amountMicroNoid: 0 }), // dust, mismatch
      ],
      expected: { ...EXPECTED, expiryHeights: [5_000] },
    });
    assert.equal(status, 200); // one bad candidate must not 400 the batch
    assert.equal(json.acceptedCount, 1);
    const byId = new Map(json.rejected.map((r: any) => [r.instanceId, r.reasons]));
    assert.deepEqual(byId.get(""), ["invalid-instance-id", "expiry-mismatch"]);
    assert.deepEqual(byId.get("inst-dust"), ["dust-amount", "amount-mismatch"]);
  } finally {
    await s.close();
  }
});

test("discovery-filter: sub-minimum fee cap -> fee-cap-too-low", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [candidate({ maxFeeMicroNoid: 1 })],
      expected: { ...EXPECTED, maxFeeMicroNoid: 1 },
    });
    assert.equal(status, 200);
    assert.equal(json.acceptedCount, 0);
    assert.ok(json.rejected[0].reasons.includes("fee-cap-too-low"));
  } finally {
    await s.close();
  }
});

test("discovery-filter: candidate with unknown field -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [{ ...candidate(), sneaky: true }],
      expected: EXPECTED,
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

test("discovery-filter: unknown field in expected -> VALIDATION", async () => {
  const s = await start();
  try {
    const { status, json } = await post(s.baseUrl, "/discovery/filter", {
      candidates: [],
      expected: { ...EXPECTED, bogus: 1 },
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, "VALIDATION");
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

test("startServer rejects (not crashes) when the port is taken", async () => {
  setCore(fakeCore);
  const first = await startServer({ port: 0 });
  try {
    await assert.rejects(
      () => startServer({ port: first.port }),
      (err: unknown) => (err as { code?: string }).code === "EADDRINUSE",
    );
  } finally {
    await first.close();
  }
});

test("reset core injection after suite", async () => {
  resetCore();
  assert.ok(true);
});
