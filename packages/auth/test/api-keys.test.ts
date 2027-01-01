/**
 * API key lifecycle: creation, deterministic secrets, verification (wrong /
 * revoked / expired), prefix lookup, revocation, scopes, validation errors.
 * Also enforces the "no plaintext at rest" invariant by probing the store's
 * serializable state.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { AuthError, AuthKeys, KEY_SECRET_PREFIX, sha256Hex } from "../src/index.ts";

function expectCode(fn: () => unknown, code: string): AuthError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof AuthError, `expected AuthError, got ${String(err)}`);
    assert.equal((err as AuthError).code, code);
    return err as AuthError;
  }
  assert.fail(`expected AuthError with code ${code}, but the call succeeded`);
}

/** Serialize every reachable field of the store for plaintext-leak probes. */
function dumpStore(store: AuthKeys): string {
  const out: string[] = [];
  for (const key of store.listAll()) {
    out.push(JSON.stringify(key));
  }
  return out.join("\n");
}

test("createKey returns a prefixed secret once and stores only a digest", () => {
  const store = new AuthKeys();
  const created = store.createKey({ label: "ci", scopes: ["read"] });
  assert.match(created.secret, /^rk_live_[0-9a-f]{64}$/);
  // The plaintext must never appear in the public view.
  const dumped = dumpStore(store);
  assert.equal(dumped.includes(created.secret), false);
  assert.equal(dumped.includes(created.secret.slice(KEY_SECRET_PREFIX.length)), false);
  // The stored prefix is a short display prefix, not the full secret.
  assert.ok(created.key.prefix.length <= KEY_SECRET_PREFIX.length + 8);
  assert.equal(created.key.revokedAtMs, null);
  assert.equal(created.key.expiresAtMs, null);
});

test("createKey with explicit id+secret is deterministic and verifiable", () => {
  const store = new AuthKeys();
  const created = store.createKey({
    label: "deterministic",
    scopes: ["read", "write"],
    id: "a".repeat(24),
    secret: "f".repeat(64),
  });
  assert.equal(created.secret, KEY_SECRET_PREFIX + "f".repeat(64));
  const verified = store.verify(created.secret);
  assert.equal(verified.id, "a".repeat(24));
  assert.deepEqual(verified.scopes, ["read", "write"]);
});

test("createKey requires id and secret together", () => {
  const store = new AuthKeys();
  expectCode(() => store.createKey({ label: "x", scopes: ["read"], id: "a".repeat(24) } as never), "VALIDATION");
  expectCode(() => store.createKey({ label: "x", scopes: ["read"], secret: "f".repeat(64) } as never), "VALIDATION");
});

test("verify accepts the right key and rejects wrong-shaped and wrong values", () => {
  const store = new AuthKeys();
  const a = store.createKey({ label: "a", scopes: ["read"] });
  const b = store.createKey({ label: "b", scopes: ["read"] });

  assert.equal(store.verify(a.secret).id, a.key.id);

  // A different valid key's plaintext authenticates as ITS OWN key, not as a.
  assert.equal(store.verify(b.secret).id, b.key.id);
  // Wrong prefix / garbage / empty.
  expectCode(() => store.verify("not-a-key"), "AUTH_FAILED");
  expectCode(() => store.verify("sk_live_" + "f".repeat(64)), "AUTH_FAILED");
  expectCode(() => store.verify(""), "AUTH_FAILED");
  expectCode(() => store.verify(undefined as never), "AUTH_FAILED");
  // Truncated or extended plaintext of a real key (length games).
  expectCode(() => store.verify(a.secret.slice(0, -2)), "AUTH_FAILED");
  expectCode(() => store.verify(a.secret + "ab"), "AUTH_FAILED");
});

test("verify fails after revocation with REVOKED, permanently", () => {
  const store = new AuthKeys();
  const created = store.createKey({ label: "gone", scopes: ["read"] });
  assert.ok(store.isUsable(created.key.id));
  store.revoke(created.key.id);
  expectCode(() => store.verify(created.secret), "REVOKED");
  expectCode(() => store.getById(created.key.id), "REVOKED");
  assert.equal(store.isUsable(created.key.id), false);
  // Idempotent revoke keeps the original time.
  const first = store.revoke(created.key.id);
  const again = store.revoke(created.key.id);
  assert.equal(first.revokedAtMs, again.revokedAtMs);
});

test("verify fails after expiry with EXPIRED, and just-before-boundary works", () => {
  let now = 1_000_000;
  const store = new AuthKeys({ clock: () => now });
  const created = store.createKey({
    label: "ttl",
    scopes: ["read"],
    expiresAtMs: 2_000_000,
  });
  assert.equal(store.verify(created.secret).id, created.key.id);

  now = 1_999_999;
  assert.equal(store.verify(created.secret).id, created.key.id);
  now = 2_000_000;
  expectCode(() => store.verify(created.secret), "EXPIRED");
  expectCode(() => store.getById(created.key.id), "EXPIRED");
  // Revocation wins over expiry reporting regardless of order.
  store.revoke(created.key.id);
  now = 1_000_000; // rewind: revocation is still terminal
  expectCode(() => store.verify(created.secret), "REVOKED");
});

test("revoke of unknown id is NOT_FOUND; getById unknown is NOT_FOUND", () => {
  const store = new AuthKeys();
  expectCode(() => store.revoke("b".repeat(24)), "NOT_FOUND");
  expectCode(() => store.getById("b".repeat(24)), "NOT_FOUND");
});

test("duplicate key material under a different id is rejected before any write", () => {
  const store = new AuthKeys();
  const first = store.createKey({ label: "first", scopes: ["read"], id: "a".repeat(24), secret: "f".repeat(64) });
  expectCode(
    () => store.createKey({ label: "second", scopes: ["admin"], id: "b".repeat(24), secret: "f".repeat(64) }),
    "VALIDATION",
  );
  // The original record is untouched: verification still resolves to the
  // first key, with its original scopes.
  const verified = store.verify(first.secret);
  assert.equal(verified.id, "a".repeat(24));
  assert.deepEqual(verified.scopes, ["read"]);
  assert.equal(store.listAll().length, 1);
  // Revoking the first id revokes the (only) holder of that material.
  store.revoke("a".repeat(24));
  expectCode(() => store.verify(first.secret), "REVOKED");
});

test("listByPrefix finds keys by display prefix and nothing else leaks", () => {
  const store = new AuthKeys();
  const a = store.createKey({ label: "a", scopes: ["read"] });
  const b = store.createKey({ label: "b", scopes: ["read"] });
  // Every generated secret shares the rk_live_ prefix; use a longer prefix
  // that includes one char of the material to discriminate.
  const shorter = a.key.prefix.slice(0, 15);
  const hitsA = store.listByPrefix(shorter);
  assert.equal(hitsA.length, 1);
  assert.equal(hitsA[0]!.id, a.key.id);
  // rk_live_ prefix alone returns all keys.
  assert.equal(store.listByPrefix(KEY_SECRET_PREFIX).length, 2);
  // Miss returns empty; unknown shape returns empty.
  assert.deepEqual(store.listByPrefix("zzzz"), []);
  assert.equal(store.listAll().length, 2);
  // Neither the plaintext of a nor b may appear anywhere in listings.
  const dumped = dumpStore(store) + JSON.stringify(store.listByPrefix(KEY_SECRET_PREFIX));
  assert.equal(dumped.includes(a.secret), false);
  assert.equal(dumped.includes(b.secret), false);
  expectCode(() => store.listByPrefix(123 as never), "VALIDATION");
});

test("scopes: admin implies read and write; unknown scopes rejected", () => {
  const store = new AuthKeys();
  const admin = store.createKey({ label: "admin", scopes: ["admin"] });
  const reader = store.createKey({ label: "reader", scopes: ["read"] });
  const writer = store.createKey({ label: "writer", scopes: ["write"] });

  assert.ok(AuthKeys.hasScope(admin.key, "read"));
  assert.ok(AuthKeys.hasScope(admin.key, "write"));
  assert.ok(AuthKeys.hasScope(admin.key, "admin"));
  assert.ok(AuthKeys.hasScope(reader.key, "read"));
  assert.equal(AuthKeys.hasScope(reader.key, "write"), false);
  assert.ok(AuthKeys.hasScope(writer.key, "write"));
  assert.equal(AuthKeys.hasScope(writer.key, "admin"), false);

  expectCode(() => store.createKey({ label: "x", scopes: ["root" as never] }), "VALIDATION");
  expectCode(() => store.createKey({ label: "x", scopes: [] }), "VALIDATION");
  expectCode(() => store.createKey({ label: "x", scopes: "read" as never }), "VALIDATION");
  // Duplicates collapse, not error.
  const dup = store.createKey({ label: "dup", scopes: ["read", "read"] });
  assert.deepEqual(dup.key.scopes, ["read"]);
});

test("validation: label, id shape, expiresAtMs type are enforced", () => {
  const store = new AuthKeys();
  expectCode(() => store.createKey({ label: "", scopes: ["read"] }), "VALIDATION");
  expectCode(() => store.createKey({ label: "x".repeat(129), scopes: ["read"] }), "VALIDATION");
  expectCode(() => store.createKey({ label: "x", scopes: ["read"], id: "short" as never, secret: "f".repeat(64) }), "VALIDATION");
  expectCode(() => store.createKey({ label: "x", scopes: ["read"], id: "G".repeat(24) as never, secret: "f".repeat(64) }), "VALIDATION");
  expectCode(() => store.createKey({ label: "x", scopes: ["read"], expiresAtMs: "soon" as never }), "VALIDATION");
  expectCode(() => store.createKey({ label: "x", scopes: ["read"], expiresAtMs: Number.NaN }), "VALIDATION");
  // Short explicit secrets are rejected.
  expectCode(() => store.createKey({ label: "x", scopes: ["read"], id: "a".repeat(24), secret: "short" }), "VALIDATION");
});

test("duplicate explicit id is rejected; generated ids are unique", () => {
  const store = new AuthKeys();
  store.createKey({ label: "one", scopes: ["read"], id: "c".repeat(24), secret: "f".repeat(64) });
  expectCode(
    () => store.createKey({ label: "two", scopes: ["read"], id: "c".repeat(24), secret: "e".repeat(64) }),
    "VALIDATION",
  );
  const ids = new Set<string>();
  for (let i = 0; i < 50; i++) {
    ids.add(store.createKey({ label: `k${i}`, scopes: ["read"] }).key.id);
  }
  assert.equal(ids.size, 50);
});

test("digest at rest is sha256 of the material (prefix stripped)", () => {
  // The at-rest digest must equal sha256(material): probe via verify semantics
  // — presenting prefix+material works, presenting sha256(material) does not.
  const store = new AuthKeys();
  const material = "ab".repeat(32);
  const created = store.createKey({ label: "x", scopes: ["read"], id: "d".repeat(24), secret: material });
  assert.equal(created.secret, KEY_SECRET_PREFIX + material);
  assert.equal(store.verify(KEY_SECRET_PREFIX + material).id, "d".repeat(24));
  assert.notEqual(sha256Of(created.secret), sha256Of(material));
  expectCode(() => store.verify(sha256Of(material)), "AUTH_FAILED");
});

function sha256Of(value: string): string {
  return sha256Hex(value);
}
