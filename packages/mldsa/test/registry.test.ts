/**
 * Registry verifier tests: grant scoping (ladder + actor), fail-closed
 * construction, and the authorization-before-crypto ordering.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  MldsaCheckinVerifier,
  signCheckin,
  generateMldsaKeyPair,
  MldsaError,
} from "../src/index.ts";

const OWNER = {
  ladderId: "lddr-a",
  index: 0,
  actor: "owner",
  height: 1_000,
} as const;

test("plain string grant: all ladders, both actors", () => {
  const kp = generateMldsaKeyPair();
  const v = new MldsaCheckinVerifier({ publicKeys: { k: kp.publicKeyHex } });
  const sig = signCheckin(OWNER, kp.secretKeyHex);
  assert.doesNotThrow(() =>
    v.verify({ ...OWNER, keyId: "k", signatureBase64: sig }),
  );
  // Heir actor also covered by the default grant.
  const heirSig = signCheckin({ ...OWNER, actor: "heir", height: 5_000 }, kp.secretKeyHex);
  assert.doesNotThrow(() =>
    v.verify({ ...OWNER, actor: "heir", height: 5_000, keyId: "k", signatureBase64: heirSig }),
  );
});

test("actor-scoped grant: owner key cannot act as heir and vice versa", () => {
  const owner = generateMldsaKeyPair();
  const heir = generateMldsaKeyPair();
  const v = new MldsaCheckinVerifier({
    publicKeys: {
      owner: { publicKeyHex: owner.publicKeyHex, actors: ["owner"] },
      heir: { publicKeyHex: heir.publicKeyHex, actors: ["heir"] },
    },
  });
  const ownerSig = signCheckin(OWNER, owner.secretKeyHex);
  assert.doesNotThrow(() =>
    v.verify({ ...OWNER, keyId: "owner", signatureBase64: ownerSig }),
  );
  // Owner key trying the heir role: denied. The request carries a
  // CRYPTOGRAPHICALLY VALID owner signature over the heir payload, so the
  // denial proves actor-scope enforcement, not a signature failure.
  const heirBody = { ...OWNER, actor: "heir" as const, height: 5_000 };
  const ownerSigForHeir = signCheckin(heirBody, owner.secretKeyHex);
  assert.throws(
    () => v.verify({ ...heirBody, keyId: "owner", signatureBase64: ownerSigForHeir }),
    MldsaError,
  );
  // Heir key acting as heir: fine.
  const heirSig = signCheckin(heirBody, heir.secretKeyHex);
  assert.doesNotThrow(() =>
    v.verify({ ...heirBody, keyId: "heir", signatureBase64: heirSig }),
  );
  // Reverse denial: heir key signing an owner payload (valid heir
  // signature over OWNER) is denied by actor scope alone.
  const heirSigForOwner = signCheckin(OWNER, heir.secretKeyHex);
  assert.throws(
    () => v.verify({ ...OWNER, keyId: "heir", signatureBase64: heirSigForOwner }),
    MldsaError,
  );
});

test("ladder-scoped grant: key works only for its ladders", () => {
  const kp = generateMldsaKeyPair();
  const v = new MldsaCheckinVerifier({
    publicKeys: {
      scoped: { publicKeyHex: kp.publicKeyHex, ladders: ["lddr-a"] },
    },
  });
  const sig = signCheckin(OWNER, kp.secretKeyHex);
  assert.doesNotThrow(() =>
    v.verify({ ...OWNER, keyId: "scoped", signatureBase64: sig }),
  );
  // The denied request carries a CRYPTOGRAPHICALLY VALID signature over
  // the lddr-b payload (same key), so the denial proves ladder-scope
  // enforcement, not a signature failure.
  const otherLadder = { ...OWNER, ladderId: "lddr-b" };
  const sigB = signCheckin(otherLadder, kp.secretKeyHex);
  assert.throws(
    () => v.verify({ ...otherLadder, keyId: "scoped", signatureBase64: sigB }),
    MldsaError,
  );
});

test("unknown key id and out-of-scope requests fail identically, before crypto", () => {
  const kp = generateMldsaKeyPair();
  const v = new MldsaCheckinVerifier({
    publicKeys: { k: { publicKeyHex: kp.publicKeyHex, ladders: ["lddr-a"], actors: ["owner"] } },
  });
  const sig = signCheckin(OWNER, kp.secretKeyHex);
  assert.throws(
    () => v.verify({ ...OWNER, keyId: "nope", signatureBase64: sig }),
    MldsaError,
  );
  // Garbage signature under an out-of-scope request must report the SAME
  // denial as an unknown key (authorization happens first and its message
  // is shared, so a probe learns nothing about registry shape).
  try {
    v.verify({ ...OWNER, ladderId: "lddr-b", keyId: "k", signatureBase64: "AAAA" });
    assert.fail("must throw");
  } catch (err) {
    assert.ok(err instanceof MldsaError);
    assert.equal(err.message, "check-in signature authorization failed");
  }
  try {
    v.verify({ ...OWNER, keyId: "nope", signatureBase64: sig });
    assert.fail("must throw");
  } catch (err) {
    assert.ok(err instanceof MldsaError);
    assert.equal(err.message, "check-in signature authorization failed");
  }
});

test("invalid signature under a granted key denies with the SAME message as unknown keys", () => {
  const kp = generateMldsaKeyPair();
  const v = new MldsaCheckinVerifier({ publicKeys: { k: kp.publicKeyHex } });
  const shared = "check-in signature authorization failed";
  // Valid shape, wrong signature bytes: denial, not a distinguishable
  // "bad signature" message.
  assert.throws(
    () => v.verify({ ...OWNER, keyId: "k", signatureBase64: Buffer.alloc(3309).toString("base64") }),
    (err: unknown) => err instanceof MldsaError && err.message === shared,
  );
  // Identical message for an unknown key id.
  assert.throws(
    () => v.verify({ ...OWNER, keyId: "nope", signatureBase64: Buffer.alloc(3309).toString("base64") }),
    (err: unknown) => err instanceof MldsaError && err.message === shared,
  );
});

test("construction is fail-closed: zero keys, bad hex, bad scopes stop startup", () => {
  assert.throws(() => new MldsaCheckinVerifier({ publicKeys: {} }), MldsaError);
  assert.throws(
    () => new MldsaCheckinVerifier({ publicKeys: { k: "aabbcc" } }),
    MldsaError,
  );
  const kp = generateMldsaKeyPair();
  assert.throws(
    () => new MldsaCheckinVerifier({ publicKeys: { k: { publicKeyHex: kp.publicKeyHex, ladders: [] } } }),
    MldsaError,
  );
  assert.throws(
    () => new MldsaCheckinVerifier({ publicKeys: { k: { publicKeyHex: kp.publicKeyHex, actors: [] } } }),
    MldsaError,
  );
  assert.throws(
    () => new MldsaCheckinVerifier({ publicKeys: { k: { publicKeyHex: kp.publicKeyHex, actors: ["admin" as "owner"] } } }),
    MldsaError,
  );
  assert.throws(
    () => new MldsaCheckinVerifier({ publicKeys: { "": kp.publicKeyHex } }),
    MldsaError,
  );
});
