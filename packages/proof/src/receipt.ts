/**
 * Receipt verifier for exported Rung proof receipts.
 *
 * Verifies the JSON shape of a receipt (instance, actor, height, fee, state
 * transition), recomputes the expected fee from the kill-check floor, and
 * checks state legality (owner collects only strictly before expiry, heir
 * recovers only at/after expiry). Tampered or inconsistent receipts are
 * rejected with typed codes — never silently accepted.
 *
 * Two input forms are accepted:
 *   1. an exported envelope {version, integrity, receipt} as produced by the
 *      packages/chain simulator's exportReceipt (SHA-256 over canonical
 *      JSON, sorted keys) — the integrity digest is recomputed here;
 *   2. a bare receipt object (no envelope) — semantic checks only.
 *
 * Receipt shapes mirror packages/chain/src/adapter.ts (FundReceipt /
 * CallReceipt) so simulator output verifies as-is. Amounts are microNOID.
 *
 * Pure functions only. No network calls. No signing.
 */
import { createHash } from "node:crypto";
import { estimateCloseFee, estimateFundingTxFee } from "../../core/src/fees.ts";
import type { MicroNoid } from "../../core/src/ladder.ts";
import { ProofError, type ProofErrorCode } from "./errors.ts";

/** Who a call receipt says closed the instance. */
export type ReceiptRole = "owner" | "heir";
/** What a call receipt says happened. */
export type ReceiptAction = "collect" | "recover";
/** Resulting instance status, mirroring the adapter's InstanceStatus. */
export type ReceiptInstanceStatus = "funded" | "closed-by-owner" | "closed-by-heir";

/** One funded instance inside a fund receipt. */
export interface ReceiptFundedRef {
  readonly objectId: string;
  readonly instanceId: string;
  readonly amountMicroNoid: MicroNoid;
}

/** A funding-tx receipt (one or more instances funded in a single tx). */
export interface ReceiptFund {
  readonly kind: "fund";
  readonly txId: string;
  readonly height: number;
  readonly actor: string;
  readonly feeMicroNoid: MicroNoid;
  readonly totalAmountMicroNoid: MicroNoid;
  readonly funded: readonly ReceiptFundedRef[];
  readonly actorBalanceAfter: MicroNoid;
}

/** A closing-tx receipt (owner collect or heir recover, whole instance). */
export interface ReceiptCall {
  readonly kind: "call";
  readonly txId: string;
  readonly height: number;
  readonly actor: string;
  readonly instanceId: string;
  readonly objectId: string;
  readonly role: ReceiptRole;
  readonly action: ReceiptAction;
  readonly feeMicroNoid: MicroNoid;
  readonly transferredMicroNoid: MicroNoid;
  readonly instanceStatusAfter: ReceiptInstanceStatus;
  readonly actorBalanceAfter: MicroNoid;
}

/** Any receipt this verifier understands. */
export type ProofReceipt = ReceiptFund | ReceiptCall;

/** Optional expected-facts context for full legality checking. */
export interface ReceiptContext {
  /** Expected owner (payee) address; the collect actor must be exactly this. */
  readonly expectedOwner?: string;
  /** Expected heir (payer) address; the recover actor must be exactly this. */
  readonly expectedHeir?: string;
  /** Expiry height of the closed instance, for the height-legality check. */
  readonly expiryHeight?: number;
  /** Amount funded into the instance, for transferred = amount - fee. */
  readonly amountMicroNoid?: number;
  /** Expected instance id (e.g. from the plan's terms). */
  readonly expectedInstanceId?: string;
}

/** What the verifier concluded. */
export interface ReceiptVerification {
  readonly valid: boolean;
  /** Typed failure code; null when valid. */
  readonly code: ProofErrorCode | null;
  /** Human-readable explanation; null when valid. */
  readonly message: string | null;
  /** Whether an envelope integrity digest was present and matched. */
  readonly integrityChecked: boolean;
  /** Which expected-facts checks actually ran (partial vs full verification). */
  readonly checksRun: readonly ReceiptCheckName[];
  /** The verified receipt object (when valid). */
  readonly receipt: ProofReceipt | null;
}

/** The optional expected-facts checks, by the context field that enables each. */
export type ReceiptCheckName =
  | "expected-instance"
  | "actor-identity"
  | "height-legality"
  | "transferred-amount";

/**
 * Which of the optional checks a context enables. For a call receipt:
 * actor identity needs BOTH role addresses (the verifier looks up the
 * expected actor by the receipt's role, so a context with only one role
 * address enables actor identity for that role only and cannot be treated
 * as complete), height legality needs the expiry, transferred amount needs
 * the instance amount. Instance identity is reportable when requested.
 * This is the PREDICTED check set; the authoritative record of what
 * actually ran is `ReceiptVerification.checksRun`.
 */
export function contextChecksRun(
  context: ReceiptContext | undefined,
  receiptKind: "fund" | "call",
): ReceiptCheckName[] {
  if (context === undefined || receiptKind !== "call") {
    return [];
  }
  const checks: ReceiptCheckName[] = [];
  if (typeof context.expectedInstanceId === "string") {
    checks.push("expected-instance");
  }
  if (
    typeof context.expectedOwner === "string" &&
    typeof context.expectedHeir === "string"
  ) {
    checks.push("actor-identity");
  }
  if (typeof context.expiryHeight === "number") {
    checks.push("height-legality");
  }
  if (typeof context.amountMicroNoid === "number") {
    checks.push("transferred-amount");
  }
  return checks;
}

/**
 * Validate a parsed receipt context: address fields must be strings,
 * numeric fields non-negative safe integers. Throws ProofError
 * (INVALID_RECEIPT_CONTEXT) on anything else, so a malformed context can
 * never crash the verifier with a TypeError deep in a comparison.
 */
export function validateReceiptContext(
  context: unknown,
): ReceiptContext {
  if (context === undefined) {
    return {};
  }
  if (context === null || typeof context !== "object" || Array.isArray(context)) {
    throw new ProofError("INVALID_RECEIPT_CONTEXT", "receipt context must be a JSON object");
  }
  const ctx = context as Record<string, unknown>;
  const str = (key: string): string | undefined => {
    const value = ctx[key];
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "string" || value.length === 0) {
      throw new ProofError(
        "INVALID_RECEIPT_CONTEXT",
        `receipt context field "${key}" must be a non-empty string, got ${JSON.stringify(value)}`,
      );
    }
    return value;
  };
  const num = (key: string): number | undefined => {
    const value = ctx[key];
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new ProofError(
        "INVALID_RECEIPT_CONTEXT",
        `receipt context field "${key}" must be a non-negative safe integer, got ${JSON.stringify(value)}`,
      );
    }
    return value;
  };
  // A mutable working copy: ReceiptContext fields are readonly to consumers.
  const out: { -readonly [K in keyof ReceiptContext]?: ReceiptContext[K] } = {};
  const expectedOwner = str("expectedOwner");
  const expectedHeir = str("expectedHeir");
  if (expectedOwner !== undefined) {
    out.expectedOwner = expectedOwner;
  }
  if (expectedHeir !== undefined) {
    out.expectedHeir = expectedHeir;
  }
  if (expectedOwner !== undefined && expectedHeir !== undefined && expectedOwner === expectedHeir) {
    throw new ProofError(
      "INVALID_RECEIPT_CONTEXT",
      "receipt context expectedOwner and expectedHeir must be distinct",
    );
  }
  const expiryHeight = num("expiryHeight");
  if (expiryHeight !== undefined) {
    out.expiryHeight = expiryHeight;
  }
  const amountMicroNoid = num("amountMicroNoid");
  if (amountMicroNoid !== undefined) {
    out.amountMicroNoid = amountMicroNoid;
  }
  const expectedInstanceId = str("expectedInstanceId");
  if (expectedInstanceId !== undefined) {
    out.expectedInstanceId = expectedInstanceId;
  }
  const unknownKeys = Object.keys(ctx).filter(
    (k) => !["expectedOwner", "expectedHeir", "expiryHeight", "amountMicroNoid", "expectedInstanceId"].includes(k),
  );
  if (unknownKeys.length > 0) {
    throw new ProofError(
      "INVALID_RECEIPT_CONTEXT",
      `receipt context has unknown field(s): ${unknownKeys.join(", ")}`,
    );
  }
  return out;
}

/** The optional checks a FULL verification needs for a call receipt. */
export const FULL_CALL_CHECKS: readonly ReceiptCheckName[] = [
  "actor-identity",
  "height-legality",
  "transferred-amount",
];

function fail(
  code: ProofErrorCode,
  message: string,
  integrityChecked: boolean,
  checksRun: readonly ReceiptCheckName[] = [],
): ReceiptVerification {
  return { valid: false, code, message, integrityChecked, checksRun, receipt: null };
}

function ok(
  receipt: ProofReceipt,
  integrityChecked: boolean,
  checksRun: readonly ReceiptCheckName[],
): ReceiptVerification {
  return { valid: true, code: null, message: null, integrityChecked, checksRun, receipt };
}

function requireInt(value: unknown, label: string): number {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : Number.NaN;
}

function requireString(value: unknown, label: string): string {
  return typeof value === "string" && value.length > 0 ? value : "";
}

/**
 * Safe diagnostic representation for a parsed JSON field. Never invokes
 * toString/valueOf on the value (a hostile object with both set to null
 * throws on string conversion); JSON.stringify cannot throw on JSON data.
 */
function describe(value: unknown): string {
  return JSON.stringify(value) ?? "null";
}

/**
 * Canonical JSON with sorted object keys — byte-identical to the chain
 * simulator's exportReceipt payload form, so its SHA-256 digest recomputes.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
  return `{${entries.join(",")}}`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Structural + semantic verification of one close (call) receipt. */
function verifyCallReceipt(
  raw: Record<string, unknown>,
  ctx: ReceiptContext | undefined,
  integrityChecked: boolean,
): ReceiptVerification {
  const txId = requireString(raw.txId, "txId");
  const actor = requireString(raw.actor, "actor");
  const instanceId = requireString(raw.instanceId, "instanceId");
  const objectId = requireString(raw.objectId, "objectId");
  const height = requireInt(raw.height, "height");
  const fee = requireInt(raw.feeMicroNoid, "feeMicroNoid");
  const transferred = requireInt(raw.transferredMicroNoid, "transferredMicroNoid");
  const balanceAfter = requireInt(raw.actorBalanceAfter, "actorBalanceAfter");
  const role = raw.role;
  const action = raw.action;
  const statusAfter = raw.instanceStatusAfter;
  if (
    txId === "" ||
    actor === "" ||
    instanceId === "" ||
    objectId === "" ||
    !Number.isInteger(height) ||
    height < 0 ||
    !Number.isInteger(fee) ||
    fee < 0 ||
    !Number.isInteger(transferred) ||
    transferred < 0 ||
    !Number.isInteger(balanceAfter) ||
    balanceAfter < 0
  ) {
    return fail(
      "RECEIPT_MALFORMED",
      "call receipt is missing or has malformed fields (txId, actor, instanceId, objectId, height, fee, transferred, balance)",
      integrityChecked,
    );
  }
  if (role !== "owner" && role !== "heir") {
    return fail("RECEIPT_MALFORMED", `call receipt role must be "owner" or "heir", got ${describe(role)}`, integrityChecked);
  }
  if (action !== "collect" && action !== "recover") {
    return fail("RECEIPT_MALFORMED", `call receipt action must be "collect" or "recover", got ${describe(action)}`, integrityChecked);
  }
  if (
    statusAfter !== "funded" &&
    statusAfter !== "closed-by-owner" &&
    statusAfter !== "closed-by-heir"
  ) {
    return fail("RECEIPT_MALFORMED", `call receipt instanceStatusAfter is not a legal status: ${describe(statusAfter)}`, integrityChecked);
  }

  // Role/action consistency: the owner collects, the heir recovers.
  const expectedAction = role === "owner" ? "collect" : "recover";
  const expectedStatus = role === "owner" ? "closed-by-owner" : "closed-by-heir";
  if (action !== expectedAction) {
    return fail(
      "RECEIPT_ROLE_ACTION_MISMATCH",
      `role ${role} cannot perform action ${action} (expected ${expectedAction})`,
      integrityChecked,
    );
  }
  if (statusAfter !== expectedStatus) {
    return fail(
      "RECEIPT_STATUS_MISMATCH",
      `role ${role} close must end in ${expectedStatus}, receipt says ${statusAfter}`,
      integrityChecked,
    );
  }

  // Recompute the expected fee from the kill-check floor.
  const expectedFee = estimateCloseFee();
  if (fee !== expectedFee) {
    return fail(
      "RECEIPT_FEE_MISMATCH",
      `receipt fee ${fee} does not equal the recomputed close fee ${expectedFee} (kill-check floor)`,
      integrityChecked,
    );
  }

  // Context checks (only for fields the caller supplied); report which ran.
  const checksRun: ReceiptCheckName[] = [];
  if (ctx?.expectedInstanceId !== undefined) {
    checksRun.push("expected-instance");
    if (instanceId !== ctx.expectedInstanceId) {
      return fail(
        "RECEIPT_CONTEXT_MISMATCH",
        `receipt instance ${instanceId} is not the expected instance ${ctx.expectedInstanceId}`,
        integrityChecked,
        checksRun,
      );
    }
  }
  const expectedActor = role === "owner" ? ctx?.expectedOwner : ctx?.expectedHeir;
  if (expectedActor !== undefined) {
    checksRun.push("actor-identity");
    if (actor !== expectedActor) {
      return fail(
        "RECEIPT_ACTOR_MISMATCH",
        `receipt actor ${actor} is not the expected ${role} (${expectedActor})`,
        integrityChecked,
        checksRun,
      );
    }
  }
  if (ctx?.expiryHeight !== undefined) {
    checksRun.push("height-legality");
    const legal = role === "owner" ? height < ctx.expiryHeight : height >= ctx.expiryHeight;
    if (!legal) {
      const rule = role === "owner"
        ? `owner collect requires height < expiry ${ctx.expiryHeight}`
        : `heir recover requires height >= expiry ${ctx.expiryHeight}`;
      return fail("RECEIPT_HEIGHT_ILLEGAL", `illegal state transition at height ${height}: ${rule}`, integrityChecked, checksRun);
    }
  }
  if (ctx?.amountMicroNoid !== undefined) {
    checksRun.push("transferred-amount");
    if (transferred !== ctx.amountMicroNoid - fee) {
      return fail(
        "RECEIPT_AMOUNT_MISMATCH",
        `transferred ${transferred} does not equal amount ${ctx.amountMicroNoid} - fee ${fee}`,
        integrityChecked,
        checksRun,
      );
    }
  }

  return ok(raw as unknown as ReceiptCall, integrityChecked, checksRun);
}

/** Structural + semantic verification of one fund receipt. */
function verifyFundReceipt(
  raw: Record<string, unknown>,
  integrityChecked: boolean,
): ReceiptVerification {
  const txId = requireString(raw.txId, "txId");
  const actor = requireString(raw.actor, "actor");
  const height = requireInt(raw.height, "height");
  const fee = requireInt(raw.feeMicroNoid, "feeMicroNoid");
  const total = requireInt(raw.totalAmountMicroNoid, "totalAmountMicroNoid");
  const balanceAfter = requireInt(raw.actorBalanceAfter, "actorBalanceAfter");
  const funded = raw.funded;
  if (
    txId === "" ||
    actor === "" ||
    !Number.isInteger(height) ||
    height < 0 ||
    !Number.isInteger(fee) ||
    fee < 0 ||
    !Number.isInteger(total) ||
    total < 0 ||
    !Number.isInteger(balanceAfter) ||
    balanceAfter < 0 ||
    !Array.isArray(funded) ||
    funded.length === 0
  ) {
    return fail(
      "RECEIPT_MALFORMED",
      "fund receipt is missing or has malformed fields (txId, actor, height, fee, total, balance, funded[])",
      integrityChecked,
    );
  }
  let sum = 0;
  const seenInstanceRefs = new Set<string>();
  for (const entry of funded as unknown[]) {
    const e = (entry ?? {}) as Record<string, unknown>;
    const refObject = requireString(e.objectId, "funded.objectId");
    const refInstance = requireString(e.instanceId, "funded.instanceId");
    const refAmount = requireInt(e.amountMicroNoid, "funded.amountMicroNoid");
    if (refObject === "" || refInstance === "" || !Number.isInteger(refAmount) || refAmount < 1) {
      return fail("RECEIPT_MALFORMED", "fund receipt funded entry is malformed", integrityChecked);
    }
    const refKey = `${refObject}\u0000${refInstance}`;
    if (seenInstanceRefs.has(refKey)) {
      return fail(
        "RECEIPT_MALFORMED",
        `fund receipt lists ${refObject}/${refInstance} more than once; one funding tx funds each instance at most once`,
        integrityChecked,
      );
    }
    seenInstanceRefs.add(refKey);
    sum += refAmount;
  }
  if (sum !== total) {
    return fail(
      "RECEIPT_AMOUNT_MISMATCH",
      `sum of funded amounts ${sum} does not equal totalAmountMicroNoid ${total}`,
      integrityChecked,
    );
  }
  // Recompute the expected fee: 1 input, N+1 outputs, N net new slots.
  const expectedFee = estimateFundingTxFee(funded.length);
  if (fee !== expectedFee) {
    return fail(
      "RECEIPT_FEE_MISMATCH",
      `receipt fee ${fee} does not equal the recomputed funding fee ${expectedFee} for ${funded.length} instance(s) (kill-check floor)`,
      integrityChecked,
    );
  }
  return ok(raw as unknown as ReceiptFund, integrityChecked, []);
}

/**
 * Verify one receipt. `parsed` must already be a parsed JSON value (an
 * object), either a bare receipt or an exported envelope
 * {version, integrity, receipt}. Throws ProofError only on truly unusable
 * input (non-object); every receipt-level problem comes back as a failed
 * verification with a typed code.
 */
export function verifyReceiptJson(
  parsed: unknown,
  rawContext?: ReceiptContext,
): ReceiptVerification {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProofError("RECEIPT_MALFORMED", "receipt JSON must be an object");
  }
  // Validate the context at the shared entrypoint so library callers get
  // the same guarantees as CLI callers: wrong-typed context fields are a
  // typed ProofError here, never a TypeError deep in a comparison.
  const context = validateReceiptContext(rawContext);
  const obj = parsed as Record<string, unknown>;

  // Envelope form: verify the integrity digest over the canonical payload.
  let integrityChecked = false;
  let target: Record<string, unknown> = obj;
  if (obj.version !== undefined || obj.integrity !== undefined) {
    if (obj.version !== 1) {
      return fail("RECEIPT_BAD_ENVELOPE", `unsupported receipt envelope version ${describe(obj.version)}`, false);
    }
    if (typeof obj.integrity !== "string" || obj.integrity.length === 0 || obj.receipt === undefined) {
      return fail("RECEIPT_BAD_ENVELOPE", "envelope is missing integrity or receipt", false);
    }
    const recomputed = sha256Hex(canonicalJson(obj.receipt));
    if (recomputed !== obj.integrity) {
      return fail(
        "RECEIPT_INTEGRITY_FAILED",
        `integrity digest mismatch: payload was tampered with (expected ${recomputed}, envelope says ${obj.integrity})`,
        false,
      );
    }
    integrityChecked = true;
    if (obj.receipt === null || typeof obj.receipt !== "object" || Array.isArray(obj.receipt)) {
      return fail("RECEIPT_BAD_ENVELOPE", "envelope receipt must be an object", true);
    }
    target = obj.receipt as Record<string, unknown>;
  }

  if (target.kind === "call") {
    return verifyCallReceipt(target, context, integrityChecked);
  }
  if (target.kind === "fund") {
    return verifyFundReceipt(target, integrityChecked);
  }
  return fail(
    "RECEIPT_UNKNOWN_KIND",
    `receipt kind must be "fund" or "call", got ${describe(target.kind)}`,
    integrityChecked,
  );
}

/**
 * Parse a receipt JSON string and verify it. Throws ProofError
 * (RECEIPT_MALFORMED) when the string is not JSON at all.
 */
export function verifyReceiptText(text: string, context?: ReceiptContext): ReceiptVerification {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new ProofError("RECEIPT_MALFORMED", "receipt text must be a non-empty string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProofError("RECEIPT_MALFORMED", "receipt text is not valid JSON");
  }
  return verifyReceiptJson(parsed, context);
}
