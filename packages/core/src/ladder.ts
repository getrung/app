/**
 * Ladder parameter validation and deterministic terms builder.
 *
 * A ladder splits a total NOID amount into N rungs. Rung k (0-based) becomes
 * one official Parano1d `refundable_payment` instance with role-swapped
 * parties: payer = heir, payee = owner. The owner collects while alive
 * (strictly before expiry); the heir recovers only at/after expiry.
 *
 * Pure functions only. No chain calls in this package.
 */
import { RungError, type RungErrorCode } from "./errors.ts";
import { estimateCloseFee } from "./fees.ts";

/** An address is an opaque non-empty string; format checks belong to a later lane. */
export type Address = string;

/** Amounts and heights are plain integers in microNOID / block heights. */
export type MicroNoid = number;

/** A single deterministic `refundable_payment` term for one rung. */
export interface RungTerm {
  /** 0-based rung index within the ladder. */
  index: number;
  /** Heir funds the instance; payer role of the payment. */
  payer: Address;
  /** Owner is the payee and may collect before expiry. */
  payee: Address;
  /** Block height at which the rung expires (heir may recover from here). */
  expiryHeight: number;
  /** Maximum fee the instance may spend, in microNOID. */
  maxFeeMicroNoid: MicroNoid;
  /** Amount locked into this rung, in microNOID. */
  amountMicroNoid: MicroNoid;
}

/** Owner-provided ladder parameters, before validation. */
export interface LadderParams {
  owner: Address;
  heir: Address;
  /** Block height the ladder is planned/funded from. */
  startHeight: number;
  /** Number of rungs (N). */
  rungCount: number;
  /** Silence window in blocks before the first rung expires. */
  silenceBlocks: number;
  /** Spacing between consecutive rung expiries, in blocks. */
  periodBlocks: number;
  /** Total amount split across rungs, in microNOID. */
  totalAmountMicroNoid: MicroNoid;
  /** Per-rung fee cap, in microNOID. */
  maxFeeMicroNoid: MicroNoid;
}

/**
 * Silence/period bounds. 2880 blocks is the nominal day, so periodBlocks is
 * capped at 30 nominal days and silenceBlocks at 365 nominal days; both must
 * be strictly positive so expiry heights are strictly increasing.
 */
export const NOMINAL_BLOCKS_PER_DAY = 2880;
export const MAX_SILENCE_BLOCKS = 365 * NOMINAL_BLOCKS_PER_DAY;
export const MAX_PERIOD_BLOCKS = 30 * NOMINAL_BLOCKS_PER_DAY;

/** Smallest amount a single rung may carry, in microNOID (anti-dust floor). */
export const MIN_RUNG_AMOUNT_MICRONOID = 1_000;
/** Largest total amount a single ladder may carry, in microNOID. */
export const MAX_TOTAL_AMOUNT_MICRONOID = 1_000_000_000_000;
/**
 * Smallest per-rung fee cap, in microNOID. A cap below the estimated close
 * fee would make the rung unspendable by EITHER party (the owner could not
 * collect, the heir could not recover), so the cap floor is the estimated
 * closing fee. This is an estimate-based guard; the exact on-chain fee-source
 * semantics are confirmed in the chain-adapter lane.
 */
export const MIN_FEE_CAP_MICRONOID = estimateCloseFee();

function requireInt(value: unknown, code: RungError["code"], label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new RungError(code, `${label} must be an integer, got ${String(value)}`);
  }
  return value;
}

function requireAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
    throw new RungError("INVALID_ADDRESSES", `${label} address must be a non-empty string`);
  }
  return value;
}

/** Validate ladder parameters; throws RungError with a typed code on failure. */
export function validateLadderParams(params: LadderParams): void {
  if (params === null || typeof params !== "object") {
    throw new RungError("INVALID_LADDER", "ladder params must be an object");
  }
  const owner = requireAddress(params.owner, "owner");
  const heir = requireAddress(params.heir, "heir");
  if (owner === heir) {
    throw new RungError(
      "INVALID_ADDRESSES",
      "owner and heir addresses must be distinct",
    );
  }

  const startHeight = requireInt(params.startHeight, "INVALID_HEIGHT", "startHeight");
  if (startHeight < 0) {
    throw new RungError("INVALID_HEIGHT", "startHeight must be >= 0");
  }

  const rungCount = requireInt(params.rungCount, "INVALID_COUNT", "rungCount");
  if (rungCount < 1 || rungCount > 1024) {
    throw new RungError("INVALID_COUNT", "rungCount must be between 1 and 1024");
  }

  const silenceBlocks = requireInt(params.silenceBlocks, "INVALID_PERIOD", "silenceBlocks");
  if (silenceBlocks < 1 || silenceBlocks > MAX_SILENCE_BLOCKS) {
    throw new RungError(
      "INVALID_PERIOD",
      `silenceBlocks must be between 1 and ${MAX_SILENCE_BLOCKS}`,
    );
  }

  const periodBlocks = requireInt(params.periodBlocks, "INVALID_PERIOD", "periodBlocks");
  if (periodBlocks < 1 || periodBlocks > MAX_PERIOD_BLOCKS) {
    throw new RungError(
      "INVALID_PERIOD",
      `periodBlocks must be between 1 and ${MAX_PERIOD_BLOCKS}`,
    );
  }

  // The last rung's expiry must stay a safe integer: beyond that, integers
  // stop being distinguishable and the strictly-increasing expiry schedule
  // (and the discovery slot binding built on it) silently breaks.
  const lastExpiry = startHeight + silenceBlocks + (rungCount - 1) * periodBlocks;
  if (!Number.isSafeInteger(lastExpiry)) {
    throw new RungError(
      "INVALID_HEIGHT",
      `expiry schedule exceeds the safe integer range (last expiry would be ${lastExpiry})`,
    );
  }

  const total = requireInt(
    params.totalAmountMicroNoid,
    "INVALID_AMOUNT",
    "totalAmountMicroNoid",
  );
  if (total < rungCount * MIN_RUNG_AMOUNT_MICRONOID) {
    throw new RungError(
      "INVALID_AMOUNT",
      `totalAmountMicroNoid must be at least ${rungCount * MIN_RUNG_AMOUNT_MICRONOID} ` +
        `(${rungCount} rungs x ${MIN_RUNG_AMOUNT_MICRONOID} minimum per rung)`,
    );
  }
  if (total > MAX_TOTAL_AMOUNT_MICRONOID) {
    throw new RungError("INVALID_AMOUNT", "totalAmountMicroNoid exceeds ladder cap");
  }
  if (total % rungCount !== 0) {
    throw new RungError(
      "INVALID_AMOUNT",
      `totalAmountMicroNoid must divide evenly across ${rungCount} rungs`,
    );
  }

  const feeCap = requireInt(params.maxFeeMicroNoid, "INVALID_AMOUNT", "maxFeeMicroNoid");
  if (feeCap < MIN_FEE_CAP_MICRONOID) {
    throw new RungError(
      "INVALID_AMOUNT",
      `maxFeeMicroNoid must be at least ${MIN_FEE_CAP_MICRONOID}`,
    );
  }
}

/**
 * Deterministic terms builder: rung k expires at
 * startHeight + silenceBlocks + k * periodBlocks, for k = 0..N-1.
 * Each rung carries an equal share of the total amount.
 */
export function buildTerms(params: LadderParams): RungTerm[] {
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
