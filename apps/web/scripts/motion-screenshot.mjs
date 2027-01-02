// Motion screenshot + verification for the Rung landing page.
// Loads the page with motion ENABLED, captures console errors, verifies the
// hero canvas drew non-blank content (via in-page gl.readPixels), and saves
// desktop+mobile shots.
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const url = process.env.RUNG_URL ?? "http://127.0.0.1:4317/";
const outDir = process.env.RUNG_SHOTS ?? path.resolve("screenshots");

const shots = [
  { name: "desktop-motion.png", width: 1280, height: 800, fullPage: true, mobile: false },
  { name: "mobile-motion.png", width: 390, height: 844, fullPage: true, mobile: true },
];

const browser = await chromium.launch({ headless: true });
await mkdir(outDir, { recursive: true });

let failures = 0;

for (const s of shots) {
  const ctx = await browser.newContext({
    viewport: { width: s.width, height: s.height },
    deviceScaleFactor: 2,
    isMobile: s.mobile,
    hasTouch: s.mobile,
    reducedMotion: "no-preference",
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));

  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);

  // Scroll through slowly so every scroll-trigger fires, dwelling at the end.
  await page.evaluate(async () => {
    await new Promise((res) => {
      let y = 0;
      const step = () => {
        y += 150;
        window.scrollTo({ top: y, behavior: "instant" });
        if (y < document.body.scrollHeight + 200) {
          setTimeout(step, 60);
        } else {
          res();
        }
      };
      step();
    });
  });
  await page.waitForTimeout(600);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.waitForTimeout(600);

  // Canvas check: read the actual WebGL framebuffer pixels from inside the
  // page. A byte-size heuristic on the element screenshot cannot work — a
  // large blank canvas still compresses to more than any fixed threshold.
  // The scene's own rAF callback renders each frame; a readPixels scheduled
  // right after it runs in the same frame batch, before the browser clears
  // the drawing buffer, so this sees exactly what the visitor sees.
  const canvasFile = path.join(outDir, `_canvas-${s.mobile ? "mobile" : "desktop"}.png`);
  const canvas = await page.$("#hero-canvas");
  let canvasOk = { ok: false };
  if (canvas) {
    await canvas.screenshot({ path: canvasFile });
    const pixels = await page.evaluate(() => {
      const el = document.getElementById("hero-canvas");
      if (!el) return { ok: false, reason: "no canvas element" };
      const gl =
        el.getContext("webgl2") ||
        el.getContext("webgl") ||
        el.getContext("experimental-webgl");
      if (!gl) return { ok: false, reason: "no webgl context" };
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          try {
            const w = gl.drawingBufferWidth;
            const h = gl.drawingBufferHeight;
            const buf = new Uint8Array(w * h * 4);
            gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
            // Count pixels that are not fully transparent. The scene renders
            // on a transparent background (alpha: true), so a canvas where
            // nothing was ever drawn is ~0% lit; the ladder is a few percent.
            let lit = 0;
            for (let i = 3; i < buf.length; i += 4) {
              if (buf[i] > 8) lit++;
            }
            resolve({ w, h, lit, total: w * h });
          } catch (e) {
            resolve({ ok: false, reason: "readPixels failed: " + e.message });
          }
        });
      });
    });
    const ratio = pixels.total ? pixels.lit / pixels.total : 0;
    canvasOk = {
      ok: ratio > 0.01,
      litRatio: Number(ratio.toFixed(4)),
      buffer: `${pixels.w}x${pixels.h}`,
      file: canvasFile,
    };
  } else {
    canvasOk = { ok: false, reason: "no canvas element" };
  }

  // Verify ALL reveal elements ended visible after the full scroll pass.
  const libsOk = await page.evaluate(() => {
    const reveals = Array.from(document.querySelectorAll(".reveal"));
    const visible = reveals.filter((el) => {
      const st = getComputedStyle(el);
      return st.opacity === "1" && st.visibility !== "hidden";
    }).length;
    return {
      gsap: typeof window.gsap,
      ScrollTrigger: typeof window.ScrollTrigger,
      revealTotal: reveals.length,
      revealVisible: visible,
      headlineWords: document.querySelectorAll(".hl-word").length,
    };
  });

  const file = path.join(outDir, s.name);
  await page.screenshot({ path: file, fullPage: s.fullPage });
  console.log(`\n=== ${s.name} (${s.width}x${s.height}) ===`);
  console.log(`  wrote ${file}`);
  console.log(`  canvas: ${JSON.stringify(canvasOk)}`);
  console.log(`  libs:   ${JSON.stringify(libsOk)}`);
  console.log(`  console errors: ${errors.length}`);
  if (errors.length) {
    errors.slice(0, 10).forEach((e) => console.log(`    - ${e.slice(0, 240)}`));
    failures++;
  }
  if (!canvasOk.ok) failures++;
  if (libsOk.revealVisible < libsOk.revealTotal) {
    console.log(`  WARN: only ${libsOk.revealVisible}/${libsOk.revealTotal} reveals visible`);
    failures++;
  }
  await ctx.close();
}

await browser.close();
console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED"}`);
process.exit(failures === 0 ? 0 : 1);
