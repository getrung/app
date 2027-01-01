/**
 * Test helpers for the auth package: ed25519 keypair generation and signing
 * (client-side stand-in), shared fake clock setup.
 */
import { generateKeyPairSync, sign as cryptoSign, createPrivateKey, createPublicKey } from "node:crypto";

export interface TestKeyPair {
  publicKeyHex: string;
  privateKeyPem: string;
}

/** Generate a random ed25519 keypair. Public key as 64 hex chars (32 bytes). */
export function generateEd25519(): TestKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return {
    publicKeyHex: pubDer.subarray(-32).toString("hex"),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }) as string,
  };
}

/** Sign a UTF-8 message with an ed25519 private key; returns base64. */
export function signEd25519(message: string, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  return cryptoSign(null, Buffer.from(message, "utf8"), key).toString("base64");
}

/** Recover a public key hex from a PEM (helper symmetry for tests). */
export function publicKeyHexOf(privateKeyPem: string): string {
  const pub = createPublicKey(privateKeyPem);
  const der = pub.export({ format: "der", type: "spki" }) as Buffer;
  return der.subarray(-32).toString("hex");
}
