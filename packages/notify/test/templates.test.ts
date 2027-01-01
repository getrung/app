/**
 * Templates: all four kinds render, escaping holds (html escapes, text
 * strips control chars, subject cannot be header-forged), and field
 * validation is strict (required, unknown fields, wrong types).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { NotifyError } from "../src/errors.ts";
import {
  escapeHtml,
  renderTemplate,
  templateNames,
  validateTemplateFields,
  MAX_LABEL_CHARS,
} from "../src/templates.ts";

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof NotifyError, `expected NotifyError, got ${String(err)}`);
    assert.equal((err as NotifyError).code, code);
    return;
  }
  assert.fail(`expected NotifyError with code ${code}, but the call succeeded`);
}

test("all four brief templates exist and render", () => {
  assert.deepEqual(templateNames().sort(), [
    "check-in-reminder",
    "heir-recoverable",
    "ladder-funded",
    "rung-expiring",
  ]);
});

test("check-in-reminder renders heights, counts and amounts", () => {
  const rendered = renderTemplate("check-in-reminder", {
    height: 1_000,
    collectableCount: 3,
    collectableAmountMicroNoid: 3_000,
    label: "family ladder",
  });
  assert.equal(
    rendered.subject,
    "Rung check-in reminder: 3 rung(s) collectable at height 1000",
  );
  assert.match(rendered.text, /height 1000/);
  assert.match(rendered.text, /3 rung\(s\)/);
  assert.match(rendered.text, /3,000 microNOID/);
  assert.match(rendered.text, /family ladder/);
  assert.match(rendered.html, /<b>3<\/b> rung\(s\)/);
  assert.match(rendered.html, /family ladder/);
});

test("rung-expiring renders rung index, expiry and amount", () => {
  const rendered = renderTemplate("rung-expiring", {
    height: 1_200,
    rungIndex: 2,
    expiryHeight: 1_500,
    amountMicroNoid: 1_000,
  });
  assert.equal(rendered.subject, "Rung 2 expires at height 1500");
  assert.match(rendered.text, /rung 2 .* expires at height 1500/s);
  assert.match(rendered.html, /1,000 microNOID/);
});

test("heir-recoverable renders recovery eligibility", () => {
  const rendered = renderTemplate("heir-recoverable", {
    height: 1_501,
    rungIndex: 0,
    expiryHeight: 1_500,
    amountMicroNoid: 1_000,
  });
  assert.equal(rendered.subject, "Rung 0 is recoverable by the heir (expired at 1500)");
  assert.match(rendered.text, /the heir may now recover it/);
  assert.match(rendered.text, /missed check-in signal/);
});

test("ladder-funded renders the funding summary", () => {
  const rendered = renderTemplate("ladder-funded", {
    height: 100,
    rungCount: 10,
    totalAmountMicroNoid: 10_000_000,
  });
  assert.equal(rendered.subject, "Ladder funded: 10 rung(s), 10,000,000 microNOID");
  assert.match(rendered.text, /10 rung\(s\)/);
  assert.match(rendered.html, /<b>10,000,000 microNOID<\/b>/);
});

test("html escaping: hostile label cannot inject markup", () => {
  const hostile = '<script>alert("xss")</script>';
  const rendered = renderTemplate("check-in-reminder", {
    height: 1,
    collectableCount: 1,
    collectableAmountMicroNoid: 1,
    label: hostile,
  });
  assert.ok(!rendered.html.includes("<script>"), "html must not contain a raw script tag");
  assert.ok(rendered.html.includes(escapeHtml(hostile)), "html must contain the escaped label");
  // The plain-text body keeps the label as inert text: no control chars, no
  // forgery, but angle brackets are characters, not markup, in text/plain.
  assert.ok(rendered.text.includes(hostile));
});

test("subject and text strip control characters (no header/line forgery)", () => {
  const rendered = renderTemplate("check-in-reminder", {
    height: 1,
    collectableCount: 1,
    collectableAmountMicroNoid: 1,
    label: "line1\nBcc: victim@example.com\r\nX-Evil: 1",
  });
  assert.ok(!rendered.subject.includes("\n"), "subject must be single-line");
  assert.ok(!rendered.subject.includes("\r"));
  assert.ok(!rendered.text.includes("\n"), "control chars must not survive as line breaks");
  assert.ok(!rendered.text.includes("\r"));
  assert.ok(!rendered.subject.includes("line1"), "label must be cleaned before interpolation");
  // The label's words remain as inert text (single line), not header lines.
  assert.match(rendered.text, /line1 Bcc: victim@example\.com X-Evil: 1/);
});

test("missing required fields are rejected per field", () => {
  expectCode(
    () => validateTemplateFields("rung-expiring", { height: 1, rungIndex: 0, expiryHeight: 2 }),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () => validateTemplateFields("check-in-reminder", { height: 1, collectableCount: 1 }),
    "INVALID_TEMPLATE_FIELDS",
  );
});

test("unknown fields are rejected, not silently dropped", () => {
  expectCode(
    () =>
      validateTemplateFields("ladder-funded", {
        height: 1,
        rungCount: 1,
        totalAmountMicroNoid: 1,
        heirAddress: "0xnotaccepted",
      }),
    "INVALID_TEMPLATE_FIELDS",
  );
});

test("field type violations are rejected (negative, fractional, NaN, stringy)", () => {
  const base = { height: 1, collectableCount: 1, collectableAmountMicroNoid: 1 };
  expectCode(
    () => validateTemplateFields("check-in-reminder", { ...base, height: -1 }),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () => validateTemplateFields("check-in-reminder", { ...base, collectableCount: 1.5 }),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () => validateTemplateFields("check-in-reminder", { ...base, collectableAmountMicroNoid: Number.NaN }),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () =>
      validateTemplateFields("check-in-reminder", {
        ...base,
        collectableAmountMicroNoid: Number.POSITIVE_INFINITY,
      }),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () =>
      validateTemplateFields("check-in-reminder", {
        ...base,
        collectableCount: "3" as unknown as number,
      }),
    "INVALID_TEMPLATE_FIELDS",
  );
});

test("label is length-capped and cleaned", () => {
  expectCode(
    () =>
      renderTemplate("ladder-funded", {
        height: 1,
        rungCount: 1,
        totalAmountMicroNoid: 1,
        label: "x".repeat(MAX_LABEL_CHARS + 1),
      }),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () =>
      renderTemplate("ladder-funded", {
        height: 1,
        rungCount: 1,
        totalAmountMicroNoid: 1,
        label: "   ",
      }),
    "INVALID_TEMPLATE_FIELDS",
  );
  const cleaned = renderTemplate("ladder-funded", {
    height: 1,
    rungCount: 1,
    totalAmountMicroNoid: 1,
    label: "  spaced  name\t",
  });
  assert.match(cleaned.text, /\(spaced\s+name\)/);
});

test("unknown template and non-object fields are rejected", () => {
  expectCode(
    () => renderTemplate("push-blast" as never, {}),
    "UNKNOWN_TEMPLATE",
  );
  expectCode(
    () => validateTemplateFields("ladder-funded", null as never),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () => validateTemplateFields("ladder-funded", [1, 2] as never),
    "INVALID_TEMPLATE_FIELDS",
  );
});

test("null/undefined fields containers fail with the documented code, not TypeError (round-4 fix)", () => {
  // snapshotFields runs BEFORE validateTemplateFields in enqueue and
  // renderTemplate, so the container check must live there too.
  expectCode(() => renderTemplate("ladder-funded", null as never), "INVALID_TEMPLATE_FIELDS");
  expectCode(
    () => renderTemplate("ladder-funded", undefined as never),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () => renderTemplate("ladder-funded", "nope" as never),
    "INVALID_TEMPLATE_FIELDS",
  );
});

test("own '__proto__' field is preserved through the copy and rejected (round-4 fix)", () => {
  // JSON.parse creates __proto__ as an OWN property; a plain-object
  // accumulator would invoke the inherited setter and silently DROP it.
  const hostile = JSON.parse(
    '{"height":1,"rungCount":1,"totalAmountMicroNoid":1,"__proto__":"x"}',
  ) as Record<string, unknown>;
  expectCode(
    () => renderTemplate("ladder-funded", hostile as never),
    "INVALID_TEMPLATE_FIELDS",
  );
  expectCode(
    () => validateTemplateFields("ladder-funded", hostile as never),
    "INVALID_TEMPLATE_FIELDS",
  );
});

test("renderTemplate re-validates: a bad payload cannot produce output", () => {
  expectCode(
    () => renderTemplate("ladder-funded", { height: -5, rungCount: 1, totalAmountMicroNoid: 1 }),
    "INVALID_TEMPLATE_FIELDS",
  );
});

test("explicit `label: undefined` renders EXACTLY like an omitted label (round-1 fix)", () => {
  // Validation treats undefined as absent for optional fields; rendering
  // must agree — byte-identical to the same fields WITHOUT the label key.
  const fields = { height: 1, rungCount: 1, totalAmountMicroNoid: 1 };
  const withUndefined = renderTemplate("ladder-funded", {
    ...fields,
    label: undefined as unknown as string,
  });
  const withoutLabel = renderTemplate("ladder-funded", fields);
  assert.deepEqual(withUndefined, withoutLabel);
  assert.ok(!withUndefined.subject.includes("()"));
  assert.ok(!withUndefined.text.includes("()"));
  assert.ok(!withUndefined.html.includes("()"));
});

test("inherited-only required fields are REJECTED (they vanish on copy) (round-1 fix)", () => {
  const inherited = Object.create({ height: 1, rungCount: 2, totalAmountMicroNoid: 3 });
  expectCode(
    () => validateTemplateFields("ladder-funded", inherited),
    "INVALID_TEMPLATE_FIELDS",
  );
  // Explicit undefined required fields stay rejected too.
  expectCode(
    () =>
      validateTemplateFields("ladder-funded", {
        height: undefined as unknown as number,
        rungCount: 2,
        totalAmountMicroNoid: 3,
      }),
    "INVALID_TEMPLATE_FIELDS",
  );
});

test("getter-backed fields are snapshotted: one read, validated, stored and rendered (round-3 fix)", () => {
  // Enumerable getter: returns a valid 1 on the first read (validation) and
  // NaN afterwards. Validation, storage and rendering must all see the
  // snapshot's validated value — or the input must be rejected, never
  // silently rendered as NaN.
  let reads = 0;
  const fields = {
    rungCount: 2,
    totalAmountMicroNoid: 6,
  };
  Object.defineProperty(fields, "height", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 1 : Number.NaN;
    },
  });
  // Validation reads the snapshot: accepted with height 1.
  validateTemplateFields("ladder-funded", fields);
  // Rendering re-snapshots from the same caller object: the getter's second
  // read yields NaN, and the renderer must REJECT it — NaN can never reach
  // the output either way.
  assert.throws(
    () => renderTemplate("ladder-funded", fields),
    (err: unknown) => err instanceof NotifyError && err.code === "INVALID_TEMPLATE_FIELDS",
  );
  // A plain (non-getter) field object renders with the validated value.
  const rendered = renderTemplate("ladder-funded", {
    height: 1,
    rungCount: 2,
    totalAmountMicroNoid: 6,
  });
  assert.ok(!rendered.text.includes("NaN"));
  assert.match(rendered.text, /height 1\b/);
});

test("inherited template names like 'toString' are UNKNOWN_TEMPLATE, not TypeError (round-3 fix)", () => {
  expectCode(() => validateTemplateFields("toString" as never, {}), "UNKNOWN_TEMPLATE");
  expectCode(
    () => renderTemplate("toString" as never, {}),
    "UNKNOWN_TEMPLATE",
  );
  expectCode(
    () => validateTemplateFields("constructor" as never, {}),
    "UNKNOWN_TEMPLATE",
  );
});
