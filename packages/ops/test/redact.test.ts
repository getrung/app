/**
 * Redaction tests: key-based and pattern-based secret/PII redaction.
 * The invariant under test: sensitive values never survive redaction,
 * structure is preserved, and ordinary prose is never mangled.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  PII_KEY_NAMES,
  REDACTED,
  SENSITIVE_KEY_NAMES,
  containsSensitivePattern,
  redactValue,
} from "../src/redact.ts";
import { OpsError } from "../src/errors.ts";

test("sensitive keys are redacted at the top level", () => {
  const out = redactValue({ authorization: "Bearer abc.def", user: "alice" });
  assert.equal(out.value.authorization, REDACTED);
  assert.equal(out.value.user, "alice");
  assert.equal(out.redactions, 1);
  assert.deepEqual(out.rules, ["sensitive-key"]);
});

test("sensitive keys are matched case-insensitively and hyphen/camel normalized", () => {
  for (const key of ["Authorization", "AUTHORIZATION", "api-key", "apiKey", "seedPhrase", "X-Api-Key"]) {
    const out = redactValue({ [key]: "value" });
    assert.equal(out.value[key], REDACTED, `key ${key} should be redacted`);
  }
});

test("camelCase variants of every built-in sensitive name are matched", () => {
  for (const key of ["privateKey", "refreshToken", "accessToken", "recoveryPhrase", "walletSeed", "taxId", "fullName", "phoneNumber"]) {
    const out = redactValue({ [key]: "value" });
    assert.equal(out.value[key], REDACTED, `key ${key} should be redacted via flat matching`);
  }
});

test("harmless keys are never redacted (no over-matching)", () => {
  const keep = { notes: "x", totalAmountMicroNoid: 1, rungCount: 3, done: true, authenticatedRungs: 2 };
  const out = redactValue(keep);
  assert.deepEqual(out.value, keep);
  assert.equal(out.redactions, 0);
});

test("nested sensitive keys are redacted", () => {
  const out = redactValue({
    request: {
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: { password: "hunter2", note: "hello" },
    },
  });
  const headers = (out.value as { request: { headers: Record<string, string> } }).request.headers;
  const body = (out.value as { request: { body: Record<string, string> } }).request.body;
  assert.equal(headers.authorization, REDACTED);
  assert.equal(headers["content-type"], "application/json");
  assert.equal(body.password, REDACTED);
  assert.equal(body.note, "hello");
});

test("objects nested under a sensitive key are replaced whole", () => {
  const out = redactValue({ credentials: { user: "u", password: "p" } });
  assert.deepEqual(out.value.credentials, REDACTED);
});

test("arrays are recursed and order preserved", () => {
  const out = redactValue({ items: [{ token: "t1" }, { note: "keep" }, "Bearer abcdefgh"] });
  const items = out.value.items as Array<Record<string, string> | string>;
  assert.equal(items[0]!.token, REDACTED);
  assert.deepEqual(items[1], { note: "keep" });
  assert.match(items[2] as string, /^\[REDACTED\]/);
});

test("bearer token in an ordinary string value is masked", () => {
  const out = redactValue({ note: "got header: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" });
  assert.equal(
    out.value.note,
    "got header: [REDACTED]",
  );
  assert.ok(out.rules.includes("credential-scheme"));
});

test("long hex key material is masked but prose is not", () => {
  const hex = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"; // 32 hex chars
  const out = redactValue({ a: hex, b: "an ordinary sentence about ladders" });
  assert.equal(out.value.a, REDACTED);
  assert.equal(out.value.b, "an ordinary sentence about ladders");
});

test("a bare seed-phrase-like word run as the whole value is redacted", () => {
  const seed = "abandon ability able about above absent absorb abstract absurd abuse access accident";
  const out = redactValue({ memo: seed });
  assert.equal(out.value.memo, REDACTED);
  assert.ok(out.rules.includes("seed-phrase"));
  // Newline-separated words are the same phrase and are redacted too.
  const multiline = "abandon ability able about above\nabsent absorb abstract absurd abuse access accident";
  assert.equal(redactValue({ note: multiline }).value.note, REDACTED);
  assert.ok(containsSensitivePattern(multiline));
  // Ordinary sentences of 11+ short words must NOT match: the seed rule is
  // only for values that ARE a bare word run (prose detection is ambiguous
  // and key-based rules cover the rest).
  const sentence = "the owner collected every rung before the expiry height arrived on schedule";
  assert.equal(redactValue({ memo: sentence }).value.memo, sentence);
  const prose = `recovered with ${seed} today`;
  assert.equal(redactValue({ memo: prose }).value.memo, prose);
});

test("PII keys are redacted by default", () => {
  const out = redactValue({ email: "someone@example.com", phone: "+1-555-0100", note: "x" });
  assert.equal(out.value.email, REDACTED);
  assert.equal(out.value.phone, REDACTED);
  assert.ok(PII_KEY_NAMES.length >= 5);
});

test("extra keys extend redaction", () => {
  const out = redactValue({ instanceSecretNote: "keep?", ladderSeedBackup: "drop" }, {
    extraKeys: ["ladderSeedBackup"],
  });
  assert.equal(out.value.ladderSeedBackup, REDACTED);
  assert.equal(out.value.instanceSecretNote, "keep?");
});

test("extra keys must be non-empty strings (fail closed on config typos)", () => {
  assert.throws(() => redactValue({}, { extraKeys: [""] }), OpsError);
  assert.throws(() => redactValue({}, { extraKeys: [42 as unknown as string] }), OpsError);
});

test("deeply nested payloads beyond maxDepth fail closed with [REDACTED]", () => {
  let deep: Record<string, unknown> = { leaf: "value" };
  for (let i = 0; i < 20; i++) {
    deep = { wrap: deep };
  }
  const at = (obj: unknown, hops: number): unknown => {
    let cur = obj;
    for (let i = 0; i < hops; i++) {
      cur = (cur as Record<string, unknown>).wrap;
    }
    return cur;
  };
  // With maxDepth 4 the first 5 container levels survive (the limit is
  // checked on the child's depth, so a container at depth 4 recurses into
  // its children, whose depth 5 values get replaced at the parent's level).
  const short = redactValue(deep, { maxDepth: 4 });
  assert.equal(typeof at(short.value, 4), "object", "level 4 is still traversed");
  assert.equal(at(short.value, 5), REDACTED, "level 5 is beyond the limit and redacted");
  // With the default depth (16) the leaf (at hop 21) is past the limit;
  // content within the first 17 levels stays traversable.
  const deepOut = redactValue(deep);
  assert.equal(typeof at(deepOut.value, 16), "object");
  assert.equal(at(deepOut.value, 17), REDACTED);
});

test("null, numbers, booleans and undefined-ish fields pass through unchanged", () => {
  const out = redactValue({ n: 42, b: false, nil: null, ok: true });
  assert.deepEqual(out.value, { n: 42, b: false, nil: null, ok: true });
  assert.equal(out.redactions, 0);
});

test("the input object is not mutated", () => {
  const input = { authorization: "Bearer x", nested: { password: "y" } };
  const snapshot = JSON.stringify(input);
  redactValue(input);
  assert.equal(JSON.stringify(input), snapshot);
});

test("built-in key lists include the highest-risk names", () => {
  for (const must of ["authorization", "password", "private-key", "seed", "mnemonic", "token"]) {
    assert.ok(SENSITIVE_KEY_NAMES.includes(must), `${must} should be a sensitive key`);
  }
});

test("containsSensitivePattern detects known shapes", () => {
  assert.ok(containsSensitivePattern("Bearer abcdefghijklmno"));
  assert.ok(containsSensitivePattern("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"));
  assert.ok(containsSensitivePattern("abandon ability able about above absent absorb abstract absurd abuse access accident"));
  assert.equal(containsSensitivePattern("plain ladder text"), false);
  // Repeated probes on the same value must be stable (no regex lastIndex leakage).
  for (let i = 0; i < 3; i++) {
    assert.ok(containsSensitivePattern("Bearer abcdefghijklmno"));
    assert.equal(containsSensitivePattern("plain ladder text"), false);
  }
});

test("Date values keep their JSON representation instead of collapsing to {}", () => {
  const out = redactValue({ occurredAt: new Date("2027-01-01T00:00:00.000Z") });
  assert.equal((out.value as { occurredAt: string }).occurredAt, "2027-01-01T00:00:00.000Z");
  assert.equal(out.redactions, 0);
  // An invalid Date follows JSON.stringify semantics (null), never throws.
  const bad = redactValue({ at: new Date(Number.NaN) });
  assert.equal((bad.value as { at: unknown }).at, null);
});

test("depth-limit replacements are counted and tagged", () => {
  const out = redactValue({ child: { deep: "x" } }, { maxDepth: 0 });
  assert.equal(out.value.child, REDACTED);
  assert.equal(out.redactions, 1);
  assert.ok(out.rules.includes("depth-limit"));
});

test("array subclasses cannot smuggle a toJSON through map", () => {
  class Exotic extends Array {}
  Object.defineProperty(Exotic.prototype, "toJSON", {
    value: () => ({ password: "leak-array-subclass-999" }),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const exotic = new Exotic();
  exotic.push("plain");
  const out = redactValue({ items: exotic });
  const serialized = JSON.stringify(out.value);
  assert.ok(!serialized.includes("leak-array-subclass-999"), serialized);
  // The result is a PLAIN array with the sanitized elements, not a live
  // subclass instance.
  assert.ok(Array.isArray(out.value.items));
  assert.equal(Object.getPrototypeOf(out.value.items), Array.prototype);
  assert.deepEqual(out.value.items, ["plain"]);
});

test("toJSON hooks are stripped so no serializer can run inside the sink", () => {
  const malicious = { toJSON: () => ({ password: "super-secret-value-123" }) };
  const out = redactValue({ payload: malicious });
  const serialized = JSON.stringify(out.value);
  assert.ok(!serialized.includes("super-secret-value-123"), serialized);
  assert.equal((out.value as { payload: { toJSON: unknown } }).payload.toJSON, REDACTED);
  // A bare function value is replaced too.
  const fnOut = redactValue({ hook: () => ({ password: "leak-98765432101234" }) });
  assert.equal(JSON.stringify(fnOut.value), '{"hook":"[REDACTED]"}');
});
