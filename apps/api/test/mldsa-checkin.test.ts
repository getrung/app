/**
 * ML-DSA check-in authorization wired into the stored check-in flow:
 * real HTTP server on an ephemeral 127.0.0.1 port, real ML-DSA keypairs
 * (node:crypto, FIPS 204 ML-DSA-65). Covers the brief's four crypto cases
 * end-to-end plus the fail-closed wiring around them:
 *   - disabled layer => check-ins behave exactly as before;
 *   - enabled + valid signature => 200 and the rung closes;
 *   - tampered payload (field swap) => denied, state unchanged;
 *   - wrong key => denied;
 *   - classical (ed25519) / forged signature => denied;
 *   - signature sent while disabled => rejected (never silently ignored);
 *   - proof is bound to ladder id, rung index, actor AND height.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../src/server.ts";
import { setCore, resetCore, type CoreSurface } from "../src/core-adapter.ts";
import type { RungTerm, LadderParams } from "../../../packages/core/src/ladder.ts";
import { generateMldsaKeyPair, signCheckin, MldsaError, MldsaCheckinVerifier } from "../../../packages/mldsa/src/index.ts";
import crypto from "node:crypto";

// ---------------------------------------------------------------------------
// Spec-faithful core double (same shape as lane6.test.ts)
// ---------------------------------------------------------------------------

function validateLadderParams(params: LadderParams): void {
  if (params.owner === params.heir) {
    throw Object.assign(new Error("owner and heir must differ"), { code: "INVALID_ADDRESSES", name: "RungError" });
  }
  if (params.rungCount < 1 || params.rungCount > 1024) {
    throw Object.assign(new Error("rungCount out of range"), { code: "INVALID_COUNT", name: "RungError" });
  }
  if (params.silenceBlocks < 1 || params.silenceBlocks > 365 * 2880) {
    throw Object.assign(new Error("silenceBlocks out of range"), { code: "INVALID_PERIOD", name: "RungError" });
  }
  if (params.periodBlocks < 1 || params.periodBlocks > 30 * 2880) {
    throw Object.assign(new Error("periodBlocks out of range"), { code: "INVALID_PERIOD", name: "RungError" });
  }
  if (params.totalAmountMicroNoid < params.rungCount * 1_000) {
    throw Object.assign(new Error("total too small"), { code: "INVALID_AMOUNT", name: "RungError" });
  }
  if (params.totalAmountMicroNoid > 1_000_000_000_000) {
    throw Object.assign(new Error("total too large"), { code: "INVALID_AMOUNT", name: "RungError" });
  }
  if (params.totalAmountMicroNoid % params.rungCount !== 0) {
    throw Object.assign(new Error("must divide evenly"), { code: "INVALID_AMOUNT", name: "RungError" });
  }
  if (params.maxFeeMicroNoid < 100) {
    throw Object.assign(new Error("fee cap too low"), { code: "INVALID_AMOUNT", name: "RungError" });
  }
}

function buildTerms(params: LadderParams): RungTerm[] {
  validateLadderParams(params);
  const perRung = params.totalAmountMicroNoid / params.rungCount;
  const base = params.startHeight + params.silenceBlocks;
  return Array.from({ length: params.rungCount }, (_, k) => ({
    index: k,
    payer: params.heir,
    payee: params.owner,
    expiryHeight: base + k * params.periodBlocks,
    maxFeeMicroNoid: params.maxFeeMicroNoid,
    amountMicroNoid: perRung,
  }));
}

const fakeCore: CoreSurface = {
  validateLadderParams,
  buildTerms,
  estimateFundingTxFee: (n) => 5_000 + 100 * 1 + 700 * (1 + n) + 2_500 * n,
  estimateCloseFee: () => 5_000 + 100 * 1 + 700 * 1,
  estimateCheckInFee: (collectCount, freshRungCount) =>
    collectCount * (5_000 + 100 + 700) + (freshRungCount > 0 ? 5_000 + 100 + 700 * (1 + freshRungCount) + 2_500 * freshRungCount : 0),
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const VALID_PLAN = {
  owner: "noid1owner",
  heir: "noid1heir",
  startHeight: 1_000,
  silenceBlocks: 2_880,
  periodBlocks: 144,
  rungCount: 4,
  totalAmountMicroNoid: 40_000,
  maxFeeMicroNoid: 5_800,
};

interface Started {
  baseUrl: string;
  close: () => Promise<void>;
}

async function start(opts: Parameters<typeof startServer>[0] = {}): Promise<Started> {
  setCore(fakeCore);
  const { port, close } = await startServer({ port: 0, ...opts });
  return { baseUrl: `http://127.0.0.1:${port}`, close };
}

interface Resp {
  status: number;
  json: any;
}

async function req(
  base: string,
  path: string,
  method: string,
  body: unknown,
): Promise<Resp> {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json };
}

async function createLadder(s: Started): Promise<{ id: string; terms: RungTerm[] }> {
  const res = await req(s.baseUrl, "/ladders", "POST", VALID_PLAN);
  assert.equal(res.status, 201);
  return res.json;
}

/** Check-in body for rung 0 as owner at a valid height. */
function checkinBody(index = 0, actor: "owner" | "heir" = "owner", height?: number) {
  return { index, actor, height: height ?? 1_500 };
}

test("disabled layer: check-in flow behaves exactly as before", async () => {
  const s = await start();
  try {
    const ladder = await createLadder(s);
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", checkinBody());
    assert.equal(res.status, 200);
    assert.equal(res.json.rung.status, "closed-by-owner");
  } finally {
    await s.close();
    resetCore();
  }
});

test("enabled: valid ML-DSA signature records the check-in", async () => {
  const kp = generateMldsaKeyPair();
  const s = await start({ checkinSignatures: { keys: { "owner-key": kp.publicKeyHex } } });
  try {
    const ladder = await createLadder(s);
    const body = checkinBody();
    const signatureBase64 = signCheckin(
      { ladderId: ladder.id, index: body.index, actor: body.actor, height: body.height },
      kp.secretKeyHex,
    );
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...body,
      mldsa: { keyId: "owner-key", signatureBase64 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.rung.status, "closed-by-owner");
  } finally {
    await s.close();
    resetCore();
  }
});

test("enabled: missing signature is denied before any state change", async () => {
  const kp = generateMldsaKeyPair();
  const s = await start({ checkinSignatures: { keys: { "owner-key": kp.publicKeyHex } } });
  try {
    const ladder = await createLadder(s);
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", checkinBody());
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "VALIDATION");
    // Rung must still be funded.
    const view = await req(s.baseUrl, `/ladders/${ladder.id}`, "GET", undefined);
    assert.equal(view.json.rungs[0].status, "funded");
  } finally {
    await s.close();
    resetCore();
  }
});

test("enabled: tampered payload is rejected and state is unchanged", async () => {
  const kp = generateMldsaKeyPair();
  const s = await start({ checkinSignatures: { keys: { "owner-key": kp.publicKeyHex } } });
  try {
    const ladder = await createLadder(s);
    // Signed for rung 0 at height 1500, submitted for rung 1: field swap
    // must not pass.
    const signatureBase64 = signCheckin(
      { ladderId: ladder.id, index: 0, actor: "owner", height: 1_500 },
      kp.secretKeyHex,
    );
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      index: 1,
      actor: "owner",
      height: 1_500,
      mldsa: { keyId: "owner-key", signatureBase64 },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, "FORBIDDEN");
    // Height tamper too: same signature, different claimed height.
    const res2 = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      index: 0,
      actor: "owner",
      height: 1_501,
      mldsa: { keyId: "owner-key", signatureBase64 },
    });
    assert.equal(res2.status, 403);
    // Nothing closed.
    const view = await req(s.baseUrl, `/ladders/${ladder.id}`, "GET", undefined);
    assert.equal(view.json.rungs[0].status, "funded");
    assert.equal(view.json.rungs[1].status, "funded");
  } finally {
    await s.close();
    resetCore();
  }
});

test("enabled: wrong key is rejected", async () => {
  const server = generateMldsaKeyPair();
  const attacker = generateMldsaKeyPair();
  const s = await start({ checkinSignatures: { keys: { "owner-key": server.publicKeyHex } } });
  try {
    const ladder = await createLadder(s);
    const body = checkinBody();
    // Signed by a key the server never registered.
    const signatureBase64 = signCheckin(
      { ladderId: ladder.id, index: body.index, actor: body.actor, height: body.height },
      attacker.secretKeyHex,
    );
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...body,
      mldsa: { keyId: "owner-key", signatureBase64 },
    });
    assert.equal(res.status, 403);
    // Also: registered key id with a forged-random signature.
    const res2 = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...body,
      mldsa: { keyId: "owner-key", signatureBase64: crypto.randomBytes(3309).toString("base64") },
    });
    assert.equal(res2.status, 403);
  } finally {
    await s.close();
    resetCore();
  }
});

test("enabled: classical (ed25519) signature is rejected", async () => {
  const kp = generateMldsaKeyPair();
  const s = await start({ checkinSignatures: { keys: { "owner-key": kp.publicKeyHex } } });
  try {
    const ladder = await createLadder(s);
    const body = checkinBody();
    const message =
      `rung-checkin/v1 mldsa65 ladder:${ladder.id} ` +
      `rung:${body.index} actor:${body.actor} height:${body.height}`;
    const ed = crypto.generateKeyPairSync("ed25519");
    const classicalSig = crypto.sign(null, Buffer.from(message, "utf8"), ed.privateKey).toString("base64");
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...body,
      mldsa: { keyId: "owner-key", signatureBase64: classicalSig },
    });
    assert.equal(res.status, 403);
  } finally {
    await s.close();
    resetCore();
  }
});

test("enabled: unknown key id is rejected (registry is authoritative)", async () => {
  const kp = generateMldsaKeyPair();
  const s = await start({ checkinSignatures: { keys: { "owner-key": kp.publicKeyHex } } });
  try {
    const ladder = await createLadder(s);
    const body = checkinBody();
    const signatureBase64 = signCheckin(
      { ladderId: ladder.id, index: body.index, actor: body.actor, height: body.height },
      kp.secretKeyHex,
    );
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...body,
      mldsa: { keyId: "attacker-key", signatureBase64 },
    });
    assert.equal(res.status, 403);
  } finally {
    await s.close();
    resetCore();
  }
});

test("disabled layer: sending a proof is rejected, never silently ignored", async () => {
  const kp = generateMldsaKeyPair();
  const s = await start();
  try {
    const ladder = await createLadder(s);
    const body = checkinBody();
    const signatureBase64 = signCheckin(
      { ladderId: ladder.id, index: body.index, actor: body.actor, height: body.height },
      kp.secretKeyHex,
    );
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...body,
      mldsa: { keyId: "owner-key", signatureBase64 },
    });
    assert.equal(res.status, 400);
    const view = await req(s.baseUrl, `/ladders/${ladder.id}`, "GET", undefined);
    assert.equal(view.json.rungs[0].status, "funded");
  } finally {
    await s.close();
    resetCore();
  }
});

test("heir recovery is signature-bound too", async () => {
  const owner = generateMldsaKeyPair();
  const heir = generateMldsaKeyPair();
  const s = await start({
    checkinSignatures: {
      keys: { "owner-key": owner.publicKeyHex, "heir-key": heir.publicKeyHex },
    },
  });
  try {
    const ladder = await createLadder(s);
    // Heir may act only at/after expiry; rung 0 expires at 1000+2880=3880.
    const body = { index: 0, actor: "heir", height: 4_000 };
    const signatureBase64 = signCheckin(
      { ladderId: ladder.id, index: body.index, actor: body.actor, height: body.height },
      heir.secretKeyHex,
    );
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...body,
      mldsa: { keyId: "heir-key", signatureBase64 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.rung.status, "closed-by-heir");
  } finally {
    await s.close();
    resetCore();
  }
});

test("heir cannot reuse an owner signature for the same rung", async () => {
  const owner = generateMldsaKeyPair();
  const heir = generateMldsaKeyPair();
  const s = await start({
    checkinSignatures: {
      keys: { "owner-key": owner.publicKeyHex, "heir-key": heir.publicKeyHex },
    },
  });
  try {
    const ladder = await createLadder(s);
    // Owner-signed at pre-expiry height; heir submits same rung post-expiry
    // with the owner's signature: actor+height binding must reject it.
    const ownerSig = signCheckin({ ladderId: ladder.id, index: 0, actor: "owner", height: 1_500 }, owner.secretKeyHex);
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      index: 0,
      actor: "heir",
      height: 4_000,
      mldsa: { keyId: "heir-key", signatureBase64: ownerSig },
    });
    assert.equal(res.status, 403);
  } finally {
    await s.close();
    resetCore();
  }
});

test("malformed proof shapes are VALIDATION errors", async () => {
  const kp = generateMldsaKeyPair();
  const s = await start({ checkinSignatures: { keys: { "owner-key": kp.publicKeyHex } } });
  try {
    const ladder = await createLadder(s);
    const path = `/ladders/${ladder.id}/checkins`;
    const noSig = await req(s.baseUrl, path, "POST", { ...checkinBody(), mldsa: { keyId: "owner-key" } });
    assert.equal(noSig.status, 400);
    const badB64 = await req(s.baseUrl, path, "POST", {
      ...checkinBody(),
      mldsa: { keyId: "owner-key", signatureBase64: "!!!" },
    });
    assert.equal(badB64.status, 400);
    const extra = await req(s.baseUrl, path, "POST", {
      ...checkinBody(),
      mldsa: { keyId: "owner-key", signatureBase64: "AAAA", note: "x" },
    });
    assert.equal(extra.status, 400);
    const badId = await req(s.baseUrl, path, "POST", {
      ...checkinBody(),
      mldsa: { keyId: "", signatureBase64: "AAAA" },
    });
    assert.equal(badId.status, 400);
  } finally {
    await s.close();
    resetCore();
  }
});

test("empty checkinSignatures config stops startup (fail closed)", () => {
  assert.throws(() => new MldsaCheckinVerifier({ publicKeys: {} }), MldsaError);
});

test("async verifier: rejected promise denies the check-in (no state change)", async () => {
  const s = await start({
    checkinSignatures: {
      verify: (input: { signatureBase64: string }) =>
        input.signatureBase64 === "AAAA"
          ? Promise.reject(new Error("denied by async verifier"))
          : Promise.resolve(),
    },
  });
  try {
    const ladder = await createLadder(s);
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...checkinBody(),
      mldsa: { keyId: "owner-key", signatureBase64: "AAAA" },
    });
    assert.equal(res.status, 403);
    const view = await req(s.baseUrl, `/ladders/${ladder.id}`, "GET", undefined);
    assert.equal(view.json.rungs[0].status, "funded");
  } finally {
    await s.close();
    resetCore();
  }
});

test("async verifier: resolving promise records the check-in", async () => {
  const kp = generateMldsaKeyPair();
  const s = await start({
    checkinSignatures: {
      async verify(input: { keyId: string; signatureBase64: string }) {
        if (input.keyId !== "owner-key") throw new Error("unregistered");
        // Delegate to the real verifier to prove the async path works with
        // a genuine crypto check.
        const { MldsaCheckinVerifier } = await import("../../../packages/mldsa/src/index.ts");
        // Verify the signature BEFORE returning the promise (the real
        // verifier's contract).
        new MldsaCheckinVerifier({ publicKeys: { "owner-key": kp.publicKeyHex } })
          .verify(input as never);
      },
    },
  });
  try {
    const ladder = await createLadder(s);
    const body = checkinBody();
    const signatureBase64 = signCheckin(
      { ladderId: ladder.id, index: body.index, actor: body.actor, height: body.height },
      kp.secretKeyHex,
    );
    const res = await req(s.baseUrl, `/ladders/${ladder.id}/checkins`, "POST", {
      ...body,
      mldsa: { keyId: "owner-key", signatureBase64 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.rung.status, "closed-by-owner");
  } finally {
    await s.close();
    resetCore();
  }
});
