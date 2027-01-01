/**
 * Package hygiene: the ops package must stay zero-dependency, free of
 * network/transport/fs access, and free of secrets. Enforced by scanning
 * the source, not just by documentation.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      out.push(...listFiles(p));
    } else if (name.endsWith(".ts")) {
      out.push(p);
    }
  }
  return out;
}

describe("package hygiene: no network, no fs writes, no secrets", () => {
  const srcFiles = listFiles(SRC_DIR);

  it("every source file exists and is non-empty", () => {
    for (const f of [
      "errors.ts",
      "redact.ts",
      "logger.ts",
      "metrics.ts",
      "audit.ts",
      "config.ts",
      "health.ts",
      "security.ts",
      "timestamp.ts",
      "index.ts",
    ]) {
      const p = join(SRC_DIR, f);
      assert.ok(statSync(p).size > 0, `${f} should exist`);
    }
  });

  it("imports only node:crypto plus relative modules (zero dependencies)", () => {
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/from\s+["']([^"']+)["']/g)) {
        const spec = match[1]!;
        if (spec.startsWith(".")) {
          continue;
        }
        assert.equal(spec, "node:crypto", `${file}: unexpected import ${spec}`);
      }
      for (const match of text.matchAll(/import\s+\w+\s+from\s+["']([^"']+)["']/g)) {
        const spec = match[1]!;
        if (!spec.startsWith(".")) {
          assert.equal(spec, "node:crypto", `${file}: unexpected import ${spec}`);
        }
      }
    }
  });

  it("source contains no transport, fs or signing call shapes", () => {
    const forbidden = [
      "fetch(", "http.request", "https.request", "net.connect", "dgram",
      "WebSocket", "XMLHttpRequest", "axios", "undici",
      "readFileSync", "writeFileSync", "appendFileSync", "openSync",
      ".sign(", "signTransaction", "sendTransaction", "broadcast",
    ];
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const needle of forbidden) {
        assert.ok(!text.includes(needle), `${file} must not contain ${needle}`);
      }
    }
  });

  it("source has no hardcoded endpoints, IPs or secrets", () => {
    // Comments ABOUT a pattern (e.g. "seed phrase" in prose) are not
    // literals; the scanners below look for actual literal shapes.
    const patterns = [
      /https?:\/\/[^\s"`]*[a-z]/i, // a URL literal (scheme followed by a host-ish run)
      /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
      /api[_-]?key\s*[:=]/i,
      /private[_-]?key\s*[:=]/i,
      /seed\s*phrase\s*[:=]/i,
      /Bearer\s+[A-Za-z0-9+/=_.-]{16,}/,
    ];
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const re of patterns) {
        assert.ok(!re.test(text), `${file} matches forbidden pattern ${String(re)}`);
      }
    }
  });

  it("package.json has zero dependencies and a node --test script", () => {
    const pkg = JSON.parse(readFileSync(join(SRC_DIR, "..", "package.json"), "utf8")) as {
      dependencies?: unknown;
      devDependencies?: unknown;
      scripts?: { test?: string };
    };
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies === undefined || pkg.devDependencies === null, true);
    assert.match(pkg.scripts?.test ?? "", /node --test/);
  });
});
