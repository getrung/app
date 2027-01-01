/**
 * Timestamp validation shared by the audit log and the health builders.
 *
 * A shape-only regex accepts calendar-impossible strings such as
 * "2027-99-99T25:61:61Z" (month 99, hour 25). Those must be rejected where
 * they are written into a durable record or an externally visible report:
 * a timestamp that later round-trips through Date parsing (or a log
 * consumer's own parser) would silently become a different instant or an
 * error.
 *
 * Accepted: ISO-8601 UTC ("YYYY-MM-DDTHH:MM:SS(.fff)?Z"), calendar-valid
 * (month 1-12, day within the month for that year, hour <= 23,
 * minute/second <= 59). Fractional seconds of any length are allowed.
 */
import { OpsError } from "./errors.ts";

const ISO_SHAPE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?Z$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** True when the string is a calendar-valid ISO-8601 UTC timestamp. */
export function isValidIsoUtc(ts: unknown): ts is string {
  if (typeof ts !== "string") {
    return false;
  }
  const match = ISO_SHAPE_RE.exec(ts);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) {
    return false;
  }
  let maxDay = DAYS_IN_MONTH[month - 1]!;
  if (month === 2 && isLeapYear(year)) {
    maxDay = 29;
  }
  if (day < 1 || day > maxDay) {
    return false;
  }
  return hour <= 23 && minute <= 59 && second <= 59;
}

/**
 * Validate-and-return: throws OpsError(code, message) when the value is
 * not a calendar-valid ISO-8601 UTC timestamp. Used by every ops entry
 * point that stores or emits a caller-supplied timestamp.
 */
export function requireIsoUtc(
  ts: unknown,
  code: import("./errors.ts").OpsErrorCode,
  label: string,
): string {
  if (!isValidIsoUtc(ts)) {
    throw new OpsError(code, `${label} must be a calendar-valid ISO-8601 UTC timestamp`);
  }
  return ts;
}
