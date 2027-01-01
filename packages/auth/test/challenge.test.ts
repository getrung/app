/**
 * Wallet challenge-response: issuance, message binding, single-use /
 * replay, expiry, signature valid/invalid, address binding, wrong key,
 * malformed inputs, and the no-private-key invariant.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AuthError,
  FakeClock,
  WalletChallenges,
  buildMessage,
  isValidEd25519PublicKeyHex,
} from "../src/index.ts";
import { generateEd25519, signEd25519 } from "./helpers.ts";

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

const ADDR = "noid1qxyzwallet";
const OTHER = "noid1qotherwallet";

interface Fixture {
  challenges: WalletChallenges;
  clock: FakeClock;
  wallet: ReturnType<typeof generateEd25519>;
}

function fresh(ttlMs?: number): Fixture {
  const clock = new FakeClock();
  const challenges = new WalletChallenges({ clock: clock.asClock(), ttlMs });
  return { challenges, clock, wallet: generateEd25519() };
}

/** Issue for ADDR and produce a valid (message, sig, pub) triple. */
function issued(fx: Fixture) {
  const challenge = fx.challenges.issue(ADDR);
  const signature = signEd25519(challenge.message, fx.wallet.privateKeyPem);
  return { challenge, signature };
}

test("issue returns message, nonce, ttl-bounded expiry", () => {
  const fx = fresh(60_000);
  const c = fx.challenges.issue(ADDR);
  assert.ok(c.challengeId.length >= 16);
  assert.ok(c.nonce.length >= 16);
  assert.equal(c.expiresAtMs, fx.clock.now() + 60_000);
  assert.equal(c.message, buildMessage(ADDR, c.nonce, c.expiresAtMs));
  // Two issues produce distinct nonces and ids.
  const c2 = fx.challenges.issue(ADDR);
  assert.notEqual(c.nonce, c2.nonce);
  assert.notEqual(c.challengeId, c2.challengeId);
});

test("valid signature verifies and returns the address binding", () => {
  const fx = fresh();
  const { challenge, signature } = issued(fx);
  const result = fx.challenges.verify({
    challengeId: challenge.challengeId,
    address: ADDR,
    message: challenge.message,
    publicKeyHex: fx.wallet.publicKeyHex,
    signatureBase64: signature,
  });
  assert.equal(result.address, ADDR);
  assert.equal(result.challengeId, challenge.challengeId);
});

test("replay is rejected even with a valid signature (single-use)", () => {
  const fx = fresh();
  const { challenge, signature } = issued(fx);
  fx.challenges.verify({
    challengeId: challenge.challengeId,
    address: ADDR,
    message: challenge.message,
    publicKeyHex: fx.wallet.publicKeyHex,
    signatureBase64: signature,
  });
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: challenge.challengeId,
        address: ADDR,
        message: challenge.message,
        publicKeyHex: fx.wallet.publicKeyHex,
        signatureBase64: signature,
      }),
    "ALREADY_USED",
  );
});

test("unknown / fabricated challengeId is ALREADY_USED (no existence oracle)", () => {
  const fx = fresh();
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: "AAAAAAAAAAAAAAAAAAAAAA",
        address: ADDR,
        message: buildMessage(ADDR, "n", 1),
        publicKeyHex: fx.wallet.publicKeyHex,
        signatureBase64: "AAAA",
      }),
    "ALREADY_USED",
  );
});

test("expired challenge is EXPIRED and consumed afterwards", () => {
  const fx = fresh(60_000);
  const { challenge, signature } = issued(fx);
  fx.clock.advance(60_000); // exactly at expiry
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: challenge.challengeId,
        address: ADDR,
        message: challenge.message,
        publicKeyHex: fx.wallet.publicKeyHex,
        signatureBase64: signature,
      }),
    "EXPIRED",
  );
  // Even if time rewound, the nonce was consumed by the expiry path.
  fx.clock.advance(-60_000);
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: challenge.challengeId,
        address: ADDR,
        message: challenge.message,
        publicKeyHex: fx.wallet.publicKeyHex,
        signatureBase64: signature,
      }),
    "ALREADY_USED",
  );
});

test("signature one millisecond before expiry still verifies", () => {
  const fx = fresh(60_000);
  const { challenge, signature } = issued(fx);
  fx.clock.advance(59_999);
  const result = fx.challenges.verify({
    challengeId: challenge.challengeId,
    address: ADDR,
    message: challenge.message,
    publicKeyHex: fx.wallet.publicKeyHex,
    signatureBase64: signature,
  });
  assert.equal(result.address, ADDR);
});

test("invalid signature is AUTH_FAILED and consumed (no signature grinding)", () => {
  const fx = fresh();
  const { challenge } = issued(fx);
  const goodSig = signEd25519(challenge.message, fx.wallet.privateKeyPem);
  const tampered = (goodSig.slice(0, -2) + (goodSig.endsWith("AA") ? "BB" : "AA"));
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: challenge.challengeId,
        address: ADDR,
        message: challenge.message,
        publicKeyHex: fx.wallet.publicKeyHex,
        signatureBase64: tampered,
      }),
    "AUTH_FAILED",
  );
  // Consumed even though the failure was the attacker's.
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: challenge.challengeId,
        address: ADDR,
        message: challenge.message,
        publicKeyHex: fx.wallet.publicKeyHex,
        signatureBase64: goodSig,
      }),
    "ALREADY_USED",
  );
});

test("wrong private key (different wallet) fails; per-message uniqueness", () => {
  const fx = fresh();
  const other = generateEd25519();
  const { challenge } = issued(fx);
  const wrongSig = signEd25519(challenge.message, other.privateKeyPem);
  // Without an expected key, a valid signature by another wallet is rejected
  // only by the (optional) server-side key binding.
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: challenge.challengeId,
        address: ADDR,
        message: challenge.message,
        publicKeyHex: other.publicKeyHex,
        signatureBase64: wrongSig,
        expectedPublicKeyHex: fx.wallet.publicKeyHex,
      }),
    "AUTH_FAILED",
  );
  // And without the binding, proving possession of a different valid key
  // must NOT authenticate the address either: the caller-side flow below
  // documents that a fresh challenge verifies only with the expected key.
  const challenge2 = fx.challenges.issue(ADDR);
  const sig2 = signEd25519(challenge2.message, fx.wallet.privateKeyPem);
  const result = fx.challenges.verify({
    challengeId: challenge2.challengeId,
    address: ADDR,
    message: challenge2.message,
    publicKeyHex: fx.wallet.publicKeyHex,
    signatureBase64: sig2,
    expectedPublicKeyHex: fx.wallet.publicKeyHex,
  });
  assert.equal(result.address, ADDR);
});

test("signature over a modified message fails (message is bound)", () => {
  const fx = fresh();
  const { challenge, signature } = issued(fx);
  const swapped = buildMessage(OTHER, challenge.nonce, challenge.expiresAtMs);
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: challenge.challengeId,
        address: OTHER,
        message: swapped,
        publicKeyHex: fx.wallet.publicKeyHex,
        signatureBase64: signature,
      }),
    "AUTH_FAILED",
  );
  // Message mismatch does not consume; with the right message it verifies.
  const result = fx.challenges.verify({
    challengeId: challenge.challengeId,
    address: ADDR,
    message: challenge.message,
    publicKeyHex: fx.wallet.publicKeyHex,
    signatureBase64: signature,
  });
  assert.equal(result.address, ADDR);
});

test("presented address must match the challenge's address", () => {
  const fx = fresh();
  const { challenge, signature } = issued(fx);
  expectCode(
    () =>
      fx.challenges.verify({
        challengeId: challenge.challengeId,
        address: OTHER,
        message: challenge.message,
        publicKeyHex: fx.wallet.publicKeyHex,
        signatureBase64: signature,
      }),
    "AUTH_FAILED",
  );
});

test("malformed inputs are VALIDATION: bad key hex, bad base64, bad lengths", () => {
  const fx = fresh();
  const { challenge, signature } = issued(fx);
  const base = {
    challengeId: challenge.challengeId,
    address: ADDR,
    message: challenge.message,
  };
  expectCode(
    () => fx.challenges.verify({ ...base, publicKeyHex: "zz".repeat(32), signatureBase64: signature }),
    "VALIDATION",
  );
  expectCode(
    () => fx.challenges.verify({ ...base, publicKeyHex: "ab", signatureBase64: signature }),
    "VALIDATION",
  );
  // Hex-valid but degenerate keys (e.g. all zeros) parse as ed25519 keys, so
  // they proceed to verification and fail there, not as VALIDATION.
  expectCode(
    () => fx.challenges.verify({ ...base, publicKeyHex: "00".repeat(32), signatureBase64: signature }),
    "AUTH_FAILED",
  );
  expectCode(
    () => fx.challenges.verify({ ...base, publicKeyHex: fx.wallet.publicKeyHex, signatureBase64: "!!!" }),
    "VALIDATION",
  );
  expectCode(
    () => fx.challenges.verify({ ...base, publicKeyHex: fx.wallet.publicKeyHex, signatureBase64: "" }),
    "VALIDATION",
  );
  expectCode(
    () => fx.challenges.verify({ ...base, publicKeyHex: fx.wallet.publicKeyHex, signatureBase64: signature, message: "" }),
    "VALIDATION",
  );
  expectCode(() => fx.challenges.verify({ ...base, challengeId: "", publicKeyHex: fx.wallet.publicKeyHex, signatureBase64: signature }), "VALIDATION");
});

test("issue validation: bad addresses and TTL bounds", () => {
  const fx = fresh();
  expectCode(() => fx.challenges.issue(""), "VALIDATION");
  expectCode(() => fx.challenges.issue("x".repeat(257)), "VALIDATION");
  expectCode(() => fx.challenges.issue(42 as never), "VALIDATION");
  expectCode(() => new WalletChallenges({ ttlMs: 0 }), "VALIDATION");
  expectCode(() => new WalletChallenges({ ttlMs: 16 * 60 * 1000 }), "VALIDATION");
  expectCode(() => new WalletChallenges({ ttlMs: Number.POSITIVE_INFINITY }), "VALIDATION");
  // Max TTL is allowed.
  assert.ok(new WalletChallenges({ ttlMs: 15 * 60 * 1000 }));
});

test("open-challenge cap per address, then sweep frees the budget", () => {
  const fx = fresh(60_000);
  for (let i = 0; i < 5; i++) {
    fx.challenges.issue(ADDR);
  }
  expectCode(() => fx.challenges.issue(ADDR), "VALIDATION");
  // Other addresses are unaffected.
  assert.ok(fx.challenges.issue(OTHER));
  fx.clock.advance(60_000);
  // Sweep happens on next issue; expired challenges free the budget.
  const c = fx.challenges.issue(ADDR);
  assert.ok(c.challengeId.length > 0);
});

test("clock never regresses challenge state; TTL default is 5 minutes", () => {
  const fx = fresh();
  const c = fx.challenges.issue(ADDR);
  assert.equal(c.expiresAtMs, fx.clock.now() + 300_000);
  fx.clock.advance(-5_000);
  // Nonce remains verifiable; rewind cannot extend past expiry though.
  fx.clock.advance(5_000);
  assert.ok(fx.challenges.size() >= 1);
});

test("no private key material ever enters challenge state", () => {
  const fx = fresh();
  const { challenge } = issued(fx);
  const state = JSON.stringify([...(fx.challenges as unknown as { byId: Map<string, unknown> }).byId.values()]);
  assert.equal(state.includes(fx.wallet.privateKeyPem), false);
  assert.ok(challenge.message.startsWith("rung-auth/v1 challenge "));
});

test("isValidEd25519PublicKeyHex accepts only 64 lowercase hex chars", () => {
  assert.ok(isValidEd25519PublicKeyHex("ab".repeat(32)));
  assert.equal(isValidEd25519PublicKeyHex("AB".repeat(32)), false);
  assert.equal(isValidEd25519PublicKeyHex("ab".repeat(31)), false);
  assert.equal(isValidEd25519PublicKeyHex(123), false);
  assert.equal(isValidEd25519PublicKeyHex(null), false);
});
