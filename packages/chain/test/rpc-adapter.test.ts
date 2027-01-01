/**
 * Parano1d RPC adapter tests.
 *
 * The node is mocked by a real HTTP server bound to 127.0.0.1 on an
 * ephemeral port (localhost only, no external network), driven per test to
 * produce: success, JSON-RPC error, timeout, malformed JSON, HTTP failures
 * and envelope-validation failures. The loopback policy and the spend
 * guard are tested with an injected env source (never mutating real
 * process.env). Nothing here signs, spends or transmits beyond the local
 * mock server.
 */
import { test, afterEach } from "node:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";
import {
  ALLOW_REMOTE_RPC_ENV,
  ALLOW_SPEND_ENV,
  ChainError,
  DEFAULT_RPC_URL,
  Parano1dRpcAdapter,
  RPC_URL_ENV,
  assertUrlAllowed,
  isLoopbackHost,
  type EnvSource,
} from "../src/index.ts";

/** Minimal env source built from a plain record. */
function envOf(values: Record<string, string | undefined>): EnvSource {
  return { get: (name: string) => values[name] };
}

/** A localhost JSON-RPC mock server with per-test behavior control. */
interface MockRpc {
  url: string;
  setBehavior(
    behavior:
      | { kind: "ok" }
      | { kind: "rpc-error"; code: number; message: string }
      | { kind: "malformed-json"; body?: string }
      | { kind: "not-jsonrpc" }
      | { kind: "wrong-id" }
      | { kind: "both-result-and-error" }
      | { kind: "slow-ms"; ms: number }
      | { kind: "http-status"; status: number; envelope: "error" | "result" }
      | { kind: "huge" }
      | { kind: "echo" }
      | { kind: "trickle"; chunkMs: number }
      | { kind: "slow-headers-then-trickle"; headerMs: number; chunkMs: number }
      | { kind: "result-shape"; method: string; result: unknown },
  ): void;
  requests: Array<{ method: string; params: unknown[]; id: unknown; headers: Record<string, string | undefined> }>;
  close(): Promise<void>;
}

async function startMockRpc(): Promise<MockRpc> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      const current = behavior;
      let parsed: { method?: unknown; params?: unknown; id?: unknown } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch {
        parsed = {};
      }
      requests.push({
        method: typeof parsed.method === "string" ? parsed.method : "",
        params: Array.isArray(parsed.params) ? (parsed.params as unknown[]) : [],
        id: parsed.id,
        headers: { "content-type": req.headers["content-type"] },
      });
      if (current.kind === "slow-ms") {
        // Respond late; the adapter's timeout fires first.
        setTimeout(() => {
          try {
            respondOk(res, parsed.id, {});
          } catch {
            /* socket already closed */
          }
        }, current.ms);
        return;
      }
      if (current.kind === "http-status") {
        res.writeHead(current.status, { "content-type": "application/json" });
        const envelope =
          current.envelope === "error"
            ? { jsonrpc: "2.0", id: parsed.id ?? null, error: { code: -32000, message: "server error" } }
            : // A perfectly valid blockCount answer, carried over a failed
              // HTTP status: the adapter must NOT return it as a success.
              { jsonrpc: "2.0", id: parsed.id ?? null, result: 42 };
        res.end(JSON.stringify(envelope));
        return;
      }
      if (current.kind === "huge") {
        // A body larger than the adapter's 1 MiB cap, streamed in chunks.
        res.writeHead(200, { "content-type": "application/json" });
        const chunk = "x".repeat(64 * 1024);
        res.write('{"jsonrpc":"2.0","id":1,"result":"');
        for (let i = 0; i < 20; i += 1) {
          res.write(chunk);
        }
        res.end('"}');
        return;
      }
      if (current.kind === "trickle") {
        // Valid envelope header, then the rest of the body dribbles in
        // slowly (or never finishes) so only a real body deadline catches it.
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"jsonrpc":"2.0","id":1,"result":"');
        const drip = setInterval(() => {
          res.write("x");
        }, current.chunkMs);
        const stop = setTimeout(() => {
          clearInterval(drip);
          res.end('"}');
        }, current.chunkMs * 400);
        res.on("close", () => {
          clearInterval(drip);
          clearTimeout(stop);
        });
        return;
      }
      if (current.kind === "slow-headers-then-trickle") {
        // Delay the HEADERS first, then dribble the body forever: an
        // implementation with a fresh body budget after the headers would
        // finish well after header-delay + one budget, which this test
        // can distinguish from a single whole-request deadline.
        // Cleanup is registered BEFORE scheduling so that even a client
        // disconnect during the header delay cancels every timer this
        // fixture creates (header timer + drip interval), and a late
        // callback can never start a drip on a closed response.
        let drip: NodeJS.Timeout | undefined;
        let headerTimer: NodeJS.Timeout | undefined;
        res.on("close", () => {
          if (drip !== undefined) {
            clearInterval(drip);
          }
          if (headerTimer !== undefined) {
            clearTimeout(headerTimer);
          }
        });
        headerTimer = setTimeout(() => {
          if (res.writableEnded || res.destroyed) {
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"jsonrpc":"2.0","id":1,"result":"');
          drip = setInterval(() => {
            res.write("x");
          }, current.chunkMs);
        }, current.headerMs);
        return;
      }
      if (current.kind === "echo") {
        // Echo the request back INSIDE a valid result envelope, so the
        // adapter can assert on the exact request bytes it sent.
        respondOk(res, parsed.id ?? null, parsed);
        return;
      }
      if (current.kind === "malformed-json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(current.body ?? "{not json at all");
        return;
      }
      if (current.kind === "not-jsonrpc") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "1.0", id: parsed.id ?? null, result: {} }));
        return;
      }
      if (current.kind === "wrong-id") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 999999, result: {} }));
        return;
      }
      if (current.kind === "both-result-and-error") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result: {}, error: { code: -1, message: "x" } }));
        return;
      }
      if (current.kind === "rpc-error") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, error: { code: current.code, message: current.message } }),
        );
        return;
      }
      // kind === "result-shape": answer a specific method with a fixed
      // (typically malformed) result payload.
      if (current.kind === "result-shape") {
        if (typeof parsed.method === "string" && parsed.method === current.method) {
          respondOk(res, parsed.id ?? null, current.result);
          return;
        }
        respondOk(res, parsed.id ?? null, {});
        return;
      }
      // kind === "ok": respond per-method with well-formed data.
      const id = parsed.id ?? null;
      const method = typeof parsed.method === "string" ? parsed.method : "";
      const result = okResultFor(method, Array.isArray(parsed.params) ? parsed.params : []);
      respondOk(res, id, result);
    });
  });

  let behavior: Parameters<MockRpc["setBehavior"]>[0] = { kind: "ok" };
  const requests: MockRpc["requests"] = [];
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  function respondOk(res: import("node:http").ServerResponse, id: unknown, result: unknown): void {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  function okResultFor(method: string, params: unknown[]): unknown {
    if (method === "paranoid_getChainInfo") {
      // Documented ChainInfo schema (best_hash etc.), no 0x on hashes.
      return {
        height: 42,
        best_hash: "abc123",
        difficulty_target: "0000ff",
        active_slot_count: 1024,
        log_slots: 10,
        circulating_supply_micronoid: "1000000",
      };
    }
    if (method === "paranoid_blockCount") {
      return 42;
    }
    if (method === "paranoid_getTx") {
      const requested = typeof params[0] === "string" ? params[0] : "";
      if (requested === "unknown-tx") {
        return null;
      }
      // Documented TxInfo schema: index pointer only. The node's ids are
      // lowercase hex without 0x; any caller-side prefix/case is normalized.
      return {
        tx_hash: requested.toLowerCase().replace(/^0x/, ""),
        height: 40,
        block_hash: "def456",
        tx_position: 3,
      };
    }
    if (method === "paranoid_estimateFee") {
      // Documented: [n_outputs: u32] -> u64 minimum fee.
      const nOutputs = typeof params[0] === "number" ? params[0] : 0;
      return 5_000 + 100 + nOutputs * 700;
    }
    if (method === "paranoid_estimateFeeDetailed") {
      // Documented FeeEstimate object for [1, 1].
      return { n_inputs: 1, n_outputs: 1, net_new_slots: 0, fee_micronoid: 5_800, breakdown: {} };
    }
    return { note: method };
  }

  return {
    url: `http://127.0.0.1:${port}`,
    setBehavior(next) {
      behavior = next;
    },
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/** One adapter against the running mock; recreated per test via ctx.rpc. */
let current: MockRpc | undefined;
const mocks: MockRpc[] = [];

afterEach(async () => {
  await Promise.all(mocks.splice(0).map((m) => m.close()));
  current = undefined;
});

async function rpc(): Promise<MockRpc> {
  if (current === undefined) {
    current = await startMockRpc();
    mocks.push(current);
  }
  return current;
}

function adapterFor(mock: MockRpc, env: EnvSource = envOf({})): Parano1dRpcAdapter {
  return new Parano1dRpcAdapter({ url: mock.url, env, timeoutMs: 500 });
}

// ------------------------------------------------------------------ success

test("getChainInfo returns the documented ChainInfo schema", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  const info = await adapter.getChainInfo();
  assert.equal(info.height, 42);
  assert.equal(info.bestBlockHash, "abc123");
  assert.equal(info.difficultyTarget, "0000ff");
  assert.equal(info.activeSlotCount, 1024);
  assert.equal(info.logSlots, 10);
  assert.equal(info.circulatingSupplyMicroNoid, "1000000");
  assert.equal(mock.requests[0]?.method, "paranoid_getChainInfo");
  assert.deepEqual(mock.requests[0]?.params, []);
});

test("blockCount returns the node height", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  assert.equal(await adapter.blockCount(), 42);
});

test("getTx returns the documented TxInfo pointer; unknown tx is typed not-found", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  const tx = await adapter.getTx("deadbeef");
  assert.equal(tx.txHash, "deadbeef");
  assert.equal(tx.height, 40);
  assert.equal(tx.blockHash, "def456");
  assert.equal(tx.txPosition, 3);

  await assert.rejects(adapter.getTx("unknown-tx"), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "UNKNOWN_INSTANCE");
    return true;
  });
});

test("getTx matches ids case/prefix-insensitively but rejects a different tx", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  // A caller's display form (0x prefix, any case) still matches the node's
  // bare lowercase hex — including the mixed-case "0X" prefix form.
  const tx = await adapter.getTx("0xdeadbeef");
  assert.equal(tx.txHash, "deadbeef");
  const txUpper = await adapter.getTx("0XDEADBEEF");
  assert.equal(txUpper.txHash, "deadbeef");
  // But a node answering with a DIFFERENT well-shaped summary is rejected.
  mock.setBehavior({ kind: "result-shape", method: "paranoid_getTx", result: {
    tx_hash: "cafebabe",
    height: 40,
    block_hash: "def456",
    tx_position: 3,
  } });
  await assert.rejects(adapter.getTx("deadbeef"), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_MALFORMED");
    assert.match((err as ChainError).message, /does not match/);
    return true;
  });
});

test("estimateFundFee passes positional n_outputs; close estimate uses estimateFeeDetailed", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  // Funding 1 instance = 2 outputs (instance + change): node floor math.
  assert.equal(await adapter.estimateFundFee(1), 5_000 + 100 + 2 * 700);
  assert.deepEqual(mock.requests[0]?.params, [2]);
  assert.deepEqual(mock.requests[0]?.method, "paranoid_estimateFee");

  assert.equal(await adapter.estimateCloseFeeRpc(), 5_800);
  assert.deepEqual(mock.requests[1]?.method, "paranoid_estimateFeeDetailed");
  assert.deepEqual(mock.requests[1]?.params, [1, 1]);
});

test("requests are JSON-RPC 2.0 shaped and json-typed", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  await adapter.blockCount();
  const req = mock.requests[0];
  assert.equal(req?.headers["content-type"], "application/json");
  assert.equal(typeof req?.id, "number");
  assert.deepEqual(req?.params, []);
  // Echo the request back inside the result envelope and read the exact
  // request shape the adapter produced.
  mock.setBehavior({ kind: "echo" });
  const echoed = (await adapter.call("paranoid_blockCount", [])) as {
    jsonrpc?: unknown;
    id?: unknown;
    method?: unknown;
    params?: unknown;
  };
  assert.equal(echoed.jsonrpc, "2.0");
  assert.equal(echoed.method, "paranoid_blockCount");
  assert.deepEqual(echoed.params, []);
  assert.equal(typeof echoed.id, "number");
});

// --------------------------------------------------------------- RPC errors

test("a JSON-RPC error object surfaces as typed RPC_ERROR with code and message", async () => {
  const mock = await rpc();
  mock.setBehavior({ kind: "rpc-error", code: -32000, message: "method not found" });
  const adapter = adapterFor(mock);
  await assert.rejects(adapter.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    const e = err as ChainError;
    assert.equal(e.code, "RPC_ERROR");
    assert.match(e.message, /-32000/);
    assert.match(e.message, /method not found/);
    return true;
  });
});

test("malformed JSON is typed RPC_MALFORMED", async () => {
  const mock = await rpc();
  mock.setBehavior({ kind: "malformed-json" });
  const adapter = adapterFor(mock);
  await assert.rejects(adapter.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_MALFORMED");
    return true;
  });
});

test("envelope violations are typed RPC_MALFORMED (version, id, both/neither)", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);

  for (const behavior of [
    { kind: "not-jsonrpc" },
    { kind: "wrong-id" },
    { kind: "both-result-and-error" },
  ] as const) {
    mock.setBehavior(behavior);
    await assert.rejects(adapter.blockCount(), (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "RPC_MALFORMED", `behavior ${behavior.kind}`);
      return true;
    });
  }
});

test("HTTP error statuses still parse or fail typed (no silent success)", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);

  // A 500 whose body is a valid JSON-RPC error envelope is RPC_ERROR.
  mock.setBehavior({ kind: "http-status", status: 500, envelope: "error" });
  await assert.rejects(adapter.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_ERROR");
    return true;
  });

  // A 404 whose body carries a VALID result envelope (result: 42) must
  // still be rejected: the test only passes if the adapter checks the HTTP
  // status itself, independent of payload validation.
  mock.setBehavior({ kind: "http-status", status: 404, envelope: "result" });
  await assert.rejects(adapter.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_MALFORMED");
    assert.match((err as ChainError).message, /404/);
    return true;
  });
});

test("timeoutMs above the Node timer ceiling is rejected as VALIDATION", () => {
  assert.throws(
    () => new Parano1dRpcAdapter({ env: envOf({}), timeoutMs: 2_147_483_648 }),
    (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "VALIDATION");
      return true;
    },
  );
  // The boundary itself is accepted.
  assert.doesNotThrow(() => new Parano1dRpcAdapter({ env: envOf({}), timeoutMs: 2_147_483_647 }));
});

test("an aborted request cannot deliver a late response after RPC_TIMEOUT", async () => {
  const mock = await rpc();
  // The mock answers correctly after a delay, but the adapter has already
  // aborted: the caller must see RPC_TIMEOUT, never a success afterward.
  mock.setBehavior({ kind: "slow-ms", ms: 800 });
  const adapter = adapterFor(mock);
  await assert.rejects(adapter.blockCount({ timeoutMs: 100 }), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_TIMEOUT");
    return true;
  });
  // Give the mock's late response ample time to arrive; nothing may
  // surface it afterwards (the abort guarantees the socket is gone).
  await new Promise((resolve) => setTimeout(resolve, 300));
});

test("previewFundIntent rejects an empty or whitespace payee", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  for (const payee of ["", "   "]) {
    await assert.rejects(
      adapter.previewFundIntent({
        payer: "heir",
        payee,
        expiryHeight: 100,
        maxFeeMicroNoid: 10_000,
        amountMicroNoid: 1_000,
      }),
      (err: unknown) => {
        assert.ok(err instanceof ChainError);
        assert.equal((err as ChainError).code, "VALIDATION");
        return true;
      },
    );
  }
  assert.equal(mock.requests.length, 0, "invalid previews must not touch the network");
});

test("preview options validation errors are re-thrown, not swallowed into height 0", async () => {
  const adapter = new Parano1dRpcAdapter({ env: envOf({}), timeoutMs: 500, fetchImpl: async () => {
    throw new Error("must not be reached");
  } });
  await assert.rejects(adapter.previewCloseIntent("inst-1", 1_000, { timeoutMs: 0 }), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "VALIDATION");
    return true;
  });
  await assert.rejects(adapter.previewFundIntent(
    { payer: "h", payee: "o", expiryHeight: 1, maxFeeMicroNoid: 10_000, amountMicroNoid: 1 },
    { timeoutMs: -1 },
  ), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "VALIDATION");
    return true;
  });
});

test("u32 response bounds: log_slots and tx_position above 2^32-1 are RPC_MALFORMED", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);

  mock.setBehavior({ kind: "result-shape", method: "paranoid_getChainInfo", result: {
    height: 1,
    best_hash: "aa",
    difficulty_target: "00ff",
    active_slot_count: 1,
    log_slots: 4_294_967_296,
    circulating_supply_micronoid: "1",
  } });
  await assert.rejects(adapter.getChainInfo(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_MALFORMED");
    assert.match((err as ChainError).message, /log_slots/);
    return true;
  });

  mock.setBehavior({ kind: "result-shape", method: "paranoid_getTx", result: {
    tx_hash: "aa",
    height: 1,
    block_hash: "bb",
    tx_position: 4_294_967_296,
  } });
  await assert.rejects(adapter.getTx("aa"), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_MALFORMED");
    assert.match((err as ChainError).message, /tx_position/);
    return true;
  });
});

test("a WHATWG-canonicalized mapped loopback endpoint is accepted by policy", () => {
  // WHATWG serializes [::ffff:127.0.0.1] as [::ffff:7f00:1]; the hostname
  // the policy sees is that canonical hex form.
  const url = new URL("http://[::ffff:127.0.0.1]:9601");
  assert.equal(url.hostname, "[::ffff:7f00:1]");
  assertUrlAllowed(url.href, false);
  // ...while the mapped form of a non-loopback IPv4 stays rejected.
  assert.throws(() => assertUrlAllowed("http://[::ffff:10.0.0.1]:9601", false), ChainError);
});

// ------------------------------------------------------------------ timeout

test("a slow node times out with typed RPC_TIMEOUT", async () => {
  const mock = await rpc();
  mock.setBehavior({ kind: "slow-ms", ms: 2_000 });
  const adapter = adapterFor(mock);
  const started = Date.now();
  await assert.rejects(adapter.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_TIMEOUT");
    return true;
  });
  // The adapter must give up well before the mock's 2s response.
  assert.ok(Date.now() - started < 1_500, "timeout fired early");
});

test("an unreachable port fails as RPC_TIMEOUT (connection refused)", async () => {
  const adapter = new Parano1dRpcAdapter({
    url: "http://127.0.0.1:1",
    env: envOf({}),
    timeoutMs: 500,
  });
  await assert.rejects(adapter.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_TIMEOUT");
    return true;
  });
});

// ------------------------------------------------------------ loopback policy

test("isLoopbackHost accepts loopback forms and rejects everything else", () => {
  for (const host of [
    "127.0.0.1",
    "127.9.9.9",
    "localhost",
    "::1",
    "[::1]",
    " LocalHost ",
    // IPv4-mapped IPv6 of a loopback address is still loopback.
    "::ffff:127.0.0.1",
    "[::ffff:127.0.0.1]",
  ]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of [
    // :: is the UNSPECIFIED address (RFC 4291), not loopback.
    "::",
    "[::]",
    "128.0.0.1",
    "10.0.0.1",
    "0.0.0.0",
    "192.168.1.1",
    "169.254.1.2",
    "::2",
    "::ffff:10.0.0.1",
    "[::ffff:10.0.0.1]",
    "example.com",
    "node.internal",
    "host.docker.internal",
    // Only the exact name "localhost" is accepted: a .localhost subdomain
    // would depend on resolver compliance (RFC 6761), which this policy
    // deliberately does not trust.
    "node.localhost",
    "127.0.0.1.evil.com",
    "",
    "127.0.0.256",
    "0127.0.0.1",
    "[::1",
    "::ffff:999.1.1.1",
  ]) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});

test("a non-loopback endpoint is rejected with NOT_ALLOWED without the flag", async () => {
  const mock = await rpc();
  assert.throws(() => assertUrlAllowed("http://10.1.2.3:9601", false), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "NOT_ALLOWED");
    return true;
  });

  // Construction itself throws: the policy check happens before any
  // network object exists, so no request can leave for a disallowed host.
  assert.throws(
    () =>
      new Parano1dRpcAdapter({
        url: "http://10.1.2.3:9601",
        env: envOf({}),
        timeoutMs: 500,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "NOT_ALLOWED");
      return true;
    },
  );
  // The same via the env-var path.
  assert.throws(
    () =>
      new Parano1dRpcAdapter({
        env: envOf({ [RPC_URL_ENV]: "http://10.1.2.3:9601" }),
        timeoutMs: 500,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "NOT_ALLOWED");
      return true;
    },
  );
  assert.equal(mock.requests.length, 0, "no request may leave for a disallowed host");
});

test("the same remote endpoint is allowed only with the explicit env flag", async () => {
  const mock = await rpc();
  mock.setBehavior({ kind: "ok" });
  const remote = new Parano1dRpcAdapter({
    url: "http://10.1.2.3:9601",
    env: envOf({ [ALLOW_REMOTE_RPC_ENV]: "1" }),
    timeoutMs: 500,
    // The transport seam routes the request to the LOCAL mock; without it
    // this test would attempt a real connection to 10.1.2.3, which the
    // brief forbids (no external network).
    fetchImpl: async (input, init) =>
      await fetch(mock.url, {
        ...init,
        body: (init?.body as string) ?? (typeof input === "string" ? input : undefined),
      }),
  });
  assert.equal(await remote.blockCount(), 42);
  assert.equal(mock.requests.length, 1, "the flagged adapter routed through the local mock transport");
});

test("the remote flag is re-checked at dispatch time, not just at construction", async () => {
  const mock = await rpc();
  // A MUTABLE env source: the flag is on at construction, off later.
  let flag = "1";
  const mutableEnv = envOf({});
  const remote = new Parano1dRpcAdapter({
    url: "http://10.1.2.3:9601",
    env: {
      get: (name: string) => (name === ALLOW_REMOTE_RPC_ENV ? flag : mutableEnv.get(name)),
    },
    timeoutMs: 500,
    fetchImpl: async () => {
      throw new Error("a dispatch after the flag was cleared must never reach the transport");
    },
  });

  // Flag on: the dispatch proceeds (fails at the transport, but that is
  // a transport error, NOT a local policy rejection).
  await assert.rejects(
    remote.blockCount(),
    (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.notEqual((err as ChainError).code, "NOT_ALLOWED");
      return true;
    },
  );

  // Flag off: the same adapter must now refuse locally, BEFORE any network
  // object is touched.
  flag = "0";
  await assert.rejects(remote.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "NOT_ALLOWED");
    return true;
  });
});

test("RUNG_RPC_URL is honored and validated; bad urls are VALIDATION", () => {
  const mock = rpc;
  assert.ok(mock, "sanity");

  assertUrlAllowed("http://127.0.0.1:9601", false);
  assertUrlAllowed("https://localhost/x", false);
  assert.throws(() => assertUrlAllowed("ftp://127.0.0.1", false), ChainError);
  assert.throws(() => assertUrlAllowed("http://user:pass@127.0.0.1:9601", false), ChainError);
  assert.throws(() => assertUrlAllowed("not a url", false), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "VALIDATION");
    return true;
  });
  // Credentials are rejected even with the remote flag.
  assert.throws(() => assertUrlAllowed("http://user:pass@10.0.0.1", true), ChainError);
  assert.throws(() => assertUrlAllowed("", false), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "VALIDATION");
    return true;
  });
});

test("the default endpoint is the documented loopback one", async () => {
  assert.equal(DEFAULT_RPC_URL, "http://127.0.0.1:9601");
  // Constructing with no url resolves to the default and is allowed.
  const adapter = new Parano1dRpcAdapter({ env: envOf({}), timeoutMs: 500, fetchImpl: async () => {
    throw new Error("must not be called in this test");
  } });
  assert.equal(adapter.endpoint, DEFAULT_RPC_URL);
});

// ------------------------------------------------------------- spend guard

test("buildSpendIntent fails closed with SPEND_DISABLED by default", () => {
  const adapter = new Parano1dRpcAdapter({ env: envOf({}) });
  assert.throws(
    () => adapter.buildSpendIntent({ kind: "fund", target: "owner", amountMicroNoid: 1_000 }),
    (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "SPEND_DISABLED");
      return true;
    },
  );
});

test("the env flag alone is not enough: the exact amount must be confirmed", () => {
  const adapter = new Parano1dRpcAdapter({ env: envOf({ [ALLOW_SPEND_ENV]: "1" }) });
  assert.throws(
    () =>
      adapter.buildSpendIntent({
        kind: "fund",
        target: "owner",
        amountMicroNoid: 1_000,
        confirmAmountMicroNoid: 999,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "SPEND_DISABLED");
      assert.match((err as ChainError).message, /mismatch/);
      return true;
    },
  );
  // Missing confirmation counts as a mismatch.
  assert.throws(
    () => adapter.buildSpendIntent({ kind: "fund", target: "owner", amountMicroNoid: 1_000 }),
    (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "SPEND_DISABLED");
      return true;
    },
  );
});

test("flag + exact confirmation build a LOCAL intent only (nothing transmits)", async () => {
  // A synchronous fetch SPY: any transport use by buildSpendIntent — now
  // or in a future regression like a fire-and-forget blockCount() — is
  // recorded here the moment it happens, so the zero-call assertion is
  // airtight for BOTH spend-intent invocations below.
  let transportCalls = 0;
  const adapter = new Parano1dRpcAdapter({
    env: envOf({ [ALLOW_SPEND_ENV]: "1" }),
    timeoutMs: 500,
    fetchImpl: async () => {
      transportCalls += 1;
      throw new Error("spend intent building must not use the transport");
    },
  });
  const intent = adapter.buildSpendIntent({
    kind: "fund",
    target: "owner",
    amountMicroNoid: 1_000,
    confirmAmountMicroNoid: 1_000,
    height: 42,
  });
  assert.equal(transportCalls, 0, "fund intent building performs no RPC");
  assert.equal(intent.kind, "fund");
  assert.equal(intent.amountMicroNoid, 1_000);
  // funding 1 instance: 5,000 + 100 + 2*700 + 2,500 = 9,000
  assert.equal(intent.estimatedFeeMicroNoid, 9_000);
  assert.equal(intent.builtAtHeight, 42);
  assert.match(intent.intentId, /^intent-\d{6}$/);

  const closeIntent = adapter.buildSpendIntent({
    kind: "close",
    target: "inst-000001",
    amountMicroNoid: 1_000,
    confirmAmountMicroNoid: 1_000,
    height: 42,
  });
  assert.equal(closeIntent.kind, "close");
  assert.equal(transportCalls, 0, "close intent building performs no RPC either");
});

test("preview intents are read-only dry runs and work offline", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  const TERMS = {
    payer: "heir",
    payee: "owner",
    expiryHeight: 100,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 1_000,
  };
  const fundIntent = await adapter.previewFundIntent(TERMS);
  assert.equal(fundIntent.kind, "fund");
  assert.equal(fundIntent.target, "owner");
  assert.equal(fundIntent.amountMicroNoid, 1_000);
  // funding 1 instance: 5,000 + 100 + 2*700 + 2,500 = 9,000
  assert.equal(fundIntent.estimatedFeeMicroNoid, 9_000);
  assert.equal(fundIntent.builtAtHeight, 42);

  const closeIntent = await adapter.previewCloseIntent("inst-000001", 1_000);
  assert.equal(closeIntent.kind, "close");
  assert.equal(closeIntent.estimatedFeeMicroNoid, 5_800);

  // Offline preview: the node is unreachable, so builtAtHeight falls back to 0.
  const offline = new Parano1dRpcAdapter({ url: "http://127.0.0.1:1", env: envOf({}), timeoutMs: 300 });
  const offlineIntent = await offline.previewCloseIntent("inst-000001", 1_000);
  assert.equal(offlineIntent.builtAtHeight, 0);
  assert.equal(offlineIntent.estimatedFeeMicroNoid, 5_800);
});

// ------------------------------------------------------- response validation

test("result-shape violations are typed RPC_MALFORMED per method", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);

  // Each case forces the mock to answer a given method with a bad payload
  // of the shape the node could realistically send, then checks that the
  // TYPED method rejects it as RPC_MALFORMED.
  const cases: Array<{ name: string; method: string; result: unknown; run: (a: Parano1dRpcAdapter) => Promise<unknown> }> = [
    { name: "blockCount as string", method: "paranoid_blockCount", result: "42", run: (a) => a.blockCount() },
    {
      name: "blockCount as float",
      method: "paranoid_blockCount",
      result: 4.2,
      run: (a) => a.blockCount(),
    },
    {
      name: "getChainInfo missing best_hash",
      method: "paranoid_getChainInfo",
      result: { height: 1, difficulty_target: "00ff", active_slot_count: 1, log_slots: 1, circulating_supply_micronoid: "1" },
      run: (a) => a.getChainInfo(),
    },
    {
      name: "getChainInfo height as string",
      method: "paranoid_getChainInfo",
      result: { height: "7", best_hash: "aa", difficulty_target: "00ff", active_slot_count: 1, log_slots: 1, circulating_supply_micronoid: "1" },
      run: (a) => a.getChainInfo(),
    },
    {
      name: "getChainInfo supply as number",
      method: "paranoid_getChainInfo",
      result: { height: 1, best_hash: "aa", difficulty_target: "00ff", active_slot_count: 1, log_slots: 1, circulating_supply_micronoid: 1000 },
      run: (a) => a.getChainInfo(),
    },
    {
      name: "getTx missing block_hash",
      method: "paranoid_getTx",
      result: { tx_hash: "aa", height: 1, tx_position: 0 },
      run: (a) => a.getTx("aa"),
    },
    {
      name: "getTx height null (not a confirmed tx)",
      method: "paranoid_getTx",
      result: { tx_hash: "aa", height: null, block_hash: "bb", tx_position: 0 },
      run: (a) => a.getTx("aa"),
    },
    {
      name: "estimateFeeDetailed missing fee_micronoid",
      method: "paranoid_estimateFeeDetailed",
      result: { n_inputs: 1, n_outputs: 1, breakdown: {} },
      run: (a) => a.estimateCloseFeeRpc(),
    },
    {
      name: "getChainInfo non-hex best_hash",
      method: "paranoid_getChainInfo",
      result: { height: 1, best_hash: "not-hex!", difficulty_target: "00ff", active_slot_count: 1, log_slots: 1, circulating_supply_micronoid: "1" },
      run: (a) => a.getChainInfo(),
    },
    {
      name: "getChainInfo 0x-prefixed best_hash",
      method: "paranoid_getChainInfo",
      result: { height: 1, best_hash: "0xabc", difficulty_target: "00ff", active_slot_count: 1, log_slots: 1, circulating_supply_micronoid: "1" },
      run: (a) => a.getChainInfo(),
    },
    {
      name: "getChainInfo uppercase best_hash",
      method: "paranoid_getChainInfo",
      result: { height: 1, best_hash: "ABC123", difficulty_target: "00ff", active_slot_count: 1, log_slots: 1, circulating_supply_micronoid: "1" },
      run: (a) => a.getChainInfo(),
    },
    {
      name: "getTx non-hex block_hash",
      method: "paranoid_getTx",
      result: { tx_hash: "aa", height: 1, block_hash: "zzz", tx_position: 0 },
      run: (a) => a.getTx("aa"),
    },
  ];
  for (const c of cases) {
    mock.setBehavior({ kind: "result-shape", method: c.method, result: c.result });
    await assert.rejects(c.run(adapter), (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "RPC_MALFORMED", c.name);
      return true;
    });
  }
});

test("an oversized response body is rejected as RPC_MALFORMED", async () => {
  const mock = await rpc();
  mock.setBehavior({ kind: "huge" });
  const adapter = adapterFor(mock);
  await assert.rejects(adapter.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_MALFORMED");
    assert.match((err as ChainError).message, /exceeds/);
    return true;
  });
});

test("a body that trickles forever is cut off by the body deadline (RPC_TIMEOUT)", async () => {
  const mock = await rpc();
  // 50ms chunks: the response headers arrive, then the body never finishes
  // in time. Only a real body-read deadline (not just the fetch timeout)
  // can stop this.
  mock.setBehavior({ kind: "trickle", chunkMs: 50 });
  const adapter = adapterFor(mock);
  const started = Date.now();
  await assert.rejects(adapter.blockCount(), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_TIMEOUT");
    return true;
  });
  assert.ok(Date.now() - started < 1_500, "body deadline fired");
});

test("call argument validation is typed VALIDATION before any network use", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  await assert.rejects(adapter.call("", []), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "VALIDATION");
    return true;
  });
  await assert.rejects(adapter.getTx(""), ChainError);
  await assert.rejects(adapter.estimateFundFee(0), ChainError);
  await assert.rejects(adapter.estimateFundFee(1.5), ChainError);
  assert.equal(mock.requests.length, 0, "invalid arguments must not touch the network");
});

test("call is a read-only dispatcher: state-changing methods are NOT_ALLOWED locally", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  for (const method of [
    "paranoid_walletSend",
    "paranoid_submitTxIntent",
    "paranoid_submitBlock",
    "paranoid_walletFundObject",
    "paranoid_walletCallObject",
    "paranoid_stop",
    "paranoid_walletConsolidate",
    "bogus_method",
  ]) {
    await assert.rejects(adapter.call(method, []), (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "NOT_ALLOWED", method);
      assert.match((err as ChainError).message, /read-only/);
      return true;
    });
  }
  // Even with spend enabled the dispatcher stays read-only.
  const spendable = new Parano1dRpcAdapter({
    url: mock.url,
    env: envOf({ [ALLOW_SPEND_ENV]: "1" }),
    timeoutMs: 500,
  });
  await assert.rejects(spendable.call("paranoid_walletSend", []), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "NOT_ALLOWED");
    return true;
  });
  assert.equal(mock.requests.length, 0, "no disallowed request may reach the wire");
});

test("estimateFundFee bounds instanceCount so n_outputs stays a u32", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  await assert.rejects(adapter.estimateFundFee(4_294_967_295), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "VALIDATION");
    assert.match((err as ChainError).message, /u32/);
    return true;
  });
  assert.equal(mock.requests.length, 0);
});

test("circulating_supply_micronoid must be a decimal digit string", async () => {
  const mock = await rpc();
  const adapter = adapterFor(mock);
  for (const bad of ["not-a-number", "-5", "1.5", "1e6", "", "+7", "18446744073709551616", "99999999999999999999999"]) {
    mock.setBehavior({ kind: "result-shape", method: "paranoid_getChainInfo", result: {
      height: 1,
      best_hash: "aa",
      difficulty_target: "00ff",
      active_slot_count: 1,
      log_slots: 1,
      circulating_supply_micronoid: bad,
    } });
    await assert.rejects(adapter.getChainInfo(), (err: unknown) => {
      assert.ok(err instanceof ChainError);
      assert.equal((err as ChainError).code, "RPC_MALFORMED", JSON.stringify(bad));
      return true;
    });
  }
  // A valid decimal string still passes (kept as a string for precision),
  // including the u64 maximum itself.
  mock.setBehavior({ kind: "result-shape", method: "paranoid_getChainInfo", result: {
    height: 1,
    best_hash: "aa",
    difficulty_target: "00ff",
    active_slot_count: 1,
    log_slots: 1,
    circulating_supply_micronoid: "18446744073709551615",
  } });
  const maxInfo = await adapter.getChainInfo();
  assert.equal(maxInfo.circulatingSupplyMicroNoid, "18446744073709551615");
  mock.setBehavior({ kind: "ok" });
  const info = await adapter.getChainInfo();
  assert.equal(info.circulatingSupplyMicroNoid, "1000000");
});

test("the timeout is ONE deadline for headers plus body, not two budgets", async () => {
  const mock = await rpc();
  // Headers arrive quickly, then the body trickles forever. The complete
  // request must expire at the caller's budget, not get a fresh budget
  // for the body phase.
  mock.setBehavior({ kind: "trickle", chunkMs: 50 });
  const adapter = adapterFor(mock);
  const started = Date.now();
  await assert.rejects(adapter.blockCount({ timeoutMs: 600 }), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_TIMEOUT");
    return true;
  });
  const elapsed = Date.now() - started;
  // Well under two budgets (1200ms): the single deadline held.
  assert.ok(elapsed < 1_000, `single deadline: ${elapsed}ms`);

  // Stronger variant: DELAY the headers too (300ms of a 600ms budget),
  // then stall the body. An implementation that restarts the budget after
  // the headers would reject at ~300 + 600 = 900ms or later; a single
  // whole-request deadline must reject at ~600ms.
  mock.setBehavior({ kind: "slow-headers-then-trickle", headerMs: 300, chunkMs: 50 });
  const started2 = Date.now();
  await assert.rejects(adapter.blockCount({ timeoutMs: 600 }), (err: unknown) => {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "RPC_TIMEOUT");
    return true;
  });
  const elapsed2 = Date.now() - started2;
  assert.ok(elapsed2 < 800, `delayed headers still inside one deadline: ${elapsed2}ms`);
  assert.ok(elapsed2 >= 550, `deadline not fired early: ${elapsed2}ms`);
});
