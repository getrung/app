/** CLI end-to-end tests (dry-run only for live refusal; nothing is ever signed). */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { canonicalJson } from "../src/receipt.ts";
import { createHash } from "node:crypto";
import { validCollectReceipt, collectContext } from "./helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Env for the child: inherited, but with any proof approval vars stripped
 * so tests never depend on (or leak into) the ambient shell environment. */
function childEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of [
    "RUNG_PROOF_LIVE",
    "RUNG_PROOF_APPROVED_MICRONOID",
    "RUNG_PROOF_APPROVED_ADDRESSES",
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function run(args: string[], env: Record<string, string> = {}): RunResult {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: childEnv(env),
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

/** A simulator-shaped exported receipt envelope for CLI verify tests. */
function exportedEnvelope(receipt: unknown): string {
  return JSON.stringify({
    version: 1,
    integrity: createHash("sha256").update(canonicalJson(receipt), "utf8").digest("hex"),
    receipt,
  });
}

const tmp = mkdtempSync(join(tmpdir(), "rung-proof-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

describe("CLI: plan and dry-run", () => {
  it("plan exits 0 and prints the full-variant plan with totals", () => {
    const r = run(["plan"]);
    assert.equal(r.status, 0, r.stderr);
    const out = parseJson(r.stdout);
    assert.equal(out.ok, true);
    const plan = out.plan as Record<string, unknown>;
    assert.equal(plan.variant, "full");
    const totals = plan.totals as Record<string, number>;
    assert.equal(totals.requiredBalanceMicroNoid, 10_049_400);
  });

  it("dry-run is the default command when no args are given", () => {
    const bare = run([]);
    const explicit = run(["dry-run"]);
    assert.equal(bare.status, 0);
    assert.equal(explicit.status, 0);
    assert.equal(parseJson(bare.stdout).command, "dry-run");
    assert.equal(parseJson(explicit.stdout).command, "dry-run");
  });

  it("dry-run prints every step plus the guard verdict and exits 0", () => {
    const r = run(["dry-run"]);
    assert.equal(r.status, 0);
    const out = parseJson(r.stdout);
    const plan = out.plan as { steps: unknown[] };
    assert.equal(plan.steps.length, 6);
    const guard = out.guard as { mode: string; liveAllowed: boolean; failedChecks: unknown[] };
    assert.equal(guard.mode, "dry-run");
    assert.equal(guard.liveAllowed, false);
    assert.equal(guard.failedChecks.length, 3);
  });

  it("dry-run stays a dry-run even when live env vars are all correctly set", () => {
    const r = run(["dry-run"], {
      RUNG_PROOF_LIVE: "1",
      RUNG_PROOF_APPROVED_MICRONOID: "10049400",
      RUNG_PROOF_APPROVED_ADDRESSES: "DEMO_OWNER_ADDRESS,DEMO_HEIR_ADDRESS",
    });
    assert.equal(r.status, 0);
    assert.equal(parseJson(r.stdout).mode, "dry-run");
  });
});

describe("CLI: live guard refusals exit non-zero", () => {
  it("refuses with no env at all", () => {
    const r = run(["live"]);
    assert.notEqual(r.status, 0);
    const out = parseJson(r.stdout);
    assert.equal(out.ok, false);
    const refusal = out.refusal as { failedChecks: { failureCode: string }[] };
    assert.deepEqual(
      refusal.failedChecks.map((c) => c.failureCode),
      ["GUARD_LIVE_FLAG_MISSING", "GUARD_AMOUNT_MISMATCH", "GUARD_ADDRESS_MISMATCH"],
    );
  });

  it("refuses a wrong amount", () => {
    const r = run(["live"], {
      RUNG_PROOF_LIVE: "1",
      RUNG_PROOF_APPROVED_MICRONOID: "999",
      RUNG_PROOF_APPROVED_ADDRESSES: "DEMO_OWNER_ADDRESS,DEMO_HEIR_ADDRESS",
    });
    assert.notEqual(r.status, 0);
    const refusal = (parseJson(r.stdout).refusal as { failedChecks: { failureCode: string }[] });
    assert.deepEqual(refusal.failedChecks.map((c) => c.failureCode), ["GUARD_AMOUNT_MISMATCH"]);
  });

  it("refuses wrong addresses", () => {
    const r = run(["live"], {
      RUNG_PROOF_LIVE: "1",
      RUNG_PROOF_APPROVED_MICRONOID: "10049400",
      RUNG_PROOF_APPROVED_ADDRESSES: "DEMO_OWNER_ADDRESS,WRONG",
    });
    assert.notEqual(r.status, 0);
    const refusal = (parseJson(r.stdout).refusal as { failedChecks: { failureCode: string }[] });
    assert.deepEqual(refusal.failedChecks.map((c) => c.failureCode), ["GUARD_ADDRESS_MISMATCH"]);
  });

  it("refuses a flag value that is not exactly 1", () => {
    const r = run(["live"], {
      RUNG_PROOF_LIVE: "true",
      RUNG_PROOF_APPROVED_MICRONOID: "10049400",
      RUNG_PROOF_APPROVED_ADDRESSES: "DEMO_OWNER_ADDRESS,DEMO_HEIR_ADDRESS",
    });
    assert.notEqual(r.status, 0);
    const refusal = (parseJson(r.stdout).refusal as { failedChecks: { failureCode: string }[] });
    assert.deepEqual(refusal.failedChecks.map((c) => c.failureCode), ["GUARD_LIVE_FLAG_INVALID"]);
  });
});

describe("CLI: live approval still signs nothing", () => {
  it("exact env match exits 0 and prints steps for a human-approved external signer", () => {
    const r = run(["live"], {
      RUNG_PROOF_LIVE: "1",
      RUNG_PROOF_APPROVED_MICRONOID: "10049400",
      RUNG_PROOF_APPROVED_ADDRESSES: "DEMO_OWNER_ADDRESS,DEMO_HEIR_ADDRESS",
    });
    assert.equal(r.status, 0, r.stdout);
    const out = parseJson(r.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.mode, "live");
    assert.equal(out.outputKind, "steps-for-human-approved-external-signer");
    // No call shapes in the output: only human-readable steps.
    const raw = r.stdout.toLowerCase();
    for (const forbidden of ["sendtransaction", "fetch(", "http.request", "child_process", "spawn("]) {
      assert.ok(!raw.includes(forbidden), `live output must not reference ${forbidden}`);
    }
    // The output must state explicitly that the package signs nothing.
    const note = String(out.note).toLowerCase();
    assert.match(note, /signs? nothing|never signs/);
  });
});

describe("CLI: verify", () => {
  it("verifies a valid exported receipt file and exits 0", () => {
    const file = join(tmp, "valid.json");
    writeFileSync(file, exportedEnvelope(validCollectReceipt()), "utf8");
    const r = run(["verify", file]);
    assert.equal(r.status, 0, r.stdout);
    const out = parseJson(r.stdout);
    assert.equal(out.ok, true);
    const verification = out.verification as { valid: boolean; integrityChecked: boolean };
    assert.equal(verification.valid, true);
    assert.equal(verification.integrityChecked, true);
  });

  it("rejects a tampered receipt file and exits 1", () => {
    // Tamper with the payload WITHOUT re-sealing the envelope, so the
    // recomputed digest no longer matches the stored integrity.
    const file = join(tmp, "tampered.json");
    const envelope = JSON.parse(exportedEnvelope(validCollectReceipt())) as {
      integrity: string;
      receipt: Record<string, unknown>;
    };
    envelope.receipt.txId = "tx-forged";
    writeFileSync(file, JSON.stringify(envelope), "utf8");
    const r = run(["verify", file]);
    assert.equal(r.status, 1);
    const verification = (parseJson(r.stdout).verification as { code: string });
    assert.equal(verification.code, "RECEIPT_INTEGRITY_FAILED");
  });

  it("rejects a re-sealed receipt whose fee was tampered, via RECEIPT_FEE_MISMATCH", () => {
    const file = join(tmp, "resealed.json");
    const receipt = validCollectReceipt({ feeMicroNoid: 5_799 });
    writeFileSync(file, exportedEnvelope(receipt), "utf8");
    const r = run(["verify", file]);
    assert.equal(r.status, 1);
    const verification = (parseJson(r.stdout).verification as { code: string });
    assert.equal(verification.code, "RECEIPT_FEE_MISMATCH");
  });

  it("exits 2 on a missing file argument and on an unreadable file", () => {
    assert.equal(run(["verify"]).status, 2);
    assert.equal(run(["verify", join(tmp, "does-not-exist.json")]).status, 2);
  });

  it("exits 2 on an unknown command", () => {
    assert.equal(run(["dance"]).status, 2);
  });

  it("full verification with an expected-facts context file passes a valid receipt", () => {
    const receiptFile = join(tmp, "with-context.json");
    const contextFile = join(tmp, "context.json");
    writeFileSync(receiptFile, exportedEnvelope(validCollectReceipt()), "utf8");
    writeFileSync(contextFile, JSON.stringify(collectContext()), "utf8");
    const r = run(["verify", receiptFile, contextFile]);
    assert.equal(r.status, 0, r.stdout);
    const out = parseJson(r.stdout);
    assert.equal(out.contextSupplied, true);
    assert.equal(out.scope, "full");
    assert.equal((out.verification as { valid: boolean }).valid, true);
  });

  it("an empty context object is a usage error (exit 2), never full scope", () => {
    const receiptFile = join(tmp, "empty-ctx.json");
    const contextFile = join(tmp, "empty.json");
    writeFileSync(receiptFile, exportedEnvelope(validCollectReceipt()), "utf8");
    writeFileSync(contextFile, "{}", "utf8");
    const r = run(["verify", receiptFile, contextFile]);
    assert.equal(r.status, 2);
    assert.equal(parseJson(r.stdout).ok, false);
  });

  it("a context with only expectedInstanceId is still partial", () => {
    const receiptFile = join(tmp, "inst-ctx.json");
    const contextFile = join(tmp, "inst.json");
    writeFileSync(receiptFile, exportedEnvelope(validCollectReceipt()), "utf8");
    writeFileSync(contextFile, JSON.stringify({ expectedInstanceId: "inst-1" }), "utf8");
    const r = run(["verify", receiptFile, contextFile]);
    assert.equal(r.status, 0);
    const out = parseJson(r.stdout);
    assert.match(String(out.scope), /^partial/);
    assert.deepEqual(out.checksRun, ["expected-instance"]);
  });

  it("full verification catches a wrong actor that partial verification accepts", () => {
    const contextFile = join(tmp, "context.json");
    writeFileSync(contextFile, JSON.stringify(collectContext()), "utf8");
    // Same well-shaped receipt, but the actor is an attacker.
    const forgedFile = join(tmp, "forged-actor.json");
    writeFileSync(
      forgedFile,
      exportedEnvelope(validCollectReceipt({ actor: "ATTACKER_ADDRESS" })),
      "utf8",
    );
    const partial = run(["verify", forgedFile]);
    assert.equal(partial.status, 0, "shape+fee+role checks alone cannot see the actor");
    const full = run(["verify", forgedFile, contextFile]);
    assert.equal(full.status, 1);
    assert.equal(
      (parseJson(full.stdout).verification as { code: string }).code,
      "RECEIPT_ACTOR_MISMATCH",
    );
  });

  it("rejects a fund receipt that lists the same instance twice (reused ref, re-sealed)", () => {
    const file = join(tmp, "duplicate-refs.json");
    const receipt = {
      kind: "fund",
      txId: "tx-fund-dup",
      height: 1_000_001,
      actor: "DEMO_HEIR_ADDRESS",
      feeMicroNoid: 12_200,
      totalAmountMicroNoid: 2_000_000,
      funded: [
        { objectId: "obj-1", instanceId: "inst-1", amountMicroNoid: 1_000_000 },
        { objectId: "obj-1", instanceId: "inst-1", amountMicroNoid: 1_000_000 },
      ],
      actorBalanceAfter: 0,
    };
    writeFileSync(file, exportedEnvelope(receipt), "utf8");
    const r = run(["verify", file]);
    assert.equal(r.status, 1);
    assert.equal(
      (parseJson(r.stdout).verification as { code: string }).code,
      "RECEIPT_MALFORMED",
    );
  });

  it("exits 2 on an unreadable or invalid context file", () => {
    const receiptFile = join(tmp, "valid.json");
    writeFileSync(receiptFile, exportedEnvelope(validCollectReceipt()), "utf8");
    assert.equal(run(["verify", receiptFile, join(tmp, "missing-context.json")]).status, 2);
    const badContext = join(tmp, "bad-context.json");
    writeFileSync(badContext, "{not json", "utf8");
    assert.equal(run(["verify", receiptFile, badContext]).status, 2);
    const arrayContext = join(tmp, "array-context.json");
    writeFileSync(arrayContext, "[]", "utf8");
    assert.equal(run(["verify", receiptFile, arrayContext]).status, 2);
  });

  it("exits 2 on a context with a wrong-typed field instead of crashing", () => {
    const receiptFile = join(tmp, "wt.json");
    writeFileSync(receiptFile, exportedEnvelope(validCollectReceipt()), "utf8");
    // A non-numeric expiryHeight used to cause an uncaught TypeError deep
    // in the height comparison; it must be a JSON usage error instead.
    const hostile = join(tmp, "hostile-context.json");
    writeFileSync(
      hostile,
      JSON.stringify({ expiryHeight: { valueOf: null, toString: null } }),
      "utf8",
    );
    const r = run(["verify", receiptFile, hostile]);
    assert.equal(r.status, 2);
    const out = parseJson(r.stdout);
    assert.equal(out.ok, false);
    assert.match(String((out.error as { message: string }).message), /expiryHeight/);
  });

  it("exits 2 on a context with unknown fields", () => {
    const receiptFile = join(tmp, "uf.json");
    writeFileSync(receiptFile, exportedEnvelope(validCollectReceipt()), "utf8");
    const contextFile = join(tmp, "unknown-context.json");
    writeFileSync(contextFile, JSON.stringify({ expectedOwner: "x", evil: true }), "utf8");
    assert.equal(run(["verify", receiptFile, contextFile]).status, 2);
  });

  it("a one-role context (expectedHeir only) stays partial for an owner receipt", () => {
    // Owner receipt: actor identity needs expectedOwner; expectedHeir alone
    // does not check the owner's identity, so scope must not claim full.
    const receiptFile = join(tmp, "one-role.json");
    writeFileSync(receiptFile, exportedEnvelope(validCollectReceipt()), "utf8");
    const contextFile = join(tmp, "one-role-context.json");
    writeFileSync(
      contextFile,
      JSON.stringify({ expectedHeir: "DEMO_HEIR_ADDRESS", expiryHeight: 1_002_880, amountMicroNoid: 1_000_000 }),
      "utf8",
    );
    const r = run(["verify", receiptFile, contextFile]);
    assert.equal(r.status, 0);
    const out = parseJson(r.stdout);
    assert.match(String(out.scope), /^partial/);
    assert.deepEqual(out.checksRun, ["height-legality", "transferred-amount"]);
  });

  it("a one-role context (expectedOwner only) also stays partial for an owner receipt", () => {
    // The actor check for the receipt's own role DID run (checksRun says
    // actor-identity), but full scope requires both role addresses.
    const receiptFile = join(tmp, "owner-only.json");
    writeFileSync(receiptFile, exportedEnvelope(validCollectReceipt()), "utf8");
    const contextFile = join(tmp, "owner-only-context.json");
    writeFileSync(
      contextFile,
      JSON.stringify({ expectedOwner: "DEMO_OWNER_ADDRESS", expiryHeight: 1_002_880, amountMicroNoid: 1_000_000 }),
      "utf8",
    );
    const r = run(["verify", receiptFile, contextFile]);
    assert.equal(r.status, 0);
    const out = parseJson(r.stdout);
    assert.match(String(out.scope), /^partial/);
    assert.ok((out.checksRun as string[]).includes("actor-identity"));
  });

  it("failed verification never claims full scope, even for a fund receipt kind", () => {
    const file = join(tmp, "failed-fund.json");
    const receipt = {
      kind: "fund",
      txId: "tx-fund-bad",
      height: 1_000_001,
      actor: "DEMO_HEIR_ADDRESS",
      feeMicroNoid: 999,
      totalAmountMicroNoid: 2_000_000,
      funded: [
        { objectId: "obj-1", instanceId: "inst-1", amountMicroNoid: 1_000_000 },
        { objectId: "obj-1", instanceId: "inst-2", amountMicroNoid: 1_000_000 },
      ],
      actorBalanceAfter: 0,
    };
    writeFileSync(file, exportedEnvelope(receipt), "utf8");
    const r = run(["verify", file]);
    assert.equal(r.status, 1);
    const out = parseJson(r.stdout);
    assert.match(String(out.scope), /^partial/);
  });
});
