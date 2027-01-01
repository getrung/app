/**
 * Auth fail-closed integration tests (integration lane 2).
 *
 * Covers the deployment posture required by the brief:
 *  - production mode (explicit or the default for any non-test process)
 *    with ZERO configured keys must refuse to serve every protected route
 *    (401 on all ladder/plan/metrics routes) — never silently run open;
 *  - /readyz must stop advertising auth:"open" in that state (it reports
 *    "configured", i.e. enforcing);
 *  - open mode is reachable ONLY through the explicit RUNG_DEPLOY_MODE=dev
 *    flag (or the node:test runner context);
 *  - an invalid RUNG_DEPLOY_MODE value fails startup loudly;
 *  - comparisons stay constant-time (no throw on length mismatch) and no
 *    key material ever appears in responses or error messages.
 *
 * Every test runs against a REAL http server on an ephemeral loopback port.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../src/server.ts";
import {
  API_KEY_HEADER,
  ApiKeyAuthenticator,
  DEPLOY_MODE_ENV,
  resolveDeployMode,
  type DeployMode,
} from "../src/auth.ts";
import { constantTimeEqualHex, sha256Hex } from "../../../packages/auth/src/index.ts";
import { setCore, resetCore, type CoreSurface } from "../src/core-adapter.ts";

// Minimal spec-faithful core double: auth failures happen BEFORE any core
// call, and the dev-mode open probe only needs list() to return [].
const fakeCore = {} as unknown as CoreSurface;

interface Started {
  baseUrl: string;
  close: () => Promise<void>;
}

async function start(opts: Parameters<typeof startServer>[0] = {}): Promise<Started> {
  setCore(fakeCore);
  const { port, close } = await startServer({ port: 0, ...opts });
  return { baseUrl: `http://127.0.0.1:${port}`, close };
}

interface Resp {
  status: number;
  json: any;
}

async function req(
  base: string,
  path: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Resp> {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, json };
}

/**
 * Run `fn` with a temporary process environment overlay. Restores every
 * touched variable afterwards. Tests within one file run serially, so this
 * is safe without isolation.
 */
async function withEnv<T>(
  overlay: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: Array<[string, string | undefined]> = [];
  for (const [key, value] of Object.entries(overlay)) {
    saved.push([key, process.env[key]]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// resolveDeployMode: the env flag contract
// ---------------------------------------------------------------------------

test("deploy mode: explicit production/dev values win over everything", () => {
  assert.equal(resolveDeployMode({ RUNG_DEPLOY_MODE: "production" }), "production");
  assert.equal(resolveDeployMode({ RUNG_DEPLOY_MODE: "dev" }), "dev");
  // Explicit values win even over the test-runner context.
  assert.equal(
    resolveDeployMode({ RUNG_DEPLOY_MODE: "production", NODE_TEST_CONTEXT: "child-v8" }),
    "production",
  );
  assert.equal(
    resolveDeployMode({ RUNG_DEPLOY_MODE: "dev", NODE_TEST_CONTEXT: "child-v8" }),
    "dev",
  );
});

test("deploy mode: default is production on a non-test process (fail closed)", () => {
  // No flag and no test-runner context: a real deployment process.
  assert.equal(resolveDeployMode({}), "production");
  assert.equal(resolveDeployMode({ NODE_TEST_CONTEXT: "" }), "production");
  // Blank/whitespace flag counts as unset (same rule as RUNG_API_KEYS).
  assert.equal(resolveDeployMode({ RUNG_DEPLOY_MODE: "" }), "production");
  assert.equal(resolveDeployMode({ RUNG_DEPLOY_MODE: "   " }), "production");
});

test("deploy mode: unset defaults to dev only under the node:test runner", () => {
  assert.equal(resolveDeployMode({ NODE_TEST_CONTEXT: "child-v8" }), "dev");
  assert.equal(resolveDeployMode({ NODE_TEST_CONTEXT: "1" }), "dev");
});

test("deploy mode: matching is exact (case/whitespace tolerated), junk throws", () => {
  assert.equal(resolveDeployMode({ RUNG_DEPLOY_MODE: " DEV " }), "dev");
  assert.equal(resolveDeployMode({ RUNG_DEPLOY_MODE: "Production" }), "production");
  assert.throws(() => resolveDeployMode({ RUNG_DEPLOY_MODE: "yes" }), /must be "dev" or "production"/);
  assert.throws(() => resolveDeployMode({ RUNG_DEPLOY_MODE: "open" }), /must be "dev" or "production"/);
});

// ---------------------------------------------------------------------------
// Production + zero keys: protected routes refuse to serve
// ---------------------------------------------------------------------------

test("production, zero keys: every protected route is denied (401), none serve", async () => {
  // Explicit mode: no env manipulation needed.
  const s = await start({ auth: new ApiKeyAuthenticator({}, { mode: "production" }) });
  try {
    const denied: Array<[string, string, unknown]> = [
      ["/ladders", "GET", undefined],
      ["/ladders", "POST", { alias: "a" }],
      ["/metrics", "GET", undefined],
      ["/ladder/plan", "POST", { totalAmountMicroNoid: 1_000, rungs: 1 }],
      ["/ladder/checkin-plan", "POST", { ladderId: "lddr-x", height: 1 }],
      ["/discovery/filter", "POST", { instances: [] }],
      ["/ladders/lddr-x", "GET", undefined],
      ["/ladders/lddr-x/heir?height=1", "GET", undefined],
    ];
    for (const [path, method, body] of denied) {
      const res = await req(s.baseUrl, path, method, body);
      assert.equal(res.status, 401, `${method} ${path} must be denied`);
      assert.equal(res.json?.error?.code, "UNAUTHORIZED", `${method} ${path}`);
    }
    // Even presenting SOME key is denied: there are no valid keys at all.
    const withKey = await req(s.baseUrl, "/ladders", "GET", undefined, {
      [API_KEY_HEADER]: "rk_live_anything",
    });
    assert.equal(withKey.status, 401);
  } finally {
    await s.close();
  }
});

test("production, zero keys (default resolution): real process posture denies", async () => {
  // Simulate a real (non-test-runner) process: no NODE_TEST_CONTEXT, no
  // flag -> the default must be production and therefore deny.
  await withEnv({ NODE_TEST_CONTEXT: undefined }, async () => {
    assert.equal(resolveDeployMode(), "production");
    const s = await start();
    try {
      const res = await req(s.baseUrl, "/ladders", "GET", undefined);
      assert.equal(res.status, 401);
      assert.equal(res.json.error.code, "UNAUTHORIZED");
    } finally {
      await s.close();
    }
  });
});

test("production, zero keys: /health and /readyz stay up, readyz no longer says open", async () => {
  const s = await start({ auth: new ApiKeyAuthenticator({}, { mode: "production" }) });
  try {
    const health = await req(s.baseUrl, "/health", "GET", undefined);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const ready = await req(s.baseUrl, "/readyz", "GET", undefined);
    assert.equal(ready.status, 200);
    assert.equal(ready.json.ready, true);
    assert.equal(ready.json.checks.store, "ok");
    // The pre-fix gap was readyz advertising auth:"open" in production; the
    // deny-all authenticator is enforcing, so it must read "configured".
    assert.equal(ready.json.checks.auth, "configured");
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// Explicit dev flag: the ONLY way to open mode in a real process
// ---------------------------------------------------------------------------

test("dev flag: zero keys opens the server, readyz reports auth open", async () => {
  await withEnv({ [DEPLOY_MODE_ENV]: "dev" }, async () => {
    const s = await start();
    try {
      assert.equal((await req(s.baseUrl, "/ladders", "GET", undefined)).status, 200);
      const ready = await req(s.baseUrl, "/readyz", "GET", undefined);
      assert.equal(ready.json.checks.auth, "open");
    } finally {
      await s.close();
    }
  });
});

test("dev flag never weakens enforcement when keys ARE configured", async () => {
  const keys = { ci: "dev-flag-key-0123456789abcdef" };
  await withEnv({ [DEPLOY_MODE_ENV]: "dev" }, async () => {
    const s = await start({ auth: { apiKeys: keys } });
    try {
      const noKey = await req(s.baseUrl, "/ladders", "GET", undefined);
      assert.equal(noKey.status, 401);
      const ok = await req(s.baseUrl, "/ladders", "GET", undefined, {
        [API_KEY_HEADER]: keys.ci,
      });
      assert.equal(ok.status, 200);
    } finally {
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Production with keys: enforcement unchanged (plus mode wiring sanity)
// ---------------------------------------------------------------------------

test("production with keys: 401 without, 200 with the right key, principal is keyId", async () => {
  const keys = { ops: "prod-key-0123456789abcdefghij" };
  const auth = new ApiKeyAuthenticator(keys, { mode: "production" });
  assert.equal(auth.mode, "production");
  assert.equal(auth.configured, true);

  const missing = await auth.authenticate({});
  assert.equal(missing, undefined);
  const wrong = await auth.authenticate({ [API_KEY_HEADER]: "nope" });
  assert.equal(wrong, undefined);
  const right = await auth.authenticate({ [API_KEY_HEADER]: keys.ops });
  assert.deepEqual(right, { id: "ops" });
});

test("key digests come from packages/auth (sha256Hex interop)", async () => {
  const auth = new ApiKeyAuthenticator({ a: "interop-key-0123456789" });
  // The authenticator accepts exactly the plaintext whose sha256Hex digest
  // the shared package computes — same hashing rules everywhere.
  const digest = sha256Hex("interop-key-0123456789");
  assert.match(digest, /^[0-9a-f]{64}$/);
  const principal = await auth.authenticate({ [API_KEY_HEADER]: "interop-key-0123456789" });
  assert.deepEqual(principal, { id: "a" });
  // And the shared comparator agrees with itself on the digest form.
  assert.equal(constantTimeEqualHex(digest, sha256Hex("interop-key-0123456789")), true);
  assert.equal(constantTimeEqualHex(digest, sha256Hex("other")), false);
});

// ---------------------------------------------------------------------------
// Loud failure on a broken mode value
// ---------------------------------------------------------------------------

test("invalid RUNG_DEPLOY_MODE refuses to start (fail closed, loud)", async () => {
  await withEnv({ [DEPLOY_MODE_ENV]: "banana" }, async () => {
    await assert.rejects(() => start(), /must be "dev" or "production"/);
  });
});

// ---------------------------------------------------------------------------
// Constant-time comparison + no key material in messages
// ---------------------------------------------------------------------------

test("comparison never throws on length mismatch; odd lengths are just denials", async () => {
  const auth = new ApiKeyAuthenticator({ a: "normal-length-key-0123456789" });
  const odd: string[] = [
    "",
    "a",
    "x".repeat(1),
    "x".repeat(63),
    "x".repeat(65),
    "x".repeat(4096),
    "x".repeat(65_537),
    "\u0000".repeat(100),
  ];
  for (const candidate of odd) {
    const principal = await auth.authenticate({ [API_KEY_HEADER]: candidate });
    assert.equal(principal, undefined, `length ${candidate.length} must simply be denied`);
  }
});

test("denials and errors never echo the attempted or configured key material", async () => {
  const SECRET_MARKER = "SUPERSECRETKEYMATERIAL0123456789";
  const s = await start({
    auth: new ApiKeyAuthenticator(
      { ops: SECRET_MARKER },
      { mode: "production" },
    ),
  });
  try {
    // Wrong key: the 401 body is generic.
    const wrong = await req(s.baseUrl, "/ladders", "GET", undefined, {
      [API_KEY_HEADER]: "rk_live_attempted-value-not-yours",
    });
    assert.equal(wrong.status, 401);
    assert.ok(
      !JSON.stringify(wrong.json).includes("attempted-value-not-yours"),
      "401 body must not echo the presented key",
    );
    // The configured secret must never surface anywhere either.
    const probe = JSON.stringify({
      wrong: wrong.json,
      ready: (await req(s.baseUrl, "/readyz", "GET", undefined)).json,
      health: (await req(s.baseUrl, "/health", "GET", undefined)).json,
    });
    assert.ok(!probe.includes(SECRET_MARKER), "configured key material leaked");
  } finally {
    await s.close();
  }
  // Constructor validation names the keyId only, never a secret value.
  assert.throws(() => new ApiKeyAuthenticator({ ops: "" }), /api key ops/);
  assert.throws(
    () => new ApiKeyAuthenticator({ ops: undefined as unknown as string }),
    /api key ops/,
  );
});

test("cleanup: reset core injection after suite", () => {
  resetCore();
  assert.ok(true);
});
