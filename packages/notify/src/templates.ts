/**
 * Message templates for the four Rung notification kinds.
 *
 * Templates are DATA-DRIVEN and SELF-CONTAINED: a template declares the
 * fields it requires, every field is type-validated before rendering, and
 * every interpolated value is either a validated integer or an
 * HTML-escaped/ control-stripped string. Rendering never touches a
 * recipient — the recipient is channel-level addressing, never message
 * content.
 *
 * Fields deliberately exclude owner/heir ADDRESSES: on-chain addresses are
 * treated as sensitive (they are pseudonymous identities), and notification
 * content only needs rung indexes, heights and amounts.
 */

import { NotifyError } from "./errors.ts";
import { stripControlChars } from "./log.ts";

/** The four notification kinds from the lane brief. */
export type TemplateName =
  | "check-in-reminder"
  | "rung-expiring"
  | "heir-recoverable"
  | "ladder-funded";

/** A template field value: validated integers or a short free-text label. */
export type TemplateFieldValue = number | string;

/** Field kinds a template may declare. */
type FieldKind = "count" | "amount" | "height" | "rungIndex" | "label";

/**
 * Optional free-text label (e.g. a ladder nickname). Length-capped and
 * control-char-stripped; it is the ONLY field that reaches templates as a
 * raw string, so it is also the escaping test surface.
 */
export const MAX_LABEL_CHARS = 64;

/** Rendered message content, ready for a channel to address and send. */
export interface RenderedMessage {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/** Per-template declaration: which fields it needs and how it renders. */
interface TemplateSpec {
  readonly required: Readonly<Record<string, FieldKind>>;
  readonly optional: Readonly<Record<string, FieldKind>>;
  readonly render: (fields: Readonly<Record<string, TemplateFieldValue>>) => RenderedMessage;
}

function requireCount(value: TemplateFieldValue, field: string): number {
  return requireInt(value, field, 0);
}

function requireInt(value: TemplateFieldValue, field: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new NotifyError(
      "INVALID_TEMPLATE_FIELDS",
      `template field "${field}" must be an integer >= ${min}, got ${describe(value)}`,
    );
  }
  return value;
}

function describe(value: TemplateFieldValue): string {
  if (typeof value === "number") {
    return String(value);
  }
  // Free-form strings are echoed back in error messages; strip control
  // characters and cap the echo so they cannot forge a log line.
  const safe = stripControlChars(value);
  return `"${safe.length > 40 ? `${safe.slice(0, 37)}...` : safe}"`;
}

function requireLabel(value: TemplateFieldValue, field: string): string {
  if (typeof value !== "string") {
    throw new NotifyError(
      "INVALID_TEMPLATE_FIELDS",
      `template field "${field}" must be a string, got ${describe(value)}`,
    );
  }
  const cleaned = stripControlChars(value).trim();
  if (cleaned.length < 1 || cleaned.length > MAX_LABEL_CHARS) {
    throw new NotifyError(
      "INVALID_TEMPLATE_FIELDS",
      `template field "${field}" must be 1..${MAX_LABEL_CHARS} chars after cleaning`,
    );
  }
  return cleaned;
}

/** Escape HTML-special characters for the html body. */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Format an integer with thousands separators for readability. */
function formatAmount(microNoid: number): string {
  return microNoid.toLocaleString("en-US");
}

/**
 * All four templates from the lane brief. Subject lines are plain text
 * (control chars already stripped during field validation); the html body
 * escapes every interpolated string.
 */
const TEMPLATES: Readonly<Record<TemplateName, TemplateSpec>> = {
  "check-in-reminder": {
    required: { height: "height", collectableCount: "count", collectableAmountMicroNoid: "amount" },
    optional: { label: "label" },
    render: (f) => {
      const height = f.height as number;
      const count = f.collectableCount as number;
      const amount = f.collectableAmountMicroNoid as number;
      const label = f.label === undefined ? "" : String(f.label);
      const suffix = label === "" ? "" : ` (${escapeHtml(label)})`;
      const textSuffix = label === "" ? "" : ` (${label})`;
      return {
        subject: `Rung check-in reminder: ${count} rung(s) collectable at height ${height}`,
        text:
          `Check-in reminder${textSuffix}: at height ${height}, ${count} rung(s) worth ` +
          `${formatAmount(amount)} microNOID are still collectable. Collect them and fund a ` +
          `fresh ladder before the earliest expiry to keep the ladder alive.`,
        html:
          `<p>Check-in reminder${suffix}: at height <b>${height}</b>, ` +
          `<b>${count}</b> rung(s) worth <b>${formatAmount(amount)} microNOID</b> are still ` +
          `collectable.</p><p>Collect them and fund a fresh ladder before the earliest ` +
          `expiry to keep the ladder alive.</p>`,
      };
    },
  },
  "rung-expiring": {
    required: {
      height: "height",
      rungIndex: "rungIndex",
      expiryHeight: "height",
      amountMicroNoid: "amount",
    },
    optional: {},
    render: (f) => {
      const height = f.height as number;
      const rungIndex = f.rungIndex as number;
      const expiryHeight = f.expiryHeight as number;
      const amount = f.amountMicroNoid as number;
      return {
        subject: `Rung ${rungIndex} expires at height ${expiryHeight}`,
        text:
          `At height ${height}, rung ${rungIndex} is still funded and expires at height ` +
          `${expiryHeight} (${amount} microNOID). If the owner does not check in before ` +
          `expiry, this rung becomes the heir's to recover.`,
        html:
          `<p>At height <b>${height}</b>, rung <b>${rungIndex}</b> is still funded and ` +
          `expires at height <b>${expiryHeight}</b> (${formatAmount(amount)} microNOID).</p>` +
          `<p>If the owner does not check in before expiry, this rung becomes the heir's ` +
          `to recover.</p>`,
      };
    },
  },
  "heir-recoverable": {
    required: { height: "height", rungIndex: "rungIndex", expiryHeight: "height", amountMicroNoid: "amount" },
    optional: {},
    render: (f) => {
      const height = f.height as number;
      const rungIndex = f.rungIndex as number;
      const expiryHeight = f.expiryHeight as number;
      const amount = f.amountMicroNoid as number;
      return {
        subject: `Rung ${rungIndex} is recoverable by the heir (expired at ${expiryHeight})`,
        text:
          `At height ${height}, rung ${rungIndex} (${amount} microNOID) is at or past its ` +
          `expiry height ${expiryHeight}: the heir may now recover it. If the owner was ` +
          `supposed to check in, treat this as a missed check-in signal.`,
        html:
          `<p>At height <b>${height}</b>, rung <b>${rungIndex}</b> ` +
          `(${formatAmount(amount)} microNOID) is at or past its expiry height ` +
          `<b>${expiryHeight}</b>: the heir may now recover it.</p>` +
          `<p>If the owner was supposed to check in, treat this as a missed check-in signal.</p>`,
      };
    },
  },
  "ladder-funded": {
    required: { height: "height", rungCount: "count", totalAmountMicroNoid: "amount" },
    optional: { label: "label" },
    render: (f) => {
      const height = f.height as number;
      const rungCount = f.rungCount as number;
      const total = f.totalAmountMicroNoid as number;
      const label = f.label === undefined ? "" : String(f.label);
      const suffix = label === "" ? "" : ` (${escapeHtml(label)})`;
      const textSuffix = label === "" ? "" : ` (${label})`;
      return {
        subject: `Ladder funded: ${rungCount} rung(s), ${formatAmount(total)} microNOID`,
        text:
          `Ladder${textSuffix} funded at height ${height}: ${rungCount} rung(s) carrying ` +
          `${formatAmount(total)} microNOID in total. Check-ins must collect every rung ` +
          `before its expiry and fund the next ladder.`,
        html:
          `<p>Ladder${suffix} funded at height <b>${height}</b>: ` +
          `<b>${rungCount}</b> rung(s) carrying <b>${formatAmount(total)} microNOID</b> in total.</p>` +
          `<p>Check-ins must collect every rung before its expiry and fund the next ladder.</p>`,
      };
    },
  },
};

/** All template names, in fixed order (for tooling/tests). */
export function templateNames(): TemplateName[] {
  return Object.keys(TEMPLATES) as TemplateName[];
}

/**
 * Snapshot the caller's OWN enumerable fields ONCE. All later reads
 * (validation, storage, rendering) use this plain copy, so a getter-backed
 * field cannot pass validation with one value and render/store with
 * another; an inherited-only property vanishes here, which is exactly what
 * a `{...fields}` copy would do.
 */
export function snapshotFields(
  fields: Readonly<Record<string, TemplateFieldValue>>,
): Record<string, TemplateFieldValue> {
  // Fail with the DOCUMENTED code, not a native TypeError: callers (enqueue,
  // renderTemplate) run this before validateTemplateFields, so a null or
  // non-object fields container must be rejected here.
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    throw new NotifyError("INVALID_TEMPLATE_FIELDS", "template fields must be an object");
  }
  // Null-prototype accumulator: assigning "__proto__" must create an OWN
  // data property (which validation then rejects as unknown), not invoke
  // the inherited setter and silently drop the field.
  const snapshot: Record<string, TemplateFieldValue> = Object.create(null) as Record<
    string,
    TemplateFieldValue
  >;
  for (const field of Object.keys(fields)) {
    Object.defineProperty(snapshot, field, {
      enumerable: true,
      writable: true,
      configurable: true,
      value: (fields as Record<string, TemplateFieldValue>)[field],
    });
  }
  return snapshot;
}

/**
 * Validate `fields` against the template's declaration: every required
 * field present and type-correct, NO unknown fields, optional fields
 * type-correct when present. Unknown fields are rejected (not silently
 * dropped) so a caller's typo cannot silently change what a notification
 * says.
 */
export function validateTemplateFields(
  template: TemplateName,
  fields: Readonly<Record<string, TemplateFieldValue>>,
): void {
  const spec = TEMPLATES[template];
  // Plain lookup follows the prototype chain ("toString" would resolve to
  // an inherited function); only OWN entries are templates.
  if (spec === undefined || !Object.prototype.hasOwnProperty.call(TEMPLATES, template)) {
    throw new NotifyError("UNKNOWN_TEMPLATE", `unknown template "${String(template)}"`);
  }
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    throw new NotifyError("INVALID_TEMPLATE_FIELDS", "template fields must be an object");
  }
  // Validation iterates the SAME surface a consumer copies: own enumerable
  // properties (Object.keys / spread). A required field that is only an
  // inherited accessor (Object.create({ height: 1 })) would pass a plain
  // property read but VANISH on copy, so it is rejected here — a field that
  // cannot survive `{...fields}` must not validate as present.
  const own = Object.keys(fields);
  const ownFields: Record<string, TemplateFieldValue> = {};
  for (const field of own) {
    ownFields[field] = (fields as Record<string, TemplateFieldValue>)[field];
  }
  for (const [field, kind] of Object.entries(spec.required)) {
    const value = ownFields[field];
    if (value === undefined) {
      throw new NotifyError(
        "INVALID_TEMPLATE_FIELDS",
        `template "${template}" is missing required field "${field}"`,
      );
    }
    applyFieldKind(template, field, kind, value);
  }
  for (const [field, kind] of Object.entries(spec.optional)) {
    const value = ownFields[field];
    if (value !== undefined) {
      applyFieldKind(template, field, kind, value);
    }
  }
  const declared = new Set([...Object.keys(spec.required), ...Object.keys(spec.optional)]);
  for (const field of own) {
    if (!declared.has(field)) {
      throw new NotifyError(
        "INVALID_TEMPLATE_FIELDS",
        `template "${template}" does not accept field "${field}" (accepted: ${[...declared].join(", ")})`,
      );
    }
  }
}

function applyFieldKind(
  template: TemplateName,
  field: string,
  kind: FieldKind,
  value: TemplateFieldValue,
): void {
  try {
    switch (kind) {
      case "count":
        requireCount(value, field);
        return;
      case "amount":
        requireCount(value, field);
        return;
      case "height":
        requireCount(value, field);
        return;
      case "rungIndex":
        requireInt(value, field, 0);
        return;
      case "label":
        requireLabel(value, field);
        return;
    }
  } catch (err) {
    // Re-tag with the template name for callers handling many templates.
    const message = err instanceof Error ? err.message : String(err);
    throw new NotifyError(
      "INVALID_TEMPLATE_FIELDS",
      `template "${template}": ${message}`,
    );
  }
}

/**
 * Render a template. Validation runs again here (defense in depth), and
 * the fields are NORMALIZED before rendering: a validated label is
 * re-cleaned (control chars stripped, trimmed) so the render functions
 * never interpolate the raw caller string.
 */
export function renderTemplate(
  template: TemplateName,
  fields: Readonly<Record<string, TemplateFieldValue>>,
): RenderedMessage {
  const spec = TEMPLATES[template];
  if (spec === undefined || !Object.prototype.hasOwnProperty.call(TEMPLATES, template)) {
    throw new NotifyError("UNKNOWN_TEMPLATE", `unknown template "${String(template)}"`);
  }
  // Snapshot ONCE and render the validated copy: a getter-backed field
  // cannot pass validation with one value and render with another.
  const ownFields = snapshotFields(fields);
  validateTemplateFields(template, ownFields);
  const normalized: Record<string, TemplateFieldValue> = {};
  for (const [field, value] of Object.entries(ownFields)) {
    // An undefined value is treated as ABSENT for optional fields (matching
    // validation); required fields are guaranteed present by validation.
    if (value === undefined) {
      continue;
    }
    const kind =
      field in spec.required
        ? spec.required[field]
        : field in spec.optional
          ? spec.optional[field]
          : undefined;
    normalized[field] = kind === "label" ? requireLabel(value, field) : value;
  }
  return spec.render(normalized);
}
