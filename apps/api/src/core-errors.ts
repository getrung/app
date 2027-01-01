/**
 * Narrow helpers for recognizing core-thrown errors without importing the
 * core error class (which would make this package depend on core's runtime
 * identity; the API only needs the `code` field, per the lane-1 spec).
 */

/** True when the error looks like a core RungError (has a string `code`). */
export function isRungError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "RungError" &&
    "code" in err &&
    typeof (err as { code: unknown }).code === "string"
  );
}
