/**
 * CLI for the Rung proof package. Prints JSON only.
 *
 *   node src/cli.ts plan          print the full-variant plan (JSON)
 *   node src/cli.ts dry-run       DEFAULT: print every step + guard verdict
 *   node src/cli.ts live          attempt a live run (guard-gated; prints
 *                                 steps for a human-approved external
 *                                 signer — signs and sends NOTHING)
 *   node src/cli.ts verify <file> [context-file]
 *                                 verify an exported receipt JSON file;
 *                                 an optional JSON file of expected facts
 *                                 (expectedOwner, expectedHeir,
 *                                 expiryHeight, amountMicroNoid,
 *                                 expectedInstanceId) upgrades the check
 *                                 from partial to full (actor identity,
 *                                 height legality, transferred amount)
 *
 * Exit codes: 0 on success, 1 on guard refusal or failed verification,
 * 2 on usage errors.
 *
 * The approval contract (exact strings, no spaces):
 *   RUNG_PROOF_LIVE=1
 *   RUNG_PROOF_APPROVED_MICRONOID=<plan required balance incl. fees>
 *   RUNG_PROOF_APPROVED_ADDRESSES=<owner>,<heir>
 *
 * Mainnet proof is BLOCKED until the organizer NOID allocation exists and
 * the owner approves the exact source/destination/asset/amount. The demo
 * parameters below are placeholders for local runs only; a real run is
 * planned from owner-supplied values.
 */
import { readFileSync } from "node:fs";
import { buildProofPlan, type ProofPlan, type ProofPlanInput } from "./plan.ts";
import { evaluateGuard, type GuardEnvInput } from "./guard.ts";
import {
  FULL_CALL_CHECKS,
  validateReceiptContext,
  verifyReceiptText,
  type ReceiptContext,
} from "./receipt.ts";
import { ProofError } from "./errors.ts";

/** Demo parameters for local dry-runs. NOT a real proof configuration. */
const DEMO_PARAMS: ProofPlanInput = {
  owner: "DEMO_OWNER_ADDRESS",
  heir: "DEMO_HEIR_ADDRESS",
  startHeight: 1_000_000,
  rungCount: 10,
  amountPerRungMicroNoid: 1_000_000,
  silenceBlocks: 2_880,
  periodBlocks: 2_880,
  maxFeeMicroNoid: 10_000,
};

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Print a JSON usage error and return the exit code to apply. process.exit()
 * is never used: pipe writes are asynchronous on POSIX, so exiting
 * immediately after a large write can truncate the JSON. Callers assign the
 * returned value to process.exitCode and return from main(), letting Node
 * flush stdout before the process ends.
 */
function usageError(code: string, message: string, exitCode = 2): number {
  printJson({ ok: false, error: { code, message } });
  return exitCode;
}

/** Guard env from process.env, passed to the guard as plain values. */
function guardEnvFromProcess(liveRequested: boolean): GuardEnvInput {
  return {
    rungProofLive: process.env.RUNG_PROOF_LIVE,
    approvedMicroNoid: process.env.RUNG_PROOF_APPROVED_MICRONOID,
    approvedAddresses: process.env.RUNG_PROOF_APPROVED_ADDRESSES,
    liveRequested,
  };
}

function dryRunOutput(plan: ProofPlan): unknown {
  const guard = evaluateGuard(guardEnvFromProcess(false), plan);
  return {
    ok: true,
    command: "dry-run",
    mode: "dry-run",
    variant: plan.variant,
    note:
      "dry-run: no tx is built, signed, sent or broadcast; fees are kill-check estimates",
    plan,
    guard,
  };
}

function liveOutput(plan: ProofPlan): { ok: boolean; [key: string]: unknown } {
  const guard = evaluateGuard(guardEnvFromProcess(true), plan);
  if (!guard.liveAllowed) {
    return {
      ok: false,
      command: "live",
      refusal: {
        code: guard.failedChecks[0]?.failureCode ?? "GUARD_LIVE_FLAG_MISSING",
        summary: guard.summary,
        failedChecks: guard.failedChecks,
        allChecks: guard.checks,
      },
      mode: "dry-run",
      note:
        "refused: fix the failed conditions and re-run; default is dry-run and this package signs nothing in any mode",
    };
  }
  return {
    ok: true,
    command: "live",
    mode: "live",
    outputKind: guard.liveOutputKind,
    variant: plan.variant,
    note:
      "live mode approved by the guard: the steps below are what a human-approved " +
      "external signer would execute. This package has no signer and no transport; " +
      "it never signs, sends or broadcasts anything itself.",
    plan,
    guard,
  };
}

function main(): void {
  const argv = process.argv.slice(2);
  const command = argv[0] === undefined ? "dry-run" : argv[0];

  if (command === "plan") {
    printJson({ ok: true, command: "plan", plan: buildProofPlan(DEMO_PARAMS, "full") });
    return;
  }

  if (command === "dry-run") {
    printJson(dryRunOutput(buildProofPlan(DEMO_PARAMS, "full")));
    return;
  }

  if (command === "live") {
    const output = liveOutput(buildProofPlan(DEMO_PARAMS, "full"));
    printJson(output);
    // Guard refusal is a non-zero exit (the live run may not proceed).
    process.exitCode = output.ok === false ? 1 : 0;
    return;
  }

  if (command === "verify") {
    const file = argv[1];
    if (file === undefined) {
      process.exitCode = usageError("USAGE", "usage: node src/cli.ts verify <receipt-file> [context-file]");
      return;
    }
    // Optional second argument: a JSON file of expected facts (expectedOwner,
    // expectedHeir, expiryHeight, amountMicroNoid, expectedInstanceId).
    // Without the fields a receipt kind needs, verification stays PARTIAL:
    // actor identity, height legality and amount checks require those facts.
    let context: ReceiptContext | undefined;
    const contextFile = argv[2];
    if (contextFile !== undefined) {
      let contextText: string;
      try {
        contextText = readFileSync(contextFile, "utf8");
      } catch (err) {
        process.exitCode = usageError(
          "USAGE",
          `cannot read context file ${contextFile}: ${err instanceof Error ? err.message : String(err)}`,
        ) ? 2 : 2;
        return;
      }
      let parsedContext: unknown;
      try {
        parsedContext = JSON.parse(contextText);
      } catch (err) {
        if (err instanceof SyntaxError) {
          process.exitCode = usageError("USAGE", `context file is not valid JSON: ${err.message}`);
          return;
        }
        throw err;
      }
      if (parsedContext === null || typeof parsedContext !== "object" || Array.isArray(parsedContext)) {
        process.exitCode = usageError("USAGE", "context file must contain a JSON object");
        return;
      }
      // Field-level validation BEFORE use: a wrong-typed field is a JSON
      // usage error, never a TypeError deep inside a comparison.
      try {
        const candidate = validateReceiptContext(parsedContext);
        if (Object.keys(candidate).length === 0) {
          process.exitCode = usageError(
            "USAGE",
            "context file is empty; supply at least one expected fact (expectedOwner, expectedHeir, expiryHeight, amountMicroNoid, expectedInstanceId)",
          ) ? 2 : 2;
          return;
        }
        context = candidate;
      } catch (err) {
        if (err instanceof ProofError) {
          process.exitCode = usageError("USAGE", err.message);
          return;
        }
        throw err;
      }
    }
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      process.exitCode = usageError(
        "USAGE",
        `cannot read receipt file ${file}: ${err instanceof Error ? err.message : String(err)}`,
      ) ? 2 : 2;
      return;
    }
    try {
      const result = verifyReceiptText(text, context);
      // Scope reflects the checks that ACTUALLY ran — taken from the
      // verifier's own record, never predicted from the context shape. A
      // failed verification (receipt: null) has no kind-specific scope: it
      // is reported as partial with the checks that ran before the failure.
      // Full actor coverage additionally requires BOTH role addresses in
      // the context (the documented contract), even though the verifier
      // correctly ran the actor check for the receipt's own role.
      const bothAddresses =
        typeof context?.expectedOwner === "string" &&
        typeof context?.expectedHeir === "string";
      const isFull =
        result.valid && result.receipt?.kind === "call"
          ? FULL_CALL_CHECKS.every((c) => result.checksRun.includes(c)) && bothAddresses
          : result.valid && result.receipt?.kind === "fund"; // fund: no optional checks exist
      const scope = isFull
        ? "full"
        : `partial (checks run: ${result.checksRun.length === 0 ? "none of the expected-facts checks" : result.checksRun.join(", ")})`;
      printJson({
        ok: result.valid,
        command: "verify",
        file,
        scope,
        contextSupplied: context !== undefined,
        checksRun: result.checksRun,
        verification: result,
      });
      process.exitCode = result.valid ? 0 : 1;
    } catch (err) {
      if (err instanceof ProofError) {
        printJson({
          ok: false,
          command: "verify",
          file,
          scope: "partial (verification did not complete)",
          contextSupplied: context !== undefined,
          verification: { valid: false, code: err.code, message: err.message },
        });
        process.exitCode = 1;
      } else {
        throw err;
      }
    }
    return;
  }

  process.exitCode = usageError(
    "USAGE",
    `unknown command ${JSON.stringify(command)}; expected plan | dry-run | live | verify <file>`,
  ) ? 2 : 2;
}

main();
