/** Spend guard tests: refuses by default and on any mismatch; passes only on exact match. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fullPlan } from "./helpers.ts";
import { evaluateGuard } from "../src/guard.ts";

const plan = fullPlan();
const EXPECTED_AMOUNT = plan.guardContract.expectedApprovedMicroNoid; // "10049400"
const EXPECTED_ADDRESSES = plan.guardContract.expectedApprovedAddresses;

function envWith(overrides: {
  rungProofLive?: string;
  approvedMicroNoid?: string;
  approvedAddresses?: string;
  liveRequested?: boolean;
}) {
  return {
    rungProofLive: overrides.rungProofLive,
    approvedMicroNoid: overrides.approvedMicroNoid,
    approvedAddresses: overrides.approvedAddresses,
    liveRequested: overrides.liveRequested ?? true,
  };
}

describe("spend guard refusals", () => {
  it("refuses by default: nothing set, live requested via subcommand", () => {
    const verdict = evaluateGuard({ liveRequested: true }, plan);
    assert.equal(verdict.mode, "dry-run");
    assert.equal(verdict.liveAllowed, false);
    assert.equal(verdict.failedChecks.length, 3);
    assert.deepEqual(
      verdict.failedChecks.map((c) => c.failureCode),
      ["GUARD_LIVE_FLAG_MISSING", "GUARD_AMOUNT_MISMATCH", "GUARD_ADDRESS_MISMATCH"],
    );
  });

  it("refuses by default: nothing set at all (not even a live request)", () => {
    const verdict = evaluateGuard({ liveRequested: false }, plan);
    assert.equal(verdict.mode, "dry-run");
    assert.equal(verdict.liveAllowed, false);
    assert.equal(verdict.failedChecks.length, 3);
    assert.match(verdict.summary, /dry-run/);
  });

  it("refuses a wrong approved amount", () => {
    const verdict = evaluateGuard(
      envWith({
        rungProofLive: "1",
        approvedMicroNoid: "10000000",
        approvedAddresses: EXPECTED_ADDRESSES,
      }),
      plan,
    );
    assert.equal(verdict.liveAllowed, false);
    const codes = verdict.failedChecks.map((c) => c.failureCode);
    assert.deepEqual(codes, ["GUARD_AMOUNT_MISMATCH"]);
  });

  it("refuses an amount that is off by one", () => {
    const verdict = evaluateGuard(
      envWith({
        rungProofLive: "1",
        approvedMicroNoid: "10049401",
        approvedAddresses: EXPECTED_ADDRESSES,
      }),
      plan,
    );
    assert.deepEqual(verdict.failedChecks.map((c) => c.failureCode), ["GUARD_AMOUNT_MISMATCH"]);
  });

  it("refuses wrong addresses", () => {
    const verdict = evaluateGuard(
      envWith({
        rungProofLive: "1",
        approvedMicroNoid: EXPECTED_AMOUNT,
        approvedAddresses: "EVIL_OWNER,DEMO_HEIR_ADDRESS",
      }),
      plan,
    );
    assert.deepEqual(verdict.failedChecks.map((c) => c.failureCode), ["GUARD_ADDRESS_MISMATCH"]);
  });

  it("refuses addresses in the wrong order or with spaces (exact match required)", () => {
    for (const bad of [
      "DEMO_HEIR_ADDRESS,DEMO_OWNER_ADDRESS",
      "DEMO_OWNER_ADDRESS, DEMO_HEIR_ADDRESS",
      "DEMO_OWNER_ADDRESS,DEMO_HEIR_ADDRESS ",
    ]) {
      const verdict = evaluateGuard(
        envWith({ rungProofLive: "1", approvedMicroNoid: EXPECTED_AMOUNT, approvedAddresses: bad }),
        plan,
      );
      assert.deepEqual(
        verdict.failedChecks.map((c) => c.failureCode),
        ["GUARD_ADDRESS_MISMATCH"],
        `should refuse ${JSON.stringify(bad)}`,
      );
    }
  });

  it("refuses a live request with the flag missing", () => {
    const verdict = evaluateGuard(
      { approvedMicroNoid: EXPECTED_AMOUNT, approvedAddresses: EXPECTED_ADDRESSES, liveRequested: true },
      plan,
    );
    assert.deepEqual(verdict.failedChecks.map((c) => c.failureCode), ["GUARD_LIVE_FLAG_MISSING"]);
  });

  it("refuses a flag set to anything but exactly 1", () => {
    for (const bad of ["true", "yes", "01", "1 ", "1\n"]) {
      const verdict = evaluateGuard(
        envWith({
          rungProofLive: bad,
          approvedMicroNoid: EXPECTED_AMOUNT,
          approvedAddresses: EXPECTED_ADDRESSES,
        }),
        plan,
      );
      assert.deepEqual(
        verdict.failedChecks.map((c) => c.failureCode),
        ["GUARD_LIVE_FLAG_INVALID"],
        `should refuse RUNG_PROOF_LIVE=${JSON.stringify(bad)}`,
      );
    }
  });

  it("refuses a live request with the amount unset", () => {
    const verdict = evaluateGuard(
      { rungProofLive: "1", approvedAddresses: EXPECTED_ADDRESSES, liveRequested: true },
      plan,
    );
    assert.deepEqual(
      verdict.failedChecks.map((c) => c.failureCode),
      ["GUARD_AMOUNT_MISMATCH"],
    );
  });
});

describe("spend guard pass path", () => {
  it("passes only on exact match of all three conditions", () => {
    const verdict = evaluateGuard(
      envWith({
        rungProofLive: "1",
        approvedMicroNoid: EXPECTED_AMOUNT,
        approvedAddresses: EXPECTED_ADDRESSES,
      }),
      plan,
    );
    assert.equal(verdict.mode, "live");
    assert.equal(verdict.liveAllowed, true);
    assert.equal(verdict.failedChecks.length, 0);
    assert.equal(verdict.liveOutputKind, "steps-for-human-approved-external-signer");
  });

  it("an approved live run only prints steps: no signing or sending artifacts exist in the verdict", () => {
    const verdict = evaluateGuard(
      envWith({
        rungProofLive: "1",
        approvedMicroNoid: EXPECTED_AMOUNT,
        approvedAddresses: EXPECTED_ADDRESSES,
      }),
      plan,
    ) as unknown as Record<string, unknown>;
    const keys = Object.keys(verdict);
    for (const forbidden of ["tx", "signed", "signature", "send", "broadcast", "transport", "rpc"]) {
      assert.ok(
        !keys.some((k) => k.toLowerCase().includes(forbidden)),
        `verdict must not carry a ${forbidden} field`,
      );
    }
    assert.deepEqual(keys.sort(), [
      "checks",
      "failedChecks",
      "liveAllowed",
      "liveOutputKind",
      "liveRequested",
      "mode",
      "summary",
    ]);
  });

  it("a guard-mismatched spike plan gets its own expected amount", () => {
    const spike = fullPlan();
    const verdict = evaluateGuard(
      envWith({ rungProofLive: "1", approvedMicroNoid: "10049400", approvedAddresses: EXPECTED_ADDRESSES }),
      spike,
    );
    assert.equal(spike.guardContract.expectedApprovedMicroNoid, "10049400");
    assert.equal(verdict.liveAllowed, true);
  });

  it("throws INVALID_GUARD_INPUT on a non-plan", () => {
    assert.throws(
      () =>
        evaluateGuard(
          { liveRequested: true },
          // @ts-expect-error deliberate bad input: not a plan
          {},
        ),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "INVALID_GUARD_INPUT",
    );
  });

  it("throws INVALID_GUARD_INPUT, not TypeError, on a plan with a missing guardContract", () => {
    assert.throws(
      () =>
        evaluateGuard(
          { liveRequested: true },
          // @ts-expect-error deliberate bad input: totals only, no contract
          { totals: {} },
        ),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "INVALID_GUARD_INPUT",
    );
  });

  it("throws INVALID_GUARD_INPUT, not TypeError, on a plan with a null guardContract", () => {
    assert.throws(
      () =>
        evaluateGuard(
          { liveRequested: true },
          // @ts-expect-error deliberate bad input: null contract
          { totals: {}, guardContract: null },
        ),
      (err: unknown) =>
        err instanceof Error &&
        err.name !== "TypeError" &&
        (err as { code?: string }).code === "INVALID_GUARD_INPUT",
    );
  });

  it("throws INVALID_GUARD_INPUT on a guardContract missing required fields", () => {
    assert.throws(
      () =>
        evaluateGuard(
          { liveRequested: true },
          // @ts-expect-error deliberate bad input: contract missing fields
          { totals: {}, guardContract: { expectedApprovedMicroNoid: "1" } },
        ),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "INVALID_GUARD_INPUT",
    );
  });
});
