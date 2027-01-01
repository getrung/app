/**
 * Per-rung state machine and ladder status summary.
 *
 * One ladder = N rungs; each rung maps 1:1 to an official Parano1d
 * `refundable_payment` instance. Roles are swapped relative to a normal
 * payment: payer = heir, payee = owner.
 *
 * Transitions (whole instance only, no partial collection):
 *   funded -- owner collects (height < expiry)  --> closed-by-owner
 *   funded -- heir recovers (height >= expiry)  --> closed-by-heir
 *   closed-by-* is terminal.
 *
 * Everything else is rejected with a typed error code.
 */
import { RungError, type RungErrorCode } from "./errors.ts";
import type { Address, MicroNoid, RungTerm } from "./ladder.ts";

/** Lifecycle state of a single rung. */
export type RungStatus = "funded" | "closed-by-owner" | "closed-by-heir";

/** Who may act on a rung. */
export type Actor = "owner" | "heir";

/** A rung record tracked by the engine. */
export interface RungState {
  readonly term: RungTerm;
  status: RungStatus;
  /** Height at which the rung was closed; undefined while funded. */
  closedAtHeight?: number;
}

/**
 * Read-only snapshot of a rung, handed out by `Ladder` accessors so callers
 * cannot mutate ladder-owned state (e.g. flipping a closed rung back to
 * `funded` and bypassing the terminal-state contract).
 */
export type RungSnapshot = Readonly<RungState>;

/**
 * Close direction of a rung, decided purely by actor and height:
 * "collect" = owner closes a funded rung strictly before expiry,
 * "recover" = heir closes a funded rung at/after expiry.
 */
export type CloseKind = "collect" | "recover";

/** The action the given actor is allowed to take on the given rung now. */
export function allowedClose(term: RungTerm, actor: Actor, height: number): CloseKind {
  const h = requireHeight(height, "INVALID_HEIGHT_STATE");
  if (actor === "owner") {
    if (h >= term.expiryHeight) {
      throw new RungError(
        "OWNER_TOO_EARLY",
        `owner cannot act at height ${h}; rung ${term.index} expired at ${term.expiryHeight}`,
      );
    }
    return "collect";
  }
  if (h < term.expiryHeight) {
    throw new RungError(
      "HEIR_TOO_EARLY",
      `heir cannot recover at height ${h}; rung ${term.index} expires at ${term.expiryHeight}`,
    );
  }
  return "recover";
}

function requireHeight(height: unknown, code: RungErrorCode): number {
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) {
    throw new RungError(code, `height must be a non-negative integer, got ${String(height)}`);
  }
  return height;
}

/** Guard a close attempt; throws the typed error that blocks it. */
export function guardClose(
  state: RungState,
  actor: Actor,
  height: number,
): CloseKind {
  const h = requireHeight(height, "INVALID_HEIGHT_STATE");
  if (state.status !== "funded") {
    throw new RungError(
      "ALREADY_CLOSED",
      `rung ${state.term.index} is already closed (${state.status})`,
    );
  }
  return allowedClose(state.term, actor, h);
}

/** Apply a close attempt in place; returns the close kind that happened. */
export function closeRung(state: RungState, actor: Actor, height: number): CloseKind {
  const kind = guardClose(state, actor, height);
  state.status = kind === "collect" ? "closed-by-owner" : "closed-by-heir";
  state.closedAtHeight = height;
  return kind;
}

/** Sum of amounts across rungs. */
function sumAmounts(rungs: readonly RungState[]): MicroNoid {
  return rungs.reduce((acc, r) => acc + r.term.amountMicroNoid, 0);
}

/** A ladder's rungs keyed by index, with a status summary helper. */
export class Ladder {
  private readonly rungs: Map<number, RungState>;

  constructor(terms: readonly RungTerm[]) {
    if (terms.length === 0) {
      throw new RungError("INVALID_LADDER", "a ladder needs at least one rung");
    }
    this.rungs = new Map<number, RungState>();
    for (const term of terms) {
      if (this.rungs.has(term.index)) {
        throw new RungError("INVALID_LADDER", `duplicate rung index ${term.index}`);
      }
      this.rungs.set(term.index, { term, status: "funded" });
    }
  }

  /** Read-only snapshot of one rung's state. */
  getRung(index: number): RungSnapshot | undefined {
    const state = this.rungs.get(index);
    return state === undefined ? undefined : { ...state, term: { ...state.term } };
  }

  /** All rung snapshots ordered by index. */
  allRungs(): RungSnapshot[] {
    return [...this.rungs.values()]
      .sort((a, b) => a.term.index - b.term.index)
      .map((state) => ({ ...state, term: { ...state.term } }));
  }

  /** Owner closes a rung strictly before its expiry height. */
  ownerCollect(index: number, height: number): void {
    const state = this.rungs.get(index);
    if (state === undefined) {
      throw new RungError("NOT_FOUND", `no rung with index ${index}`);
    }
    closeRung(state, "owner", height);
  }

  /** Heir closes a rung at or after its expiry height. */
  heirRecover(index: number, height: number): void {
    const state = this.rungs.get(index);
    if (state === undefined) {
      throw new RungError("NOT_FOUND", `no rung with index ${index}`);
    }
    closeRung(state, "heir", height);
  }

  /** Ladder status summary at a given height. */
  statusAt(height: number): LadderStatusSummary {
    const h = requireHeight(height, "INVALID_HEIGHT_STATE");
    const collectable: RungState[] = [];
    const recoverable: RungState[] = [];
    const closedByOwner: RungState[] = [];
    const closedByHeir: RungState[] = [];
    for (const state of this.allRungs()) {
      if (state.status === "funded") {
        if (h < state.term.expiryHeight) {
          collectable.push(state);
        } else {
          recoverable.push(state);
        }
      } else if (state.status === "closed-by-owner") {
        closedByOwner.push(state);
      } else {
        closedByHeir.push(state);
      }
    }
    return {
      height: h,
      collectableCount: collectable.length,
      collectableAmount: sumAmounts(collectable),
      recoverableCount: recoverable.length,
      recoverableAmount: sumAmounts(recoverable),
      closedByOwnerCount: closedByOwner.length,
      closedByOwnerAmount: sumAmounts(closedByOwner),
      closedByHeirCount: closedByHeir.length,
      closedByHeirAmount: sumAmounts(closedByHeir),
    };
  }

  /** Owner and heir addresses of this ladder (from the first rung's roles). */
  parties(): { owner: Address; heir: Address } {
    const first = this.allRungs()[0]!.term;
    return { owner: first.payee, heir: first.payer };
  }
}

/** Per-ladder roll-up at one height. */
export interface LadderStatusSummary {
  height: number;
  collectableCount: number;
  collectableAmount: MicroNoid;
  recoverableCount: number;
  recoverableAmount: MicroNoid;
  closedByOwnerCount: number;
  closedByOwnerAmount: MicroNoid;
  closedByHeirCount: number;
  closedByHeirAmount: MicroNoid;
}
