/**
 * Real Parano1d RPC adapter — read-only JSON-RPC 2.0 client for a LOCAL
 * node, with a fail-closed spend guard.
 *
 * What this adapter does:
 *  - talks JSON-RPC 2.0 over HTTP to a Parano1d node (default
 *    http://127.0.0.1:9601, overridable via RUNG_RPC_URL);
 *  - enforces a loopback-only network policy: only loopback hosts
 *    (127.0.0.0/8, ::1, [::1], localhost) may be called unless the caller
 *    sets RUNG_ALLOW_REMOTE_RPC=1 explicitly;
 *  - exposes the paranoid_ namespace read methods getChainInfo, blockCount,
 *    getTx and estimateFee as typed functions;
 *  - validates every response envelope (JSON-RPC 2.0: exactly one of
 *    `result` / `error`, string `jsonrpc`/`id` rules) and surfaces node
 *    errors, timeouts and malformed payloads as typed ChainErrors;
 *  - builds dry-run intent previews (read-only, never signed, never sent):
 *    a funding intent and a close intent with kill-check fee estimates.
 *
 * What this adapter NEVER does:
 *  - it does not sign, spend, fund or broadcast anything. The only
 *    signing-shaped entry point, `buildSpendIntent`, fails closed with
 *    SPEND_DISABLED unless BOTH (a) the explicit environment flag
 *    RUNG_ALLOW_SPEND=1 is set AND (b) the caller passes
 *    `confirmAmountMicroNoid` equal to the intent amount. Even when both
 *    hold, the returned intent is a validated local structure for later
 *    lanes — this adapter has no broadcast method at all, so tests can
 *    never transmit anything.
 *
 * No secrets, no keys, no third-party dependencies: only Node built-ins
 * (node:net for the loopback policy check, node:http for the transport,
 * global fetch where available). Timeouts are enforced per request.
 */
import { isIP } from "node:net";
import { ChainError } from "./errors.ts";
import {
  CLOSE_FEE_MICRONOID,
  estimateFundingFee,
  type MicroNoid,
  type RefundablePaymentTerms,
} from "./adapter.ts";

/** Default local node endpoint (loopback, port 9601). */
export const DEFAULT_RPC_URL = "http://127.0.0.1:9601";

/** Environment variable choosing the node endpoint (must still pass policy). */
export const RPC_URL_ENV = "RUNG_RPC_URL";

/** Environment variable that must be "1" to permit non-loopback endpoints. */
export const ALLOW_REMOTE_RPC_ENV = "RUNG_ALLOW_REMOTE_RPC";

/** Environment variable that must be "1" before any spend intent may be built. */
export const ALLOW_SPEND_ENV = "RUNG_ALLOW_SPEND";

/** JSON-RPC 2.0 protocol version this client speaks. */
const JSONRPC_VERSION = "2.0";

/** Default per-request timeout in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Maximum response body bytes accepted from the node (1 MiB). */
const MAX_RESPONSE_BYTES = 1_048_576;

/** A JSON-RPC 2.0 error object as returned by the node. */
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcEnvelope {
  jsonrpc?: unknown;
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

/**
 * Chain info as returned by `paranoid_getChainInfo` (documented ChainInfo
 * schema). Field names below are the adapter's; `bestBlockHash` is mapped
 * from the node's `best_hash`. `circulatingSupplyMicroNoid` stays a decimal
 * string exactly as the node sends it (u64 aggregates are decimal strings
 * so JSON cannot lose precision).
 */
export interface ChainInfo {
  height: number;
  /** Node field `best_hash` (lowercase hex, no 0x). */
  bestBlockHash: string;
  difficultyTarget: string;
  activeSlotCount: number;
  logSlots: number;
  /** Node field `circulating_supply_micronoid` (decimal string). */
  circulatingSupplyMicroNoid: string;
}

/**
 * A transaction as returned by `paranoid_getTx` (documented TxInfo schema:
 * tx_hash, height, block_hash, tx_position). This is an INDEX POINTER, not
 * a full transaction: amount and fee fields live in other methods
 * (getMempoolEntry for pending, getBlockDetails / wallet receipts for
 * confirmed history), so this adapter does not fabricate them. A TxInfo
 * result always refers to a confirmed, canonical transaction; pending
 * transactions are unknown to getTx (null -> UNKNOWN_INSTANCE).
 */
export interface TxSummary {
  /** Node field `tx_hash` (lowercase hex, no 0x). */
  txHash: string;
  height: number;
  blockHash: string;
  txPosition: number;
}

/** Result of `paranoid_estimateFee` for one funding or closing action. */
export interface FeeEstimate {
  /** Fee floor estimate in microNOID (estimates are not quotes). */
  feeMicroNoid: MicroNoid;
  /** Which kill-check shape the estimate covers. */
  kind: "fund-one" | "close";
}

/**
 * A spend-shaped intent. Built only when the spend guard passes; carrying
 * an intent authorizes nothing — this adapter has no broadcast path.
 */
export interface SpendIntent {
  kind: "fund" | "close";
  /** Recipient / instance address, depending on kind. */
  target: string;
  amountMicroNoid: MicroNoid;
  /** Estimated fee from the kill-check floor, in microNOID. */
  estimatedFeeMicroNoid: MicroNoid;
  /** Local intent id; deterministic, not a chain tx id. */
  intentId: string;
  /** Height the intent was built against (from the node, or 0 offline). */
  builtAtHeight: number;
}

/** Options accepted by every RPC call. */
export interface RpcCallOptions {
  /** Per-call timeout override (ms). */
  timeoutMs?: number;
}

/**
 * Environment reader seam. Production reads process.env; tests inject a
 * plain object. Exists so the spend/remote guards are testable without
 * mutating real process state.
 */
export interface EnvSource {
  get(name: string): string | undefined;
}

/** Adapter configuration. */
export interface Parano1dRpcOptions {
  /** Node endpoint; default DEFAULT_RPC_URL or RUNG_RPC_URL. */
  url?: string;
  /** Per-request timeout (ms); default DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Environment source for the remote/spend flags; default process.env. */
  env?: EnvSource;
  /**
   * Transport seam for tests: replaces node's global fetch. Must return a
   * JSON-RPC 2.0 envelope-shaped object. Tests use this to serve success,
   * RPC error, timeout and malformed-JSON fixtures from a localhost mock.
   */
  fetchImpl?: typeof fetch;
}

/**
 * Is this host allowed by the loopback-only policy?
 *
 * Allowed without any flag: 127.0.0.0/8 (any 127.x.y.z), ::1 (bracketed or
 * bare), IPv4-mapped IPv6 forms whose embedded IPv4 is loopback, and
 * "localhost". Anything else requires the explicit RUNG_ALLOW_REMOTE_RPC=1
 * flag at call time — including other LAN names, .internal suffixes, the
 * unspecified address :: and mapped IPv4 of non-loopback addresses.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (host === "" || host.endsWith(".")) {
    return false;
  }
  // Only the EXACT name "localhost" is accepted: RFC 6761 reserves the
  // whole ".localhost" suffix, but a non-conforming resolver could map
  // foo.localhost to a non-loopback address, and this adapter does not
  // resolve names itself. Literal loopback IPs need no resolver at all.
  if (host === "localhost") {
    return true;
  }
  if (host.startsWith("[")) {
    // Bracketed IPv6 literal, e.g. [::1] or [::ffff:7f00:1] (WHATWG
    // serializes mapped IPv4 in hex, not dotted-decimal).
    if (!host.endsWith("]")) {
      return false;
    }
    const inner = host.slice(1, -1);
    return isLoopbackIpv6Zone(inner);
  }
  if (isIP(host) === 4) {
    return isLoopbackIpv4(host);
  }
  if (isIP(host) === 6) {
    return isLoopbackIpv6Zone(host);
  }
  // Any other hostname (e.g. host.docker.internal, example.internal) is
  // remote by policy even if it might resolve to a local address.
  return false;
}

/** Loopback policy for an IPv6 address (optionally with a %zone suffix). */
function isLoopbackIpv6Zone(zoneful: string): boolean {
  const zone = zoneful.split("%")[0] ?? "";
  if (zone === "::1") {
    return true;
  }
  // IPv4-mapped IPv6 (::ffff:a.b.c.d, or its WHATWG hex form
  // ::ffff:aabb:ccdd) is loopback only when the embedded IPv4 is.
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(zone)?.[1];
  if (dotted !== undefined) {
    return isLoopbackIpv4(dotted);
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(zone);
  if (hex?.[1] !== undefined && hex[2] !== undefined) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    if (Number.isNaN(hi) || Number.isNaN(lo)) {
      return false;
    }
    return isLoopbackIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
  }
  return false;
}

function isLoopbackIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return false;
  }
  for (const part of parts) {
    // Leading zeros are ambiguous between decimal and octal parsing.
    if (part.length > 1 && part[0] === "0") {
      return false;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return false;
    }
  }
  return Number(parts[0]) === 127;
}

/**
 * True when a URL's endpoint may be contacted under the loopback-only
 * policy. Throws ChainError("VALIDATION") for unusable URLs and
 * ChainError("NOT_ALLOWED") for non-loopback endpoints without the flag.
 */
export function assertUrlAllowed(rawUrl: string, allowRemote: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ChainError("VALIDATION", `RPC url is not a valid URL: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ChainError("VALIDATION", `RPC url must be http(s): ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ChainError("VALIDATION", "RPC url must not carry credentials");
  }
  if (!allowRemote && !isLoopbackHost(parsed.hostname)) {
    throw new ChainError(
      "NOT_ALLOWED",
      `RPC endpoint ${JSON.stringify(parsed.hostname)} is not loopback; ` +
        `set ${ALLOW_REMOTE_RPC_ENV}=1 explicitly to allow remote nodes`,
    );
  }
  return parsed;
}

/** Extract and policy-check the endpoint from an env source or a default. */
export function resolveRpcUrl(env: EnvSource): string {
  const raw = env.get(RPC_URL_ENV);
  const url = raw === undefined || raw.trim() === "" ? DEFAULT_RPC_URL : raw.trim();
  const allowRemote = env.get(ALLOW_REMOTE_RPC_ENV) === "1";
  assertUrlAllowed(url, allowRemote);
  return url;
}

/**
 * The Parano1d RPC adapter. Read-only + dry-run intents only; spending
 * fails closed (see the module doc). Every response is validated before it
 * leaves this class.
 */
export class Parano1dRpcAdapter {
  private readonly url: string;
  private readonly env: EnvSource;
  private readonly doFetch: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private intentCounter = 0;

  constructor(options: Parano1dRpcOptions = {}) {
    this.env = options.env ?? {
      get: (name: string) => process.env[name],
    };
    if (options.url === undefined) {
      this.url = resolveRpcUrl(this.env);
    } else {
      const allowRemote = this.env.get(ALLOW_REMOTE_RPC_ENV) === "1";
      assertUrlAllowed(options.url, allowRemote);
      this.url = options.url;
    }
    this.defaultTimeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
    if (!Number.isSafeInteger(this.defaultTimeoutMs) || this.defaultTimeoutMs <= 0 || this.defaultTimeoutMs > MAX_TIMEOUT_MS) {
      throw new ChainError("VALIDATION", `timeoutMs must be a positive integer <= ${MAX_TIMEOUT_MS}`);
    }
    this.doFetch = options.fetchImpl ?? fetch;
  }

  /** The validated endpoint this adapter talks to. */
  get endpoint(): string {
    return this.url;
  }

  // ------------------------------------------------------------ read methods

  /**
   * `paranoid_getChainInfo` — the documented ChainInfo schema: height,
   * best_hash, difficulty_target, active_slot_count, log_slots and
   * circulating_supply_micronoid (decimal string). `best_hash` is mapped
   * to `bestBlockHash`.
   */
  async getChainInfo(options: RpcCallOptions = {}): Promise<ChainInfo> {
    const result = await this.call("paranoid_getChainInfo", [], options);
    if (typeof result !== "object" || result === null) {
      throw new ChainError("RPC_MALFORMED", "getChainInfo: result must be an object");
    }
    const r = result as Record<string, unknown>;
    if (typeof r.height !== "number" || !Number.isSafeInteger(r.height) || r.height < 0) {
      throw new ChainError("RPC_MALFORMED", "getChainInfo: height must be a non-negative integer");
    }
    if (typeof r.best_hash !== "string" || !isCanonicalHash(r.best_hash)) {
      throw new ChainError("RPC_MALFORMED", "getChainInfo: best_hash must be lowercase hex without 0x");
    }
    if (typeof r.difficulty_target !== "string" || r.difficulty_target.length === 0) {
      throw new ChainError("RPC_MALFORMED", "getChainInfo: difficulty_target must be a non-empty string");
    }
    if (typeof r.active_slot_count !== "number" || !Number.isSafeInteger(r.active_slot_count) || r.active_slot_count < 0) {
      throw new ChainError("RPC_MALFORMED", "getChainInfo: active_slot_count must be a non-negative integer");
    }
    if (
      typeof r.log_slots !== "number" ||
      !Number.isSafeInteger(r.log_slots) ||
      r.log_slots < 0 ||
      r.log_slots > MAX_U32
    ) {
      throw new ChainError("RPC_MALFORMED", "getChainInfo: log_slots must be a u32");
    }
    if (
      typeof r.circulating_supply_micronoid !== "string" ||
      !isDecimalU64String(r.circulating_supply_micronoid)
    ) {
      throw new ChainError(
        "RPC_MALFORMED",
        "getChainInfo: circulating_supply_micronoid must be a decimal u64 string",
      );
    }
    return {
      height: r.height,
      bestBlockHash: r.best_hash,
      difficultyTarget: r.difficulty_target,
      activeSlotCount: r.active_slot_count,
      logSlots: r.log_slots,
      circulatingSupplyMicroNoid: r.circulating_supply_micronoid,
    };
  }

  /** `paranoid_blockCount` — current block height as a non-negative integer. */
  async blockCount(options: RpcCallOptions = {}): Promise<number> {
    const result = await this.call("paranoid_blockCount", [], options);
    if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
      throw new ChainError("RPC_MALFORMED", "blockCount: result must be a non-negative integer");
    }
    return result;
  }

  /**
   * `paranoid_getTx` — the documented TxInfo schema (tx_hash, height,
   * block_hash, tx_position) for a CONFIRMED transaction, or null. The
   * returned `tx_hash` must match the requested txid (both are normalized
   * to the node's documented canonical form — lowercase hex without 0x —
   * so a display form like "0xDEADBEEF" still matches). Pending
   * transactions are not in getTx's index: null maps to
   * UNKNOWN_INSTANCE, and callers needing mempool data use
   * getMempoolEntry (not exposed here).
   */
  async getTx(txId: string, options: RpcCallOptions = {}): Promise<TxSummary> {
    if (typeof txId !== "string" || txId.length === 0 || txId.trim().length === 0) {
      throw new ChainError("VALIDATION", "txId must be a non-empty string");
    }
    // The node documents ids as lowercase hex WITHOUT 0x, so the canonical
    // form is sent on the wire; display forms ("0x…", uppercase) are
    // normalized here rather than relying on undocumented node tolerance.
    const canonicalId = normalizeTxId(txId);
    const result = await this.call("paranoid_getTx", [canonicalId], options);
    if (result === null) {
      // Unknown/pruned tx: the node answers null; surface it as not-found
      // rather than fabricating a summary.
      throw new ChainError("UNKNOWN_INSTANCE", `tx ${txId} is unknown to this node`);
    }
    if (typeof result !== "object" || result === null) {
      throw new ChainError("RPC_MALFORMED", "getTx: result must be an object or null");
    }
    const r = result as Record<string, unknown>;
    if (typeof r.tx_hash !== "string" || !isCanonicalHash(r.tx_hash)) {
      throw new ChainError("RPC_MALFORMED", "getTx: tx_hash must be lowercase hex without 0x");
    }
    if (typeof r.height !== "number" || !Number.isSafeInteger(r.height) || r.height < 0) {
      throw new ChainError("RPC_MALFORMED", "getTx: height must be a non-negative integer");
    }
    if (typeof r.block_hash !== "string" || !isCanonicalHash(r.block_hash)) {
      throw new ChainError("RPC_MALFORMED", "getTx: block_hash must be lowercase hex without 0x");
    }
    if (
      typeof r.tx_position !== "number" ||
      !Number.isSafeInteger(r.tx_position) ||
      r.tx_position < 0 ||
      r.tx_position > MAX_U32
    ) {
      throw new ChainError("RPC_MALFORMED", "getTx: tx_position must be a u32");
    }
    if (!sameTxId(r.tx_hash, txId)) {
      throw new ChainError(
        "RPC_MALFORMED",
        `getTx: returned tx_hash ${JSON.stringify(r.tx_hash)} does not match the requested txid ${JSON.stringify(txId)}`,
      );
    }
    return { txHash: r.tx_hash, height: r.height, blockHash: r.block_hash, txPosition: r.tx_position };
  }

  /**
   * `paranoid_estimateFee` — the node's own minimum fee in μNOID for a
   * transaction with `nOutputs` outputs (documented positional parameter
   * `n_outputs: u32`, "assuming one input"). Funding N instances in one tx
   * produces N+1 outputs (instances + change), so pass `instanceCount + 1`.
   * Validated as a non-negative integer; estimates are not quotes.
   */
  async estimateFundFee(instanceCount: number, options: RpcCallOptions = {}): Promise<MicroNoid> {
    if (!Number.isSafeInteger(instanceCount) || instanceCount < 1) {
      throw new ChainError("VALIDATION", "instanceCount must be a positive integer");
    }
    // The wire parameter is n_outputs = instanceCount + 1 and the node
    // documents it as u32; reject before the sum could overflow that range.
    if (instanceCount + 1 > MAX_U32) {
      throw new ChainError("VALIDATION", `instanceCount must be at most ${MAX_U32 - 1} (n_outputs is a u32)`);
    }
    const result = await this.call("paranoid_estimateFee", [instanceCount + 1], options);
    return requireFeeResult(result, "estimateFee");
  }

  /**
   * `paranoid_estimateFeeDetailed` — the node's own fee estimate for a
   * close (1 input, 1 output) in μNOID. The documented close shape is one
   * input and one output; the estimator takes positional
   * `[n_inputs: u32, n_outputs: u32]`. The documented FeeEstimate object's
   * top-level `fee_micronoid` is returned; estimates are not quotes.
   */
  async estimateCloseFeeRpc(options: RpcCallOptions = {}): Promise<MicroNoid> {
    const result = await this.call("paranoid_estimateFeeDetailed", [1, 1], options);
    if (typeof result !== "object" || result === null) {
      throw new ChainError("RPC_MALFORMED", "estimateFeeDetailed: result must be an object");
    }
    const r = result as Record<string, unknown>;
    if (typeof r.fee_micronoid !== "number" || !Number.isSafeInteger(r.fee_micronoid) || r.fee_micronoid < 0) {
      throw new ChainError("RPC_MALFORMED", "estimateFeeDetailed: fee_micronoid must be a non-negative integer");
    }
    return r.fee_micronoid;
  }

  // -------------------------------------------------------- dry-run intents

  /**
   * Dry-run intent preview: what funding one rung of `terms` would cost and
   * look like. READ-ONLY — builds and validates the intent locally, hits
   * the node only for the current height (best effort; offline falls back
   * to 0), never signs and never transmits. There is no broadcast method
   * on this class.
   */
  async previewFundIntent(
    terms: RefundablePaymentTerms,
    options: RpcCallOptions = {},
  ): Promise<SpendIntent> {
    if (typeof terms !== "object" || terms === null) {
      throw new ChainError("VALIDATION", "terms must be an object");
    }
    if (!Number.isSafeInteger(terms.amountMicroNoid) || terms.amountMicroNoid < 1) {
      throw new ChainError("VALIDATION", "terms.amountMicroNoid must be a positive integer");
    }
    if (typeof terms.payee !== "string" || terms.payee.length === 0 || terms.payee.trim().length === 0) {
      throw new ChainError("VALIDATION", "terms.payee must be a non-empty string");
    }
    const fee = estimateFundingFee(1);
    return this.buildIntent(
      { kind: "fund", target: terms.payee, amountMicroNoid: terms.amountMicroNoid, estimatedFeeMicroNoid: fee },
      options,
    );
  }

  /**
   * Dry-run intent preview: what closing (collect or recover) an instance
   * would cost. READ-ONLY — same guarantees as {@link previewFundIntent}.
   */
  async previewCloseIntent(
    instanceId: string,
    amountMicroNoid: MicroNoid,
    options: RpcCallOptions = {},
  ): Promise<SpendIntent> {
    if (typeof instanceId !== "string" || instanceId.length === 0 || instanceId.trim().length === 0) {
      throw new ChainError("VALIDATION", "instanceId must be a non-empty string");
    }
    if (!Number.isSafeInteger(amountMicroNoid) || amountMicroNoid < 1) {
      throw new ChainError("VALIDATION", "amountMicroNoid must be a positive integer");
    }
    return this.buildIntent(
      {
        kind: "close",
        target: instanceId,
        amountMicroNoid,
        estimatedFeeMicroNoid: CLOSE_FEE_MICRONOID,
      },
      options,
    );
  }

  private async buildIntent(
    shape: { kind: "fund" | "close"; target: string; amountMicroNoid: MicroNoid; estimatedFeeMicroNoid: MicroNoid },
    options: RpcCallOptions,
  ): Promise<SpendIntent> {
    let height = 0;
    try {
      height = await this.blockCount(options);
    } catch (err) {
      // Best effort only: an intent preview must work offline too. But a
      // caller mistake (bad timeoutMs etc.) is not "offline" — it must not
      // be swallowed into a silent height-0 fallback.
      if (err instanceof ChainError && err.code === "VALIDATION") {
        throw err;
      }
      height = 0;
    }
    this.intentCounter += 1;
    return {
      kind: shape.kind,
      target: shape.target,
      amountMicroNoid: shape.amountMicroNoid,
      estimatedFeeMicroNoid: shape.estimatedFeeMicroNoid,
      intentId: `intent-${String(this.intentCounter).padStart(6, "0")}`,
      builtAtHeight: height,
    };
  }

  // ----------------------------------------------------------- spend guard

  /**
   * The ONLY signing-shaped entry point, and even this never signs or
   * broadcasts: it validates and returns a local intent structure.
   *
   * Fails closed with SPEND_DISABLED unless BOTH:
   *  1. the environment flag RUNG_ALLOW_SPEND is exactly "1"; and
   *  2. `confirmAmountMicroNoid` is a safe integer equal to
   *     `amountMicroNoid` (an explicit exact-amount confirmation).
   *
   * The returned intent is a plain object; nothing is transmitted, and no
   * method on this class can transmit anything.
   */
  buildSpendIntent(input: {
    kind: "fund" | "close";
    target: string;
    amountMicroNoid: MicroNoid;
    confirmAmountMicroNoid?: MicroNoid;
    height?: number;
  }): SpendIntent {
    const { kind, target, amountMicroNoid } = input;
    if (kind !== "fund" && kind !== "close") {
      throw new ChainError("VALIDATION", "kind must be 'fund' or 'close'");
    }
    if (typeof target !== "string" || target.length === 0 || target.trim().length === 0) {
      throw new ChainError("VALIDATION", "target must be a non-empty string");
    }
    if (!Number.isSafeInteger(amountMicroNoid) || amountMicroNoid < 1) {
      throw new ChainError("VALIDATION", "amountMicroNoid must be a positive integer");
    }
    if (this.env.get(ALLOW_SPEND_ENV) !== "1") {
      throw new ChainError(
        "SPEND_DISABLED",
        `spending is disabled: set ${ALLOW_SPEND_ENV}=1 explicitly and pass ` +
          "confirmAmountMicroNoid equal to amountMicroNoid to build a spend intent",
      );
    }
    if (input.confirmAmountMicroNoid !== amountMicroNoid) {
      throw new ChainError(
        "SPEND_DISABLED",
        `spend confirmation mismatch: confirmAmountMicroNoid ${String(input.confirmAmountMicroNoid)} ` +
          `does not equal amountMicroNoid ${String(amountMicroNoid)}`,
      );
    }
    let builtAtHeight = 0;
    if (input.height !== undefined) {
      if (!Number.isSafeInteger(input.height) || input.height < 0) {
        throw new ChainError("VALIDATION", "height must be a non-negative integer");
      }
      builtAtHeight = input.height;
    }
    this.intentCounter += 1;
    return {
      kind,
      target,
      amountMicroNoid,
      estimatedFeeMicroNoid: kind === "fund" ? estimateFundingFee(1) : CLOSE_FEE_MICRONOID,
      intentId: `intent-${String(this.intentCounter).padStart(6, "0")}`,
      builtAtHeight,
    };
  }

  // -------------------------------------------------------------- transport

  /**
   * One JSON-RPC 2.0 request/response round trip with envelope validation.
   * Node errors surface as RPC_ERROR, transport/timeout failures as
   * RPC_TIMEOUT, and non-conforming payloads as RPC_MALFORMED.
   *
   * Read-only guarantee: `method` must be one of the documented READ-ONLY
   * paranoid_ methods this adapter knows (and none of them can mutate
   * state — no wallet send, no submission, no node control). Anything else
   * is rejected locally with NOT_ALLOWED before any network object is
   * touched, so this class cannot be used as a generic dispatcher to a
   * state-changing method even when spend is disabled.
   */
  async call(method: string, params: readonly unknown[], options: RpcCallOptions = {}): Promise<unknown> {
    if (typeof method !== "string" || method.length === 0) {
      throw new ChainError("VALIDATION", "method must be a non-empty string");
    }
    if (!READ_ONLY_METHODS.has(method)) {
      throw new ChainError(
        "NOT_ALLOWED",
        `method ${JSON.stringify(method)} is not a known read-only paranoid_ method; ` +
          "this adapter is read-only and cannot dispatch state-changing RPCs",
      );
    }
    const timeoutMs = options.timeoutMs === undefined ? this.defaultTimeoutMs : options.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new ChainError("VALIDATION", `timeoutMs must be a positive integer <= ${MAX_TIMEOUT_MS}`);
    }
    const id = nextRequestId();
    const body = JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, method, params });

    // Re-check the loopback-only policy NOW, against the CURRENT env: the
    // flag may have been cleared since construction, and the documented
    // policy requires the flag at call time, not just once at setup.
    const allowRemoteNow = this.env.get(ALLOW_REMOTE_RPC_ENV) === "1";
    assertUrlAllowed(this.url, allowRemoteNow);

    // One deadline for the WHOLE request (headers + body), enforced by the
    // AbortController: when it expires the fetch, its socket AND the body
    // stream are all torn down — a late response or a drip-feeding body can
    // never outlive the caller's budget. The timer is cleared on EVERY exit
    // path below (including a fetch rejection), so a failed offline request
    // cannot leave a pending timer behind.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.doFetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          // Node rejects dup headers and we never want to follow redirects
          // across hosts on a policy-checked endpoint.
          redirect: "error",
          signal: controller.signal,
        });
      } catch (err) {
        if (err instanceof ChainError) {
          throw err;
        }
        throw new ChainError(
          "RPC_TIMEOUT",
          `RPC request for ${method} failed or timed out after ${timeoutMs}ms: ${describeError(err)}`,
        );
      }

      // The timer stays live through the body read: aborting the signal
      // errors the body stream mid-read, so the one deadline covers headers
      // plus body with no fresh budget for the body phase.
      const text = await readBodyWithTimeout(response, method);

      // HTTP status first (the node's own client guidance: "test HTTP
      // status before decoding JSON"). A failed HTTP response carrying a
      // RESULT envelope is a proxy/gateway artifact, not an answer: reject
      // it as RPC_MALFORMED instead of returning a value the node did not
      // produce. A valid JSON-RPC ERROR envelope is still honored.
      if (!response.ok) {
        let parsedStatus: unknown;
        try {
          parsedStatus = JSON.parse(text);
        } catch {
          throw new ChainError("RPC_MALFORMED", `RPC response for ${method} is not valid JSON (HTTP ${response.status})`);
        }
        const errEnvelope =
          typeof parsedStatus === "object" && parsedStatus !== null && !Array.isArray(parsedStatus)
            ? (parsedStatus as JsonRpcEnvelope)
            : undefined;
        const isPlainErrorEnvelope =
          errEnvelope !== undefined &&
          errEnvelope.jsonrpc === JSONRPC_VERSION &&
          "error" in errEnvelope &&
          !("result" in errEnvelope);
        if (!isPlainErrorEnvelope) {
          throw new ChainError(
            "RPC_MALFORMED",
            `RPC endpoint answered HTTP ${response.status} with a result envelope; refusing it as a success`,
          );
        }
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ChainError("RPC_MALFORMED", `RPC response for ${method} is not valid JSON`);
      }
      return this.parseEnvelope(parsed, id, method);
    } finally {
      // Cleared on every exit path, so no stale deadline timer can keep the
      // process alive after a request has already failed or completed.
      clearTimeout(timer);
    }
  }

  /**
   * Validate a parsed JSON-RPC 2.0 response envelope against the request
   * id, then return `result` or throw RPC_ERROR with the node's code and
   * message. Batch responses and notifications are malformed here.
   */
  private parseEnvelope(parsed: unknown, id: number, method: string): unknown {
    if (Array.isArray(parsed)) {
      throw new ChainError("RPC_MALFORMED", `RPC response for ${method} is a batch; single responses are required`);
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new ChainError("RPC_MALFORMED", `RPC response for ${method} is not an object`);
    }
    const env = parsed as JsonRpcEnvelope;
    if (env.jsonrpc !== JSONRPC_VERSION) {
      throw new ChainError("RPC_MALFORMED", `RPC response for ${method} has jsonrpc ${String(env.jsonrpc)}, expected "2.0"`);
    }
    if (env.id !== id) {
      throw new ChainError("RPC_MALFORMED", `RPC response for ${method} has id ${String(env.id)}, expected ${id}`);
    }
    const hasResult = "result" in env;
    const hasError = "error" in env;
    if (hasResult === hasError) {
      throw new ChainError(
        "RPC_MALFORMED",
        `RPC response for ${method} must have exactly one of result/error`,
      );
    }
    if (hasError) {
      const err = env.error;
      if (typeof err !== "object" || err === null) {
        throw new ChainError("RPC_MALFORMED", `RPC response for ${method} has a non-object error`);
      }
      const e = err as Record<string, unknown>;
      if (typeof e.code !== "number" || !Number.isSafeInteger(e.code)) {
        throw new ChainError("RPC_MALFORMED", `RPC response for ${method} has an error without an integer code`);
      }
      if (typeof e.message !== "string") {
        throw new ChainError("RPC_MALFORMED", `RPC response for ${method} has an error without a message`);
      }
      throw new ChainError(
        "RPC_ERROR",
        `RPC error ${e.code} from ${method}: ${e.message}`,
      );
    }
    return env.result;
  }
}

/** One shared monotonic request id counter (process-wide). */
let requestCounter = 0;
function nextRequestId(): number {
  requestCounter = (requestCounter + 1) % Number.MAX_SAFE_INTEGER;
  return requestCounter;
}

function requireFeeResult(result: unknown, method: string): MicroNoid {
  if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
    throw new ChainError("RPC_MALFORMED", `${method}: result must be a non-negative integer`);
  }
  return result;
}

/**
 * Do two transaction ids name the same transaction? Both sides are
 * normalized to the node's documented canonical form (lowercase hex
 * without 0x) before comparison.
 */
function normalizeTxId(txId: string): string {
  const lower = txId.toLowerCase();
  return lower.startsWith("0x") ? lower.slice(2) : lower;
}

/**
 * Is this a hash in the node's canonical form? The published contract says
 * hashes are lowercase hexadecimal WITHOUT a 0x prefix; anything else
 * (uppercase hex, 0x/0X prefix, non-hex characters, empty) is malformed.
 */
const CANONICAL_HASH_RE = /^[0-9a-f]+$/;
function isCanonicalHash(value: string): boolean {
  return value.length > 0 && CANONICAL_HASH_RE.test(value);
}

/**
 * Is this string a decimal u64 (0 .. 2^64-1) with no leading-plus, sign,
 * fraction or exponent? Checked without Number conversion so the exact
 * precision the node promises is preserved. Leading zeros are tolerated
 * (they are still decimal digits), as is the empty-exponent-free form.
 */
const DECIMAL_U64_RE = /^\d+$/;
const U64_MAX = "18446744073709551615";
function isDecimalU64String(value: string): boolean {
  if (!DECIMAL_U64_RE.test(value)) {
    return false;
  }
  const trimmed = value.replace(/^0+(?=\d)/, "");
  if (trimmed.length < U64_MAX.length) {
    return true;
  }
  if (trimmed.length > U64_MAX.length) {
    return false;
  }
  return trimmed <= U64_MAX; // same length: lexicographic order is numeric order
}

function sameTxId(returned: string, requested: string): boolean {
  return normalizeTxId(returned) === normalizeTxId(requested);
}

/** Maximum accepted timeout: Node timers clamp above 2^31-1 ms to 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Maximum value of a documented u32 wire parameter. */
const MAX_U32 = 4_294_967_295;

/**
 * The documented read-only paranoid_ methods this adapter may dispatch.
 * Deliberately excludes every state-changing namespace member: wallet
 * sends/consolidation, submitTxIntent, submitBlock, node control, mining,
 * object funding/closing (walletFundObject/walletCallObject) and anything
 * else that could move funds or mutate node state.
 */
const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  "paranoid_getChainInfo",
  "paranoid_blockCount",
  "paranoid_getTx",
  "paranoid_getMempoolEntry",
  "paranoid_estimateFee",
  "paranoid_estimateFeeDetailed",
]);

/**
 * Read the response body under the caller's abort deadline and a size cap.
 *
 * The deadline itself lives in the request's AbortController (one deadline
 * for headers + body): when it expires, the aborted signal errors the body
 * stream mid-read, so a stalled or endless drip-feed can never outlive the
 * caller's budget. This function only enforces the SIZE cap (RPC_MALFORMED)
 * and maps read failures to RPC_TIMEOUT.
 */
async function readBodyWithTimeout(response: Response, method: string): Promise<string> {
  const reader = response.body?.getReader() ?? null;
  if (reader === null) {
    // No streaming body available: fall back to the buffered text() read,
    // which the same abort signal tears down at the deadline.
    try {
      return await response.text();
    } catch (err) {
      throw new ChainError("RPC_TIMEOUT", `RPC response for ${method} failed: ${describeError(err)}`);
    }
  }

  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) {
        throw new ChainError("RPC_MALFORMED", `RPC response for ${method} exceeds ${MAX_RESPONSE_BYTES} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (err) {
    if (err instanceof ChainError) {
      throw err;
    }
    throw new ChainError("RPC_TIMEOUT", `RPC response for ${method} failed: ${describeError(err)}`);
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
