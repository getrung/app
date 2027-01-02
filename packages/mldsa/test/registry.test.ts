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
  // Owner key trying the heir role: denied before crypto.
  const heirBody = { ...OWNER, actor: "heir" as const, height: 5_000 };
  assert.throws(
    () => v.verify({ ...heirBody, keyId: "owner", signatureBase64: ownerSig }),
    MldsaError,
  );
  // Heir key acting as heir: fine.
  const heirSig = signCheckin(heirBody, heir.secretKeyHex);
  assert.doesNotThrow(() =>
    v.verify({ ...heirBody, keyId: "heir", signatureBase64: heirSig }),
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
  assert.throws(
    () =>
      v.verify({
        ...OWNER,
        ladderId: "lddr-b",
        keyId: "scoped",
        signatureBase64: sig,
      }),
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
    (err: unknown) => err instanceof MldsaError && err.code === "VERIFY_FAILED",
  );
  // Garbage signature under an out-of-scope request must report the SCOPE
  // denial (authorization happens first; a verifier that leaks "bad
  // signature" instead of "not your ladder" would be a grant oracle).
  assert.throws(
    () => v.verify({ ...OWNER, ladderId: "lddr-b", keyId: "k", signatureBase64: "AAAA" }),
    (err: unknown) => err instanceof MldsaError && err.message.includes("granted for this ladder"),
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
