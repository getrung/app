/**
 * Fail-closed config loader for Rung services.
 *
 * A service declares its config schema (keys, types, required/optional,
 * bounds). The loader validates a raw env map (typically process.env or a
 * test fixture) against the schema and returns a typed config object — or
 * throws with EVERY missing/invalid key reported at once (not just the
 * first), because fail-closed means refusing to start, and refusing with a
 * complete diagnosis is the useful version of refusing.
 *
 * Rules:
 *  - Required keys missing / empty-string => CONFIG_MISSING_REQUIRED.
 *  - Present but malformed (bad int, out of bounds, bad enum, bad bool)
 *    => CONFIG_BAD_VALUE.
 *  - Keys present in env but not declared => CONFIG_UNKNOWN_KEY (typos must
 *    never silently change behavior).
 *  - Defaults exist only for OPTIONAL keys; a required key has no default.
 *
 * Parsing is strict: ints are decimal integers (no floats, no exponents,
 * no underscores); bools are exactly "true"/"false"; enums are exact
 * case-sensitive members. Leading/trailing whitespace is an error, not
 * trimmed away.
 */
import { OpsError } from "./errors.ts";

export type ConfigValueType = "string" | "int" | "bool" | "enum" | "port";

/** One schema key. */
export interface ConfigKeySpec {
  /** Env var name, e.g. RUNG_API_PORT. */
  readonly name: string;
  readonly type: ConfigValueType;
  /** Required keys must be present; missing => refuse to start. Default false. */
  readonly required?: boolean;
  /** Default applied ONLY when optional and absent. */
  readonly default?: string | number | boolean;
  /** int/port bounds (inclusive). */
  readonly min?: number;
  readonly max?: number;
  /** enum members (exact strings). */
  readonly values?: readonly string[];
  /** For strings: non-empty and at most this length. */
  readonly maxLength?: number;
  /** Human explanation surfaced in error messages. */
  readonly description?: string;
}

export interface ConfigSchema {
  readonly keys: readonly ConfigKeySpec[];
}

/** Parsed config values keyed by env var name. */
export type ConfigValues = Record<string, string | number | boolean>;

// Decimal integers, optionally negative (a signed int key with min < 0 is
// legitimate; ports stay non-negative through their own bounds).
const INT_RE = /^(?:0|[1-9][0-9]*|-[1-9][0-9]*)$/;

function parseValue(spec: ConfigKeySpec, raw: string): string | number | boolean {
  switch (spec.type) {
    case "string": {
      if (spec.maxLength !== undefined && raw.length > spec.maxLength) {
        throw new OpsError(
          "CONFIG_BAD_VALUE",
          `${spec.name}: string longer than ${spec.maxLength} characters`,
        );
      }
      return raw;
    }
    case "int":
    case "port": {
      if (!INT_RE.test(raw)) {
        throw new OpsError("CONFIG_BAD_VALUE", `${spec.name}: "${raw}" is not a decimal integer`);
      }
      const value = Number(raw);
      if (!Number.isSafeInteger(value)) {
        throw new OpsError("CONFIG_BAD_VALUE", `${spec.name}: ${raw} is outside the safe integer range`);
      }
      // Ports are network identifiers: never negative and never above
      // 65535, regardless of a caller-supplied custom bound. Custom bounds
      // may only NARROW the valid port range.
      const min = spec.type === "port" ? Math.max(spec.min ?? 0, 0) : spec.min;
      const max = spec.type === "port" ? Math.min(spec.max ?? 65_535, 65_535) : spec.max;
      if (min !== undefined && value < min) {
        throw new OpsError("CONFIG_BAD_VALUE", `${spec.name}: ${value} is below the minimum ${min}`);
      }
      if (max !== undefined && value > max) {
        throw new OpsError("CONFIG_BAD_VALUE", `${spec.name}: ${value} is above the maximum ${max}`);
      }
      return value;
    }
    case "bool": {
      if (raw !== "true" && raw !== "false") {
        throw new OpsError("CONFIG_BAD_VALUE", `${spec.name}: must be exactly "true" or "false", got "${raw}"`);
      }
      return raw === "true";
    }
    case "enum": {
      const values = spec.values ?? [];
      if (!values.includes(raw)) {
        throw new OpsError(
          "CONFIG_BAD_VALUE",
          `${spec.name}: "${raw}" is not one of ${values.map((v) => `"${v}"`).join(", ")}`,
        );
      }
      return raw;
    }
  }
}

function validateSchema(schema: ConfigSchema): void {
  if (schema === null || typeof schema !== "object" || !Array.isArray(schema.keys)) {
    throw new OpsError("INVALID_OPS_CONFIG", "config schema must have a keys array");
  }
  const seen = new Set<string>();
  for (const spec of schema.keys) {
    if (spec === null || typeof spec !== "object") {
      throw new OpsError("INVALID_OPS_CONFIG", "each config key must be an object");
    }
    if (typeof spec.name !== "string" || spec.name.length === 0) {
      throw new OpsError("INVALID_OPS_CONFIG", "config key name must be a non-empty string");
    }
    if (seen.has(spec.name)) {
      throw new OpsError("INVALID_OPS_CONFIG", `duplicate config key: ${spec.name}`);
    }
    seen.add(spec.name);
    // `required` defaults to false: an absent flag unambiguously means
    // optional, and requiring every spec to spell it out invites the
    // "required: undefined" typo that would otherwise read as required.
    if (spec.required !== undefined && typeof spec.required !== "boolean") {
      throw new OpsError("INVALID_OPS_CONFIG", `${spec.name}: required must be a boolean`);
    }
    if (!spec.required && spec.default === undefined) {
      // Optional keys without defaults are allowed (they simply stay absent
      // when unset) — no error here.
    }
    if (spec.type === "enum" && (spec.values === undefined || spec.values.length === 0)) {
      throw new OpsError("INVALID_OPS_CONFIG", `${spec.name}: enum keys need a values array`);
    }
  }
}

/**
 * Validate an env-like map against the schema.
 *
 * On any failure throws ONE OpsError whose message lists every problem
 * (missing required keys first, then bad values, then unknown keys) so a
 * failed deploy is diagnosable in a single read. Never returns a partially
 * valid config — fail closed.
 *
 * An empty-string value counts as MISSING for required keys (env vars
 * exported empty are the common accidental case) and as a bad value for
 * optional keys.
 */
export function loadConfig(
  schema: ConfigSchema,
  env: Readonly<Record<string, string | undefined>>,
): ConfigValues {
  validateSchema(schema);
  const missing: string[] = [];
  const bad: string[] = [];
  const unknown: string[] = [];
  const declared = new Set(schema.keys.map((k) => k.name));

  const values: ConfigValues = {};
  for (const spec of schema.keys) {
    const raw = env[spec.name];
    const required = spec.required === true;
    if (raw === undefined || raw === "") {
      if (required) {
        missing.push(`${spec.name} (required${spec.description ? `: ${spec.description}` : ""})`);
        continue;
      }
      if (raw === "") {
        bad.push(`${spec.name}: empty string is not a valid value`);
        continue;
      }
      if (spec.default !== undefined) {
        // Defaults go through the SAME validation as env values: an invalid
        // default (port 70000, bool "yes") is a schema bug that must fail
        // loudly here, not silently become the effective config.
        try {
          values[spec.name] = parseValue(spec, String(spec.default));
        } catch (err) {
          bad.push(
            `${spec.name}: invalid default ${JSON.stringify(spec.default)} — ${
              err instanceof Error ? err.message.replace(/^[^:]*: /, "") : String(err)
            }`,
          );
        }
      }
      continue;
    }
    try {
      values[spec.name] = parseValue(spec, raw);
    } catch (err) {
      bad.push(err instanceof Error ? err.message : String(err));
    }
  }
  for (const key of Object.keys(env)) {
    if (!declared.has(key)) {
      unknown.push(`${key} (not declared in schema)`);
    }
  }
  unknown.sort();

  const problems: string[] = [];
  if (missing.length > 0) {
    problems.push(`missing required: ${missing.join("; ")}`);
  }
  if (bad.length > 0) {
    problems.push(`invalid values: ${bad.join("; ")}`);
  }
  if (unknown.length > 0) {
    problems.push(`unknown keys: ${unknown.join("; ")}`);
  }
  if (problems.length > 0) {
    throw new OpsError(
      "INVALID_OPS_CONFIG",
      `config validation failed — refusing to start: ${problems.join(" | ")}`,
    );
  }
  return values;
}

/**
 * Non-throwing variant for startup paths that want to render a refusal
 * themselves. Returns the same aggregated message a throw would carry.
 */
export function tryLoadConfig(
  schema: ConfigSchema,
  env: Readonly<Record<string, string | undefined>>,
): { ok: true; values: ConfigValues } | { ok: false; message: string } {
  try {
    return { ok: true, values: loadConfig(schema, env) };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
