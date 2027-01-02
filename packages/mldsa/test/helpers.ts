/** Shared test fixtures for the ML-DSA package tests. */
import { generateMldsaKeyPair, type MldsaKeyPair } from "../src/keys.ts";

/** A valid check-in payload (any shape-valid values work for crypto tests). */
export const PAYLOAD = {
  ladderId: "lddr-test-1",
  index: 2,
  actor: "owner",
  height: 4_200,
} as const;

let cached: MldsaKeyPair | undefined;

/** One keypair reused across tests (keygen is slow-ish; results don't interact). */
export function fixtureKeyPair(): MldsaKeyPair {
  cached ??= generateMldsaKeyPair();
  return cached;
}

/** A second, independent keypair (for wrong-key tests). */
export function otherKeyPair(): MldsaKeyPair {
  return generateMldsaKeyPair();
}
