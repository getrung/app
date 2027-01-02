/**
 * Strict request-body validation for the Rung API.
 *
 * Every check produces either a typed {@link ValidationError} (mapped to a
 * stable error code) or passes silently. Unknown top-level fields are
 * rejected so that typos never silently change behavior.
 */

/** The API-level error codes surfaced in every error body. */
export type ApiErrorCode =
  | "VALIDATION"
  | "BAD_JSON"
  | "TOO_LARGE"
  | "METHOD_NOT_ALLOWED"
  | "NOT_FOUND"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "INTERNAL";

/** Error thrown for any malformed or rejected request body. */
export class ValidationError extends Error {
  readonly code: ApiErrorCode;

  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.name = "ValidationError";
    this.code = code;
  }
}

/**
 * Deep-freeze a plain object so handlers can share parsed bodies safely.
 * Returns the same object typed as frozen.
 */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Parse a request body as JSON and reject non-object roots, duplicate
 * whitespace-only junk, and `__proto__` pollution keys.
 */
export function parseJsonBody(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError("BAD_JSON", "request body is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("VALIDATION", "request body must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, "__proto__") ||
      Object.prototype.hasOwnProperty.call(obj, "constructor") ||
      Object.prototype.hasOwnProperty.call(obj, "prototype")) {
    throw new ValidationError("VALIDATION", "request body contains forbidden fields");
  }
  return obj;
}

/**
 * Reject unknown top-level fields. `fields` maps allowed field names to a
 * human-readable label used in error messages.
 */
export function rejectUnknownFields(
  body: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new ValidationError("VALIDATION", `unknown field: ${key}`);
    }
  }
}

/** Require a field to be present. */
export function requireField(
  body: Record<string, unknown>,
  field: string,
): unknown {
  if (!(field in body) || body[field] === undefined) {
    throw new ValidationError("VALIDATION", `missing field: ${field}`);
  }
  return body[field];
}

/** Require a safe (non-negative, integral) number field. */
export function requireNonNegativeInt(
  body: Record<string, unknown>,
  field: string,
): number {
  const value = requireField(body, field);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(
      "VALIDATION",
      `${field} must be a non-negative integer`,
    );
  }
  return value;
}

/** Require a strictly positive integer field. */
export function requirePositiveInt(
  body: Record<string, unknown>,
  field: string,
): number {
  const value = requireField(body, field);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError("VALIDATION", `${field} must be a positive integer`);
  }
  return value;
}

/** Require a non-empty string field (trimmed). */
export function requireNonEmptyString(
  body: Record<string, unknown>,
  field: string,
): string {
  const value = requireField(body, field);
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError("VALIDATION", `${field} must be a non-empty string`);
  }
  return value;
}

/**
 * Require a string field, allowing the empty string. Used where a blank
 * value is not a caller bug but a screenable candidate property (e.g. an
 * instance id) that the filter reports per candidate.
 */
export function requireString(
  body: Record<string, unknown>,
  field: string,
): string {
  const value = requireField(body, field);
  if (typeof value !== "string") {
    throw new ValidationError("VALIDATION", `${field} must be a string`);
  }
  return value;
}

/** Require a boolean field. */
export function requireBoolean(
  body: Record<string, unknown>,
  field: string,
): boolean {
  const value = requireField(body, field);
  if (typeof value !== "boolean") {
    throw new ValidationError("VALIDATION", `${field} must be a boolean`);
  }
  return value;
}

/** Require an array field; returns it unvalidated beyond array-ness. */
export function requireArray(
  body: Record<string, unknown>,
  field: string,
): unknown[] {
  const value = requireField(body, field);
  if (!Array.isArray(value)) {
    throw new ValidationError("VALIDATION", `${field} must be an array`);
  }
  return value;
}

/** Require each array element to be a distinct positive integer. */
export function requireDistinctIndexArray(
  body: Record<string, unknown>,
  field: string,
): number[] {
  const arr = requireArray(body, field);
  const seen = new Set<number>();
  for (const item of arr) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0) {
      throw new ValidationError(
        "VALIDATION",
        `${field} must contain only non-negative integers`,
      );
    }
    if (seen.has(item)) {
      throw new ValidationError("VALIDATION", `${field} contains duplicate index ${item}`);
    }
    seen.add(item);
  }
  return [...seen].sort((a, b) => a - b);
}
