/**
 * In-memory default {@link LadderStore} so the API runs standalone.
 *
 * Single-process only: data lives in Maps and dies with the process. A real
 * deployment injects a persistent store through `startServer({ store })`;
 * nothing in the handlers touches this class directly, only the port.
 */
import { StoreError, type LadderStore, type NewLadder, type RungClosePatch, type StoredLadder } from "./ports.ts";

/** Upper bound on stored ladders: create rejects beyond this (DoS guard). */
export const MAX_STORED_LADDERS = 10_000;

export class InMemoryLadderStore implements LadderStore {
  private readonly ladders = new Map<string, StoredLadder>();

  async create(input: NewLadder): Promise<StoredLadder> {
    if (this.ladders.has(input.id)) {
      throw new StoreError("CONFLICT", `ladder id already exists: ${input.id}`);
    }
    if (this.ladders.size >= MAX_STORED_LADDERS) {
      throw new StoreError("CONFLICT", "ladder store is full");
    }
    const stored: StoredLadder = {
      id: input.id,
      owner: input.owner,
      heir: input.heir,
      createdAtMs: input.createdAtMs,
      params: { ...input.params },
      rungs: input.rungs.map((r) => ({ ...r, term: { ...r.term } })),
    };
    this.ladders.set(stored.id, stored);
    return stored;
  }

  async get(id: string): Promise<StoredLadder | undefined> {
    return this.ladders.get(id);
  }

  async list(): Promise<readonly StoredLadder[]> {
    return [...this.ladders.values()];
  }

  async closeRung(id: string, index: number, patch: RungClosePatch): Promise<StoredLadder> {
    const ladder = this.ladders.get(id);
    if (ladder === undefined) {
      throw new StoreError("NOT_FOUND", `no ladder with id ${id}`);
    }
    const rung = ladder.rungs.find((r) => r.index === index);
    if (rung === undefined) {
      throw new StoreError("NOT_FOUND", `ladder ${id} has no rung index ${index}`);
    }
    if (rung.status !== "funded") {
      throw new StoreError("CONFLICT", `rung ${index} is already closed (${rung.status})`);
    }
    rung.status = patch.status;
    rung.closedAtHeight = patch.closedAtHeight;
    return ladder;
  }

  async healthCheck(): Promise<void> {
    // In-memory: healthy whenever the process is alive. The map access below
    // makes the check real (a corrupted store would throw) without pretending
    // there is a remote dependency to ping.
    const size = this.ladders.size;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new StoreError("CONFLICT", "store is in an invalid state");
    }
  }
}
