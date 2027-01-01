/**
 * Shared shapes for the Rung chain adapter: terms, instances, previews,
 * receipts and the fee-floor helpers from the 29 Dec kill-check.
 *
 * One Rung ladder rung maps 1:1 to one official Parano1d
 * `refundable_payment` instance, role-swapped: payer = heir, payee = owner.
 * The owner collects strictly before expiry; the payer (heir) recovers at or
 * after expiry; close is whole-instance; at the boundary the first closing
 * call in a block wins.
 *
 * No network calls anywhere in this package. The simulator is the only
 * working implementation until the organizer NOID allocation + SDK access
 * exist; the real adapter is a fail-closed stub.
 */
import { ChainError, type ChainErrorCode } from "./errors.ts";

/** An address is an opaque non-empty string; format checks belong to a later lane. */
export type Address = string;

/** Amounts, fees and heights are plain integers (microNOID / block heights). */
export type MicroNoid = number;

/**
 * Terms of one refundable_payment object, role-swapped for Rung.
 * `amountMicroNoid` is the intended rung amount; whoever funds an instance
 * from this object chooses the funded amount, so third parties can fund
 * dust/lookalike instances from the same opening.
 */
export interface RefundablePaymentTerms {
  /** Payer role of the payment: the heir (recovers at/after expiry). */
  payer: Address;
  /** Payee role of the payment: the owner (collects before expiry). */
  payee: Address;
  /** Block height at which the instance expires. */
  expiryHeight: number;
  /** Maximum fee the close may spend, in microNOID. */
  maxFeeMicroNoid: MicroNoid;
  /** Intended amount locked into this rung, in microNOID. */
  amountMicroNoid: MicroNoid;
}

/** Lifecycle state of a single instance. Closed is terminal. */
export type InstanceStatus = "funded" | "closed-by-owner" | "closed-by-heir";

/** A funded refundable_payment instance as the adapter exposes it. */
export interface ObjectInstance {
  instanceId: string;
  /** The object (terms definition) this instance was funded from. */
  objectId: string;
  /** Address that paid the funding tx (may be anyone, not just the payer). */
  funder: Address;
  /** Payer role: the heir. */
  payer: Address;
  /** Payee role: the owner. */
  payee: Address;
  expiryHeight: number;
  maxFeeMicroNoid: MicroNoid;
  /** Amount actually funded into this instance, in microNOID. */
  amountMicroNoid: MicroNoid;
  status: InstanceStatus;
  /** Height of the funding tx. */
  createdAtHeight: number;
  /** Height of the closing tx; undefined while funded. */
  closedAtHeight?: number;
  /** Address that closed the instance; undefined while funded. */
  closedBy?: Address;
  /** Fee actually charged by the closing tx, in microNOID. */
  closeFeeMicroNoid?: MicroNoid;
}

/** Who can act on an instance at a given height. */
export type InstanceRole = "owner" | "heir";

/** What the allowed close would do. */
export type CloseAction = "collect" | "recover";

/** Non-mutating "what would happen if actor called this instance at height". */
export interface CallPreview {
  instanceId: string;
  actor: Address;
  height: number;
  /** Whether walletCallObject would succeed right now at this height. */
  allowed: boolean;
  /**
   * Owner (payee) or heir (payer) when the actor IS one of the instance
   * parties, regardless of whether the close would succeed; null when the
   * actor is neither party. (A blocked attempt by a real party still
   * reports which party they are.)
   */
  role: InstanceRole | null;
  /**
   * The close the actor's own window would perform ("collect" for the
   * owner, "recover" for the heir) when the actor is a party and their
   * height window is open; null otherwise (wrong actor, wrong window,
   * already closed, or otherwise blocked).
   */
  action: CloseAction | null;
  /** Fee the close would charge, in microNOID; null when not allowed. */
  estimatedFeeMicroNoid: MicroNoid | null;
  /** Typed reason it is blocked; null when allowed. */
  reason: ChainErrorCode | null;
}

/** One instance funded inside a funding tx. */
export interface FundedInstanceRef {
  objectId: string;
  instanceId: string;
  amountMicroNoid: MicroNoid;
}

/** Funding entry for a single-tx multi-instance funding request. */
export interface FundReceiptInput {
  objectId: string;
  amountMicroNoid: MicroNoid;
}

/** Receipt of a funding tx (one or more instances funded in a single tx). */
export interface FundReceipt {
  kind: "fund";
  txId: string;
  height: number;
  /** Funder (the connected wallet) and fee payer. */
  actor: Address;
  /** Fee of the whole funding tx, in microNOID. */
  feeMicroNoid: MicroNoid;
  /** Sum of all instance amounts funded by this tx, in microNOID. */
  totalAmountMicroNoid: MicroNoid;
  funded: readonly FundedInstanceRef[];
  /** Funder balance after the tx, in microNOID. */
  actorBalanceAfter: MicroNoid;
}

/** Receipt of a closing tx (owner collect or heir recover, whole instance). */
export interface CallReceipt {
  kind: "call";
  txId: string;
  height: number;
  /** Address that signed/closed; for a close this is also the receiver. */
  actor: Address;
  instanceId: string;
  objectId: string;
  role: InstanceRole;
  action: CloseAction;
  /** Fee charged out of the instance amount, in microNOID. */
  feeMicroNoid: MicroNoid;
  /** Amount credited to the actor (instance amount minus fee), microNOID. */
  transferredMicroNoid: MicroNoid;
  instanceStatusAfter: InstanceStatus;
  actorBalanceAfter: MicroNoid;
}

/**
 * The only consistent outcomes of a close: owner/collect always ends in
 * "closed-by-owner", heir/recover always ends in "closed-by-heir". Any
 * other combination is malformed.
 */
export type CallOutcome =
  | { role: "owner"; action: "collect"; instanceStatusAfter: "closed-by-owner" }
  | { role: "heir"; action: "recover"; instanceStatusAfter: "closed-by-heir" };

/** Receipt of any adapter action; every action returns one. */
export type Receipt = FundReceipt | CallReceipt;

/** Fee-floor components from the 29 Dec kill-check, in microNOID. */
export const FEE_FLOOR = {
  /** Per transaction. */
  basePerTx: 5_000,
  /** Per input consumed. */
  perInput: 100,
  /** Per output created. */
  perOutput: 700,
  /** Per net new slot (one per newly created refundable_payment instance). */
  perNetNewSlot: 2_500,
} as const;

/**
 * Fee to fund `instanceCount` instances in a single tx:
 * 1 input, instanceCount + 1 outputs (instances + change), instanceCount
 * net new slots. Kill-check reference: 10 rungs = 37,800 microNOID.
 */
export function estimateFundingFee(instanceCount: number): number {
  if (!Number.isSafeInteger(instanceCount) || instanceCount < 1) {
    throw new ChainError("VALIDATION", "instanceCount must be a positive integer");
  }
  return (
    FEE_FLOOR.basePerTx +
    FEE_FLOOR.perInput +
    (instanceCount + 1) * FEE_FLOOR.perOutput +
    instanceCount * FEE_FLOOR.perNetNewSlot
  );
}

/**
 * Fee to close (collect or recover) one instance: 1 input, 1 output,
 * 0 net new slots. Kill-check reference: 5,800 microNOID.
 */
export function estimateCloseFee(): number {
  return FEE_FLOOR.basePerTx + FEE_FLOOR.perInput + FEE_FLOOR.perOutput;
}

/** The close fee every instance close is charged in the simulator. */
export const CLOSE_FEE_MICRONOID = estimateCloseFee();

/** Smallest per-instance fee cap accepted in terms, in microNOID. */
export const MIN_FEE_CAP_MICRONOID = 100;

/**
 * Validate object terms once at createObject time. Rung-level policy
 * minimums (per-rung amount floor, ladder sizing) belong to packages/core;
 * the chain layer only enforces structurally valid values.
 */
export function validateTerms(terms: unknown): RefundablePaymentTerms {
  if (typeof terms !== "object" || terms === null) {
    throw new ChainError("VALIDATION", "terms must be an object");
  }
  const t = terms as Record<string, unknown>;
  const addr = (key: string): Address => {
    const value = t[key];
    if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
      throw new ChainError("VALIDATION", `terms.${key} must be a non-empty string`);
    }
    return value;
  };
  const payer = addr("payer");
  const payee = addr("payee");
  if (payer === payee) {
    throw new ChainError("VALIDATION", "terms.payer and terms.payee must be distinct");
  }
  const int = (key: string): number => {
    const value = t[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new ChainError("VALIDATION", `terms.${key} must be an integer`);
    }
    return value;
  };
  const expiryHeight = int("expiryHeight");
  if (expiryHeight < 1) {
    throw new ChainError("VALIDATION", "terms.expiryHeight must be at least 1");
  }
  const maxFee = int("maxFeeMicroNoid");
  if (maxFee < MIN_FEE_CAP_MICRONOID) {
    throw new ChainError(
      "VALIDATION",
      `terms.maxFeeMicroNoid must be at least ${MIN_FEE_CAP_MICRONOID}`,
    );
  }
  const amount = int("amountMicroNoid");
  if (amount < 1) {
    throw new ChainError("VALIDATION", "terms.amountMicroNoid must be a positive integer");
  }
  return { payer, payee, expiryHeight, maxFeeMicroNoid: maxFee, amountMicroNoid: amount };
}

/**
 * Discovery-style predicate: does this instance look like it was funded from
 * the expected terms? Parties, expiry and fee cap must match exactly; the
 * funded amount must match the intended amount. Dust/lookalike instances
 * funded from the same opening fail at least one of these.
 */
export function instanceMatchesTerms(
  instance: ObjectInstance,
  terms: RefundablePaymentTerms,
): boolean {
  return (
    instance.payer === terms.payer &&
    instance.payee === terms.payee &&
    instance.expiryHeight === terms.expiryHeight &&
    instance.maxFeeMicroNoid === terms.maxFeeMicroNoid &&
    instance.amountMicroNoid === terms.amountMicroNoid
  );
}

/**
 * The adapter surface the kill-check requires. All methods are synchronous;
 * the simulator is in-memory and the real network adapter is a fail-closed
 * stub until NOID allocation + SDK access exist.
 */
export interface ChainAdapter {
  /** Define one refundable_payment object from role-swapped terms. */
  createObject(terms: RefundablePaymentTerms): string;

  /** All instances funded from the object so far (own + third-party copies). */
  getObjectInstances(objectId: string): ObjectInstance[];

  /** Dry-run a close at an arbitrary height; never mutates state. */
  previewObjectCall(instanceId: string, actor: Address, height: number): CallPreview;

  /** Fund one instance from the object, from the connected wallet. */
  walletFundObject(objectId: string, amount: MicroNoid): FundReceipt;

  /** Fund several instances in ONE tx (1 input, N+1 outputs, N slots). */
  walletFundObjects(entries: readonly FundReceiptInput[]): FundReceipt;

  /** Close an instance: owner collects before expiry, heir recovers after. */
  walletCallObject(instanceId: string, actor: Address): CallReceipt;

  /** Export a receipt as a tamper-evident canonical string. */
  exportReceipt(receipt: Receipt): string;

  /** Verify an exported receipt and return the original receipt object. */
  verifyReceipt(exported: string): Receipt;
}
