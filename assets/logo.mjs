// Draws assets/logo.gif: four logos that bounce off the walls and each other.
//
//   node assets/logo.mjs            needs ffmpeg and a browser for Playwright
//
// Every frame is computed from the start, so there is no drift. The motion was
// found by orbit.mjs and ends exactly as it began.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { HEIGHT, move, RADII, WIDTH } from "./orbit.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FRAMES_PER_SECOND = 25;
const SECONDS = 6.636405474460752;
const START = [
  846.7490302355136, 102.15777242755355, 83.46513437883216, 78.98542476476113, 353.2509697644864,
  102.15777242755355, 83.46513437883216, -78.98542476476113, 714.4014084181408, 173.05489314839917,
  -98.42328666733, 202.8356898853171, 485.5985915818592, 173.05489314839917, -98.42328666733,
  -202.8356898853171,
];

/** Official colors, as listed by Simple Icons. See CREDITS.md. */
const LOGOS = [
  { name: "react", color: "#61DAFB", tile: "#20232a" },
  { name: "nextdotjs", color: "#000000", tile: "#ffffff" },
  { name: "rust", color: "#000000", tile: "#ffffff" },
  { name: "go", color: "#00ADD8", tile: "#ffffff" },
];

const shapes = LOGOS.map(({ name, color, tile }, i) => {
  const svg = readFileSync(join(here, "logos", `${name}.svg`), "utf8");
  const path = /<path d="([^"]+)"/.exec(svg)[1];
  const r = RADII[i];
  // The logo sits inside of the disc, and the disc is what collides.
  const side = r * (name === "nextdotjs" ? 1.5 : name === "go" ? 1.45 : 1.3);
  return `<g id="logo${i}">
    <circle r="${r - 1}" fill="${tile}" stroke="#d0d7de" stroke-width="2"/>
    <g transform="translate(${-side / 2} ${-side / 2}) scale(${side / 24})"><path d="${path}" fill="${color}"/></g>
  </g>`;
});
const page = `<!doctype html><style>*{margin:0}</style>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
  <rect width="${WIDTH}" height="${HEIGHT}" fill="#eef1f4"/>${shapes.join("")}
</svg>`;

const frames = Math.round(SECONDS * FRAMES_PER_SECOND);
const folder = mkdtempSync(join(tmpdir(), "patchship-logo-"));
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : undefined),
});
try {
  const tab = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
  await tab.setContent(page);
  for (let frame = 0; frame < frames; frame++) {
    const state = move(START, (frame / frames) * SECONDS);
    await tab.evaluate(
      (places) => {
        places.forEach(([x, y], i) => {
          document.getElementById(`logo${i}`).setAttribute("transform", `translate(${x} ${y})`);
        });
      },
      LOGOS.map((_, i) => state.slice(i * 4, i * 4 + 2)),
    );
    const file = join(folder, `${String(frame).padStart(4, "0")}.png`);
    writeFileSync(file, await tab.screenshot({ type: "png" }));
  }
} finally {
  await browser.close();
}
mkdirSync(here, { recursive: true });
const out = join(here, "logo.gif");
const palette =
  "split[a][b];[a]palettegen=max_colors=96:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
execFileSync("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-framerate",
  String(FRAMES_PER_SECOND),
  "-i",
  join(folder, "%04d.png"),
  "-filter_complex",
  palette,
  "-loop",
  "0",
  out,
]);
rmSync(folder, { recursive: true, force: true });
console.log(`${frames} frames, ${(statSync(out).size / 1e6).toFixed(2)} MB`);
