/**
 * Backend end-to-end test: boots the REAL API server (apps/api/src/server.ts
 * as its own process, exactly like deploy/ runs it) and the REAL chain
 * simulator (packages/chain), then drives the full owner lifecycle over
 * PUBLIC HTTP only — every API assertion goes through fetch; the simulator
 * is driven directly because there is no chain RPC yet (the real adapter is
 * a fail-closed stub by design).
 *
 * Flow:
 *   health -> /ladder/plan -> fund the planned ladder on the simulator ->
 *   griefers fund dust + lookalike instances from the same openings ->
 *   /discovery/filter separates genuine instances from griefing ->
 *   /ladder/checkin-plan (fresh, resumed, and past-expiry variants) ->
 *   execute the plan on the simulator and assert exact balances/fees.
 *
 * Zero npm dependencies: node:test, node:assert, node:child_process, fetch.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChainSimulator,
  CLOSE_FEE_MICRONOID,
  estimateFundingFee,
} from "../packages/chain/src/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// API process boot
// ---------------------------------------------------------------------------

interface ApiHandle {
  baseUrl: string;
  stop: () => Promise<void>;
}

async function bootApi(): Promise<ApiHandle> {
  const child: ChildProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join("apps", "api", "src", "server.ts")],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, RUNG_API_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const stderr: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  child.on("exit", (code, signal) => {
    stderr.push(`[process exit code=${code} signal=${signal}]`);
  });

  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      // The caller never receives a handle when boot rejects, so cleanup of a
      // still-running child must happen here: SIGTERM, then bounded SIGKILL.
      child.kill("SIGTERM");
      const escalate = setTimeout(() => child.kill("SIGKILL"), 2_000);
      escalate.unref();
      child.once("exit", () => clearTimeout(escalate));
      reject(new Error(`API did not report a port; stderr: ${stderr.join("")}`));
    }, 15_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      const line = chunk.toString();
      // The server logs exactly one operational line: its loopback bind.
      const match = line.match(/rung-api listening on 127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`API exited early (code ${code}); stderr: ${stderr.join("")}`));
    });
  });

  return {
    baseUrl,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
          resolve();
        }, 5_000).unref();
      }),
  };
}

interface ApiErrorBody {
  error: { code: string; message: string };
}

/** POST JSON and return the parsed body plus status. */
async function post(
  baseUrl: string,
  apiPath: string,
  body: unknown,
): Promise<{ status: number; json: unknown }> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${apiPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const cause = (err as { cause?: unknown }).cause;
    throw new Error(
      `${apiPath} request failed before a response arrived (cause: ${String(cause)})`,
      { cause: err },
    );
  }
  return { status: res.status, json: await res.json() };
}

/** Assert a POST succeeded and return the parsed body. */
async function postOk(
  baseUrl: string,
  apiPath: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const { status, json } = await post(baseUrl, apiPath, body);
  assert.equal(status, 200, `${apiPath} should return 200, got ${status}: ${JSON.stringify(json)}`);
  return json as Record<string, unknown>;
}

/** Assert a POST failed with an exact status and typed error code. */
async function postError(
  baseUrl: string,
  apiPath: string,
  body: unknown,
  status: number,
  code: string,
): Promise<void> {
  const { status: got, json } = await post(baseUrl, apiPath, body);
  assert.equal(got, status, `${apiPath} should return ${status}: ${JSON.stringify(json)}`);
  const err = (json as ApiErrorBody).error;
  assert.ok(err, "error body must carry error.code/message");
  assert.equal(err.code, code);
}

// ---------------------------------------------------------------------------
// Shared ladder shape
// ---------------------------------------------------------------------------

const OWNER = "e2e-owner";
const HEIR = "e2e-heir";
const GRIEFER = "e2e-griefer";
const START_HEIGHT = 1_000;
const SILENCE = 500;
const PERIOD = 100;
const RUNGS = 10;
const RUNG_AMOUNT = 1_000_000;
const TOTAL = RUNG_AMOUNT * RUNGS;
const FEE_CAP = 10_000;

interface RungTerm {
  index: number;
  payer: string;
  payee: string;
  expiryHeight: number;
  maxFeeMicroNoid: number;
  amountMicroNoid: number;
}

const LADDER_PARAMS = {
  owner: OWNER,
  heir: HEIR,
  startHeight: START_HEIGHT,
  silenceBlocks: SILENCE,
  periodBlocks: PERIOD,
  rungCount: RUNGS,
  totalAmountMicroNoid: TOTAL,
  maxFeeMicroNoid: FEE_CAP,
};

/** Rung k (0-based) expiry for this ladder. */
function expiryOf(k: number): number {
  return START_HEIGHT + SILENCE + k * PERIOD;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("health: the running server answers /health over public HTTP", async () => {
  const api = await bootApi();
  try {
    const res = await fetch(`${api.baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.service, "rung-api");
    assert.equal(typeof body.version, "string");
  } finally {
    await api.stop();
  }
});

test("lifecycle: plan -> fund -> discovery -> check-in (fresh, resumed, executed)", async () => {
  const api = await bootApi();
  try {
    const base = api.baseUrl;

    // --- 1. /ladder/plan: the server decides the deterministic ladder.
    const plan = await postOk(base, "/ladder/plan", LADDER_PARAMS);
    const terms = plan.terms as RungTerm[];
    assert.ok(Array.isArray(terms), "plan must return terms");
    assert.equal(terms.length, RUNGS);
    for (let k = 0; k < RUNGS; k += 1) {
      const t = terms[k]!;
      assert.equal(t.index, k);
      assert.equal(t.payer, HEIR, "role-swap: the heir is the payer");
      assert.equal(t.payee, OWNER, "role-swap: the owner is the payee");
      assert.equal(t.expiryHeight, expiryOf(k));
      assert.equal(t.maxFeeMicroNoid, FEE_CAP);
      assert.equal(t.amountMicroNoid, RUNG_AMOUNT);
    }
    const summary = plan.summary as Record<string, number>;
    assert.equal(summary.perRungAmountMicroNoid, RUNG_AMOUNT);
    assert.equal(summary.firstExpiryHeight, expiryOf(0));
    assert.equal(summary.lastExpiryHeight, expiryOf(RUNGS - 1));
    // ceil((2400 - 1000) / 2880) = 1 nominal day.
    assert.equal(summary.nominalDaysToLastExpiry, 1);
    const fees = plan.fees as Record<string, number>;
    assert.equal(fees.fundingTxMicroNoid, estimateFundingFee(RUNGS));
    assert.equal(fees.closeOneRungMicroNoid, CLOSE_FEE_MICRONOID);

    // --- 2. Fund the planned ladder on the simulator (heir pays, role-swapped).
    const sim = new ChainSimulator();
    sim.createWallet(OWNER, 0);
    // Enough for one ladder + funding fee + the fresh-ladder re-fund later.
    sim.createWallet(HEIR, 2 * (TOTAL + estimateFundingFee(RUNGS)) - 5_800);
    sim.createWallet(GRIEFER, 5_000_000);
    sim.advanceTo(START_HEIGHT);

    const objectIds: string[] = terms.map((t) =>
      sim.createObject({
        payer: t.payer,
        payee: t.payee,
        expiryHeight: t.expiryHeight,
        maxFeeMicroNoid: t.maxFeeMicroNoid,
        amountMicroNoid: t.amountMicroNoid,
      }),
    );
    sim.connectWallet(HEIR);
    const fund = sim.walletFundObjects(
      objectIds.map((objectId) => ({ objectId, amountMicroNoid: RUNG_AMOUNT })),
    );
    assert.equal(fund.feeMicroNoid, estimateFundingFee(RUNGS));
    assert.equal(fund.funded.length, RUNGS);
    assert.equal(
      sim.getBalance(HEIR),
      2 * (TOTAL + estimateFundingFee(RUNGS)) - 5_800 - TOTAL - estimateFundingFee(RUNGS),
      "heir paid amount + one funding fee",
    );
    const genuineIds: string[] = fund.funded.map((ref) => ref.instanceId);

    // --- 3. Griefing: dust and a lookalike funded from the SAME openings.
    const heirBeforeGrief = sim.getBalance(HEIR);
    const dustObject = objectIds[0]!;
    sim.connectWallet(GRIEFER);
    const dustFund = sim.walletFundObject(dustObject, 500);
    const lookalikeObject = objectIds[1]!;
    const lookalikeFund = sim.walletFundObject(lookalikeObject, RUNG_AMOUNT - 1);
    assert.ok(heirBeforeGrief === sim.getBalance(HEIR), "griefer pays, not the heir");
    void dustFund;
    void lookalikeFund;

    // --- 4. /discovery/filter over public HTTP: only genuine instances pass.
    const candidates = sim
      .listInstances()
      .filter((instance) => objectIds.includes(instance.objectId))
      .map((instance) => ({
        instanceId: instance.instanceId,
        amountMicroNoid: instance.amountMicroNoid,
        maxFeeMicroNoid: instance.maxFeeMicroNoid,
        payer: instance.payer,
        payee: instance.payee,
        expiryHeight: instance.expiryHeight,
      }));
    assert.equal(candidates.length, RUNGS + 2, "genuine + dust + lookalike are all visible");

    const discovery = await postOk(base, "/discovery/filter", {
      candidates,
      expected: {
        amountMicroNoid: RUNG_AMOUNT,
        maxFeeMicroNoid: FEE_CAP,
        payer: HEIR,
        payee: OWNER,
        expiryHeights: terms.map((t) => t.expiryHeight),
      },
    });
    assert.equal(discovery.acceptedCount, RUNGS, "every genuine instance is accepted");
    assert.equal(discovery.rejectedCount, 2, "dust + lookalike are rejected");
    const acceptedIds = (discovery.accepted as { instanceId: string }[]).map(
      (c) => c.instanceId,
    );
    assert.deepEqual([...acceptedIds].sort(), [...genuineIds].sort());
    const rejected = discovery.rejected as {
      instanceId: string;
      reasons: string[];
    }[];
    const dustRejected = rejected.find((r) => r.instanceId === dustFund.funded[0]!.instanceId);
    assert.ok(dustRejected, "dust instance must be rejected");
    assert.ok(dustRejected.reasons.includes("dust-amount"), `dust reasons: ${dustRejected.reasons.join(",")}`);
    const lookalikeRejected = rejected.find(
      (r) => r.instanceId === lookalikeFund.funded[0]!.instanceId,
    );
    assert.ok(lookalikeRejected, "lookalike instance must be rejected");
    assert.ok(
      lookalikeRejected.reasons.includes("amount-mismatch"),
      `lookalike reasons: ${lookalikeRejected.reasons.join(",")}`,
    );

    // A wrong-fee-cap candidate is also rejected (fee-cap-mismatch).
    const wrongCap = await postOk(base, "/discovery/filter", {
      candidates: [candidates[0]],
      expected: {
        amountMicroNoid: RUNG_AMOUNT,
        maxFeeMicroNoid: FEE_CAP + 1,
        payer: HEIR,
        payee: OWNER,
      },
    });
    assert.equal(wrongCap.acceptedCount, 0);
    const wrongCapReasons = (wrongCap.rejected as { reasons: string[] }[])[0]!.reasons;
    assert.ok(wrongCapReasons.includes("fee-cap-mismatch"));

    // Anti-griefing provenance: without a creation marker nothing passes.
    const marker = await postOk(base, "/discovery/filter", {
      candidates: [candidates[0]],
      expected: {
        amountMicroNoid: RUNG_AMOUNT,
        maxFeeMicroNoid: FEE_CAP,
        requireCreationMarker: true,
      },
    });
    assert.equal(marker.acceptedCount, 0);
    assert.deepEqual(
      (marker.rejected as { reasons: string[] }[])[0]!.reasons,
      ["missing-creation-marker"],
    );

    // --- 5. /ladder/checkin-plan at a height where rung 0 is already lost.
    const checkinHeight = expiryOf(0) + 50; // 1550: rung 0 lost, rungs 1..9 live
    const freshPlan = await postOk(base, "/ladder/checkin-plan", {
      terms,
      currentHeight: checkinHeight,
      completedIndexes: [],
    });
    const freshActions = freshPlan.actions as {
      index: number;
      kind: string;
      amountMicroNoid: number;
    }[];
    assert.equal(freshActions.length, RUNGS);
    assert.equal(freshActions[0]!.kind, "already-expired-lost");
    assert.equal(freshActions[0]!.index, 0);
    for (let k = 1; k < RUNGS; k += 1) {
      assert.equal(freshActions[k]!.kind, "collect", `rung ${k} must be collectable`);
    }
    const freshSummary = freshPlan.summary as Record<string, number>;
    assert.equal(freshSummary.alreadyExpiredLostCount, 1);
    assert.equal(freshSummary.alreadyExpiredLostAmountMicroNoid, RUNG_AMOUNT);
    assert.equal(freshSummary.collectCount, RUNGS - 1);

    // --- 6. Resumable check-in: indexes 2 and 3 were closed in a prior pass.
    const resumedPlan = await postOk(base, "/ladder/checkin-plan", {
      terms,
      currentHeight: checkinHeight,
      completedIndexes: [2, 3],
    });
    const resumedActions = resumedPlan.actions as { index: number; kind: string }[];
    assert.equal(resumedActions[2]!.kind, "already-closed");
    assert.equal(resumedActions[3]!.kind, "already-closed");
    const stillToCollect = resumedActions.filter((a) => a.kind === "collect");
    assert.equal(stillToCollect.length, RUNGS - 3, "the plan shrinks by the completed rungs");

    // Fail closed: completed indexes the ladder does not have must be an error.
    await postError(
      base,
      "/ladder/checkin-plan",
      { terms, currentHeight: checkinHeight, completedIndexes: [42] },
      400,
      "VALIDATION",
    );

    // --- 7. Execute the FRESH plan on the simulator and assert exact money.
    const collectable = freshActions
      .filter((a) => a.kind === "collect")
      .map((a) => genuineIds[a.index]!);
    sim.advanceTo(checkinHeight);
    sim.connectWallet(OWNER);
    const collected = collectable.map((instanceId) => sim.walletCallObject(instanceId, OWNER));
    const collectedAmount = collected.reduce((sum, r) => sum + r.transferredMicroNoid, 0);
    assert.equal(collected.length, RUNGS - 1);
    assert.equal(
      collectedAmount,
      (RUNGS - 1) * (RUNG_AMOUNT - CLOSE_FEE_MICRONOID),
      "owner nets amount minus the close fee per rung",
    );
    assert.equal(sim.getBalance(OWNER), collectedAmount);

    // Collecting an EXPIRED rung must be impossible while it is still open —
    // asserted BEFORE the heir recovers it, so the check runs against an open
    // instance and cannot pass merely because the instance is already closed.
    sim.connectWallet(OWNER);
    assert.equal(sim.previewObjectCall(genuineIds[0]!, OWNER, checkinHeight).allowed, false);

    // Rung 0 expired uncollected: only the heir can recover it now.
    sim.connectWallet(HEIR);
    const recovered = sim.walletCallObject(genuineIds[0]!, HEIR);
    assert.equal(recovered.action, "recover");
    assert.equal(recovered.transferredMicroNoid, RUNG_AMOUNT - CLOSE_FEE_MICRONOID);

    // Double-close is terminal: a second call sees ALREADY_CLOSED.
    assert.equal(
      sim.previewObjectCall(collectable[0]!, OWNER, checkinHeight).reason,
      "ALREADY_CLOSED",
    );

    // --- 8. Fund the fresh ladder exactly as the plan's check-in math says:
    // one funding tx for a fresh 10-rung ladder.
    const freshTerms = terms.map((t) => ({
      ...t,
      expiryHeight: checkinHeight + SILENCE + t.index * PERIOD,
    }));
    const freshObjectIds = freshTerms.map((t) =>
      sim.createObject({
        payer: t.payer,
        payee: t.payee,
        expiryHeight: t.expiryHeight,
        maxFeeMicroNoid: t.maxFeeMicroNoid,
        amountMicroNoid: t.amountMicroNoid,
      }),
    );
    sim.connectWallet(HEIR);
    const freshFund = sim.walletFundObjects(
      freshObjectIds.map((objectId) => ({ objectId, amountMicroNoid: RUNG_AMOUNT })),
    );
    assert.equal(freshFund.feeMicroNoid, estimateFundingFee(RUNGS));
    // Heir: initial - ladder1 - ladder1 fee - rung0 recovery net + ladder2 + ladder2 fee.
    assert.equal(
      sim.getBalance(HEIR),
      2 * (TOTAL + estimateFundingFee(RUNGS)) - 5_800
        - (TOTAL + estimateFundingFee(RUNGS))
        + (RUNG_AMOUNT - CLOSE_FEE_MICRONOID)
        - (TOTAL + estimateFundingFee(RUNGS)),
      "heir ledger must reconcile to the microNOID across the whole flow",
    );

    // The fresh ladder passes discovery with its own expiry allowlist.
    const freshDiscovery = await postOk(base, "/discovery/filter", {
      candidates: freshFund.funded.map((ref, i) => ({
        instanceId: ref.instanceId,
        amountMicroNoid: ref.amountMicroNoid,
        maxFeeMicroNoid: FEE_CAP,
        payer: HEIR,
        payee: OWNER,
        expiryHeight: freshTerms[i]!.expiryHeight,
      })),
      expected: {
        amountMicroNoid: RUNG_AMOUNT,
        maxFeeMicroNoid: FEE_CAP,
        expiryHeights: freshTerms.map((t) => t.expiryHeight),
      },
    });
    assert.equal(freshDiscovery.acceptedCount, RUNGS);
    assert.equal(freshDiscovery.rejectedCount, 0);
  } finally {
    await api.stop();
  }
});

test("plan: malformed and out-of-bounds ladders fail closed with typed codes", async () => {
  const api = await bootApi();
  try {
    const base = api.baseUrl;

    // Unknown field rejected.
    await postError(
      base,
      "/ladder/plan",
      { ...LADDER_PARAMS, extra: 1 },
      400,
      "VALIDATION",
    );
    // owner == heir rejected (server-level check).
    await postError(
      base,
      "/ladder/plan",
      { ...LADDER_PARAMS, heir: OWNER },
      400,
      "VALIDATION",
    );
    // Core-level bounds surface as VALIDATION through the API boundary:
    // fee cap below the close fee would brick the rung for both parties.
    await postError(
      base,
      "/ladder/plan",
      { ...LADDER_PARAMS, maxFeeMicroNoid: 100 },
      400,
      "VALIDATION",
    );
    // Total must divide evenly across rungs.
    await postError(
      base,
      "/ladder/plan",
      { ...LADDER_PARAMS, totalAmountMicroNoid: TOTAL + 1 },
      400,
      "VALIDATION",
    );
  } finally {
    await api.stop();
  }
});

test("discovery: batch of candidates with empty instance ids and zero amounts", async () => {
  const api = await bootApi();
  try {
    const base = api.baseUrl;
    const discovery = await postOk(base, "/discovery/filter", {
      candidates: [
        {
          instanceId: "",
          amountMicroNoid: 1_000_000,
          maxFeeMicroNoid: 10_000,
          payer: HEIR,
          payee: OWNER,
          expiryHeight: 1_500,
        },
        {
          instanceId: "inst-000001",
          amountMicroNoid: 0,
          maxFeeMicroNoid: 10_000,
          payer: HEIR,
          payee: OWNER,
          expiryHeight: 1_500,
        },
        {
          instanceId: "inst-000002",
          amountMicroNoid: 1_000_000,
          maxFeeMicroNoid: 10_000,
          payer: HEIR,
          payee: OWNER,
          expiryHeight: 1_500,
        },
      ],
      expected: {
        amountMicroNoid: 1_000_000,
        maxFeeMicroNoid: 10_000,
        payer: HEIR,
        payee: OWNER,
        expiryHeights: [1_500],
      },
    });
    assert.equal(discovery.acceptedCount, 1);
    assert.equal(discovery.rejectedCount, 2);
    const rejected = discovery.rejected as { instanceId: string; reasons: string[] }[];
    const byId = new Map(rejected.map((r) => [r.instanceId, r.reasons]));
    assert.ok(byId.get("")!.includes("invalid-instance-id"));
    const dust = rejected.find((r) => r.instanceId === "inst-000001");
    assert.ok(dust!.reasons.includes("dust-amount"));
  } finally {
    await api.stop();
  }
});

test("transport: non-JSON content type and oversized bodies fail closed", async () => {
  const api = await bootApi();
  try {
    const base = api.baseUrl;
    const wrongType = await fetch(`${base}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(LADDER_PARAMS),
    });
    assert.equal(wrongType.status, 415);

    const tooLarge = await fetch(`${base}/ladder/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(70 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);

    const unknown = await fetch(`${base}/nope`, { method: "POST" });
    assert.equal(unknown.status, 404);
  } finally {
    await api.stop();
  }
});
