// Capture mobile + desktop screenshots of the Rung landing page.
// Uses the Playwright package available on the host (cached). No repo deps.
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const url = process.env.RUNG_URL ?? "http://127.0.0.1:4317/";
const outDir = process.env.RUNG_SHOTS ?? path.resolve("screenshots");

const shots = [
  { name: "desktop.png", width: 1280, height: 800, fullPage: true },
  { name: "mobile.png", width: 390, height: 844, fullPage: true },
];

const browser = await chromium.launch({ headless: true });
await mkdir(outDir, { recursive: true });

for (const s of shots) {
  const ctx = await browser.newContext({
    viewport: { width: s.width, height: s.height },
    deviceScaleFactor: 2,
    isMobile: s.name.startsWith("mobile"),
    hasTouch: s.name.startsWith("mobile"),
    reducedMotion: "reduce", // render the stable, no-motion state
  });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: "networkidle" });
  // Force every reveal into its final state for a stable screenshot.
  await page.addStyleTag({
    content: ".reveal{opacity:1 !important; transform:none !important;}",
  });
  await page.waitForTimeout(400);
  const file = path.join(outDir, s.name);
  await page.screenshot({ path: file, fullPage: s.fullPage });
  console.log(`wrote ${file} (${s.width}x${s.height}, fullPage=${s.fullPage})`);
  await ctx.close();
}

await browser.close();
console.log("screenshots done");
