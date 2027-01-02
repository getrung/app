import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = readFileSync(
  path.resolve(here, "../public/index.html"),
  "utf8",
);

/**
 * Public-claims gate (BRIEF.md hard boundary). The page may ONLY make claims
 * from the approved public list. Anything describing the internal contract
 * mechanism must never appear in the public copy. These tests fail the build
 * if an internal-mechanism word leaks into the page, so a CI run catches a
 * slip before any deploy.
 *
 * Two tiers:
 *   - FORBIDDEN_MECHANISM_TERMS: how the contract works internally. These
 *     must NEVER appear, not even inside a negation — the public page does
 *     not describe the mechanism at all. ("seed phrase" is intentionally NOT
 *     here: "No seed phrase is ever shared" is an approved public selling
 *     point, not an internal detail.)
 *   - NO_INVENTED_PROOF: unproven social claims the BRIEF forbids outright.
 */

const FORBIDDEN_MECHANISM_TERMS = [
  "smart contract",
  "timelock",
  "time-lock",
  "time lock",
  "hashlock",
  "hash-lock",
  "hash lock",
  "htlc",
  "merkle",
  "covenant",
  "preimage",
  "threshold signature",
  "multisig",
  "private key",
  "mnemonic",
  "op_code",
  "opcode",
];

/**
 * Extract the text a visitor actually sees, so the gate cannot be bypassed
 * by markup:
 *   1. HTML comments go (never rendered).
 *   2. Block-level tags become a space (they separate blocks of text).
 *   3. Every other tag (inline spans, strong, em, links, ...) becomes ""
 *      so a word joined across inline elements — `multi</span>sig` — is
 *      still one word, exactly as the browser renders it.
 *   4. Character references are decoded AFTER tag stripping. Decoding first
 *      would let `&lt;smart contract&gt;` become "<smart contract>" and the
 *      tag-strip step would then delete the very term a visitor sees.
 *   5. Whitespace collapses to single spaces so source line wraps do not
 *      hide a term.
 */
function visibleText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<\/?(?:p|div|h[1-6]|li|ul|ol|section|article|header|footer|main|nav|aside|br|hr|tr|td|th|table|thead|tbody|blockquote|pre|figure|figcaption|details|summary|form|label|fieldset)\b[^>]*>/gi,
      " ",
    )
    .replace(/<[^>]*>/g, "")
    // Numeric character references (decimal + hex).
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) =>
      String.fromCodePoint(parseInt(h, 16)),
    )
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Number(d)))
    // Named references. &Tab; and &NewLine; decode to whitespace like a
    // browser would, so `smart&Tab;contract` cannot slip past the gate.
    .replace(/&([a-z][a-z0-9]*);/gi, (_, name) => {
      const key = name.toLowerCase();
      if (key === "tab") return "\t";
      if (key === "newline") return "\n";
      const map = {
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        apos: "'",
        nbsp: " ",
      };
      // Punctuation entities the page legitimately uses.
      if (key === "mdash" || key === "ndash" || key === "dash") return "-";
      if (key === "hellip") return "...";
      if (key === "rsquo" || key === "lsquo") return "'";
      if (key === "rdquo" || key === "ldquo") return '"';
      if (key === "middot") return "·";
      if (key === "bull") return "•";
      // Fail closed: any other named reference becomes a space, so an
      // unknown entity can never splice two words together around a
      // forbidden term ("smart&weird;contract" is caught either way).
      return " ";
    })
    // Hyphen variants (soft hyphen, non-breaking hyphen, figure/en/em dash,
    // minus) all normalize to "-", so "time\u2011lock" is caught like
    // "time-lock".
    .replace(/[\u00AD\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

const pageText = visibleText(indexHtml);

test("text extraction joins inline elements and decodes entities like a browser", () => {
  // Regression probes for the extractor itself: if these fail, the gate
  // above is checking the wrong thing.
  assert.match(
    visibleText("<p>Uses <span>multi</span>sig</p>"),
    /uses multisig/i,
    "inline elements must not split a word",
  );
  assert.match(
    visibleText("<p>Mainnet <strong>is live</strong></p>"),
    /mainnet is live/i,
    "affirmative claims hidden across inline tags must be visible to the gate",
  );
  assert.match(
    visibleText("<p>&lt;smart contract&gt;</p>"),
    /smart contract/i,
    "entity-encoded brackets must not swallow the term",
  );
  assert.doesNotMatch(
    visibleText("<p>ok</p><!-- smart contract -->"),
    /smart contract/i,
    "comments are not rendered and must not trip the gate",
  );
  assert.match(
    visibleText("<p>smart&Tab;contract</p>"),
    /smart contract/i,
    "&Tab; decodes to whitespace like a browser",
  );
  assert.match(
    visibleText("<p>time&#x2011;lock</p>"),
    /time.lock/i,
    "numeric references decode before the term check",
  );
  assert.match(
    visibleText("<p>time\u2011lock</p>"),
    /time.lock/i,
    "unicode hyphen variants normalize to ASCII hyphen",
  );
  assert.match(
    visibleText("<p>smart&weird;contract</p>"),
    /smart contract/i,
    "unknown named entities fail closed to whitespace",
  );
});

test("landing copy contains no internal-mechanism terms", () => {
  const lower = pageText.toLowerCase();
  for (const term of FORBIDDEN_MECHANISM_TERMS) {
    assert.ok(
      !lower.includes(term.toLowerCase()),
      `public landing page must not mention internal mechanism term: "${term}"`,
    );
  }
});

test("landing copy invents no waitlist or user counts", () => {
  assert.ok(
    // Any "\d+ people|users|wallets" shape is an invented social proof, verb
    // or not ("3 users", "12 wallets, and growing"). The up-to-20-char gap
    // after the number keeps qualified variants like "100 active users" or
    // "5,000 wallets worldwide" from slipping past a word-boundary-only
    // pattern.
    !/\b\d[\d,.]*\s*[^.]{0,20}?\b(people|users|wallets)\b/i.test(pageText),
    "no invented waitlist / user counts",
  );
  assert.ok(
    !/join\s*(the|our)\s*waitlist/i.test(pageText),
    "no fake waitlist signup",
  );
});

test("qualified user counts are rejected too (regression)", () => {
  const cases = [
    "100 active users trust the ladder.",
    "Over 5,000 wallets worldwide.",
    "12 happy people signed up.",
  ];
  for (const c of cases) {
    assert.ok(
      /\b\d[\d,.]*\s*[^.]{0,20}?\b(people|users|wallets)\b/i.test(c),
      `gate must catch: "${c}"`,
    );
  }
  // The page's own copy (no social proof) must not trip the gate.
  assert.ok(
    !/\b\d[\d,.]*\s*[^.]{0,20}?\b(people|users|wallets)\b/i.test(pageText),
    "gate must not false-positive on the current page copy",
  );
});

test("landing copy does not include a form element (no fake signup)", () => {
  assert.ok(!/<form/i.test(indexHtml), "no fake signup form allowed");
});

test("landing copy states the approved public proof (890/890 tests, CI green)", () => {
  assert.match(pageText, /890\/890/);
  assert.match(pageText, /CI green/i);
});

test("landing copy states no custody and no seed sharing", () => {
  assert.match(pageText, /no custody/i);
  assert.match(pageText, /seed phrase/i);
  // The seed-sharing denial must be an actual denial, not a bare mention
  // ("seed phrase" alone could appear inside a leak).
  assert.match(
    pageText,
    /no seed phrase is ever shared/i,
    "the no-seed-sharing denial must be stated",
  );
});

test("landing copy states gradual one-rung-at-a-time release", () => {
  assert.match(pageText, /one rung at a time/i);
});

test("landing copy links to the getrung/app GitHub repo", () => {
  // Check actual link destinations (href attributes) outside comments, and
  // require the exact repository path with a boundary after "app" so
  // .../getrung/application or a commented-out link cannot pass.
  const withoutComments = indexHtml.replace(/<!--[\s\S]*?-->/g, "");
  const hrefs = [...withoutComments.matchAll(/href="([^"]*)"/g)].map(
    (m) => m[1],
  );
  assert.ok(
    hrefs.some((h) =>
      /^https:\/\/github\.com\/getrung\/app(?:[\/?#]|$)/i.test(h),
    ),
    "at least one live link must point at https://github.com/getrung/app",
  );
});

test("landing copy keeps mainnet/audit/users/payouts as not-yet-proven only", () => {
  // The disclaimer names them as NOT claimed; nothing may assert them as proven.
  assert.match(
    pageText,
    /No mainnet, audits, users, or payouts/i,
    "the not-yet-proven disclaimer must be present",
  );
  assert.ok(
    !/mainnet\s+(launch|live|deploy(ed)?|proven|audited)/i.test(pageText),
    "must not assert mainnet as proven",
  );
  // Auxiliary-verb forms too: "mainnet is live", "audits are done",
  // "payouts have been sent" must never appear. Strong predicates only, so
  // the not-yet-proven disclaimer ("...are claimed") stays untouched.
  assert.ok(
    !/(mainnet|audits?|payouts?)\s+(is|are|was|were|has|have)\s+(been\s+)?(live|done|complete(d)?|deploy(ed)?|proven|paid|launched|sent|passed|audited|verified|secured)/i.test(
      pageText,
    ),
    "must not assert mainnet/audits/payouts as done (auxiliary forms)",
  );
  // Same for audits and payouts: no affirmative claim anywhere on the page.
  // Covers "audited by X", "audit passed/complete", "payouts live/paid/started".
  assert.ok(
    !/(audit(ed|s)?\s+(by\s+\w+|passed|complete|done|live|proven)|payouts?\s+(live|paid|started|complete|done|proven|sent))/i.test(
      pageText,
    ),
    "must not assert audits or payouts as done",
  );
});
