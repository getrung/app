/**
 * Package hygiene: the store package must never gain a transport, a signer,
 * or network access. Persistence is local files only. This test scans the
 * source for forbidden imports and call shapes so the guarantee is enforced,
 * not just documented.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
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

describe("package hygiene: no network, no signing", () => {
  const srcFiles = listFiles(SRC_DIR);

  it("every source file exists and is non-empty", () => {
    for (const f of ["errors.ts", "types.ts", "repo-core.ts", "migrations.ts", "file-store.ts", "memory-store.ts", "index.ts"]) {
      const p = join(SRC_DIR, f);
      assert.ok(statSync(p).size > 0, `${f} should exist`);
    }
  });

  it("imports and re-exports only Node built-ins that are safe here and relative modules", () => {
    const allowedBuiltins = ["node:fs", "node:fs/promises", "node:path"];
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      // All three forms are checked: `import x from "..."`, side-effect
      // `import "..."` (which has no `from` and would otherwise evade the
      // scan entirely), AND `export { x } from "..."` (a re-export pulls
      // the module in exactly like an import).
      const importRe = /(import|export)\s+(?:[\w$*,\s{}]+from\s+)?["']([^"']+)["']/g;
      for (const match of text.matchAll(importRe)) {
        const spec = match[2]!;
        if (spec.startsWith(".")) {
          // Relative specifier: resolve it against the importing file's
          // directory and require the target to stay inside this package
          // (a "./../.." shape must not count as "inside" just because it
          // starts with ./).
          const resolved = join(dirname(file), spec);
          assert.ok(
            resolved.startsWith(`${SRC_DIR}${sep}`),
            `${file}: relative specifier ${spec} escapes the package (${resolved})`,
          );
          continue;
        }
        if (spec.startsWith("node:")) {
          assert.ok(
            allowedBuiltins.includes(spec),
            `${file}: unexpected built-in specifier ${spec} (store is local-files only)`,
          );
          continue;
        }
        assert.fail(`${file}: non-builtin, non-relative specifier ${spec} is not allowed (zero dependencies)`);
      }
    }
  });

  it("source contains no transport, signing or broadcast call shapes", () => {
    // Call-shaped needles are matched with an OPTIONAL whitespace gap before
    // the parenthesis: `fetch (endpoint)` is the same network call as
    // `fetch(endpoint)` and must not slip through a literal-substring scan.
    const callShape = (name: string): RegExp => new RegExp(`${name}\\s*\\(`);
    const forbidden = [
      "fetch", "http.request", "https.request", "net.connect", "dgram",
      ".sign", "signTransaction", "broadcastTransaction", "sendTransaction",
      "WebSocket", "XMLHttpRequest", "axios", "undici",
      "child_process", "process.env", "createHash", "randomUUID",
    ];
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const needle of forbidden) {
        if (needle.includes(".") || needle.includes("_")) {
          // Property/method or identifier shapes: plain substring match.
          assert.ok(!text.includes(needle), `${file} must not contain ${needle}`);
        } else {
          assert.ok(
            !callShape(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).test(text),
            `${file} must not contain the call shape ${needle}(...)`,
          );
        }
      }
      // A template-literal fetch has no parenthesis but is still a call.
      assert.ok(!text.includes("fetch`"), `${file} must not contain fetch\``);
    }
  });

  it("no hardcoded endpoints, tokens or hostnames anywhere", () => {
    const endpointPattern = /(https?:\/\/|wss?:\/\/)[^\s"'`]+/i;
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      assert.ok(
        !endpointPattern.test(text),
        `${file} contains a URL-shaped literal; the store never talks to a network`,
      );
    }
  });

  it("records stay plain JSON: no dynamic code execution in the store", () => {
    // Whitespace-tolerant: `eval (code)` and `new Function (code)` are the
    // same dynamic execution as their tight forms.
    const callShape = (name: string): RegExp => new RegExp(`${name}\\s*\\(`);
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      for (const needle of ["eval", "require", "import"]) {
        assert.ok(
          !callShape(needle).test(text),
          `${file} must not contain the call shape ${needle}(...)`,
        );
      }
      assert.ok(!/\bnew\s+Function\s*\(/.test(text), `${file} must not contain new Function(...)`);
    }
  });
});
