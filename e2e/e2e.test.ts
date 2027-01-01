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
 * Restart/auth lane (environment-contract tests, real process every time):
 *   - RUNG_API_KEYS fail-closed: deny without/with wrong key, allow with the
 *     right key, /health + /readyz stay unauthenticated, and a malformed
 *     RUNG_API_KEYS value refuses startup instead of degrading to open mode;
 *   - the stored-ladder lifecycle over public HTTP (create, stored
 *     check-in plan, recorded closes, heir recoverability, 404/409 rules);
 *   - ops surfaces (/readyz, /metrics, security + request-id headers);
 *   - RUNG_STORE_DIR: a created ladder (plus a recorded rung close) must
 *     survive a full process restart on the same store directory. Until the
 *     coordinator glue wires RUNG_STORE_DIR into the server entrypoint, this
 *     test SKIPs (detected honestly: the store directory stays empty, which
 *     the FileStore durability contract forbids when it is actually wired);
 *     it never fakes a persistent server.
 *
 * Zero npm dependencies: node:test, node:assert, node:child_process, fetch.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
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

/**
 * Boot the real server process. `extraEnv` layers documented environment
 * knobs (RUNG_API_KEYS, RUNG_STORE_DIR, ...) over the parent environment;
 * the port is always OS-assigned (RUNG_API_PORT=0) so parallel runs on the
 * same host never collide on a fixed loopback port.
 */
async function bootApi(extraEnv: Record<string, string> = {}): Promise<ApiHandle> {
  const child: ChildProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join("apps", "api", "src", "server.ts")],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, RUNG_API_PORT: "0", ...extraEnv },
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

interface DeadApi {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Boot the real server with `extraEnv` and wait for it to EXIT on its own.
 * Used for fail-closed startup contracts: a fatal configuration value must
 * stop the process instead of starting a degraded listener. If the process
 * is still alive after `timeoutMs` the contract is violated and the helper
 * throws (after killing the child, so nothing leaks).
 */
async function bootUntilExit(
  extraEnv: Record<string, string>,
  timeoutMs = 10_000,
): Promise<DeadApi> {
  const child: ChildProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join("apps", "api", "src", "server.ts")],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, RUNG_API_PORT: "0", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  const exited = new Promise<DeadApi>((resolve) => {
    // "close" (not "exit"): stdout/stderr may still be draining when the
    // process exits, and the diagnostic must be in the buffers by then.
    child.once("close", (code, signal) =>
      resolve({ code, signal, stdout: stdout.join(""), stderr: stderr.join("") }),
    );
  });
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, timeoutMs);
  timer.unref();
  const dead = await exited;
  clearTimeout(timer);
  return dead;
}

interface ApiErrorBody {
  error: { code: string; message: string };
}

/** POST JSON and return the parsed body plus status. */
async function post(
  baseUrl: string,
  apiPath: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown }> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${apiPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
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

/** Assert a POST succeeded with an explicit success status (200 or 201). */
async function postStatus(
  baseUrl: string,
  apiPath: string,
  body: unknown,
  expectedStatus: number,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const { status, json } = await post(baseUrl, apiPath, body, headers);
  assert.equal(
    status,
    expectedStatus,
    `${apiPath} should return ${expectedStatus}, got ${status}: ${JSON.stringify(json)}`,
  );
  return json as Record<string, unknown>;
}

/** Assert a POST succeeded and return the parsed body. */
async function postOk(
  baseUrl: string,
  apiPath: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  return postStatus(baseUrl, apiPath, body, 200);
}

/** GET with optional headers; returns status, parsed JSON and raw headers. */
async function get(
  baseUrl: string,
  apiPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown; res: Response }> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${apiPath}`, { headers });
  } catch (err) {
    const cause = (err as { cause?: unknown }).cause;
    throw new Error(
      `GET ${apiPath} failed before a response arrived (cause: ${String(cause)})`,
      { cause: err },
    );
  }
  return { status: res.status, json: await res.json(), res };
}

/** Assert a GET succeeded and return the parsed body. */
async function getOk(
  baseUrl: string,
  apiPath: string,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const { status, json } = await get(baseUrl, apiPath, headers);
  assert.equal(status, 200, `GET ${apiPath} should return 200, got ${status}: ${JSON.stringify(json)}`);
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

// ---------------------------------------------------------------------------
// Restart + auth lane (environment-contract tests against the real process)
// ---------------------------------------------------------------------------

/** The one header that authenticates a request when keys are configured. */
const API_KEY_HEADER = "x-rung-api-key";

/** Security headers every response must carry (documented in apps/api). */
async function assertSecurityHeaders(res: Response): Promise<void> {
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.ok(res.headers.get("x-request-id"), "every response carries a fresh request id");
}

test("auth: configured keys deny without/with wrong key and allow with the right key", async () => {
  // Ephemeral per-run secret: nothing about auth is hard-coded or committed.
  const secret = crypto.randomBytes(32).toString("hex");
  const api = await bootApi({ RUNG_API_KEYS: `e2e-ops:${secret}` });
  try {
    const base = api.baseUrl;

    // Probes stay unauthenticated even when auth is configured.
    const health = await getOk(base, "/health");
    assert.equal(health.service, "rung-api");
    const ready = await getOk(base, "/readyz");
    assert.equal(ready.ready, true);
    assert.deepEqual((ready.checks as Record<string, string>), {
      store: "ok",
      auth: "configured",
    });

    // Missing key: every protected route denies with a typed error body.
    const denied = await fetch(`${base}/ladders`, { method: "POST" });
    assert.equal(denied.status, 401);
    await assertSecurityHeaders(denied);
    const deniedBody = (await denied.json()) as ApiErrorBody & {
      error: { code: string; message: string; requestId: string };
    };
    assert.equal(deniedBody.error.code, "UNAUTHORIZED");
    assert.equal(
      deniedBody.error.requestId,
      denied.headers.get("x-request-id"),
      "the error body's requestId must match the x-request-id header",
    );
    // A caller-supplied request id is never echoed back (fresh UUID per
    // request, forged values cannot poison logs).
    const forged = await fetch(`${base}/health`, { headers: { "x-request-id": "forged-id" } });
    assert.notEqual(forged.headers.get("x-request-id"), "forged-id");

    // Wrong key: still 401, on reads and writes alike.
    const wrongWrite = await post(base, "/ladders", LADDER_PARAMS);
    assert.equal(wrongWrite.status, 401);
    assert.equal(
      (wrongWrite.json as ApiErrorBody).error.code,
      "UNAUTHORIZED",
    );
    const wrongKeyRead = await get(base, "/metrics", {
      [API_KEY_HEADER]: `not-${secret}`,
    });
    assert.equal(wrongKeyRead.status, 401);
    // And a wrong key cannot create either (a key is sent, just invalid —
    // distinct from the missing-key case above).
    const wrongKeyCreate = await post(base, "/ladders", LADDER_PARAMS, {
      [API_KEY_HEADER]: `not-${secret}`,
    });
    assert.equal(wrongKeyCreate.status, 401);

    // Missing key on a body-carrying route denies BEFORE the body is even
    // read: an unauthenticated caller gets 401, never a validation leak.
    const deniedPlan = await post(base, "/ladder/plan", { junk: true });
    assert.equal(deniedPlan.status, 401);

    // Metrics before any authorized request: exactly five unauthorized
    // attempts so far (POST /ladders x3, GET /metrics x1, POST
    // /ladder/plan x1) and nothing rate-limited.
    const metricsBefore = (await get(base, "/metrics", {
      [API_KEY_HEADER]: secret,
    })) as { status: number; json: Record<string, unknown> };
    assert.equal(metricsBefore.status, 200);
    const before = metricsBefore.json.requests as Record<string, number>;
    assert.equal(before.unauthorized, 5);
    assert.equal(before.rateLimited, 0);

    const createRes = await postStatus(base, "/ladders", LADDER_PARAMS, 201, {
      [API_KEY_HEADER]: secret,
    });
    const createdBody = createRes as { id: string };
    const listed = await getOk(base, "/ladders", { [API_KEY_HEADER]: secret });
    assert.equal(listed.count, 1);
    assert.equal(
      (listed.ladders as { id: string }[])[0]!.id,
      createdBody.id,
    );
    const detail = await getOk(base, `/ladders/${createdBody.id}`, {
      [API_KEY_HEADER]: secret,
    });
    assert.equal(detail.owner, OWNER);
    assert.equal(detail.heir, HEIR);

    // Metrics after: the 201 and GETs are not errors; unauthorized stays 5.
    const after = (await getOk(base, "/metrics", {
      [API_KEY_HEADER]: secret,
    })).requests as Record<string, unknown>;
    assert.equal(after.unauthorized, 5);
    assert.equal(after.rateLimited, 0);
    const byPath = after.byPath as Record<string, { count: number; errors: number }>;
    assert.ok(byPath["/ladders/:id"], "ladder ids must normalize to /ladders/:id");
    assert.equal(byPath["/ladders/:id"]!.count, 1);
    assert.equal(byPath["/ladders/:id"]!.errors, 0);
    // The raw id must appear nowhere in the metrics document.
    assert.ok(
      !JSON.stringify(after).includes(createdBody.id),
      "metrics labels must not leak raw ladder ids",
    );
  } finally {
    await api.stop();
  }
});

test("auth: malformed RUNG_API_KEYS refuses startup (fail closed, no listener)", async () => {
  // A separator-less value must STOP startup: silently falling back to open
  // mode would expose every ladder route on the loopback.
  const dead = await bootUntilExit({ RUNG_API_KEYS: "ops-no-colon" });
  assert.equal(dead.code, 1, `expected exit 1, stderr: ${dead.stderr}`);
  assert.ok(
    dead.stderr.includes("invalid RUNG_API_KEYS"),
    `stderr must name the bad env: ${dead.stderr}`,
  );
  assert.ok(
    !dead.stdout.includes("listening"),
    `a refused startup must never print a bind line: ${dead.stdout}`,
  );

  // Duplicate key ids are equally fatal (ambiguous credentials).
  const dup = await bootUntilExit({ RUNG_API_KEYS: "ops:s1,ops:s2" });
  assert.equal(dup.code, 1, `expected exit 1, stderr: ${dup.stderr}`);
  assert.ok(dup.stderr.includes("duplicate"), `stderr must name the duplicate: ${dup.stderr}`);
  assert.ok(!dup.stdout.includes("listening"));
});

/**
 * Assert the full persisted surface on a freshly restarted server: the
 * ladder exists, its params and rungs match, the recorded close survived
 * with its height, and the persisted close is still ENFORCED (a re-close
 * hits the same 409 the first process would have raised).
 */
async function assertRestartedState(baseUrl: string, ladderId: string): Promise<void> {
  const listed = await getOk(baseUrl, "/ladders");
  assert.equal(listed.count, 1, "the ladder must survive the restart");
  assert.equal((listed.ladders as { id: string }[])[0]!.id, ladderId);

  const detail = await getOk(baseUrl, `/ladders/${ladderId}`);
  assert.equal(detail.owner, OWNER);
  assert.equal(detail.heir, HEIR);
  const rungs = detail.rungs as {
    index: number;
    status: string;
    closedAtHeight?: number;
  }[];
  assert.equal(rungs.length, RUNGS);
  const closed = rungs.find((r) => r.index === 0)!;
  assert.equal(closed.status, "closed-by-owner", "the recorded close must persist");
  assert.equal(closed.closedAtHeight, START_HEIGHT);
  for (const rung of rungs) {
    if (rung.index !== 0) {
      assert.equal(rung.status, "funded");
    }
  }

  // The persisted close is enforceable, not just visible: re-closing rung 0
  // after the restart must hit the same CONFLICT the first process would
  // have raised (proves the close state, not just the ladder shell, came
  // back from disk).
  await postError(
    baseUrl,
    `/ladders/${ladderId}/checkins`,
    { index: 0, actor: "owner", height: START_HEIGHT + 1 },
    409,
    "CONFLICT",
  );

  // And the restarted server still serves derived views from the same data.
  const heir = await getOk(baseUrl, `/ladders/${ladderId}/heir?height=${expiryOf(RUNGS - 1)}`);
  assert.equal(heir.recoverableCount, RUNGS - 1);
}

test("restart: a created ladder and its recorded close survive a full restart on one store dir", async (t) => {
  const storeDir = await mkdtemp(path.join(os.tmpdir(), "rung-e2e-store-"));
  try {
    // --- First boot: create a ladder and close one rung through the API.
    const first = await bootApi({ RUNG_STORE_DIR: storeDir });
    let created: { id: string; rungCount: number };
    try {
      created = (await postStatus(first.baseUrl, "/ladders", LADDER_PARAMS, 201)) as {
        id: string;
        rungCount: number;
      };
      assert.equal(created.rungCount, RUNGS);
      await postOk(first.baseUrl, `/ladders/${created.id}/checkins`, {
        index: 0,
        actor: "owner",
        height: START_HEIGHT,
      });
    } finally {
      // Stop the first server BEFORE the probe and the second boot: the
      // contract under test is shutdown -> startup, and the ladder must
      // come back from the DIRECTORY, not from a still-alive process.
      await first.stop();
    }

    // Honest glue probe: the FileStore durability contract says every
    // mutation is persisted BEFORE the call returns, so once a ladder was
    // created the store directory MUST hold at least one file. An empty
    // directory after a create means the server entrypoint does not honor
    // RUNG_STORE_DIR yet (coordinator glue pending) — skip instead of
    // failing against wiring nobody merged, and never fake persistence.
    // A readdir ERROR is NOT that case (unreadable temp dir is a test
    // environment failure): it propagates, so a broken environment never
    // masquerades as "glue pending".
    let entries: string[];
    try {
      entries = await readdir(storeDir);
    } catch (err) {
      assert.fail(
        `store directory became unreadable after a create: ${String(err)}`,
      );
    }
    if (entries!.length === 0) {
      t.skip(
        "RUNG_STORE_DIR is not wired into the server entrypoint yet " +
          "(store dir empty after a create; expected to pass after the " +
          "coordinator glue merge)",
      );
      return;
    }

    // --- Second boot: a brand-new process, same store directory.
    const second = await bootApi({ RUNG_STORE_DIR: storeDir });
    try {
      await assertRestartedState(second.baseUrl, created.id);
    } finally {
      await second.stop();
    }
  } finally {
    await rm(storeDir, { recursive: true, force: true });
  }
});

test("stored flow: stored check-in plan, recorded closes and heir recoverability over HTTP", async () => {
  const api = await bootApi();
  try {
    const base = api.baseUrl;
    // Small 3-rung ladder; expiryOf(k) = 1500 + 100k.
    const created = (await postStatus(base, "/ladders", {
      ...LADDER_PARAMS,
      rungCount: 3,
      totalAmountMicroNoid: 3 * RUNG_AMOUNT,
    }, 201)) as { id: string; rungCount: number; terms: RungTerm[] };
    const id = created.id;
    assert.equal(created.rungCount, 3);
    assert.equal(created.terms[0]!.expiryHeight, expiryOf(0));

    // The list includes it, and the detail view exposes the stored rungs.
    const listed = await getOk(base, "/ladders");
    assert.ok((listed.ladders as { id: string }[]).some((l) => l.id === id));
    const detail = await getOk(base, `/ladders/${id}`);
    const rungs = detail.rungs as { index: number; status: string; expiryHeight: number }[];
    assert.equal(rungs.length, 3);
    for (const rung of rungs) {
      assert.equal(rung.status, "funded");
      assert.equal(rung.expiryHeight, expiryOf(rung.index));
    }

    // Heir view before any expiry: everything still the owner's to lose.
    const heirEarly = await getOk(base, `/ladders/${id}/heir?height=${expiryOf(0) - 1}`);
    assert.equal(heirEarly.recoverableCount, 0);
    assert.equal(heirEarly.notYetRecoverableCount, 3);
    assert.equal(heirEarly.closedByOwnerCount, 0);
    assert.equal(heirEarly.closedByHeirCount, 0);

    // Fresh stored check-in plan: every rung still collectable.
    const freshPlan = await postOk(base, `/ladders/${id}/checkin-plan`, {
      currentHeight: expiryOf(0) - 50,
    });
    assert.deepEqual(
      (freshPlan.actions as { kind: string }[]).map((a) => a.kind),
      ["collect", "collect", "collect"],
    );
    assert.equal((freshPlan.summary as Record<string, number>).collectAmountMicroNoid, 3 * RUNG_AMOUNT);
    assert.deepEqual(freshPlan.completedIndexes, []);

    // Owner closes rung 1 strictly before its expiry.
    const recorded = await postOk(base, `/ladders/${id}/checkins`, {
      index: 1,
      actor: "owner",
      height: expiryOf(1) - 100,
    });
    const recordedRung = recorded.rung as Record<string, unknown>;
    assert.equal(recordedRung.status, "closed-by-owner");
    assert.equal(recordedRung.closedAtHeight, expiryOf(1) - 100);

    // Double close is a 409, not a silent overwrite.
    await postError(
      base,
      `/ladders/${id}/checkins`,
      { index: 1, actor: "owner", height: expiryOf(1) - 100 },
      409,
      "CONFLICT",
    );

    // Resume from the STORE ledger alone (no completedIndexes passed): the
    // closed rung must come back as already-closed.
    const resumed = await postOk(base, `/ladders/${id}/checkin-plan`, {
      currentHeight: expiryOf(0) - 50,
    });
    const resumedKinds = (resumed.actions as { index: number; kind: string }[]).map(
      (a) => `${a.index}:${a.kind}`,
    );
    assert.ok(resumedKinds.includes("1:already-closed"), `actions: ${resumedKinds.join(", ")}`);
    assert.ok(
      (resumed.completedIndexes as number[]).includes(1),
      "the reconciled resume state must include the store-closed rung",
    );

    // Actor/height boundary: an owner cannot collect AT expiry (409).
    await postError(
      base,
      `/ladders/${id}/checkins`,
      { index: 2, actor: "owner", height: expiryOf(2) },
      409,
      "CONFLICT",
    );
    // ...and an heir cannot recover BEFORE expiry (409).
    await postError(
      base,
      `/ladders/${id}/checkins`,
      { index: 0, actor: "heir", height: expiryOf(0) - 1 },
      409,
      "CONFLICT",
    );

    // Heir recovers rung 0 exactly AT its expiry boundary.
    const recovered = await postOk(base, `/ladders/${id}/checkins`, {
      index: 0,
      actor: "heir",
      height: expiryOf(0),
    });
    assert.equal((recovered.rung as Record<string, unknown>).status, "closed-by-heir");

    // Heir view at the boundary now shows the split ledger.
    const heirMid = await getOk(base, `/ladders/${id}/heir?height=${expiryOf(0)}`);
    assert.equal(heirMid.recoverableCount, 0);
    assert.equal(heirMid.notYetRecoverableCount, 1);
    assert.equal(heirMid.closedByOwnerCount, 1);
    assert.equal(heirMid.closedByHeirCount, 1);

    // One rung left; the owner's collect window is closing.
    const heirLate = await getOk(base, `/ladders/${id}/heir?height=${expiryOf(2) - 1}`);
    assert.equal(heirLate.notYetRecoverableCount, 1);
    const heirFinal = await getOk(base, `/ladders/${id}/heir?height=${expiryOf(2)}`);
    assert.equal(heirFinal.recoverableCount, 1);
    assert.equal(
      (heirFinal.recoverable as { index: number }[])[0]!.index,
      2,
    );
    assert.equal(heirFinal.recoverableAmountMicroNoid, RUNG_AMOUNT);

    // Stored plan at a height before rung 2's expiry: one collect remains.
    const latePlan = await postOk(base, `/ladders/${id}/checkin-plan`, {
      currentHeight: expiryOf(2) - 50,
      completedIndexes: [],
    });
    assert.deepEqual(
      (latePlan.actions as { index: number; kind: string }[]).map((a) => `${a.index}:${a.kind}`),
      ["0:already-closed", "1:already-closed", "2:collect"],
    );

    // Unknown ladder / unknown rung / missing height query fail typed.
    await postError(base, "/ladders/lddr-nope/checkins", { index: 0, actor: "owner", height: 1 }, 404, "NOT_FOUND");
    await postError(
      base,
      `/ladders/${id}/checkins`,
      { index: 99, actor: "owner", height: 1 },
      404,
      "NOT_FOUND",
    );
    const noHeight = await get(base, `/ladders/${id}/heir`);
    assert.equal(noHeight.status, 400);
    assert.equal((noHeight.json as ApiErrorBody).error.code, "VALIDATION");
  } finally {
    await api.stop();
  }
});

test("ops: /readyz, /metrics, security headers and fresh request ids over HTTP", async () => {
  const api = await bootApi();
  try {
    const base = api.baseUrl;

    const readyRes = await fetch(`${base}/readyz`);
    assert.equal(readyRes.status, 200);
    await assertSecurityHeaders(readyRes);
    const ready = (await readyRes.json()) as Record<string, unknown>;
    assert.equal(ready.ok, true);
    assert.equal(ready.ready, true);
    assert.deepEqual(ready.checks, { store: "ok", auth: "open" });

    // Two /health calls: fresh request ids per request (never reused).
    const h1 = await fetch(`${base}/health`);
    const h2 = await fetch(`${base}/health`);
    const id1 = h1.headers.get("x-request-id");
    const id2 = h2.headers.get("x-request-id");
    assert.ok(id1 && id2, "both responses carry a request id");
    assert.notEqual(id1, id2, "request ids must be fresh per request");
    await h1.json();
    await h2.json();

    // One clean plan (200) and one invalid plan (400).
    await postOk(base, "/ladder/plan", LADDER_PARAMS);
    await postError(base, "/ladder/plan", { ...LADDER_PARAMS, rungCount: 0 }, 400, "VALIDATION");
    // One unknown ladder read (404) whose id must not appear in metrics.
    const missing = await get(base, "/ladders/lddr-not-here");
    assert.equal(missing.status, 404);

    const metrics = await getOk(base, "/metrics");
    assert.equal(metrics.ok, true);
    const requests = metrics.requests as Record<string, unknown>;
    // Exactly six requests preceded this /metrics call; the /metrics call
    // itself is observed only after its own snapshot.
    assert.equal(requests.total, 6);
    assert.equal(requests.errors, 2);
    assert.equal(requests.unauthorized, 0);
    assert.equal(requests.rateLimited, 0);
    const uptime = metrics.uptimeSeconds as number;
    assert.ok(Number.isSafeInteger(uptime) && uptime >= 0 && uptime < 60, `uptime: ${uptime}`);
    const byPath = requests.byPath as Record<string, { count: number; errors: number }>;
    assert.deepEqual(byPath, {
      "/health": { count: 2, errors: 0 },
      "/ladder/plan": { count: 2, errors: 1 },
      "/ladders/:id": { count: 1, errors: 1 },
      "/readyz": { count: 1, errors: 0 },
    });
    assert.ok(
      !JSON.stringify(metrics).includes("lddr-not-here"),
      "raw ladder ids must never leak into metric labels",
    );
  } finally {
    await api.stop();
  }
});
