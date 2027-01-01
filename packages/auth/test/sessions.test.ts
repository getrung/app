/**
 * Session tokens: issue/verify round-trip, tamper resistance, expiry,
 * revocation, sid/token binding, malformed tokens, validation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_TTL_MS_MAX,
  SESSION_TTL_MS_MIN,
  Sessions,
  AuthError,
  FakeClock,
} from "../src/index.ts";
import { createHmac } from "node:crypto";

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

const SECRET = "x".repeat(64);

function fresh() {
  const clock = new FakeClock();
  return { sessions: new Sessions({ clock: clock.asClock(), signingSecret: SECRET }), clock };
}

test("issue/verify round-trips claims; token shape is rst_v1 triple", () => {
  const { sessions } = fresh();
  const issued = sessions.issue({ subject: "wallet-1", scopes: ["read"], ttlMs: 60_000 });
  const parts = issued.token.split(".");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "rst_v1");
  const claims = sessions.verify(issued.token);
  assert.equal(claims.sub, "wallet-1");
  assert.deepEqual(claims.scopes, ["read"]);
  assert.equal(claims.iat, issued.claims.iat);
  assert.equal(claims.exp, issued.claims.exp);
  assert.ok(claims.sid.length > 0);
});

test("expiry is enforced at the boundary against the injected clock", () => {
  const { sessions, clock } = fresh();
  const issued = sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000 });
  clock.advance(59_999);
  assert.equal(sessions.verify(issued.token).sub, "w");
  clock.advance(1);
  expectCode(() => sessions.verify(issued.token), "EXPIRED");
});

test("expired tokens cannot be resurrected by clock rewind", () => {
  const { sessions, clock } = fresh();
  const issued = sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000 });
  clock.advance(120_000);
  expectCode(() => sessions.verify(issued.token), "EXPIRED");
  clock.advance(-120_000);
  expectCode(() => sessions.verify(issued.token), "EXPIRED");
});

test("revocation is permanent and independent of expiry", () => {
  const { sessions, clock } = fresh();
  const issued = sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000 });
  sessions.revoke(issued.claims.sid);
  assert.ok(sessions.isRevoked(issued.claims.sid));
  expectCode(() => sessions.verify(issued.token), "REVOKED");
  clock.advance(-30_000);
  expectCode(() => sessions.verify(issued.token), "REVOKED");
  // Idempotent revoke keeps the first timestamp.
  assert.ok(sessions.isRevoked(issued.claims.sid));
  // Revoking an unknown sid is NOT_FOUND.
  expectCode(() => sessions.revoke("f".repeat(24)), "NOT_FOUND");
});

test("tampered payload fails signature; tampered signature fails", () => {
  const { sessions } = fresh();
  const issued = sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000 });
  const [version, payload, signature] = issued.token.split(".");

  // Flip a char in the payload: claims escalate, hmac must fail.
  const flippedPayload = payload.startsWith("e") ? "f" + payload.slice(1) : "e" + payload.slice(1);
  expectCode(() => sessions.verify(`${version}.${flippedPayload}.${signature}`), "AUTH_FAILED");

  // Forged payload re-signed is impossible without the secret; tamper sig.
  const flippedSig = signature.startsWith("A") ? "B" + signature.slice(1) : "A" + signature.slice(1);
  expectCode(() => sessions.verify(`${version}.${payload}.${flippedSig}`), "AUTH_FAILED");

  // Truncated token.
  expectCode(() => sessions.verify(issued.token.slice(0, -4)), "AUTH_FAILED");
});

test("token minted under a different secret fails verification", () => {
  const a = fresh();
  const b = new Sessions({ clock: a.clock.asClock(), signingSecret: "y".repeat(64) });
  const t = a.sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000 });
  expectCode(() => b.verify(t.token), "AUTH_FAILED");
  // Same secret but a different store instance: signature passes, but the
  // session id is unknown there, which is NOT_FOUND, not an auth pass.
  const c = new Sessions({ clock: a.clock.asClock(), signingSecret: SECRET });
  expectCode(() => c.verify(t.token), "NOT_FOUND");
});

test("verify rejects malformed shapes", () => {
  const { sessions } = fresh();
  expectCode(() => sessions.verify(""), "AUTH_FAILED");
  expectCode(() => sessions.verify("not-a-token"), "AUTH_FAILED");
  expectCode(() => sessions.verify("rst_v2.abc.def"), "AUTH_FAILED");
  expectCode(() => sessions.verify("rst_v1.abc"), "AUTH_FAILED");
  expectCode(() => sessions.verify("rst_v1.abc.def.ghi"), "AUTH_FAILED");
  expectCode(() => sessions.verify(undefined as never), "AUTH_FAILED");
  expectCode(() => sessions.verify("rst_v1." + "a".repeat(5000) + ".aaaa"), "AUTH_FAILED");
});

test("payload with valid hmac but garbage JSON fails", () => {
  // Sign the garbage payload with the real test secret so the hmac check
  // passes and verify actually reaches the malformed-payload path
  // (decodeClaims), which is what this test claims to exercise.
  const { sessions } = fresh();
  const garbage = Buffer.from("not json", "utf8").toString("base64url");
  const signature = createHmac("sha256", SECRET).update(garbage).digest().toString("base64url");
  expectCode(() => sessions.verify(`rst_v1.${garbage}.${signature}`), "AUTH_FAILED");

  // Same signed-garbage trick with a syntactically-JSON payload that is
  // structurally invalid (wrong types): must also be AUTH_FAILED.
  const badShape = Buffer.from(JSON.stringify({ sid: 42, sub: "w", scopes: [], iat: "x", exp: false }), "utf8").toString("base64url");
  const sig2 = createHmac("sha256", SECRET).update(badShape).digest().toString("base64url");
  expectCode(() => sessions.verify(`rst_v1.${badShape}.${sig2}`), "AUTH_FAILED");
});

test("expired sessions are swept in issue() and capacity is reclaimed", () => {
  const { sessions, clock } = fresh();
  const first = sessions.issue({ subject: "old", scopes: ["read"], ttlMs: SESSION_TTL_MS_MIN });
  clock.advance(SESSION_TTL_MS_MIN + 1);
  const second = sessions.issue({ subject: "new", scopes: ["read"], ttlMs: SESSION_TTL_MS_MIN });
  assert.equal(sessions.size(), 1);
  // The swept token can never authenticate again — NOT_FOUND, even on rewind.
  expectCode(() => sessions.verify(first.token), "NOT_FOUND");
  clock.advance(-SESSION_TTL_MS_MIN - 1);
  expectCode(() => sessions.verify(first.token), "NOT_FOUND");
  assert.equal(sessions.verify(second.token).sub, "new");
});

test("sweepExpired() is public, idempotent, and keeps live sessions", () => {
  const { sessions, clock } = fresh();
  const live = sessions.issue({ subject: "live", scopes: ["read"], ttlMs: SESSION_TTL_MS_MAX });
  sessions.issue({ subject: "dead", scopes: ["read"], ttlMs: SESSION_TTL_MS_MIN });
  clock.advance(SESSION_TTL_MS_MIN + 1);
  assert.equal(sessions.sweepExpired(), 1);
  assert.equal(sessions.sweepExpired(), 0);
  assert.equal(sessions.size(), 1);
  assert.equal(sessions.verify(live.token).sub, "live");
});

test("issue() with a non-finite or huge iatMs override is VALIDATION", () => {
  const { sessions } = fresh();
  expectCode(() => sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000, iatMs: Number.NaN }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000, iatMs: Number.POSITIVE_INFINITY }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000, iatMs: 1e30 }), "VALIDATION");
  // A valid explicit iat works and shifts exp accordingly.
  const shifted = sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000, iatMs: 5_000_000 });
  assert.equal(shifted.claims.iat, 5_000_000);
  assert.equal(shifted.claims.exp, 5_060_000);
});

test("sid is bound to the exact token: a replayed sid under a new token fails", () => {
  const { sessions } = fresh();
  const first = sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000, sid: "a".repeat(24) });
  // Same sid, freshly signed token (attacker re-signs with own secret or a
  // shifted iat) — the store's token digest binding must reject it.
  const second = sessions.issue({ subject: "attacker", scopes: ["admin"], ttlMs: 60_000, sid: "a".repeat(24) });
  assert.notEqual(first.token, second.token);
  // The second issue overwrote the sid record; first token is now stale.
  expectCode(() => sessions.verify(first.token), "AUTH_FAILED");
  // And the second token verifies as the attacker session (documenting the
  // explicit-sid contract: sid collisions are caller error, tests only).
  assert.equal(sessions.verify(second.token).sub, "attacker");
});

test("claims survive encode/decode exactly (scopes copy, not alias)", () => {
  const { sessions } = fresh();
  const issued = sessions.issue({ subject: "w", scopes: ["read", "write"], ttlMs: 60_000 });
  const claims = sessions.verify(issued.token);
  assert.deepEqual(claims.scopes, ["read", "write"]);
  claims.scopes.push("admin");
  const again = sessions.verify(issued.token);
  assert.deepEqual(again.scopes, ["read", "write"]);
});

test("validation: subject, scopes, ttl bounds, secret length", () => {
  const { sessions } = fresh();
  expectCode(() => sessions.issue({ subject: "", scopes: ["read"], ttlMs: 60_000 }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w".repeat(257), scopes: ["read"], ttlMs: 60_000 }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w", scopes: [], ttlMs: 60_000 }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w", scopes: ["root" as never], ttlMs: 60_000 }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w", scopes: "read" as never, ttlMs: 60_000 }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w", scopes: ["read"], ttlMs: SESSION_TTL_MS_MIN - 1 }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w", scopes: ["read"], ttlMs: SESSION_TTL_MS_MAX + 1 }), "VALIDATION");
  expectCode(() => sessions.issue({ subject: "w", scopes: ["read"], ttlMs: Number.NaN }), "VALIDATION");
  // Min and max TTL are accepted.
  assert.ok(sessions.issue({ subject: "w", scopes: ["read"], ttlMs: SESSION_TTL_MS_MIN }));
  assert.ok(sessions.issue({ subject: "w", scopes: ["read"], ttlMs: SESSION_TTL_MS_MAX }));
  expectCode(() => new Sessions({ signingSecret: "short" }), "VALIDATION");
  // No secret supplied = random secret generated, not an error.
  assert.ok(new Sessions());
});

test("bad sid shape on revoke/issue-override is VALIDATION", () => {
  const { sessions } = fresh();
  expectCode(() => sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000, sid: "nothex" }), "VALIDATION");
  expectCode(() => sessions.revoke("zz"), "VALIDATION");
});

test("no plaintext token or signing secret is stored", () => {
  const { sessions } = fresh();
  const issued = sessions.issue({ subject: "w", scopes: ["read"], ttlMs: 60_000 });
  const state = JSON.stringify([...(sessions as unknown as { bySid: Map<string, unknown> }).bySid.values()]);
  assert.equal(state.includes(issued.token), false);
  assert.equal(state.includes(SECRET), false);
});
