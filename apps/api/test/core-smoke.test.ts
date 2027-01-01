/**
 * Real-core smoke: runs one real HTTP round-trip per endpoint through the
 * actual packages/core (no injected double). Skips with an explicit note if
 * the real core is not importable / incomplete — the skip is honest, not a
 * silent pass, and the lane report records the same result.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../src/server.ts";
import { loadRealCore, setCore, resetCore } from "../src/core-adapter.ts";
import { isRungError } from "../src/core-errors.ts";

test("real core smoke: /health, /ladder/plan, /ladder/checkin-plan, /discovery/filter", async (t) => {
  // Probe whether the real core is importable and has the required surface.
  let real;
  try {
    real = await loadRealCore();
  } catch (err) {
    if (isRungError(err) || (err instanceof Error && /Cannot find|ERR_MODULE_NOT_FOUND/.test(err.message))) {
      t.skip(`real core not available yet: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    throw err;
  }
  const missing = [
    "validateLadderParams",
    "buildTerms",
    "estimateFundingTxFee",
    "estimateCloseFee",
    "estimateCheckInFee",
  ].filter((k) => typeof (real as Record<string, unknown>)[k] !== "function");
  if (missing.length > 0) {
    t.skip(`real core incomplete, missing: ${missing.join(", ")}`);
    return;
  }

  setCore(real);
  try {
    const { port, close } = await startServer({ port: 0 });
    try {
      const base = `http://127.0.0.1:${port}`;

      // /health
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      assert.equal((await health.json()).service, "rung-api");

      // /ladder/plan with real core math
      const plan = await fetch(`${base}/ladder/plan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: "noid1owner",
          heir: "noid1heir",
          startHeight: 1_000,
          silenceBlocks: 2_880,
          periodBlocks: 144,
          rungCount: 10,
          totalAmountMicroNoid: 100_000,
          maxFeeMicroNoid: 5_800,
        }),
      });
      assert.equal(plan.status, 200);
      const planJson = await plan.json();
      assert.equal(planJson.terms.length, 10);
      assert.equal(planJson.terms[0].expiryHeight, 3_880);
      assert.equal(planJson.terms[9].expiryHeight, 3_880 + 9 * 144);

      // /ladder/checkin-plan
      const checkin = await fetch(`${base}/ladder/checkin-plan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          terms: planJson.terms,
          currentHeight: 4_000,
          completedIndexes: [],
        }),
      });
      assert.equal(checkin.status, 200);
      const checkinJson = await checkin.json();
      assert.equal(checkinJson.actions.length, 10);

      // /discovery/filter
      const discovery = await fetch(`${base}/discovery/filter`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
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
        }),
      });
      assert.equal(discovery.status, 200);
      assert.equal((await discovery.json()).acceptedCount, 1);

      // Negative path through REAL core: below-minimum fee cap must surface
      // as 400 VALIDATION (proves real RungError.name mapping end to end).
      const badFee = await fetch(`${base}/ladder/plan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: "noid1owner",
          heir: "noid1heir",
          startHeight: 1_000,
          silenceBlocks: 2_880,
          periodBlocks: 144,
          rungCount: 4,
          totalAmountMicroNoid: 40_000,
          maxFeeMicroNoid: 1,
        }),
      });
      assert.equal(badFee.status, 400);
      const badFeeJson = await badFee.json();
      assert.equal(badFeeJson.error.code, "VALIDATION");
      assert.ok(badFeeJson.error.message.length > 0);
    } finally {
      await close();
    }
  } finally {
    resetCore();
  }
});
