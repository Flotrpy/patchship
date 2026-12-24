// C. What does PatchShip cost visitors? The same site with and without it.
//
//   node bench/page-load.mjs <name> <url with PatchShip> <url without> [visits]
import { chromium } from "@playwright/test";
import { save, summary } from "./lib.mjs";

const [name, withIt, without, visits = "40"] = process.argv.slice(2);
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : undefined),
});

/** One first visit: a new browser profile without any cache. */
async function visit(url) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.seen = { lcp: 0, shift: 0 };
    new PerformanceObserver((list) => {
      window.seen.lcp = list.getEntries().at(-1).startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.seen.shift += entry.value;
    }).observe({ type: "layout-shift", buffered: true });
  });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForTimeout(400);
  const result = await page.evaluate(() => {
    const [navigation] = performance.getEntriesByType("navigation");
    const scripts = performance
      .getEntriesByType("resource")
      .filter((entry) => /\.js(?:$|\?)/.test(entry.name));
    return {
      // From the request itself, so that the connection setup is left out.
      ttfb: navigation.responseStart - navigation.requestStart,
      lcp: window.seen.lcp,
      shift: window.seen.shift,
      js: scripts.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
      version: document.documentElement.innerHTML.includes("/_patchship/"),
    };
  });
  await context.close();
  return result;
}

const sides = { with: withIt, without };
const raw = { with: [], without: [] };
for (const url of Object.values(sides)) for (let i = 0; i < 3; i++) await visit(url);
for (let n = 0; n < Number(visits); n++) {
  for (const side of n % 2 ? ["with", "without"] : ["without", "with"])
    raw[side].push(await visit(sides[side]));
}
await browser.close();
const results = Object.fromEntries(
  Object.entries(raw).map(([side, list]) => [
    side,
    Object.fromEntries(
      ["ttfb", "lcp", "js", "shift"].map((part) => [
        part,
        summary(list.map((visit) => visit[part])),
      ]),
    ),
  ]),
);
for (const part of ["ttfb", "lcp", "js", "shift"]) {
  console.log(
    `${name} ${part}: with ${results.with[part].median}, without ${results.without[part].median}`,
  );
}
save(`page-load-${name}`, {
  what: "First visits with an empty cache. Times in ms, js in transferred bytes.",
  urls: sides,
  results,
  raw,
});
