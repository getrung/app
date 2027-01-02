/**
 * ML-DSA key handling tests: generation, round-trips, and malformed-input
 * rejection. Crypto behavior (sign/verify outcomes) lives in checkin.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  MLDSA_PARAMETER_SET,
  MLDSA_PUBLIC_KEY_BYTES,
  MLDSA_SECRET_KEY_BYTES,
  MLDSA_SIGNATURE_BYTES,
  generateMldsaKeyPair,
  exportPublicKeyHex,
  exportSecretKeyHex,
  importPublicKey,
  importSecretKey,
} from "../src/index.ts";
import { MldsaError } from "../src/index.ts";
import crypto from "node:crypto";

test("generateMldsaKeyPair produces an ML-DSA-65 pair with FIPS 204 sizes", () => {
  const kp = generateMldsaKeyPair();
  // DER encodings wrap the raw FIPS 204 key material; the exact wrapper
  // size varies across OpenSSL builds, so assert the raw-key floor: the
  // encoded key can never be SMALLER than the raw FIPS 204 size.
  assert.ok(
    kp.publicKeyHex.length / 2 >= MLDSA_PUBLIC_KEY_BYTES,
    `public key DER (${kp.publicKeyHex.length / 2}) below raw FIPS 204 size`,
  );
  assert.ok(
    kp.secretKeyHex.length / 2 >= MLDSA_SECRET_KEY_BYTES,
    `secret key DER (${kp.secretKeyHex.length / 2}) below raw FIPS 204 size`,
  );
  // The type check is the real gate: parse both halves and confirm they
  // are genuine ML-DSA keys, not merely byte-count-plausible blobs.
  const pub = importPublicKey(kp.publicKeyHex);
  assert.equal(pub.asymmetricKeyType, MLDSA_PARAMETER_SET);
  const secret = importSecretKey(kp.secretKeyHex);
  assert.equal(secret.asymmetricKeyType, MLDSA_PARAMETER_SET);
});

test("public key round-trips through hex SPKI DER; secret through PKCS#8", () => {
  const kp = generateMldsaKeyPair();
  const pub = importPublicKey(kp.publicKeyHex);
  assert.equal(exportPublicKeyHex(pub), kp.publicKeyHex);
  const secret = importSecretKey(kp.secretKeyHex);
  assert.equal(exportSecretKeyHex(secret), kp.secretKeyHex);
});

test("two generated keypairs are always distinct", () => {
  const a = generateMldsaKeyPair();
  const b = generateMldsaKeyPair();
  assert.notEqual(a.publicKeyHex, b.publicKeyHex);
  assert.notEqual(a.secretKeyHex, b.secretKeyHex);
});

test("importPublicKey rejects malformed hex with MALFORMED", () => {
  assert.throws(() => importPublicKey(""), MldsaError);
  assert.throws(() => importPublicKey("0"), MldsaError); // odd length
  assert.throws(() => importPublicKey("zzzz"), MldsaError); // non-hex
  assert.throws(() => importPublicKey("aabbcc"), MldsaError); // valid hex, junk DER
  assert.throws(() => importPublicKey(123 as unknown as string), MldsaError);
});

test("importPublicKey rejects a classical (ed25519) key disguised in DER", () => {
  const ed = crypto.generateKeyPairSync("ed25519");
  const edDer = ed.publicKey.export({ format: "der", type: "spki" }).toString("hex");
  assert.throws(() => importPublicKey(edDer), MldsaError);
});

test("importSecretKey rejects malformed hex and non-ML-DSA keys", () => {
  assert.throws(() => importSecretKey("00"), MldsaError);
  const ed = crypto.generateKeyPairSync("ed25519");
  const edDer = ed.privateKey.export({ format: "der", type: "pkcs8" }).toString("hex");
  assert.throws(() => importSecretKey(edDer), MldsaError);
});

test("export helpers reject keys of the wrong type or algorithm", () => {
  const ed = crypto.generateKeyPairSync("ed25519");
  assert.throws(() => exportPublicKeyHex(ed.publicKey), MldsaError);
  // A private key passed where a public key is expected must fail, not
  // silently export.
  const kp = generateMldsaKeyPair();
  const secret = importSecretKey(kp.secretKeyHex);
  assert.throws(() => exportPublicKeyHex(secret), MldsaError);
});

test("ML-DSA signature size constant matches a real signature", () => {
  const kp = generateMldsaKeyPair();
  const sig = crypto.sign(
    null,
    Buffer.from("size probe"),
    importSecretKey(kp.secretKeyHex),
  );
  assert.equal(sig.length, MLDSA_SIGNATURE_BYTES);
});
