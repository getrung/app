/**
 * Ladder CRUD, check-in recording and heir status handlers.
 *
 * These handlers own the STORED-ladder surface (`/ladders/...`); the
 * stateless planning surface (`/ladder/...`) lives in server.ts. All state
 * goes through the {@link LadderStore} port — handlers never touch the
 * in-memory implementation directly, so a real store can be injected.
 */
import type { CoreSurface, RungTerm } from "./core-adapter.ts";
import {
  ValidationError,
  requireField,
  requireNonEmptyString,
  requireNonNegativeInt,
  requirePositiveInt,
  requireDistinctIndexArray,
  rejectUnknownFields,
} from "./validate.ts";
import { planCheckin, summarizeCheckin, unknownCompletedIndexes } from "./checkin.ts";
import type { CheckinAction, CheckinSummary } from "./checkin.ts";
import { heirRecoverableStatus, ladderStatusAt, requireHeightParam } from "./heir.ts";
import type { HeirStatus, LadderStatusView } from "./heir.ts";
import {
  StoreError,
  type CheckinSignatureVerifier,
  type JobQueue,
  type LadderStore,
  type NewLadder,
  type Notifier,
  type StoredLadder,
  type StoredRung,
} from "./ports.ts";

/** Nominal blocks per day (documented estimate basis; mirrors packages/core). */
const NOMINAL_BLOCKS_PER_DAY = 2880;

/** Dependencies the stored-ladder handlers need (all injectable). */
export interface LadderDeps {
  core: CoreSurface;
  store: LadderStore;
  notifier: Notifier;
  jobs: JobQueue;
  nowMs: () => number;
  newId: () => string;
  /**
   * ML-DSA check-in signature verifier. UNDEFINED means the layer is
   * disabled (deployment decision; the check-in flow behaves as before).
   * When configured, every recorded check-in MUST carry a valid signature
   * over the exact fields being acted on — fail closed on absence too.
   */
  checkinSignatures?: CheckinSignatureVerifier;
}

// ---------------------------------------------------------------------------
// Create (and the shared plan builder behind /ladder/plan)
// ---------------------------------------------------------------------------

const CREATE_FIELDS = [
  "owner",
  "heir",
  "startHeight",
  "silenceBlocks",
  "periodBlocks",
  "rungCount",
  "totalAmountMicroNoid",
  "maxFeeMicroNoid",
] as const;

export interface BuiltPlan {
  params: NewLadder["params"];
  terms: RungTerm[];
  fees: {
    fundingTxMicroNoid: number;
    closeOneRungMicroNoid: number;
    fullCheckinMicroNoid: number;
  };
  summary: {
    rungCount: number;
    perRungAmountMicroNoid: number;
    firstExpiryHeight: number;
    lastExpiryHeight: number;
    nominalDaysToLastExpiry: number;
  };
}

/**
 * Validate a plan body and build deterministic terms. Shared by the
 * stateless `POST /ladder/plan` and stored `POST /ladders` so both surfaces
 * can never drift apart in validation or math.
 */
export function buildLadderPlan(core: CoreSurface, body: Record<string, unknown>): BuiltPlan {
  rejectUnknownFields(body, CREATE_FIELDS);
  const params: NewLadder["params"] = {
    owner: requireNonEmptyString(body, "owner"),
    heir: requireNonEmptyString(body, "heir"),
    startHeight: requireNonNegativeInt(body, "startHeight"),
    silenceBlocks: requirePositiveInt(body, "silenceBlocks"),
    periodBlocks: requirePositiveInt(body, "periodBlocks"),
    rungCount: requirePositiveInt(body, "rungCount"),
    totalAmountMicroNoid: requireNonNegativeInt(body, "totalAmountMicroNoid"),
    maxFeeMicroNoid: requirePositiveInt(body, "maxFeeMicroNoid"),
  };
  // Distinct non-empty owner/heir: checked here and again by core.
  if (params.owner === params.heir) {
    throw new ValidationError("VALIDATION", "owner and heir must be distinct");
  }

  // Delegate all numeric bounds to core so one source of truth governs.
  core.validateLadderParams(params);

  const terms = core.buildTerms(params);
  const fundingFee = core.estimateFundingTxFee(params.rungCount);
  const closeFee = core.estimateCloseFee();
  // Worst case: all N rungs still live and collectable at check-in time.
  const checkinFee = core.estimateCheckInFee(params.rungCount, params.rungCount);
  const lastExpiry = terms[terms.length - 1]!.expiryHeight;

  return {
    params,
    terms: terms.map((t) => ({ ...t })),
    fees: {
      fundingTxMicroNoid: fundingFee,
      closeOneRungMicroNoid: closeFee,
      fullCheckinMicroNoid: checkinFee,
    },
    summary: {
      rungCount: params.rungCount,
      perRungAmountMicroNoid: params.totalAmountMicroNoid / params.rungCount,
      firstExpiryHeight: terms[0]!.expiryHeight,
      lastExpiryHeight: lastExpiry,
      nominalDaysToLastExpiry: Math.ceil(
        (lastExpiry - params.startHeight) / NOMINAL_BLOCKS_PER_DAY,
      ),
    },
  };
}

/** Shape returned by POST /ladders (creation) — 201. */
export interface LadderCreated {
  id: string;
  owner: string;
  heir: string;
  createdAtMs: number;
  rungCount: number;
  terms: RungTerm[];
  fees: BuiltPlan["fees"];
  summary: BuiltPlan["summary"];
}

export async function createLadder(
  deps: LadderDeps,
  body: Record<string, unknown>,
): Promise<{ status: 201; body: LadderCreated }> {
  const plan = buildLadderPlan(deps.core, body);
  const newLadder: NewLadder = {
    id: deps.newId(),
    owner: plan.params.owner,
    heir: plan.params.heir,
    createdAtMs: deps.nowMs(),
    params: plan.params,
    rungs: plan.terms.map((term) => ({
      index: term.index,
      term,
      status: "funded" as const,
    })),
  };
  const stored = await deps.store.create(newLadder);
  await deps.notifier.notify({
    kind: "ladder.created",
    atMs: stored.createdAtMs,
    ladderId: stored.id,
    detail: { rungCount: plan.params.rungCount },
  });
  return {
    status: 201,
    body: {
      id: stored.id,
      owner: stored.owner,
      heir: stored.heir,
      createdAtMs: stored.createdAtMs,
      rungCount: stored.rungs.length,
      terms: plan.terms,
      fees: plan.fees,
      summary: plan.summary,
    },
  };
}

// ---------------------------------------------------------------------------
// List / get
// ---------------------------------------------------------------------------

/** Shape returned by GET /ladders (list entries). */
export interface LadderListEntry {
  id: string;
  owner: string;
  heir: string;
  rungCount: number;
  createdAtMs: number;
}

export async function listLadders(
  store: LadderStore,
): Promise<{ count: number; ladders: LadderListEntry[] }> {
  const all = await store.list();
  const entries = all
    .map((l) => ({
      id: l.id,
      owner: l.owner,
      heir: l.heir,
      rungCount: l.rungs.length,
      createdAtMs: l.createdAtMs,
    }))
    .sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : 1));
  return { count: entries.length, ladders: entries };
}

/** Shape returned by GET /ladders/{id}. */
export interface LadderDetail {
  id: string;
  owner: string;
  heir: string;
  createdAtMs: number;
  params: NewLadder["params"];
  rungs: Array<{
    index: number;
    status: StoredRung["status"];
    expiryHeight: number;
    amountMicroNoid: number;
    closedAtHeight?: number;
  }>;
  status?: LadderStatusView;
}

export async function getLadder(
  store: LadderStore,
  id: string,
  heightQuery: unknown,
): Promise<LadderDetail> {
  const ladder = await requireLadder(store, id);
  const detail: LadderDetail = {
    id: ladder.id,
    owner: ladder.owner,
    heir: ladder.heir,
    createdAtMs: ladder.createdAtMs,
    params: ladder.params,
    rungs: ladder.rungs.map((r) => ({
      index: r.index,
      status: r.status,
      expiryHeight: r.term.expiryHeight,
      amountMicroNoid: r.term.amountMicroNoid,
      ...(r.closedAtHeight !== undefined ? { closedAtHeight: r.closedAtHeight } : {}),
    })),
  };
  if (heightQuery !== undefined) {
    const height = requireHeightParam(heightQuery, "height");
    detail.status = ladderStatusAt(ladder.rungs, height);
  }
  return detail;
}

// ---------------------------------------------------------------------------
// Stored check-in plan + record
// ---------------------------------------------------------------------------

export type StoredCheckinAction = CheckinAction;

export interface StoredCheckinPlan {
  ladderId: string;
  currentHeight: number;
  completedIndexes: number[];
  actions: StoredCheckinAction[];
  summary: CheckinSummary;
}

const STORED_CHECKIN_PLAN_FIELDS = ["currentHeight", "completedIndexes"] as const;

export async function ladderCheckinPlan(
  store: LadderStore,
  id: string,
  body: Record<string, unknown>,
): Promise<StoredCheckinPlan> {
  const ladder = await requireLadder(store, id);
  rejectUnknownFields(body, STORED_CHECKIN_PLAN_FIELDS);
  const currentHeight = requireNonNegativeInt(body, "currentHeight");
  const provided = body.completedIndexes === undefined
    ? []
    : requireDistinctIndexArray(body, "completedIndexes");

  // Rungs already closed in the store are automatically part of the resume
  // state; the caller's completedIndexes are reconciled on top of them.
  const closedIndexes = ladder.rungs
    .filter((r) => r.status !== "funded")
    .map((r) => r.index);
  const completed = [...new Set([...closedIndexes, ...provided])].sort((a, b) => a - b);

  const unknown = unknownCompletedIndexes(
    ladder.rungs.map((r) => r.term),
    completed,
  );
  if (unknown.length > 0) {
    throw new ValidationError(
      "VALIDATION",
      `completedIndexes not present in terms: ${unknown.join(", ")}`,
    );
  }

  const actions = planCheckin(
    ladder.rungs.map((r) => r.term),
    currentHeight,
    completed,
  );
  return {
    ladderId: ladder.id,
    currentHeight,
    completedIndexes: completed,
    actions,
    summary: summarizeCheckin(actions),
  };
}

export interface CheckinRecordResult {
  ladderId: string;
  rung: {
    index: number;
    status: StoredRung["status"];
    expiryHeight: number;
    amountMicroNoid: number;
    closedAtHeight: number;
  };
  status: LadderStatusView;
}

const RECORD_FIELDS = ["index", "actor", "height", "mldsa"] as const;

/**
 * The ML-DSA signature block of a check-in record. Presence is only allowed
 * when signature verification is configured; `keyId` names a REGISTERED
 * server-side key (the client never sends key material).
 */
interface MldsaProofBody {
  keyId: string;
  signatureBase64: string;
}

/** Parse and strictly shape-check the optional mldsa proof block. */
function parseMldsaProof(value: unknown): MldsaProofBody {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError("VALIDATION", "mldsa must be an object");
  }
  const raw = value as Record<string, unknown>;
  const keyId = requireField(raw, "keyId");
  if (typeof keyId !== "string" || keyId.length === 0 || keyId.length > 128) {
    throw new ValidationError("VALIDATION", "mldsa.keyId must be 1-128 chars");
  }
  const signatureBase64 = requireField(raw, "signatureBase64");
  if (
    typeof signatureBase64 !== "string" ||
    signatureBase64.length === 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(signatureBase64)
  ) {
    throw new ValidationError("VALIDATION", "mldsa.signatureBase64 must be base64");
  }
  for (const key of Object.keys(raw)) {
    if (key !== "keyId" && key !== "signatureBase64") {
      throw new ValidationError("VALIDATION", `unknown field: mldsa.${key}`);
    }
  }
  return { keyId, signatureBase64 };
}

export async function recordCheckin(
  deps: LadderDeps,
  id: string,
  body: Record<string, unknown>,
): Promise<CheckinRecordResult> {
  // Existence first: an unknown ladder must answer 404, never leak body
  // validation detail for a resource the caller cannot see.
  const ladder = await requireLadder(deps.store, id);
  rejectUnknownFields(body, RECORD_FIELDS);
  const index = requireNonNegativeInt(body, "index");
  const actor = requireField(body, "actor");
  if (actor !== "owner" && actor !== "heir") {
    throw new ValidationError("VALIDATION", 'actor must be "owner" or "heir"');
  }
  const height = requireNonNegativeInt(body, "height");

  // ---- ML-DSA check-in authorization (quantum-safe layer) --------------
  // Fail closed both ways: with the verifier configured, an absent or
  // invalid signature denies the check-in BEFORE any state changes; without
  // one configured the flow is exactly as before (explicit opt-in only).
  if (deps.checkinSignatures !== undefined) {
    const proofField = body.mldsa;
    if (proofField === undefined) {
      throw new ValidationError(
        "VALIDATION",
        "missing field: mldsa (check-in signature authorization is enforced)",
      );
    }
    const proof = parseMldsaProof(proofField);
    // Signature payload is the exact already-validated state being acted
    // on, so nothing can be signed for one rung/height and replayed for
    // another. The verifier may be synchronous or asynchronous: the result
    // is awaited either way so an async rejection can never fall through
    // to state changes (CWE-863).
    try {
      await deps.checkinSignatures.verify({
        ladderId: id,
        index,
        actor,
        height,
        keyId: proof.keyId,
        signatureBase64: proof.signatureBase64,
      });
    } catch (err) {
      // Typed crypto denials surface as FORBIDDEN (the request was
      // authenticated but not authorized to check in); anything the
      // verifier surfaces as a caller bug is VALIDATION.
      if (err instanceof ValidationError) throw err;
      throw new ValidationError(
        "FORBIDDEN",
        err instanceof Error ? err.message : "check-in signature verification failed",
      );
    }
  } else if (body.mldsa !== undefined) {
    // Feature off but a proof was sent: reject rather than silently ignore,
    // so clients never believe a signature did anything.
    throw new ValidationError(
      "VALIDATION",
      "mldsa given but check-in signature authorization is not configured",
    );
  }

  const rung = ladder.rungs.find((r) => r.index === index);
  if (rung === undefined) {
    throw new StoreError("NOT_FOUND", `ladder ${id} has no rung index ${index}`);
  }
  if (rung.status !== "funded") {
    throw new StoreError("CONFLICT", `rung ${index} is already closed (${rung.status})`);
  }
  // Actor/height eligibility mirrors core's allowedClose boundary exactly:
  // owner collects strictly BEFORE expiry, heir recovers AT/AFTER expiry.
  if (actor === "owner" && height >= rung.term.expiryHeight) {
    throw new StoreError(
      "CONFLICT",
      `owner cannot act at height ${height}; rung ${index} expired at ${rung.term.expiryHeight}`,
    );
  }
  if (actor === "heir" && height < rung.term.expiryHeight) {
    throw new StoreError(
      "CONFLICT",
      `heir cannot recover at height ${height}; rung ${index} expires at ${rung.term.expiryHeight}`,
    );
  }

  const status: StoredRung["status"] = actor === "owner" ? "closed-by-owner" : "closed-by-heir";
  const updated = await deps.store.closeRung(id, index, { status, closedAtHeight: height });
  const updatedRung = updated.rungs.find((r) => r.index === index)!;

  await deps.notifier.notify({
    kind: actor === "owner" ? "checkin.recorded" : "rung.closed",
    atMs: deps.nowMs(),
    ladderId: id,
    detail: { index, actor, height },
  });
  // A recorded heir recovery means the owner lost that rung for good; queue a
  // job so a real worker can surface it (the in-memory queue only stores it).
  if (actor === "heir") {
    await deps.jobs.schedule({
      id: `${id}:${index}:lost`,
      kind: "rung-lost-report",
      runAtMs: deps.nowMs(),
      ladderId: id,
      payload: { index, height },
    });
  }

  return {
    ladderId: id,
    rung: {
      index,
      status,
      expiryHeight: rung.term.expiryHeight,
      amountMicroNoid: rung.term.amountMicroNoid,
      closedAtHeight: updatedRung.closedAtHeight ?? height,
    },
    status: ladderStatusAt(updated.rungs, height),
  };
}

// ---------------------------------------------------------------------------
// Heir recoverable status
// ---------------------------------------------------------------------------

export async function ladderHeirStatus(
  store: LadderStore,
  id: string,
  heightQuery: unknown,
): Promise<HeirStatus> {
  const ladder = await requireLadder(store, id);
  const height = requireHeightParam(heightQuery, "height");
  return heirRecoverableStatus(
    { heir: ladder.heir, owner: ladder.owner, rungs: ladder.rungs },
    height,
  );
}

async function requireLadder(store: LadderStore, id: string): Promise<StoredLadder> {
  const ladder = await store.get(id);
  if (ladder === undefined) {
    throw new StoreError("NOT_FOUND", `no ladder with id ${id}`);
  }
  return ladder;
}
