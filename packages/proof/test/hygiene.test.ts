/**
 * Package hygiene: the proof package must never gain a transport, a signer,
 * or network access. This test scans the source for forbidden imports and
 * call shapes so the guarantee is enforced, not just documented.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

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

describe("package hygiene: no network, no signing, no spending", () => {
  const srcFiles = listFiles(SRC_DIR);

  it("every source file exists and is non-empty", () => {
    for (const f of ["errors.ts", "plan.ts", "guard.ts", "receipt.ts", "status.ts", "cli.ts", "index.ts"]) {
      const p = join(SRC_DIR, f);
      assert.ok(statSync(p).size > 0, `${f} should exist`);
    }
  });

  it("imports only Node built-ins that are safe here and relative/core modules", () => {
    const allowedBuiltins = ["node:crypto", "node:fs", "node:path", "node:os", "node:child_process", "node:test", "node:assert"];
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      const isTestOrCli = file.includes(TEST_DIR) || file.endsWith("cli.ts");
      for (const match of text.matchAll(/from\s+["']([^"']+)["']/g)) {
        const spec = match[1]!;
        if (spec.startsWith(".") || spec.startsWith("../") || spec.startsWith("./")) {
          // relative import: must stay inside this package or reach packages/core
          assert.ok(
            spec.includes("core/src/") || !spec.includes(".."),
            `${file}: relative import ${spec} must be local or into packages/core`,
          );
          continue;
        }
        if (spec.startsWith("node:")) {
          const okForSrc = spec === "node:crypto" || spec === "node:fs";
          const okEverywhere = allowedBuiltins.includes(spec);
          assert.ok(
            okEverywhere && (isTestOrCli || okForSrc),
            `${file}: unexpected built-in import ${spec}`,
          );
          continue;
        }
        assert.fail(`${file}: non-builtin, non-relative import ${spec} is not allowed (zero dependencies)`);
      }
    }
  });

  it("source contains no transport, signing or broadcast call shapes", () => {
    const forbidden = [
      "fetch(", "fetch`", "http.request", "https.request", "net.connect", "dgram",
      ".sign(", "signTransaction", "broadcastTransaction", "sendTransaction",
      "WebSocket", "XMLHttpRequest", "axios", "undici",
    ];
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const needle of forbidden) {
        assert.ok(!text.includes(needle), `${file} must not contain ${needle}`);
      }
    }
  });

  it("source has no hardcoded endpoints, IPs or secrets", () => {
    const patterns = [/https?:\/\//, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, /api[_-]?key/i, /private[_-]?key/i, /seed\s*phrase/i, /Bearer\s/];
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const re of patterns) {
        assert.ok(!re.test(text), `${file} matches forbidden pattern ${re}`);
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
    assert.equal(pkg.devDependencies, undefined);
    assert.match(pkg.scripts?.test ?? "", /node --test/);
  });
});
