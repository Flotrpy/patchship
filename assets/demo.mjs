// Records assets/demo.gif: real saves on a real live site.
//
//   node assets/demo.mjs <connected Next.js folder>
//
// The upper part is the live site itself in a frame. The lower part shows what
// `patchship live` really prints, at the moment it prints it.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const folder = resolve(process.argv[2]);
const { url } = JSON.parse(readFileSync(join(folder, "patchship.json"), "utf8"));
const file = "components/BuyButton.tsx";
const path = join(folder, file);
const original = readFileSync(path, "utf8");
const command = join(
  here,
  "../target/release",
  process.platform === "win32" ? "patchship.exe" : "patchship",
);
const size = { width: 900, height: 620 };

const stage = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0 }
  body { width: ${size.width}px; height: ${size.height}px; background: #f6f8fa; font: 15px system-ui; color: #1f2328 }
  #address { height: 40px; padding: 10px 18px; background: #fff; border-bottom: 1px solid #d0d7de }
  iframe { display: block; width: 100%; height: 370px; border: 0; background: #fff }
  pre { height: 210px; padding: 14px 18px; background: #1f2328; color: #f0f6fc; font: 14px/1.55 ui-monospace, Consolas, monospace; overflow: hidden }
</style><div id="address">${url.replace("https://", "")}</div><iframe src="${url}"></iframe><pre></pre>`;
const server = createServer((_, response) =>
  response.setHeader("content-type", "text/html").end(stage),
).listen(4830);

const lines = [];
const child = spawn(command, ["live", "--yes", "--no-open"], {
  cwd: folder,
  stdio: ["ignore", "pipe", "pipe"],
});
let page = null;
const show = (text) =>
  page?.evaluate((line) => (document.querySelector("pre").textContent += `${line}\n`), text);
for (const stream of [child.stdout, child.stderr]) {
  createInterface({ input: stream }).on("line", (line) => {
    lines.push(line);
    void show(line);
  });
}
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const seen = async (pattern, from) => {
  for (
    const end = Date.now() + 60_000;
    !lines.slice(from).some((line) => pattern.test(line));
    await pause(5)
  ) {
    if (Date.now() > end || child.exitCode !== null)
      throw new Error(`Never saw ${pattern}: ${lines.slice(-4)}`);
  }
};

const videos = mkdtempSync(join(tmpdir(), "patchship-demo-"));
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : undefined),
});
try {
  await seen(/^Watching/, 0);
  const context = await browser.newContext({ viewport: size, recordVideo: { dir: videos, size } });
  page = await context.newPage();
  const started = Date.now();
  await page.goto("http://localhost:4830");
  await page.frameLocator("iframe").getByTestId("buy").waitFor();
  const begin = (Date.now() - started) / 1000;
  await show("$ npx patchship live");
  await show("Watching for saves. Press Ctrl+C to stop.");
  await pause(1_200);
  for (const [from, to] of [
    ["ml-0", "ml-40"],
    ["ml-0", "ml-80"],
    ["Add to basket", "Buy now"],
  ]) {
    const at = lines.length;
    await show(`\n# saving ${file}: ${from} -> ${to}`);
    writeFileSync(path, original.replace(from, to));
    await seen(/^live v/, at);
    await pause(500);
    // The same as pressing Ctrl+R on the live site.
    await page.evaluate(() => {
      const frame = document.querySelector("iframe");
      // biome-ignore lint/correctness/noSelfAssign: this reloads the frame
      frame.src = frame.src;
    });
    await pause(1_700);
  }
  await pause(900);
  const video = page.video();
  await context.close();
  const filter =
    "fps=12,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
  const out = join(here, "demo.gif");
  execFileSync("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-ss",
    String(begin),
    "-i",
    await video.path(),
    "-filter_complex",
    filter,
    "-loop",
    "0",
    out,
  ]);
  console.log(`${(statSync(out).size / 1e6).toFixed(2)} MB`);
} finally {
  writeFileSync(path, original);
  await browser.close();
  child.kill();
  server.close();
  rmSync(videos, { recursive: true, force: true });
}
