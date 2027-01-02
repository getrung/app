/**
 * Registry-backed check-in signature verifier: the default implementation of
 * the API's `CheckinSignatureVerifier` port.
 *
 * The server is configured with `keyId -> ML-DSA public key hex` (optionally
 * scoped — see {@link MldsaKeyGrant}). A check-in must name a REGISTERED key
 * id, the key's grant must cover the requested ladder and actor, and the
 * signature must verify under that exact key over the exact check-in fields.
 * The client never sends its public key — the server trusts only its
 * registry, so an attacker cannot register their own key by sending it.
 *
 * Fail-closed contract:
 *  - unknown key id -> denial;
 *  - unparseable registered key -> denial (config error must not turn into
 *    "allow");
 *  - key not granted for this ladder/actor -> denial;
 *  - malformed signature -> denial;
 *  - invalid signature -> denial.
 *
 * All authorization-level denials (unknown key, out of scope, invalid
 * signature) share ONE message so a probe cannot distinguish registry
 * shape or grant boundaries from denial text.
 */
import { verifyCheckinWithKey } from "./checkin.ts";
import { importPublicKey } from "./keys.ts";
import { MldsaError } from "./errors.ts";

/** Which ladders and roles a registered key may authorize. */
export interface MldsaKeyGrant {
  /** Hex SPKI DER of the ML-DSA-65 public key. */
  publicKeyHex: string;
  /**
   * Ladder ids this key may authorize. Default: EVERY ladder ("*"). Scope
   * keys to specific ladders when different operators hold different
   * ladders, so one leaked key cannot authorize check-ins everywhere.
   */
  ladders?: readonly string[] | "*";
  /**
   * Roles this key may act as. Default: both ("owner" and "heir"). Give an
   * owner key only "owner" and an heir key only "heir" so neither can sign
   * the other role's actions.
   */
  actors?: readonly ("owner" | "heir")[];
}

export interface MldsaCheckinVerifierOptions {
  /**
   * Registered public keys, keyId -> hex SPKI DER of an ML-DSA-65 public
   * key, or a scoped {@link MldsaKeyGrant}. At least one entry is required:
   * a verifier with zero keys would silently deny everything, so
   * constructing one is a hard error instead (make the disabled state
   * explicit by not configuring the port).
   */
  publicKeys: Record<string, string | MldsaKeyGrant>;
}

interface RegisteredKey {
  key: ReturnType<typeof importPublicKey>;
  ladders: ReadonlySet<string> | "*";
  actors: ReadonlySet<"owner" | "heir">;
}

const ACTORS: readonly ("owner" | "heir")[] = ["owner", "heir"];

export class MldsaCheckinVerifier {
  private readonly keys = new Map<string, RegisteredKey>();

  constructor(options: MldsaCheckinVerifierOptions) {
    for (const [keyId, entry] of Object.entries(options.publicKeys)) {
      if (typeof keyId !== "string" || keyId.length === 0 || keyId.length > 128) {
        throw new MldsaError("MALFORMED", "keyId must be 1-128 chars");
      }
      const grant: MldsaKeyGrant | null =
        typeof entry === "string" ? { publicKeyHex: entry } : (entry as MldsaKeyGrant | null);
      if (grant === null || typeof grant !== "object" || typeof grant.publicKeyHex !== "string") {
        throw new MldsaError("MALFORMED", `key ${keyId} must be a public key hex or a grant object`);
      }
      // Parse eagerly: a malformed configured key must stop startup, not
      // turn every later check-in into a (confusing) denial.
      const key = importPublicKey(grant.publicKeyHex);
      const ladders = normalizeLadders(keyId, grant.ladders);
      const actors = normalizeActors(keyId, grant.actors);
      this.keys.set(keyId, { key, ladders, actors });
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
    const registered = this.keys.get(input.keyId);
    if (registered === undefined) {
      throw unauthorized();
    }
    // Authorization scope BEFORE crypto: a key not granted for this
    // ladder/actor is denied without running verification, with the SAME
    // message as an unknown key — denial reasons must not distinguish
    // "unregistered" from "out of scope", or a probe learns registry shape.
    if (
      registered.ladders !== "*" && !registered.ladders.has(input.ladderId)
    ) {
      throw unauthorized();
    }
    if (!registered.actors.has(input.actor)) {
      throw unauthorized();
    }
    const ok = verifyCheckinWithKey(
      {
        ladderId: input.ladderId,
        index: input.index,
        actor: input.actor,
        height: input.height,
      },
      registered.key,
      input.signatureBase64,
    );
    if (!ok) {
      throw unauthorized();
    }
  }
}

/** The single indistinguishable authorization denial. */
function unauthorized(): MldsaError {
  return new MldsaError("VERIFY_FAILED", "check-in signature authorization failed");
}

/** Normalize the ladder scope: undefined/"*" = wildcard, else a strict set. */
function normalizeLadders(
  keyId: string,
  ladders: readonly string[] | "*" | undefined,
): ReadonlySet<string> | "*" {
  if (ladders === undefined || ladders === "*") {
    return "*";
  }
  if (!Array.isArray(ladders)) {
    throw new MldsaError("MALFORMED", `key ${keyId}: ladders must be "*" or an array of ladder ids`);
  }
  if (ladders.length === 0) {
    throw new MldsaError("MALFORMED", `key ${keyId}: ladders must not be empty (omit it for all ladders)`);
  }
  for (const id of ladders) {
    if (typeof id !== "string" || id.length === 0 || id.length > 128) {
      throw new MldsaError("MALFORMED", `key ${keyId}: ladder ids must be 1-128 chars`);
    }
  }
  return new Set(ladders);
}

/** Normalize the actor scope: undefined = both roles, else a strict subset. */
function normalizeActors(
  keyId: string,
  actors: readonly ("owner" | "heir")[] | undefined,
): ReadonlySet<"owner" | "heir"> {
  if (actors === undefined) {
    return new Set(ACTORS);
  }
  if (!Array.isArray(actors) || actors.length === 0) {
    throw new MldsaError("MALFORMED", `key ${keyId}: actors must be a non-empty array ("owner", "heir" or both)`);
  }
  for (const actor of actors) {
    if (actor !== "owner" && actor !== "heir") {
      throw new MldsaError("MALFORMED", `key ${keyId}: actors entries must be "owner" or "heir"`);
    }
  }
  return new Set(actors);
}
