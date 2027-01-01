/**
 * The ONLY module in apps/api that imports packages/core.
 *
 * Core may be incomplete while lane 1 runs in parallel, so the API is built
 * against the lane-1 spec and every handler receives the core surface via
 * {@link setCore} / {@link getCore}. The adapter lazily imports the real
 * package the first time it is needed; tests may inject a spec-faithful
 * double instead, so server logic is fully testable without core.
 */
import type { RungTerm, LadderParams, RungErrorCode } from "../../../packages/core/src/index.ts";

/** Subset of the lane-1 core surface the API needs. */
export interface CoreSurface {
  /** Validate ladder params (throws RungError with a typed code). */
  validateLadderParams(params: LadderParams): void;
  /** Build deterministic per-rung terms (throws RungError on invalid params). */
  buildTerms(params: LadderParams): RungTerm[];
  /** Estimate the funding tx fee for N rungs, in microNOID. */
  estimateFundingTxFee(rungCount: number, inputCount?: number): MicroNoid;
  /** Estimate the close fee for one rung, in microNOID. */
  estimateCloseFee(): MicroNoid;
  /** Estimate a full check-in fee: collectCount closes + freshRungCount funding. */
  estimateCheckInFee(collectCount: number, freshRungCount: number): MicroNoid;
}

/** Amounts are plain integers in microNOID (mirrors core's type alias). */
export type MicroNoid = number;

const CORE_MODULE_PATH = "../../../packages/core/src/index.ts";

let injected: CoreSurface | undefined;
let realPromise: Promise<CoreSurface> | undefined;

/**
 * Inject a core implementation (real or test double). Subsequent calls
 * overwrite the previous one. Call {@link resetCore} between tests.
 */
export function setCore(surface: CoreSurface): void {
  injected = surface;
  realPromise = undefined;
}

/** Forget any injected core and any cached real import. */
export function resetCore(): void {
  injected = undefined;
  realPromise = undefined;
}

/**
 * Load the real core once. Throws the underlying failure (e.g. module
 * missing while lane 1 is still building) so the caller can decide.
 */
export async function loadRealCore(): Promise<CoreSurface> {
  if (injected !== undefined) {
    return injected;
  }
  if (realPromise === undefined) {
    realPromise = import(CORE_MODULE_PATH).then((mod) => {
      const m = mod as unknown as CoreSurface;
      // Fail loudly on a mismatched core surface: a missing function means
      // lane-1 core changed shape and this lane must adapt, not skip.
      for (const key of [
        "validateLadderParams",
        "buildTerms",
        "estimateFundingTxFee",
        "estimateCloseFee",
        "estimateCheckInFee",
      ] as const) {
        if (typeof m[key] !== "function") {
          throw new Error(`packages/core is missing required export: ${key}`);
        }
      }
      return {
        validateLadderParams: m.validateLadderParams,
        buildTerms: m.buildTerms,
        estimateFundingTxFee: m.estimateFundingTxFee,
        estimateCloseFee: m.estimateCloseFee,
        estimateCheckInFee: m.estimateCheckInFee,
      } satisfies CoreSurface;
    });
  }
  return realPromise;
}

/** Alias kept for call-site readability; resolves real core unless injected. */
export function getCore(): Promise<CoreSurface> {
  return loadRealCore();
}

/** True when a test double has been injected. */
export function isCoreInjected(): boolean {
  return injected !== undefined;
}

export type { RungTerm, LadderParams, RungErrorCode };
