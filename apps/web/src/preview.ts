/**
 * Tiny static file server for local preview of the landing page.
 *
 * Zero dependencies (node:http + node:fs). Serves public/ on the port in
 * RUNG_WEB_PORT (default 4317). Built only for local preview and for driving
 * Playwright screenshots; it is NOT the production server and never leaves the
 * machine it runs on (binds 127.0.0.1 only).
 */
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../public");
const port = Number(process.env.RUNG_WEB_PORT ?? "4317");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  try {
    // Map "/" to index.html; deny any path that escapes publicDir.
    let urlPath = decodeURIComponent((req.url ?? "/").split("?")[0]);
    if (urlPath === "/") urlPath = "/index.html";
    const resolved = path.join(publicDir, urlPath);
    // path.relative keeps the containment check exact: an empty result means
    // "inside publicDir itself", and any result starting with ".." (or an
    // absolute path on Windows) means the URL escaped it. A plain startsWith
    // would let a sibling directory like /public-evill through.
    const rel = path.relative(publicDir, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("forbidden");
      return;
    }
    const info = await stat(resolved).catch(() => null);
    if (!info || !info.isFile()) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const body = await readFile(resolved);
    const mime = MIME[path.extname(resolved)] ?? "application/octet-stream";
    res.writeHead(200, {
      "content-type": mime,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(body);
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("server error");
    // eslint-disable-next-line no-console
    console.error(err);
  }
});

server.listen(port, "127.0.0.1", () => {
  // eslint-disable-next-line no-console
  console.log(`rung-web preview listening on http://127.0.0.1:${port}/`);
});
