/**
 * Shared timestamp validator tests: calendar validity, not just shape.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { isValidIsoUtc, requireIsoUtc } from "../src/timestamp.ts";
import { OpsError } from "../src/errors.ts";

test("valid ISO-8601 UTC timestamps pass", () => {
  for (const ok of [
    "2027-01-01T00:00:00Z",
    "2027-02-29T12:00:00Z", // 2027 is not a leap year — must FAIL, see below
    "2024-02-29T12:00:00Z", // 2024 IS a leap year
    "2027-12-31T23:59:59Z",
    "2027-01-01T00:00:00.123Z",
    "2027-01-01T00:00:00.123456789Z",
  ]) {
    if (ok === "2027-02-29T12:00:00Z") {
      assert.equal(isValidIsoUtc(ok), false, "2027 is not a leap year");
      continue;
    }
    assert.equal(isValidIsoUtc(ok), true, ok);
  }
});

test("calendar-impossible timestamps are rejected", () => {
  for (const bad of [
    "2027-99-99T25:61:61Z",
    "2027-13-01T00:00:00Z", // month 13
    "2027-00-10T00:00:00Z", // month 0
    "2027-04-31T00:00:00Z", // April 31
    "2027-02-29T00:00:00Z", // non-leap Feb 29
    "2027-01-01T24:00:00Z", // hour 24
    "2027-01-01T23:60:00Z", // minute 60
    "2027-01-01T23:59:60Z", // second 60
    "not-a-timestamp",
    "2027-01-01T00:00:00", // missing Z
    "2027-01-01 00:00:00Z", // space instead of T
    "2027-01-01T00:00:00+00:00", // offset, not Z
    42,
    null,
    undefined,
  ]) {
    assert.equal(isValidIsoUtc(bad), false, String(bad));
  }
});

test("requireIsoUtc throws a typed error with the caller's code", () => {
  assert.throws(() => requireIsoUtc("2027-99-99T25:61:61Z", "AUDIT_BAD_ENTRY", "event ts"), OpsError);
  assert.throws(() => requireIsoUtc("junk", "INVALID_HEALTH_INPUT", "ts"), OpsError);
  assert.equal(requireIsoUtc("2027-01-01T08:00:00Z", "AUDIT_BAD_ENTRY", "event ts"), "2027-01-01T08:00:00Z");
});
