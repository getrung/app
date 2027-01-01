/**
 * Audit log tests: append/serialize round-trip, full-chain verification,
 * and tamper detection (field edit, hash edit, deletion, reorder).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  AuditWriter,
  GENESIS_PREV,
  canonicalJson,
  parseAuditJsonl,
  verifyAuditChain,
  type AuditEntry,
} from "../src/audit.ts";
import { OpsError } from "../src/errors.ts";

const T0 = "2027-01-01T00:00:00Z";

function writerWithTwoEntries(): { w: AuditWriter; e1: AuditEntry; e2: AuditEntry } {
  const w = new AuditWriter();
  const e1 = w.append({ ts: T0, kind: "lifecycle", actor: "owner", action: "ladder.fund", outcome: "ok", subject: "ladder-1" });
  const e2 = w.append({ ts: T0, kind: "access", actor: "heir", action: "rung.recover", outcome: "ok", subject: "rung-2" });
  return { w, e1, e2 };
}

test("writer seals entries with sequence, prev linkage and hash", () => {
  const { w, e1, e2 } = writerWithTwoEntries();
  assert.equal(e1.seq, 1);
  assert.equal(e1.prev, GENESIS_PREV);
  assert.equal(e2.seq, 2);
  assert.equal(e2.prev, e1.hash);
  assert.match(e1.hash, /^[0-9a-f]{64}$/);
  const state = w.state();
  assert.equal(state.length, 2);
  assert.equal(state.head, e2.hash);
  assert.deepEqual(JSON.parse(w.serializeLine(e2)), e2);
});

test("same events produce an identical chain on a fresh writer (determinism)", () => {
  const build = (): string => {
    const w = new AuditWriter();
    w.append({ ts: T0, kind: "config", actor: "system", action: "config.load", outcome: "ok" });
    w.append({ ts: T0, kind: "security", actor: "api", action: "cors.deny", outcome: "denied", subject: "*" });
    return w.all().map((e) => w.serializeLine(e)).join("\n");
  };
  assert.equal(build(), build());
});

test("append validates every field and throws typed AUDIT_BAD_ENTRY", () => {
  const w = new AuditWriter();
  const bad: Array<Record<string, unknown>> = [
    { ts: "not-a-date", kind: "lifecycle", actor: "a", action: "x", outcome: "ok" },
    { ts: T0, kind: "nope", actor: "a", action: "x", outcome: "ok" },
    { ts: T0, kind: "lifecycle", actor: "", action: "x", outcome: "ok" },
    { ts: T0, kind: "lifecycle", actor: "a", action: "", outcome: "ok" },
    { ts: T0, kind: "lifecycle", actor: "a", action: "x", outcome: "maybe" },
    { ts: T0, kind: "lifecycle", actor: "a", action: "x", outcome: "ok", subject: 42 },
  ];
  for (const b of bad) {
    assert.throws(() => w.append(b as never), OpsError);
  }
  assert.equal(w.state().length, 0, "nothing appended after failures");
});

test("verifyAuditChain accepts a genuine chain", () => {
  const { w } = writerWithTwoEntries();
  const parsed = parseAuditJsonl(w.all().map((e) => w.serializeLine(e)).join("\n"));
  assert.equal(parsed.error, null);
  const verdict = verifyAuditChain(parsed.entries);
  assert.deepEqual(verdict, { valid: true, entriesChecked: 2, code: null, message: null });
});

test("tamper detection: editing any payload field breaks the hash", () => {
  const { w, e1, e2 } = writerWithTwoEntries();
  const forged = { ...e2, outcome: "denied" };
  const verdict = verifyAuditChain([e1, forged]);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.code, "AUDIT_CHAIN_BROKEN");
  assert.match(verdict.message!, /entry 2 hash mismatch/);
});

test("tamper detection: editing the hash field itself fails", () => {
  const { w, e1, e2 } = writerWithTwoEntries();
  const forged = { ...e2, hash: "0".repeat(64) };
  assert.equal(verifyAuditChain([e1, forged]).valid, false);
});

test("tamper detection: editing prev breaks the linkage", () => {
  const { w, e1, e2 } = writerWithTwoEntries();
  const forged = { ...e2, prev: GENESIS_PREV };
  const v = verifyAuditChain([e1, forged]);
  assert.equal(v.valid, false);
  assert.match(v.message!, /prev does not match/);
});

test("tamper detection: deleting an entry breaks sequence and prev linkage", () => {
  const { w, e1, e2 } = writerWithTwoEntries();
  // e2 references e1.hash; without e1 the chain is broken at entry 1.
  const v = verifyAuditChain([e2]);
  assert.equal(v.valid, false);
  assert.equal(v.code, "AUDIT_CHAIN_BROKEN");
  // And with a longer chain, deletion shows up as a seq gap.
  const w3 = new AuditWriter();
  const a = w3.append({ ts: T0, kind: "lifecycle", actor: "a", action: "one", outcome: "ok" });
  const b = w3.append({ ts: T0, kind: "lifecycle", actor: "a", action: "two", outcome: "ok" });
  const c = w3.append({ ts: T0, kind: "lifecycle", actor: "a", action: "three", outcome: "ok" });
  const v2 = verifyAuditChain([a, c]); // b deleted
  assert.equal(v2.valid, false);
  assert.match(v2.message!, /entry 2 has seq 3, expected 2/);
  void b;
});

test("tamper detection: reordering entries breaks prev linkage", () => {
  const { w, e1, e2 } = writerWithTwoEntries();
  const v = verifyAuditChain([e2, e1]);
  assert.equal(v.valid, false);
  assert.match(v.message!, /entry 1 has seq 2/);
});

test("tamper detection: subject edits are covered by the digest too", () => {
  const w = new AuditWriter();
  const e1 = w.append({ ts: T0, kind: "config", actor: "system", action: "config.set", outcome: "ok", subject: "run.mode=dry-run" });
  const forged = { ...e1, subject: "run.mode=live" };
  const v = verifyAuditChain([forged]);
  assert.equal(v.valid, false);
  assert.match(v.message!, /hash mismatch/);
});

test("verifyAuditChain rejects malformed entries with typed AUDIT_BAD_ENTRY", () => {
  const w = new AuditWriter();
  const e1 = w.append({ ts: T0, kind: "lifecycle", actor: "a", action: "x", outcome: "ok" });
  assert.equal(verifyAuditChain([null]).code, "AUDIT_BAD_ENTRY");
  assert.equal(verifyAuditChain([42]).code, "AUDIT_BAD_ENTRY");
  assert.equal(verifyAuditChain([{ ...e1, ts: undefined }]).code, "AUDIT_BAD_ENTRY");
  const noKind = { seq: 1, ts: T0, actor: "a", action: "x", outcome: "ok", prev: GENESIS_PREV, hash: e1.hash };
  const v = verifyAuditChain([noKind]);
  assert.equal(v.valid, false);
  assert.match(v.message!, /kind/);
});

test("verifyAuditChain rejects malformed subject types before digest recompute", () => {
  const w = new AuditWriter();
  const e1 = w.append({ ts: T0, kind: "config", actor: "a", action: "x", outcome: "ok", subject: "k=v" });
  const badSubject = { ...e1, subject: 42 };
  const v = verifyAuditChain([badSubject]);
  assert.equal(v.valid, false);
  assert.equal(v.code, "AUDIT_BAD_ENTRY");
  assert.match(v.message!, /subject/);
  // A subject object with a throwing toPrimitive must be REJECTED, not
  // allowed to throw inside the hash computation.
  const hostileSubject = { ...e1, subject: { toString: () => { throw new Error("boom"); } } };
  const v2 = verifyAuditChain([hostileSubject]);
  assert.equal(v2.valid, false);
  assert.equal(v2.code, "AUDIT_BAD_ENTRY");
  assert.match(v2.message!, /subject/);
  // Empty subjects are rejected too (the writer never produces one).
  const empty = { ...e1, subject: "" };
  assert.match(verifyAuditChain([empty]).message!, /subject/);
});

test("parseAuditJsonl parses lines and pinpoints malformed JSON", () => {
  const { w } = writerWithTwoEntries();
  const good = w.all().map((e) => w.serializeLine(e)).join("\n");
  const parsed = parseAuditJsonl(good + "\n");
  assert.equal(parsed.error, null);
  assert.equal(parsed.entries.length, 2);
  const bad = parseAuditJsonl(`${good}\n{"broken":`);
  assert.equal(bad.entries.length, 2);
  assert.match(bad.error!, /line 3/);
  // Blank lines are ignored, not errors.
  assert.equal(parseAuditJsonl("\n\n").error, null);
});

test("canonicalJson is sorted-key, undefined-dropping and stable", () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(canonicalJson({ z: { y: 2, x: [3, { c: 1, b: 2 }] } }), '{"z":{"x":[3,{"b":2,"c":1}],"y":2}}');
  assert.equal(canonicalJson(null), "null");
  assert.equal(canonicalJson([1, "a", true]), '[1,"a",true]');
});

test("many-entry chain stays verifiable (20 entries)", () => {
  const w = new AuditWriter();
  const entries: AuditEntry[] = [];
  for (let i = 0; i < 20; i++) {
    entries.push(w.append({ ts: T0, kind: "access", actor: `actor-${i}`, action: `op.${i}`, outcome: i % 5 === 0 ? "denied" : "ok" }));
  }
  const parsed = parseAuditJsonl(entries.map((e) => w.serializeLine(e)).join("\n"));
  const verdict = verifyAuditChain(parsed.entries);
  assert.equal(verdict.valid, true);
  assert.equal(verdict.entriesChecked, 20);
  assert.equal(w.state().head, entries[19]!.hash);
});

test("entries handed out are frozen and cannot desynchronize the chain", () => {
  const { w } = writerWithTwoEntries();
  const all = w.all();
  const first = all[0]! as AuditEntry;
  assert.throws(() => {
    (first as { outcome: string }).outcome = "error";
  });
  // The entry returned by append() is the same frozen object: mutating it
  // must throw, so the stored chain can never diverge from its hashes.
  const { w: w2, e1 } = writerWithTwoEntries();
  assert.throws(() => {
    (e1 as { actor: string }).actor = "mallory";
  });
  const v = verifyAuditChain(w2.all());
  assert.equal(v.valid, true, "chain stays verifiable after mutation attempts");
  void w;
});
