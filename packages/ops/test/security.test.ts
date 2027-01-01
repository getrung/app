/**
 * Security header + CORS policy tests: baseline completeness, deny-by-default
 * CORS, exact-origin allowlisting, preflight allowlists, build-time
 * validation of malformed policies.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildCorsPolicy, contentSecurityPolicy, securityHeaders } from "../src/security.ts";
import { OpsError } from "../src/errors.ts";

test("securityHeaders sets the full deny-ish baseline", () => {
  const h = securityHeaders();
  assert.equal(h["cache-control"], "no-store");
  assert.equal(h["x-content-type-options"], "nosniff");
  assert.equal(h["x-frame-options"], "DENY");
  assert.equal(h["referrer-policy"], "no-referrer");
  assert.ok(h["strict-transport-security"]!.includes("max-age="));
  assert.ok(h["permissions-policy"]!.length > 0);
});

test("contentSecurityPolicy builds default-src and rejects bad directives", () => {
  assert.equal(contentSecurityPolicy({ defaultSrc: ["'self'"] }), "default-src 'self'");
  assert.equal(
    contentSecurityPolicy({ defaultSrc: ["'self'"], extra: { "script-src": "'none'" } }),
    "default-src 'self'; script-src 'none'",
  );
  assert.throws(() => contentSecurityPolicy({ defaultSrc: [] }), OpsError);
  assert.throws(
    () => contentSecurityPolicy({ defaultSrc: ["'self'"], extra: { "bad key!": "'none'" } }),
    OpsError,
  );
});

test("CORS default: empty allowlist denies everything", () => {
  const policy = buildCorsPolicy({ allowedOrigins: [] });
  assert.deepEqual(policy.headersFor("https://example.com"), {});
  assert.deepEqual(policy.headersFor(undefined), {});
  assert.deepEqual(policy.preflightHeaders("https://example.com", "POST", ["content-type"]), {});
});

test("CORS allowlists an exact origin and echoes it back", () => {
  const policy = buildCorsPolicy({ allowedOrigins: ["https://rung.example"] });
  const headers = policy.headersFor("https://rung.example");
  assert.equal(headers["access-control-allow-origin"], "https://rung.example");
  assert.equal(headers["access-control-allow-credentials"], undefined);
  // A near-miss origin (path, subdomain, port) is denied.
  assert.deepEqual(policy.headersFor("https://rung.example/evil"), {});
  assert.deepEqual(policy.headersFor("https://evil.example"), {});
  assert.deepEqual(policy.headersFor("https://rung.example:8443"), {});
});

test("CORS with credentials: origin echoed, wildcard refused at build time", () => {
  const policy = buildCorsPolicy({
    allowedOrigins: ["https://rung.example"],
    allowCredentials: true,
  });
  const headers = policy.headersFor("https://rung.example");
  assert.equal(headers["access-control-allow-credentials"], "true");
  assert.equal(headers["access-control-allow-origin"], "https://rung.example");
  assert.throws(
    () => buildCorsPolicy({ allowedOrigins: ["*"], allowCredentials: true }),
    /wildcard/,
  );
});

test("CORS wildcard without credentials emits '*' but still requires an Origin header", () => {
  const policy = buildCorsPolicy({ allowedOrigins: ["*"] });
  assert.equal(policy.headersFor("https://anything.example")["access-control-allow-origin"], "*");
  assert.deepEqual(policy.headersFor(undefined), {});
});

test("CORS preflight: allowed methods and headers, else deny", () => {
  const policy = buildCorsPolicy({
    allowedOrigins: ["https://rung.example"],
    allowedMethods: ["GET", "POST"],
    allowedHeaders: ["content-type", "x-request-id"],
  });
  const ok = policy.preflightHeaders("https://rung.example", "OPTIONS", ["Content-Type", "X-Request-Id"]);
  assert.equal(ok["access-control-allow-methods"], "GET, POST");
  assert.equal(ok["access-control-allow-headers"], "content-type, x-request-id");
  assert.equal(ok["access-control-max-age"], "600");
  // Passing Access-Control-Request-Method directly grants for that method.
  const direct = policy.preflightHeaders("https://rung.example", "GET", ["content-type"]);
  assert.equal(direct["access-control-allow-methods"], "GET, POST");
  // Disallowed method / disallowed header / disallowed target -> deny.
  assert.deepEqual(policy.preflightHeaders("https://rung.example", "DELETE", []), {});
  assert.deepEqual(policy.preflightHeaders("https://rung.example", "OPTIONS", ["x-unknown"]), {});
  // OPTIONS is always in the methods list even if the caller forgot it.
  assert.ok(policy.allowedMethods.includes("OPTIONS"));
});

test("CORS preflight honors maxAgeSeconds=0 by omitting Max-Age", () => {
  const policy = buildCorsPolicy({ allowedOrigins: ["https://rung.example"], maxAgeSeconds: 0 });
  const headers = policy.preflightHeaders("https://rung.example", "OPTIONS", []);
  assert.equal(headers["access-control-max-age"], undefined);
  assert.ok(headers["access-control-allow-methods"]!.length > 0);
});

test("CORS preflight with an explicit Access-Control-Request-Method", () => {
  const policy = buildCorsPolicy({ allowedOrigins: ["https://rung.example"] });
  const ok = policy.preflightHeaders("https://rung.example", "POST", ["content-type"]);
  assert.equal(ok["access-control-allow-methods"], "GET, POST");
  const denied = policy.preflightHeaders("https://rung.example", "TRACE", ["content-type"]);
  assert.deepEqual(denied, {});
});

test("CORS build-time validation rejects malformed policies", () => {
  assert.throws(() => buildCorsPolicy({ allowedOrigins: ["https://rung.example/path"] }), /exact origins/);
  assert.throws(() => buildCorsPolicy({ allowedOrigins: ["https://*.example.com"] }), /exact origins/);
  assert.throws(() => buildCorsPolicy({ allowedOrigins: ["ftp://rung.example"] }), /exact origins/);
  assert.throws(() => buildCorsPolicy({ allowedOrigins: [42 as never] }), /exact origins/);
  assert.throws(
    () => buildCorsPolicy({ allowedOrigins: ["https://rung.example"], allowedMethods: ["TRACE"] }),
    /unknown CORS method/,
  );
  assert.throws(
    () => buildCorsPolicy({ allowedOrigins: ["https://rung.example"], allowedHeaders: ["bad header"] }),
    /invalid CORS header/,
  );
  assert.throws(
    () => buildCorsPolicy({ allowedOrigins: ["https://rung.example"], maxAgeSeconds: 90_000 }),
    /maxAgeSeconds/,
  );
  assert.throws(() => buildCorsPolicy({ allowedOrigins: "https://rung.example" as never }), OpsError);
});

test("CORS wildcard-in-host is rejected even with a valid-looking scheme", () => {
  assert.throws(
    () => buildCorsPolicy({ allowedOrigins: ["https://*.rung.example"] }),
    /exact origins/,
  );
});

test("credentials policy keeps Allow-Origin non-wildcard in actual responses", () => {
  const policy = buildCorsPolicy({
    allowedOrigins: ["https://rung.example", "https://mirror.example"],
    allowCredentials: true,
  });
  for (const origin of policy.allowedOrigins) {
    const headers = policy.headersFor(origin);
    assert.notEqual(headers["access-control-allow-origin"], "*");
    assert.equal(headers["access-control-allow-origin"], origin);
  }
});
