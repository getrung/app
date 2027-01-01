/**
 * Append-only, hash-chained audit log (JSONL).
 *
 * Each line is one JSON entry:
 *   { seq, ts, kind, actor, action, subject?, prev, hash }
 * where hash = SHA-256 over the canonical JSON of the entry WITHOUT the
 * hash field, and prev is the previous entry's hash ("genesis" for the
 * first entry). Verifying recomputes the whole chain; any edit to any
 * field of any entry breaks the chain from that entry onward, and a
 * deleted entry breaks the sequence numbering.
 *
 * The writer is a pure state machine over entries: persistence is the
 * caller's job (append the serialized line to a file). This keeps the
 * package free of fs/network access and makes tamper detection testable
 * in memory.
 *
 * Canonicalization: sorted keys, recursive, undefined values dropped — the
 * same scheme packages/chain uses for receipt export, so the chain digest
 * is stable across processes.
 */
import { createHash } from "node:crypto";
import { OpsError } from "./errors.ts";
import { isValidIsoUtc, requireIsoUtc } from "./timestamp.ts";

/** First entry's prev value. */
export const GENESIS_PREV = "genesis";

/** The actor/action strings are opaque; kind is a small closed set. */
export type AuditKind = "lifecycle" | "access" | "config" | "security";

export interface AuditEntry {
  /** Monotonic sequence number, starting at 1. */
  seq: number;
  /** ISO-8601 UTC timestamp supplied by the caller (deterministic tests). */
  ts: string;
  kind: AuditKind;
  /** Who performed the action (address, service name, "system"). */
  actor: string;
  /** What was done (dot.separated verb). */
  action: string;
  /** What it was done to (id, path, config key). */
  subject?: string;
  /** Outcome of the action. */
  outcome: "ok" | "denied" | "error";
  /** Previous entry's hash, or GENESIS_PREV. */
  prev: string;
  /** SHA-256 hex digest over the canonical entry without `hash`. */
  hash: string;
}

/** Input for one new entry (everything but seq/prev/hash). */
export interface AuditEventInput {
  readonly ts: string;
  readonly kind: AuditKind;
  readonly actor: string;
  readonly action: string;
  readonly subject?: string;
  readonly outcome: "ok" | "denied" | "error";
}

export interface AuditWriterState {
  /** Number of entries written so far. */
  readonly length: number;
  /** Last entry's hash, or GENESIS_PREV when empty. */
  readonly head: string;
}

/** Canonical JSON: sorted keys, recursion, undefined dropped. */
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

const KINDS: readonly AuditKind[] = ["lifecycle", "access", "config", "security"];
const OUTCOMES: readonly AuditEntry["outcome"][] = ["ok", "denied", "error"];

function validateEvent(input: AuditEventInput): void {
  if (input === null || typeof input !== "object") {
    throw new OpsError("AUDIT_BAD_ENTRY", "audit event must be an object");
  }
  // Calendar-valid, not just shape-valid: "2027-99-99T25:61:61Z" matches
  // the shape but would not survive a Date round-trip downstream.
  requireIsoUtc(input.ts, "AUDIT_BAD_ENTRY", "audit event ts");
  if (!KINDS.includes(input.kind)) {
    throw new OpsError("AUDIT_BAD_ENTRY", `audit event kind must be one of ${KINDS.join(", ")}`);
  }
  if (typeof input.actor !== "string" || input.actor.length === 0 || input.actor.length > 128) {
    throw new OpsError("AUDIT_BAD_ENTRY", "audit event actor must be a non-empty string of at most 128 chars");
  }
  if (typeof input.action !== "string" || input.action.length === 0 || input.action.length > 128) {
    throw new OpsError("AUDIT_BAD_ENTRY", "audit event action must be a non-empty string of at most 128 chars");
  }
  if (input.subject !== undefined && (typeof input.subject !== "string" || input.subject.length > 256)) {
    throw new OpsError("AUDIT_BAD_ENTRY", "audit event subject must be a string of at most 256 chars");
  }
  if (!OUTCOMES.includes(input.outcome)) {
    throw new OpsError("AUDIT_BAD_ENTRY", `audit event outcome must be one of ${OUTCOMES.join(", ")}`);
  }
}

/**
 * The append-only writer. Holds entries in memory; the caller serializes
 * via {@link AuditWriter.serializeLine} and appends to durable storage.
 * The head hash after N entries depends only on the entry contents, so two
 * writers fed the same events produce identical chains (deterministic).
 */
export class AuditWriter {
  private readonly entries: AuditEntry[] = [];
  private head: string = GENESIS_PREV;

  /** Append one event; returns the sealed entry. */
  append(event: AuditEventInput): AuditEntry {
    validateEvent(event);
    const seq = this.entries.length + 1;
    const withoutHash = {
      seq,
      ts: event.ts,
      kind: event.kind,
      actor: event.actor,
      action: event.action,
      ...(event.subject !== undefined ? { subject: event.subject } : {}),
      outcome: event.outcome,
      prev: this.head,
    };
    const hash = sha256Hex(canonicalJson(withoutHash));
    // The STORED entry is frozen before the hash is committed to the chain,
    // so a caller mutating the returned reference cannot desynchronize the
    // stored entry from its own digest (that would corrupt the chain's
    // verifiability without any file tampering at all).
    const entry: AuditEntry = Object.freeze({ ...withoutHash, hash });
    this.entries.push(entry);
    this.head = hash;
    return entry;
  }

  /** Current chain state. */
  state(): AuditWriterState {
    return { length: this.entries.length, head: this.head };
  }

  /** All entries (a copy of the array; entries are frozen at append time). */
  all(): readonly AuditEntry[] {
    return [...this.entries];
  }

  /** Serialize one entry as a JSONL line (single line, no trailing newline). */
  serializeLine(entry: AuditEntry): string {
    return canonicalJson(entry);
  }
}

/** Verdict of a full chain verification. */
export interface AuditVerification {
  readonly valid: boolean;
  /** Number of entries checked before the first failure. */
  readonly entriesChecked: number;
  /** null when valid. */
  readonly code: "AUDIT_BAD_ENTRY" | "AUDIT_CHAIN_BROKEN" | null;
  /** null when valid; says which entry (1-based seq) and why. */
  readonly message: string | null;
}

/** Recompute and check a full chain from parsed JSONL entries. */
export function verifyAuditChain(entries: readonly unknown[]): AuditVerification {
  let prev = GENESIS_PREV;
  let checked = 0;
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        valid: false,
        entriesChecked: checked,
        code: "AUDIT_BAD_ENTRY",
        message: `entry ${i + 1} is not an object`,
      };
    }
    const entry = raw as Record<string, unknown>;
    // subject is optional but, when present, must be a string of sane
    // length: a typed subject flows into the digest recompute below, and a
    // Symbol.toPrimitive-style object could throw inside the hash step.
    if (
      entry.subject !== undefined &&
      (typeof entry.subject !== "string" ||
        (entry.subject as string).length === 0 ||
        (entry.subject as string).length > 256)
    ) {
      return {
        valid: false,
        entriesChecked: checked,
        code: "AUDIT_BAD_ENTRY",
        message: `entry ${i + 1} subject must be a string of at most 256 chars`,
      };
    }
    const expectedKeys = ["seq", "ts", "kind", "actor", "action", "outcome", "prev", "hash"];
    for (const key of expectedKeys) {
      if (typeof entry[key] !== "string" && key !== "seq") {
        return {
          valid: false,
          entriesChecked: checked,
          code: "AUDIT_BAD_ENTRY",
          message: `entry ${i + 1} missing or malformed field: ${key}`,
        };
      }
    }
    if (typeof entry.seq !== "number" || !Number.isSafeInteger(entry.seq) || entry.seq !== i + 1) {
      return {
        valid: false,
        entriesChecked: checked,
        code: "AUDIT_CHAIN_BROKEN",
        message: `entry ${i + 1} has seq ${String(entry.seq)}, expected ${i + 1} (gap or reorder)`,
      };
    }
    if (!isValidIsoUtc(entry.ts)) {
      return {
        valid: false,
        entriesChecked: checked,
        code: "AUDIT_BAD_ENTRY",
        message: `entry ${i + 1} ts is not a calendar-valid ISO-8601 UTC timestamp`,
      };
    }
    if (!KINDS.includes(entry.kind as AuditKind)) {
      return {
        valid: false,
        entriesChecked: checked,
        code: "AUDIT_BAD_ENTRY",
        message: `entry ${i + 1} kind is not one of ${KINDS.join(", ")}`,
      };
    }
    if (!OUTCOMES.includes(entry.outcome as AuditEntry["outcome"])) {
      return {
        valid: false,
        entriesChecked: checked,
        code: "AUDIT_BAD_ENTRY",
        message: `entry ${i + 1} outcome is not one of ${OUTCOMES.join(", ")}`,
      };
    }
    if (entry.prev !== prev) {
      return {
        valid: false,
        entriesChecked: checked,
        code: "AUDIT_CHAIN_BROKEN",
        message: `entry ${i + 1} prev does not match the previous hash (chain broken at ${i + 1})`,
      };
    }
    const recompute = {
      seq: entry.seq,
      ts: entry.ts,
      kind: entry.kind,
      actor: entry.actor,
      action: entry.action,
      ...(entry.subject !== undefined ? { subject: entry.subject } : {}),
      outcome: entry.outcome,
      prev: entry.prev,
    };
    const recomputed = sha256Hex(canonicalJson(recompute));
    if (entry.hash !== recomputed) {
      return {
        valid: false,
        entriesChecked: checked,
        code: "AUDIT_CHAIN_BROKEN",
        message: `entry ${i + 1} hash mismatch (entry was modified after sealing)`,
      };
    }
    prev = entry.hash as string;
    checked += 1;
  }
  return { valid: true, entriesChecked: checked, code: null, message: null };
}

/** Parse a JSONL audit file (one JSON object per line) into entries. */
export function parseAuditJsonl(text: string): { entries: unknown[]; error: string | null } {
  const entries: unknown[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") {
      continue;
    }
    try {
      entries.push(JSON.parse(line));
    } catch {
      return { entries, error: `line ${i + 1} is not valid JSON` };
    }
  }
  return { entries, error: null };
}
