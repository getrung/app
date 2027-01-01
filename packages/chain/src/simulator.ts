/**
 * Deterministic in-memory chain simulator implementing {@link ChainAdapter}.
 *
 * Models one refundable_payment instance per Rung ladder rung, role-swapped
 * (payer = heir, payee = owner):
 *  - height advances explicitly and monotonically (never backwards);
 *  - funding an object creates instances; anyone may fund from the same
 *    opening, so dust/lookalike instances coexist with genuine ones and are
 *    distinguishable by terms (amount / fee cap / expiry / parties);
 *  - the owner (payee) collects only strictly before expiry;
 *  - the heir (payer) recovers only at/after expiry;
 *  - close is whole-instance; at the same height the first closing call
 *    wins and any later call sees ALREADY_CLOSED;
 *  - the wallet receiving the close (always the closing party itself) must
 *    be an active wallet, otherwise the close is rejected;
 *  - fees follow the kill-check floor: funding N instances in one tx =
 *    5,000 + 100 + (N+1)*700 + N*2,500 (10 rungs = 37,800); a close is
 *    charged out of the instance amount and must fit its fee cap
 *    (reference close fee 5,800; receiver nets amount - fee);
 *  - balances are tracked per address.
 *
 * Determinism: ids come from per-simulator counters, there is no
 * Date.now() and no randomness at all, so the same call sequence on a fresh
 * simulator yields identical ids, receipts and balances.
 */
import { createHash } from "node:crypto";
import { ChainError, type ChainErrorCode } from "./errors.ts";
import {
  CLOSE_FEE_MICRONOID,
  instanceMatchesTerms,
  type Address,
  type CallPreview,
  type CallReceipt,
  type ChainAdapter,
  type CloseAction,
  type FundReceipt,
  type FundReceiptInput,
  type FundedInstanceRef,
  type InstanceRole,
  type MicroNoid,
  type ObjectInstance,
  type Receipt,
  type RefundablePaymentTerms,
  validateTerms,
  estimateFundingFee,
} from "./adapter.ts";

interface WalletState {
  balanceMicroNoid: MicroNoid;
  active: boolean;
}

interface InstanceRecord {
  instanceId: string;
  objectId: string;
  funder: Address;
  payer: Address;
  payee: Address;
  expiryHeight: number;
  maxFeeMicroNoid: MicroNoid;
  amountMicroNoid: MicroNoid;
  status: ObjectInstance["status"];
  createdAtHeight: number;
  closedAtHeight?: number;
  closedBy?: Address;
  closeFeeMicroNoid?: MicroNoid;
}

interface ObjectRecord {
  objectId: string;
  terms: RefundablePaymentTerms;
  createdAtHeight: number;
}

function pad6(n: number): string {
  return String(n).padStart(6, "0");
}

function requireInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ChainError("VALIDATION", `${label} must be an integer, got ${String(value)}`);
  }
  return value;
}

function requireAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
    throw new ChainError("VALIDATION", `${label} must be a non-empty string`);
  }
  return value;
}

/** Options for constructing a simulator. */
export interface SimulatorOptions {
  /** Initial chain height (default 0). */
  startHeight?: number;
  /**
   * Optional label mixed into ids so two simulators can coexist without id
   * collisions. Purely cosmetic: determinism only requires the same option
   * values and the same call sequence.
   */
  idPrefix?: string;
}

export class ChainSimulator implements ChainAdapter {
  private heightValue: number;
  private readonly idPrefix: string;
  private objectCounter = 0;
  private instanceCounter = 0;
  private txCounter = 0;
  private readonly objects = new Map<string, ObjectRecord>();
  private readonly instances = new Map<string, InstanceRecord>();
  private readonly wallets = new Map<Address, WalletState>();
  private connectedWallet: Address | undefined;

  constructor(options: SimulatorOptions = {}) {
    const start = options.startHeight === undefined ? 0 : requireInt(options.startHeight, "startHeight");
    if (start < 0) {
      throw new ChainError("VALIDATION", "startHeight must be >= 0");
    }
    this.heightValue = start;
    this.idPrefix = options.idPrefix === undefined ? "" : String(options.idPrefix);
  }

  // ---------------------------------------------------------------- height

  /** Current chain height. */
  get height(): number {
    return this.heightValue;
  }

  /** Advance the chain height explicitly; monotonic, never backwards. */
  advanceTo(height: number): void {
    const h = requireInt(height, "height");
    if (h < this.heightValue) {
      throw new ChainError(
        "VALIDATION",
        `height must be monotonic: cannot advance from ${this.heightValue} back to ${h}`,
      );
    }
    this.heightValue = h;
  }

  /** Advance by a positive number of blocks. */
  advanceBlocks(blocks: number): void {
    const n = requireInt(blocks, "blocks");
    if (n < 0) {
      throw new ChainError("VALIDATION", "blocks must be >= 0");
    }
    // Route through advanceTo so the SUM is range-checked, not just the
    // increment (advanceBlocks(1) at MAX_SAFE_INTEGER must not store an
    // unsafe height).
    this.advanceTo(this.heightValue + n);
  }

  // ---------------------------------------------------------------- wallets

  /** Register a wallet with a starting balance; active unless told otherwise. */
  createWallet(address: Address, balanceMicroNoid: MicroNoid, active = true): void {
    const addr = requireAddress(address, "address");
    if (this.wallets.has(addr)) {
      throw new ChainError("VALIDATION", `wallet ${addr} already exists`);
    }
    const balance = requireInt(balanceMicroNoid, "balanceMicroNoid");
    if (balance < 0) {
      throw new ChainError("VALIDATION", "balanceMicroNoid must be >= 0");
    }
    this.wallets.set(addr, { balanceMicroNoid: balance, active });
  }

  /** Mark a wallet active or inactive (an inactive wallet cannot sign or receive). */
  setWalletActive(address: Address, active: boolean): void {
    const addr = requireAddress(address, "address");
    const wallet = this.wallets.get(addr);
    if (wallet === undefined) {
      throw new ChainError("VALIDATION", `wallet ${addr} does not exist`);
    }
    wallet.active = active;
  }

  /** Set the wallet used as the funder by walletFundObject/walletFundObjects. */
  connectWallet(address: Address): void {
    const addr = requireAddress(address, "address");
    if (!this.wallets.has(addr)) {
      throw new ChainError("VALIDATION", `wallet ${addr} does not exist`);
    }
    this.connectedWallet = addr;
  }

  /** Balance of a registered wallet, in microNOID. */
  getBalance(address: Address): MicroNoid {
    const wallet = this.wallets.get(requireAddress(address, "address"));
    if (wallet === undefined) {
      throw new ChainError("VALIDATION", `wallet ${address} does not exist`);
    }
    return wallet.balanceMicroNoid;
  }

  /** Whether a registered wallet is active. */
  isWalletActive(address: Address): boolean {
    const wallet = this.wallets.get(requireAddress(address, "address"));
    if (wallet === undefined) {
      throw new ChainError("VALIDATION", `wallet ${address} does not exist`);
    }
    return wallet.active;
  }

  // --------------------------------------------------------------- objects

  createObject(terms: RefundablePaymentTerms): string {
    const validated = validateTerms(terms);
    this.objectCounter += 1;
    const objectId = `${this.idPrefix}obj-${pad6(this.objectCounter)}`;
    this.objects.set(objectId, {
      objectId,
      terms: validated,
      createdAtHeight: this.heightValue,
    });
    return objectId;
  }

  getObjectInstances(objectId: string): ObjectInstance[] {
    requireAddress(objectId, "objectId");
    if (!this.objects.has(objectId)) {
      throw new ChainError("UNKNOWN_INSTANCE", `no object with id ${objectId}`);
    }
    const out: ObjectInstance[] = [];
    for (const record of this.instances.values()) {
      if (record.objectId === objectId) {
        out.push(copyInstance(record));
      }
    }
    return out;
  }

  /** Every instance in the simulator, across all objects. */
  listInstances(): ObjectInstance[] {
    return [...this.instances.values()].map(copyInstance);
  }

  /** One instance by id; throws UNKNOWN_INSTANCE when absent. */
  getInstance(instanceId: string): ObjectInstance {
    const record = this.instances.get(requireAddress(instanceId, "instanceId"));
    if (record === undefined) {
      throw new ChainError("UNKNOWN_INSTANCE", `no instance with id ${instanceId}`);
    }
    return copyInstance(record);
  }

  // ------------------------------------------------------------- preview

  /**
   * Classify a close attempt without mutating anything. Checks run in the
   * same order walletCallObject applies them: closed -> actor -> height ->
   * fee cap -> wallet activity, so preview and call never disagree.
   */
  previewObjectCall(instanceId: string, actor: Address, height: number): CallPreview {
    const id = requireAddress(instanceId, "instanceId");
    const who = requireAddress(actor, "actor");
    const h = requireInt(height, "height");
    const record = this.instances.get(id);
    if (record === undefined) {
      throw new ChainError("UNKNOWN_INSTANCE", `no instance with id ${id}`);
    }
    if (record.status !== "funded") {
      // A party previewing a closed instance still reports which party
      // they are; only the action and fee are unavailable.
      return blocked(id, who, h, roleOf(record, who), null, "ALREADY_CLOSED");
    }
    const role = roleOf(record, who);
    if (role === null) {
      return blocked(id, who, h, null, null, "WRONG_ACTOR");
    }
    const action: CloseAction = role === "owner" ? "collect" : "recover";
    if (role === "owner" && h >= record.expiryHeight) {
      return blocked(id, who, h, role, null, "TOO_LATE");
    }
    if (role === "heir" && h < record.expiryHeight) {
      return blocked(id, who, h, role, null, "TOO_EARLY");
    }
    if (record.maxFeeMicroNoid < CLOSE_FEE_MICRONOID) {
      return blocked(id, who, h, role, null, "VALIDATION");
    }
    if (record.amountMicroNoid < CLOSE_FEE_MICRONOID) {
      return blocked(id, who, h, role, null, "VALIDATION");
    }
    if (!this.walletActiveForClose(who)) {
      return blocked(id, who, h, role, null, "INACTIVE_WALLET");
    }
    const wallet = this.wallets.get(who)!;
    const creditedAfter = wallet.balanceMicroNoid + (record.amountMicroNoid - CLOSE_FEE_MICRONOID);
    if (!Number.isSafeInteger(creditedAfter)) {
      return blocked(id, who, h, role, null, "VALIDATION");
    }
    return {
      instanceId: id,
      actor: who,
      height: h,
      allowed: true,
      role,
      action,
      estimatedFeeMicroNoid: CLOSE_FEE_MICRONOID,
      reason: null,
    };
  }

  // --------------------------------------------------------------- funding

  /**
   * Fund one instance from the connected wallet (single-tx form).
   * The funded amount is chosen by the funder, so third parties can fund
   * dust/lookalike instances from the same object as the genuine rung.
   */
  walletFundObject(objectId: string, amount: MicroNoid): FundReceipt {
    return this.walletFundObjects([{ objectId, amountMicroNoid: amount }]);
  }

  /**
   * Fund several instances in ONE transaction: 1 input, N+1 outputs
   * (instances + change), N net new slots. Ten rungs cost 37,800 microNOID
   * in fees per the kill-check. All-or-nothing: every entry is validated
   * before anything is applied.
   */
  walletFundObjects(entries: readonly FundReceiptInput[]): FundReceipt {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new ChainError("VALIDATION", "entries must be a non-empty array");
    }
    // Sparse arrays must be rejected up front: map/reduce silently skip
    // holes, which would let a hole skip validation and leave a funded
    // instance without a wallet debit.
    for (let i = 0; i < entries.length; i += 1) {
      if (!(i in entries)) {
        throw new ChainError(
          "VALIDATION",
          `entries[${i}] is missing: sparse funding requests are not valid`,
        );
      }
    }
    const funder = this.requireConnectedWallet();
    const parsed = entries.map((entry) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const objectId = requireAddress(e.objectId, "entry.objectId");
      const amount = requireInt(e.amountMicroNoid, "entry.amountMicroNoid");
      if (amount < 1) {
        throw new ChainError("VALIDATION", "entry.amountMicroNoid must be a positive integer");
      }
      const object = this.objects.get(objectId);
      if (object === undefined) {
        throw new ChainError("UNKNOWN_INSTANCE", `no object with id ${objectId}`);
      }
      return { object, amount };
    });

    const fee = estimateFundingFee(parsed.length);
    const total = parsed.reduce((acc, p) => acc + p.amount, 0);
    const funderWallet = this.wallets.get(funder)!;
    this.requireActiveForTx(funder);
    if (funderWallet.balanceMicroNoid < total + fee) {
      throw new ChainError(
        "VALIDATION",
        `insufficient balance: need ${total + fee} microNOID (amount ${total} + fee ${fee}), ` +
          `have ${funderWallet.balanceMicroNoid}`,
      );
    }

    this.txCounter += 1;
    const txId = `${this.idPrefix}tx-${pad6(this.txCounter)}`;
    const funded: FundedInstanceRef[] = [];
    for (const { object, amount } of parsed) {
      this.instanceCounter += 1;
      const instanceId = `${this.idPrefix}inst-${pad6(this.instanceCounter)}`;
      this.instances.set(instanceId, {
        instanceId,
        objectId: object.objectId,
        funder,
        payer: object.terms.payer,
        payee: object.terms.payee,
        expiryHeight: object.terms.expiryHeight,
        maxFeeMicroNoid: object.terms.maxFeeMicroNoid,
        amountMicroNoid: amount,
        status: "funded",
        createdAtHeight: this.heightValue,
      });
      funded.push({ objectId: object.objectId, instanceId, amountMicroNoid: amount });
    }
    funderWallet.balanceMicroNoid -= total + fee;
    return {
      kind: "fund",
      txId,
      height: this.heightValue,
      actor: funder,
      feeMicroNoid: fee,
      totalAmountMicroNoid: total,
      funded,
      actorBalanceAfter: funderWallet.balanceMicroNoid,
    };
  }

  // ------------------------------------------------------------------ close

  walletCallObject(instanceId: string, actor: Address): CallReceipt {
    const id = requireAddress(instanceId, "instanceId");
    const who = requireAddress(actor, "actor");
    const record = this.instances.get(id);
    if (record === undefined) {
      throw new ChainError("UNKNOWN_INSTANCE", `no instance with id ${id}`);
    }
    if (record.status !== "funded") {
      throw new ChainError(
        "ALREADY_CLOSED",
        `instance ${id} is already closed (${record.status}) at height ${String(record.closedAtHeight)}`,
      );
    }
    const role = roleOf(record, who);
    if (role === null) {
      throw new ChainError(
        "WRONG_ACTOR",
        `${who} is neither the payee (owner) nor the payer (heir) of instance ${id}`,
      );
    }
    const action: CloseAction = role === "owner" ? "collect" : "recover";
    if (role === "owner" && this.heightValue >= record.expiryHeight) {
      throw new ChainError(
        "TOO_LATE",
        `owner cannot collect instance ${id} at height ${this.heightValue}; ` +
          `expiry is ${record.expiryHeight} (collect window closed)`,
      );
    }
    if (role === "heir" && this.heightValue < record.expiryHeight) {
      throw new ChainError(
        "TOO_EARLY",
        `heir cannot recover instance ${id} at height ${this.heightValue}; ` +
          `expiry is ${record.expiryHeight}`,
      );
    }
    if (record.maxFeeMicroNoid < CLOSE_FEE_MICRONOID) {
      throw new ChainError(
        "VALIDATION",
        `instance ${id} fee cap ${record.maxFeeMicroNoid} is below the close fee ${CLOSE_FEE_MICRONOID}`,
      );
    }
    if (record.amountMicroNoid < CLOSE_FEE_MICRONOID) {
      throw new ChainError(
        "VALIDATION",
        `instance ${id} amount ${record.amountMicroNoid} cannot cover the close fee ` +
          `${CLOSE_FEE_MICRONOID}: the close is rejected and the dust stays locked ` +
          `(no negative balance is created)`,
      );
    }
    if (!this.walletActiveForClose(who)) {
      throw new ChainError(
        "INACTIVE_WALLET",
        `receiving wallet ${who} is not active at height ${this.heightValue}; close rejected`,
      );
    }
    // The credited balance must stay a safe integer: reject the close
    // before any state changes instead of storing an unsafe balance.
    const wallet = this.wallets.get(who)!;
    const creditedAfter = wallet.balanceMicroNoid + (record.amountMicroNoid - CLOSE_FEE_MICRONOID);
    if (!Number.isSafeInteger(creditedAfter)) {
      throw new ChainError(
        "VALIDATION",
        `close of instance ${id} would push wallet ${who} to a non-safe-integer balance; rejected`,
      );
    }

    const fee = CLOSE_FEE_MICRONOID;
    const transferred = record.amountMicroNoid - fee;
    wallet.balanceMicroNoid += transferred;

    record.status = role === "owner" ? "closed-by-owner" : "closed-by-heir";
    record.closedAtHeight = this.heightValue;
    record.closedBy = who;
    record.closeFeeMicroNoid = fee;

    this.txCounter += 1;
    const txId = `${this.idPrefix}tx-${pad6(this.txCounter)}`;
    return {
      kind: "call",
      txId,
      height: this.heightValue,
      actor: who,
      instanceId: id,
      objectId: record.objectId,
      role,
      action,
      feeMicroNoid: fee,
      transferredMicroNoid: transferred,
      instanceStatusAfter: record.status,
      actorBalanceAfter: wallet.balanceMicroNoid,
    };
  }

  // --------------------------------------------------------------- receipts

  /**
   * Export a receipt as a tamper-evident JSON envelope. The payload is
   * serialized with sorted keys (canonical form) and its SHA-256 digest is
   * stored alongside; verifyReceipt recomputes both.
   */
  exportReceipt(receipt: Receipt): string {
    const payload = canonicalJson(receipt);
    const integrity = sha256Hex(payload);
    return JSON.stringify({ version: 1, integrity, receipt });
  }

  /** Verify an exported receipt; throws VALIDATION on any tampering. */
  verifyReceipt(exported: string): Receipt {
    if (typeof exported !== "string" || exported.length === 0) {
      throw new ChainError("VALIDATION", "exported receipt must be a non-empty string");
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(exported);
    } catch {
      throw new ChainError("VALIDATION", "exported receipt is not valid JSON");
    }
    if (typeof envelope !== "object" || envelope === null) {
      throw new ChainError("VALIDATION", "exported receipt must be a JSON object");
    }
    const env = envelope as Record<string, unknown>;
    if (env.version !== 1) {
      throw new ChainError("VALIDATION", `unsupported receipt envelope version ${String(env.version)}`);
    }
    if (typeof env.integrity !== "string" || typeof env.receipt !== "object" || env.receipt === null) {
      throw new ChainError("VALIDATION", "exported receipt envelope is missing integrity or receipt");
    }
    const recomputed = sha256Hex(canonicalJson(env.receipt));
    if (recomputed !== env.integrity) {
      throw new ChainError(
        "VALIDATION",
        `receipt integrity check failed (expected ${recomputed}, got ${env.integrity})`,
      );
    }
    return parseReceipt(env.receipt);
  }

  // --------------------------------------------------------------- internals

  private requireConnectedWallet(): Address {
    if (this.connectedWallet === undefined) {
      throw new ChainError(
        "VALIDATION",
        "no wallet connected: call connectWallet(address) before funding",
      );
    }
    return this.connectedWallet;
  }

  private requireActiveForTx(address: Address): void {
    const wallet = this.wallets.get(address)!;
    if (!wallet.active) {
      throw new ChainError("INACTIVE_WALLET", `wallet ${address} is inactive and cannot sign a tx`);
    }
  }

  /**
   * The close receiver is always the closing party itself (owner collects
   * to the payee, heir recovers to the payer), so the receiving wallet is
   * the actor's wallet; it must be registered and active.
   */
  private walletActiveForClose(address: Address): boolean {
    const wallet = this.wallets.get(address);
    if (wallet === undefined) {
      return false;
    }
    return wallet.active;
  }
}

function roleOf(record: InstanceRecord, actor: Address): InstanceRole | null {
  if (actor === record.payee) {
    return "owner";
  }
  if (actor === record.payer) {
    return "heir";
  }
  return null;
}

function blocked(
  instanceId: string,
  actor: Address,
  height: number,
  role: InstanceRole | null,
  action: CloseAction | null,
  reason: ChainErrorCode,
): CallPreview {
  return {
    instanceId,
    actor,
    height,
    allowed: false,
    role,
    action,
    estimatedFeeMicroNoid: null,
    reason,
  };
}

function copyInstance(record: InstanceRecord): ObjectInstance {
  const copy: ObjectInstance = {
    instanceId: record.instanceId,
    objectId: record.objectId,
    funder: record.funder,
    payer: record.payer,
    payee: record.payee,
    expiryHeight: record.expiryHeight,
    maxFeeMicroNoid: record.maxFeeMicroNoid,
    amountMicroNoid: record.amountMicroNoid,
    status: record.status,
    createdAtHeight: record.createdAtHeight,
  };
  if (record.closedAtHeight !== undefined) {
    copy.closedAtHeight = record.closedAtHeight;
  }
  if (record.closedBy !== undefined) {
    copy.closedBy = record.closedBy;
  }
  if (record.closeFeeMicroNoid !== undefined) {
    copy.closeFeeMicroNoid = record.closeFeeMicroNoid;
  }
  return copy;
}

/** Recursively serialize plain data with sorted object keys (deterministic). */
function canonicalJson(value: unknown): string {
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

/** Validate and type a parsed receipt payload. */
function parseReceipt(value: unknown): Receipt {
  const v = (value ?? {}) as Record<string, unknown>;
  if (v.kind === "fund") {
    if (
      typeof v.txId !== "string" ||
      typeof v.actor !== "string" ||
      !Array.isArray(v.funded) ||
      typeof v.totalAmountMicroNoid !== "number" ||
      typeof v.feeMicroNoid !== "number" ||
      typeof v.actorBalanceAfter !== "number" ||
      typeof v.height !== "number"
    ) {
      throw new ChainError("VALIDATION", "fund receipt payload is malformed");
    }
    requireReceiptInt(v.height, "height", 0);
    requireReceiptInt(v.feeMicroNoid, "feeMicroNoid", 0);
    requireReceiptInt(v.totalAmountMicroNoid, "totalAmountMicroNoid", 1);
    requireReceiptInt(v.actorBalanceAfter, "actorBalanceAfter", 0);
    const funded = (v.funded as unknown[]).map((f) => {
      const ref = (f ?? {}) as Record<string, unknown>;
      if (
        typeof ref.objectId !== "string" ||
        typeof ref.instanceId !== "string" ||
        typeof ref.amountMicroNoid !== "number"
      ) {
        throw new ChainError("VALIDATION", "fund receipt funded entry is malformed");
      }
      requireReceiptInt(ref.amountMicroNoid, "funded amountMicroNoid", 1);
      return { objectId: ref.objectId, instanceId: ref.instanceId, amountMicroNoid: ref.amountMicroNoid };
    });
    // The declared total must equal the sum of the funded entries, and a
    // positive total with no entries is malformed.
    const sum = funded.reduce((acc, f) => acc + f.amountMicroNoid, 0);
    if (sum !== v.totalAmountMicroNoid) {
      throw new ChainError(
        "VALIDATION",
        `fund receipt totalAmountMicroNoid ${v.totalAmountMicroNoid} does not match the funded sum ${sum}`,
      );
    }
    return {
      kind: "fund",
      txId: v.txId,
      height: v.height,
      actor: v.actor,
      feeMicroNoid: v.feeMicroNoid,
      totalAmountMicroNoid: v.totalAmountMicroNoid,
      funded,
      actorBalanceAfter: v.actorBalanceAfter,
    };
  }
  if (v.kind === "call") {
    if (
      typeof v.txId !== "string" ||
      typeof v.actor !== "string" ||
      typeof v.instanceId !== "string" ||
      typeof v.objectId !== "string" ||
      typeof v.role !== "string" ||
      typeof v.action !== "string" ||
      typeof v.feeMicroNoid !== "number" ||
      typeof v.transferredMicroNoid !== "number" ||
      typeof v.instanceStatusAfter !== "string" ||
      typeof v.actorBalanceAfter !== "number" ||
      typeof v.height !== "number"
    ) {
      throw new ChainError("VALIDATION", "call receipt payload is malformed");
    }
    requireReceiptInt(v.height, "height", 0);
    requireReceiptInt(v.feeMicroNoid, "feeMicroNoid", 0);
    requireReceiptInt(v.transferredMicroNoid, "transferredMicroNoid", 0);
    requireReceiptInt(v.actorBalanceAfter, "actorBalanceAfter", 0);
    if (v.role !== "owner" && v.role !== "heir") {
      throw new ChainError("VALIDATION", `call receipt role ${String(v.role)} is not a valid role`);
    }
    if (v.action !== "collect" && v.action !== "recover") {
      throw new ChainError("VALIDATION", `call receipt action ${String(v.action)} is not a valid action`);
    }
    if (
      v.instanceStatusAfter !== "funded" &&
      v.instanceStatusAfter !== "closed-by-owner" &&
      v.instanceStatusAfter !== "closed-by-heir"
    ) {
      throw new ChainError(
        "VALIDATION",
        `call receipt instanceStatusAfter ${String(v.instanceStatusAfter)} is not a valid status`,
      );
    }
    // The outcome must be one consistent tuple: owner/collect ends in
    // closed-by-owner, heir/recover ends in closed-by-heir. Nothing else
    // describes a successful close.
    const outcomeConsistent =
      (v.role === "owner" &&
        v.action === "collect" &&
        v.instanceStatusAfter === "closed-by-owner") ||
      (v.role === "heir" &&
        v.action === "recover" &&
        v.instanceStatusAfter === "closed-by-heir");
    if (!outcomeConsistent) {
      throw new ChainError(
        "VALIDATION",
        `call receipt outcome ${String(v.role)}/${String(v.action)}/${String(v.instanceStatusAfter)} is not a consistent close outcome`,
      );
    }
    return {
      kind: "call",
      txId: v.txId,
      height: v.height,
      actor: v.actor,
      instanceId: v.instanceId,
      objectId: v.objectId,
      role: v.role,
      action: v.action,
      feeMicroNoid: v.feeMicroNoid,
      transferredMicroNoid: v.transferredMicroNoid,
      instanceStatusAfter: v.instanceStatusAfter,
      actorBalanceAfter: v.actorBalanceAfter,
    };
  }
  throw new ChainError("VALIDATION", `unknown receipt kind ${String(v.kind)}`);
}

/** Receipt numbers must be safe integers within the given range. */
function requireReceiptInt(value: number, label: string, minimum = Number.MIN_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new ChainError(
      "VALIDATION",
      `receipt ${label} must be an integer >= ${minimum}, got ${String(value)}`,
    );
  }
  return value;
}

/** Re-exported for convenience: terms-match predicate used by discovery. */
export { instanceMatchesTerms };
