# packages/mldsa — ML-DSA (NIST FIPS 204) check-in authorization

Quantum-safe authorization for the Rung check-in / claim layer: ML-DSA-65
keypair generation, canonical check-in payload signing (client side), and
server-side verification against a registered public-key registry.
TypeScript, erasable syntax only, Node 24 built-ins only, zero dependencies
— ML-DSA comes from `node:crypto`, natively supported since Node 24.6.0
(engines floor: `>=24.6.0`; earlier Node 24 releases cannot run the ML-DSA
operations).

**Scope boundary (honest limit):** this protects WHO can authorize a
check-in or heir claim — the authorization layer only. It does NOT make the
rung chain itself post-quantum; chain-level signatures are out of scope.

## Parameter set

ML-DSA-65 (FIPS 204 category 3): 1952-byte public keys, 4032-byte secret
keys, 3309-byte pure signatures. Keys travel as hex of the standard SPKI
(public) / PKCS#8 (secret) DER encodings so any FIPS 204 implementation can
consume them. The secret key lives only with the check-in client; the
server registry holds public keys only.

## Canonical payload

```
rung-checkin/v1 mldsa65 ladder:<id> rung:<index> actor:<actor> height:<height>
```

Every field the server acts on is inside the signed bytes, so nothing can
be swapped post-signature: a signature for rung 2 cannot be replayed for
rung 3, a signature at one height cannot be replayed claiming another, and
an owner signature cannot be reused by the heir (the actor is bound too).
Pure ML-DSA signing (FIPS 204 §5.2, Pure ML-DSA.Sign), no external
pre-hashing.

## Interface summary

- `generateMldsaKeyPair()` — fresh ML-DSA-65 pair (`publicKeyHex`,
  `secretKeyHex`); backed by the platform CSPRNG, no caller-supplied
  entropy accepted.
- `signCheckin(payload, secretKeyHex)` — base64 signature over the
  canonical payload.
- `verifyCheckin(payload, publicKeyHex, signatureBase64)` — `true` only for
  an exact payload match. Malformed encodings throw `MldsaError(MALFORMED)`;
  well-formed but invalid signatures (tampered payload, wrong key, forged or
  classical signature) return `false`.
- `MldsaCheckinVerifier` — the default `CheckinSignatureVerifier` port
  implementation for apps/api: `keyId -> publicKeyHex` registry (or a scoped
  grant object), parsed eagerly at construction (a malformed configured key
  stops startup instead of turning every check-in into a denial), verifies
  and throws typed failures otherwise. Grants can scope a key to specific
  ladders (`ladders: ["lddr-a"]`, default all) and roles
  (`actors: ["owner"]`, default both); authorization scope is checked
  BEFORE crypto, so grant violations and unknown keys are indistinguishable
  denials and never a signature-validity oracle.

## Fail-closed contract

Unknown key id, unparseable key, malformed signature and invalid signature
are ALL denials. Disabled is a deployment decision: when apps/api runs
without `checkinSignatures` configured, the check-in flow behaves exactly
as before, and a client that sends an `mldsa` proof anyway gets an explicit
rejection rather than silent ignoring.

## Run / test

```sh
npm test          # node --test "test/*.test.ts"
```

21 tests, all green: the four brief-mandated cases (valid signature passes,
tampered payload rejected, wrong key rejected, classical/forged signature
rejected) plus key round-trips, DER-shape checks, malformed-input
rejection, and grant-scoping behavior.
