/**
 * The four brief-mandated ML-DSA check-in cases, plus payload-binding and
 * malformed-input edges:
 *   1. a valid ML-DSA signature passes;
 *   2. a tampered payload is rejected;
 *   3. a wrong key is rejected;
 *   4. a classical (ed25519) / forged signature is rejected.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { signCheckin, verifyCheckin, buildCheckinPayload, importPublicKey, MldsaError } from "../src/index.ts";
import { PAYLOAD, fixtureKeyPair, otherKeyPair } from "./helpers.ts";

test("valid ML-DSA signature passes verification", () => {
  const kp = fixtureKeyPair();
  const sig = signCheckin(PAYLOAD, kp.secretKeyHex);
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, sig), true);
});

test("tampered payload is rejected", () => {
  const kp = fixtureKeyPair();
  const sig = signCheckin(PAYLOAD, kp.secretKeyHex);
  // Every bound field flipped independently: a signature must only validate
  // the exact payload it was produced over.
  assert.equal(verifyCheckin({ ...PAYLOAD, index: PAYLOAD.index + 1 }, kp.publicKeyHex, sig), false);
  assert.equal(verifyCheckin({ ...PAYLOAD, height: PAYLOAD.height + 1 }, kp.publicKeyHex, sig), false);
  assert.equal(verifyCheckin({ ...PAYLOAD, actor: "heir" }, kp.publicKeyHex, sig), false);
  assert.equal(verifyCheckin({ ...PAYLOAD, ladderId: "lddr-other" }, kp.publicKeyHex, sig), false);
  // Byte-level tamper of the payload the verifier rebuilds is impossible by
  // construction, but a tampered SIGNATURE must fail too.
  const sigBytes = Buffer.from(sig, "base64");
  const flipped = Buffer.from(sigBytes);
  flipped[100] ^= 0x01;
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, flipped.toString("base64")), false);
});

test("wrong key is rejected", () => {
  const signer = fixtureKeyPair();
  const impostor = otherKeyPair();
  const sig = signCheckin(PAYLOAD, impostor.secretKeyHex);
  assert.equal(verifyCheckin(PAYLOAD, signer.publicKeyHex, sig), false);
  // And the reverse registration: right signer shape, wrong registered key.
  const sigReal = signCheckin(PAYLOAD, signer.secretKeyHex);
  assert.equal(verifyCheckin(PAYLOAD, impostor.publicKeyHex, sigReal), false);
});

test("classical (ed25519) signature is rejected", () => {
  const kp = fixtureKeyPair();
  const message = buildCheckinPayload(PAYLOAD);
  const ed = crypto.generateKeyPairSync("ed25519");
  const classicalSig = crypto.sign(null, Buffer.from(message, "utf8"), ed.privateKey);
  // Well-formed base64 of a classical signature over the same bytes must not
  // verify under ML-DSA.
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, classicalSig.toString("base64")), false);
  // Even the ML-DSA public key compared against an ed25519 key object is a
  // different algorithm: the import layer rejects it outright.
  assert.throws(
    () => importPublicKey(ed.publicKey.export({ format: "der", type: "spki" }).toString("hex")),
    MldsaError,
  );
});

test("forged garbage signature is rejected", () => {
  const kp = fixtureKeyPair();
  // Random bytes at exactly ML-DSA-65 signature length: no structural
  // advantage, just an attempted forgery.
  const garbage = crypto.randomBytes(3309);
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, garbage.toString("base64")), false);
  // All-zero signature.
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, Buffer.alloc(3309).toString("base64")), false);
});

test("malformed signature or key encodings throw MALFORMED, not false", () => {
  const kp = fixtureKeyPair();
  assert.throws(() => verifyCheckin(PAYLOAD, kp.publicKeyHex, "not base64!!"), MldsaError);
  assert.throws(() => verifyCheckin(PAYLOAD, kp.publicKeyHex, ""), MldsaError);
  assert.throws(() => verifyCheckin(PAYLOAD, "aabbcc", signCheckin(PAYLOAD, kp.secretKeyHex)), MldsaError);
});

test("malformed payloads are rejected before any crypto runs", () => {
  const kp = fixtureKeyPair();
  for (const bad of [
    { ...PAYLOAD, index: -1 },
    { ...PAYLOAD, height: 1.5 },
    { ...PAYLOAD, actor: "attacker" },
    { ...PAYLOAD, ladderId: "" },
    { ...PAYLOAD, ladderId: "../etc" },
  ]) {
    assert.throws(() => signCheckin(bad as typeof PAYLOAD, kp.secretKeyHex), MldsaError);
    assert.throws(
      () => verifyCheckin(bad as typeof PAYLOAD, kp.publicKeyHex, Buffer.alloc(10).toString("base64")),
      MldsaError,
    );
  }
});

test("canonical payload is deterministic and field-bound", () => {
  const a = buildCheckinPayload(PAYLOAD);
  const b = buildCheckinPayload({ ...PAYLOAD });
  assert.equal(a, b);
  assert.match(a, /^rung-checkin\/v1 mldsa65 ladder:/);
  assert.match(a, /actor:owner/);
  assert.notEqual(
    buildCheckinPayload(PAYLOAD),
    buildCheckinPayload({ ...PAYLOAD, index: PAYLOAD.index + 1 }),
  );
});

test("RFC 4648 final-quantum validation rejects malformed base64", () => {
  const kp = fixtureKeyPair();
  const sig = signCheckin(PAYLOAD, kp.secretKeyHex);
  // Node's decoder would silently accept these; the verifier must not.
  for (const bad of ["A", "AA=A", "AAAA=", "AAAA=="]) {
    assert.throws(
      () => verifyCheckin(PAYLOAD, kp.publicKeyHex, bad),
      MldsaError,
      `expected MALFORMED for ${bad.slice(0, 20)}`,
    );
  }
  // Truncated-but-RFC-valid encodings (3 data chars + 1 pad, 2 + 2 pad)
  // pass the shape check and must fail verification (false), not throw.
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, sig.slice(0, -1) + "="), false);
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, sig.slice(0, -2) + "=="), false);
  // The real signature (padded, 3309 bytes) and its unpadded form both
  // still verify.
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, sig), true);
  const unpadded = sig.replace(/=+$/, "");
  assert.equal(verifyCheckin(PAYLOAD, kp.publicKeyHex, unpadded), true);
});
