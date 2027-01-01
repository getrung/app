/**
 * Config loader tests: fail-closed validation, aggregated errors, strict
 * parsing, defaults for optional keys only, unknown-key rejection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, tryLoadConfig, type ConfigSchema } from "../src/config.ts";
import { OpsError } from "../src/errors.ts";

const SCHEMA: ConfigSchema = {
  keys: [
    { name: "RUNG_API_PORT", type: "port", required: false, default: 8787, description: "listen port" },
    { name: "RUNG_LOG_LEVEL", type: "enum", required: true, values: ["debug", "info", "warn", "error"] },
    { name: "RUNG_MAX_BODY_KB", type: "int", required: false, default: 64, min: 1, max: 4096 },
    { name: "RUNG_AUDIT_ENABLED", type: "bool", required: false, default: false },
    { name: "RUNG_SERVICE_NAME", type: "string", required: false, maxLength: 64 },
    { name: "RUNG_CHAIN_MODE", type: "enum", required: false, values: ["simulator", "real"], default: "simulator" },
  ],
};

test("valid env loads with defaults for absent optional keys", () => {
  const values = loadConfig(SCHEMA, { RUNG_LOG_LEVEL: "info" });
  assert.deepEqual(values, {
    RUNG_API_PORT: 8787,
    RUNG_LOG_LEVEL: "info",
    RUNG_MAX_BODY_KB: 64,
    RUNG_AUDIT_ENABLED: false,
    RUNG_CHAIN_MODE: "simulator",
  });
});

test("all types parse strictly", () => {
  const values = loadConfig(SCHEMA, {
    RUNG_API_PORT: "9000",
    RUNG_LOG_LEVEL: "warn",
    RUNG_MAX_BODY_KB: "128",
    RUNG_AUDIT_ENABLED: "true",
    RUNG_SERVICE_NAME: "rung-api-test",
    RUNG_CHAIN_MODE: "real",
  });
  assert.equal(values.RUNG_API_PORT, 9000);
  assert.equal(values.RUNG_LOG_LEVEL, "warn");
  assert.equal(values.RUNG_MAX_BODY_KB, 128);
  assert.equal(values.RUNG_AUDIT_ENABLED, true);
  assert.equal(values.RUNG_SERVICE_NAME, "rung-api-test");
  assert.equal(values.RUNG_CHAIN_MODE, "real");
});

test("missing required keys are reported together, fail closed", () => {
  try {
    loadConfig(
      {
        keys: [
          { name: "RUNG_A", type: "string", required: true },
          { name: "RUNG_B", type: "string", required: true, description: "the B thing" },
        ],
      },
      {},
    );
    assert.fail("should have thrown");
  } catch (err) {
    assert.ok(err instanceof OpsError);
    const msg = err.message;
    assert.match(msg, /refusing to start/);
    assert.match(msg, /RUNG_A/);
    assert.match(msg, /RUNG_B/);
    assert.match(msg, /the B thing/);
  }
});

test("an empty-string value counts as missing for required keys", () => {
  assert.throws(
    () => loadConfig({ keys: [{ name: "RUNG_X", type: "string", required: true }] }, { RUNG_X: "" }),
    /missing required/,
  );
});

test("bad values are reported together with the missing ones", () => {
  try {
    loadConfig(
      {
        keys: [
          { name: "RUNG_REQUIRED", type: "string", required: true },
          { name: "RUNG_PORT", type: "port" },
          { name: "RUNG_FLAG", type: "bool" },
          { name: "RUNG_MODE", type: "enum", values: ["a", "b"] },
        ],
      },
      { RUNG_PORT: "not-a-number", RUNG_FLAG: "yes", RUNG_MODE: "c" },
    );
    assert.fail("should have thrown");
  } catch (err) {
    const msg = (err as Error).message;
    assert.match(msg, /RUNG_REQUIRED/);
    assert.match(msg, /RUNG_PORT/);
    assert.match(msg, /RUNG_FLAG/);
    assert.match(msg, /RUNG_MODE/);
  }
});

test("int parsing rejects floats, exponents, bare signs, whitespace and underscores", () => {
  // "-5" is now a legitimate negative int (negative values within declared
  // bounds are valid); malformed spellings still are not.
  const bad = ["1.5", "1e3", "+5", "- 5", "-  ", " 5", "5 ", "1_000", "0x10", "abc", "", "--5", "5-"];
  for (const v of bad) {
    assert.throws(
      () => loadConfig({ keys: [{ name: "RUNG_N", type: "int" }] }, { RUNG_N: v }),
      OpsError,
      `expected rejection of ${JSON.stringify(v)}`,
    );
  }
});

test("int bounds are enforced (min/max inclusive)", () => {
  const schema: ConfigSchema = { keys: [{ name: "RUNG_N", type: "int", min: 1, max: 10 }] };
  assert.equal(loadConfig(schema, { RUNG_N: "1" }).RUNG_N, 1);
  assert.equal(loadConfig(schema, { RUNG_N: "10" }).RUNG_N, 10);
  assert.throws(() => loadConfig(schema, { RUNG_N: "0" }), /below the minimum/);
  assert.throws(() => loadConfig(schema, { RUNG_N: "11" }), /above the maximum/);
});

test("port bounds default to 0..65535", () => {
  const schema: ConfigSchema = { keys: [{ name: "RUNG_PORT", type: "port" }] };
  assert.equal(loadConfig(schema, { RUNG_PORT: "0" }).RUNG_PORT, 0);
  assert.equal(loadConfig(schema, { RUNG_PORT: "65535" }).RUNG_PORT, 65535);
  assert.throws(() => loadConfig(schema, { RUNG_PORT: "65536" }), OpsError);
});

test("bool accepts only exact true/false", () => {
  const schema: ConfigSchema = { keys: [{ name: "RUNG_B", type: "bool" }] };
  assert.equal(loadConfig(schema, { RUNG_B: "true" }).RUNG_B, true);
  assert.equal(loadConfig(schema, { RUNG_B: "false" }).RUNG_B, false);
  for (const bad of ["TRUE", "True", "1", "0", "yes", " true"]) {
    assert.throws(() => loadConfig(schema, { RUNG_B: bad }), OpsError, bad);
  }
});

test("enum is exact and case-sensitive", () => {
  const schema: ConfigSchema = { keys: [{ name: "RUNG_E", type: "enum", values: ["alpha", "beta"] }] };
  assert.equal(loadConfig(schema, { RUNG_E: "alpha" }).RUNG_E, "alpha");
  assert.throws(() => loadConfig(schema, { RUNG_E: "Alpha" }), OpsError);
});

test("unknown env keys are rejected (typos never change behavior)", () => {
  try {
    loadConfig(SCHEMA, { RUNG_LOG_LEVEL: "info", RUNG_PORT_TYPO: "8787" });
    assert.fail("should have thrown");
  } catch (err) {
    assert.match((err as Error).message, /unknown keys: RUNG_PORT_TYPO/);
  }
});

test("string maxLength is enforced", () => {
  const schema: ConfigSchema = { keys: [{ name: "RUNG_S", type: "string", maxLength: 4 }] };
  assert.equal(loadConfig(schema, { RUNG_S: "abcd" }).RUNG_S, "abcd");
  assert.throws(() => loadConfig(schema, { RUNG_S: "abcde" }), OpsError);
});

test("tryLoadConfig returns a result instead of throwing", () => {
  const ok = tryLoadConfig(SCHEMA, { RUNG_LOG_LEVEL: "error" });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.values.RUNG_LOG_LEVEL, "error");
  const bad = tryLoadConfig(SCHEMA, {});
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /RUNG_LOG_LEVEL/);
});

test("malformed schemas fail fast at load", () => {
  assert.throws(() => loadConfig({} as never, {}), OpsError);
  assert.throws(
    () =>
      loadConfig(
        { keys: [{ name: "A", type: "string", required: true }, { name: "A", type: "string", required: true }] },
        {},
      ),
    /duplicate/,
  );
  assert.throws(
    () => loadConfig({ keys: [{ name: "E", type: "enum", required: true }] }, {}),
    /values/,
  );
});

test("optional keys without defaults stay absent when unset", () => {
  const values = loadConfig({ keys: [{ name: "RUNG_MAYBE", type: "string" }] }, {});
  assert.ok(!("RUNG_MAYBE" in values));
});

test("defaults are validated like env values: an invalid default fails load", () => {
  // Port default out of range must refuse to start, not silently apply.
  assert.throws(
    () => loadConfig({ keys: [{ name: "PORT", type: "port", default: 70000 }] }, {}),
    /PORT/,
  );
  // A bool default must be a boolean value, not "yes".
  assert.throws(
    () => loadConfig({ keys: [{ name: "B", type: "bool", default: "yes" as never }] }, {}),
    /B/,
  );
  // A valid default keeps working (typed, not stringified).
  const ok = loadConfig({ keys: [{ name: "P", type: "port", default: 9000 }] }, {});
  assert.equal(ok.P, 9000);
  const okBool = loadConfig({ keys: [{ name: "F", type: "bool", default: true }] }, {});
  assert.equal(okBool.F, true);
});

test("negative int values within declared bounds are accepted", () => {
  const schema: ConfigSchema = { keys: [{ name: "RUNG_DELTA", type: "int", min: -10, max: 10 }] };
  assert.equal(loadConfig(schema, { RUNG_DELTA: "-1" }).RUNG_DELTA, -1);
  assert.equal(loadConfig(schema, { RUNG_DELTA: "-10" }).RUNG_DELTA, -10);
  assert.throws(() => loadConfig(schema, { RUNG_DELTA: "-11" }), /below the minimum/);
  // "--1", "1-", "-0" spellings: only a clean leading minus is a number.
  assert.throws(() => loadConfig(schema, { RUNG_DELTA: "--1" }), OpsError);
  assert.throws(() => loadConfig(schema, { RUNG_DELTA: "1-" }), OpsError);
});

test("port values stay non-negative even with a negative min declared", () => {
  const schema: ConfigSchema = { keys: [{ name: "RUNG_PORT", type: "port", min: -5 as never }] };
  assert.throws(() => loadConfig(schema, { RUNG_PORT: "-1" }), OpsError);
  assert.equal(loadConfig(schema, { RUNG_PORT: "0" }).RUNG_PORT, 0);
});

test("port custom bounds can only narrow the valid port range", () => {
  // A custom max above 65535 cannot widen the range.
  const wide: ConfigSchema = { keys: [{ name: "PORT", type: "port", max: 100_000 }] };
  assert.throws(() => loadConfig(wide, { PORT: "70000" }), /above the maximum/);
  assert.equal(loadConfig(wide, { PORT: "65535" }).PORT, 65535);
  // Narrower custom bounds still work.
  const narrow: ConfigSchema = { keys: [{ name: "PORT", type: "port", min: 1024, max: 9000 }] };
  assert.equal(loadConfig(narrow, { PORT: "8787" }).PORT, 8787);
  assert.throws(() => loadConfig(narrow, { PORT: "80" }), /below the minimum/);
});
