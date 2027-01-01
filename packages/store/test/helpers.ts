/**
 * Test helpers: deterministic temp directories under the OS temp dir.
 * No randomness is required — the pid + monotonic counter keeps each test's
 * directory distinct, and every helper removes what it created.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let counter = 0;

/** Create a unique temp directory; the caller removes it with `rm`. */
export async function mkTempDir(prefix: string): Promise<string> {
  counter += 1;
  return mkdtemp(join(tmpdir(), `rung-store-${prefix}-${process.pid}-${counter}-`));
}

export { rm };
