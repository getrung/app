/**
 * Registry-backed check-in signature verifier: the default implementation of
 * the API's `CheckinSignatureVerifier` port.
 *
 * The server is configured with `keyId -> ML-DSA public key hex`. A check-in
 * must name a REGISTERED key id and carry a signature that verifies under
 * that exact key over the exact check-in fields. The client never sends its
 * public key — the server trusts only its registry, so an attacker cannot
 * register their own key by sending it.
 *
 * Fail-closed contract:
 *  - unknown key id -> denial;
 *  - unparseable registered key -> denial (config error must not turn into
 *    "allow");
 *  - malformed signature -> denial;
 *  - invalid signature -> denial.
 */
import { verifyCheckinWithKey } from "./checkin.ts";
import { importPublicKey } from "./keys.ts";
import { MldsaError } from "./errors.ts";

export interface MldsaCheckinVerifierOptions {
  /**
   * Registered public keys, keyId -> hex SPKI DER of an ML-DSA-65 public
   * key. At least one entry is required: a verifier with zero keys would
   * silently deny everything, so constructing one is a hard error instead
   * (make the disabled state explicit by not configuring the port).
   */
  publicKeys: Record<string, string>;
}

export class MldsaCheckinVerifier {
  private readonly keys = new Map<string, ReturnType<typeof importPublicKey>>();

  constructor(options: MldsaCheckinVerifierOptions) {
    for (const [keyId, hex] of Object.entries(options.publicKeys)) {
      if (typeof keyId !== "string" || keyId.length === 0 || keyId.length > 128) {
        throw new MldsaError("MALFORMED", "keyId must be 1-128 chars");
      }
      // Parse eagerly: a malformed configured key must stop startup, not
      // turn every later check-in into a (confusing) denial.
      this.keys.set(keyId, importPublicKey(hex));
    }
    if (this.keys.size === 0) {
      throw new MldsaError("MALFORMED", "publicKeys must contain at least one key");
    }
  }

  verify(input: {
    ladderId: string;
    index: number;
    actor: "owner" | "heir";
    height: number;
    keyId: string;
    signatureBase64: string;
  }): void {
    const key = this.keys.get(input.keyId);
    if (key === undefined) {
      throw new MldsaError("VERIFY_FAILED", "check-in key id is not registered");
    }
    const ok = verifyCheckinWithKey(
      {
        ladderId: input.ladderId,
        index: input.index,
        actor: input.actor,
        height: input.height,
      },
      key,
      input.signatureBase64,
    );
    if (!ok) {
      throw new MldsaError("VERIFY_FAILED", "check-in signature verification failed");
    }
  }
}
