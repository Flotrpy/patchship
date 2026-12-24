// Writes the speed section of the README from the files in bench/results.
//
//   node scripts/speed-table.mjs          update README.md
//   node scripts/speed-table.mjs --check  fail if it is out of date
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => {
  const file = join(repo, "bench/results", `${name}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
};
const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
const out = [];

const kinds = {
  "cloudflare-vite": "Vite + React on Cloudflare",
  "netlify-vite": "Vite + React on Netlify",
  vite: "Vite + React",
  next: "Next.js App Router",
  rust: "Rust handler",
  go: "Go handler",
};
const live = Object.entries(kinds).flatMap(([kind, label]) => {
  const result = read(`save-to-live-${kind}`);
  return result ? [{ label, result }] : [];
});
if (live.length > 0) {
  out.push(
    "From pressing save until a reload of the live site shows the change, on free plans. The",
    "host is Vercel unless the row says otherwise:",
    "",
    "| | PatchShip, median | PatchShip, p95 | A full deploy, median |",
    "| --- | --- | --- | --- |",
  );
  for (const { label, result } of live) {
    const { saveToLive, fullDeploy } = result;
    const deploy = fullDeploy
      ? `${seconds(fullDeploy.median)} (${fullDeploy.runs} runs)`
      : "not measured";
    out.push(
      `| ${label} | ${seconds(saveToLive.median)} (${saveToLive.runs} runs) | ${seconds(saveToLive.p95)} | ${deploy} |`,
    );
  }
}
const pages = ["vite", "next"].flatMap((name) => {
  const result = read(`page-load-${name}`);
  return result ? [{ name: kinds[name], results: result.results }] : [];
});
if (pages.length > 0) {
  out.push(
    "",
    "What it costs visitors (median; paint and JavaScript on a first visit with an empty cache):",
    "",
    "| | First byte, with / without | Largest paint, with / without | JavaScript, with / without |",
    "| --- | --- | --- | --- |",
  );
  const kb = (bytes) => `${Math.round(bytes / 1000)} KB`;
  for (const { name, results } of pages) {
    const { with: on, without: off } = results;
    out.push(
      `| ${name} | ${Math.round(on.firstByte.median)} / ${Math.round(off.firstByte.median)} ms | ${Math.round(on.lcp.median)} / ${Math.round(off.lcp.median)} ms | ${kb(on.js.median)} / ${kb(off.js.median)} |`,
    );
  }
}
const index = read("index");
if (index) {
  const at = (count, part) => {
    const { rust, node } = index.results[count];
    return `${Math.round(rust[part].median)} / ${Math.round(node[part].median)} ms`;
  };
  out.push(
    "",
    "Does Rust make it faster? The same scan, hash and graph step, Rust / Node.js (median):",
    "",
    "| Files | First scan | Start with a cache | One save |",
    "| --- | --- | --- | --- |",
    ...["100", "1000", "10000"].map(
      (count) =>
        `| ${Number(count).toLocaleString("en-US")} | ${at(count, "cold")} | ${at(count, "warm")} | ${at(count, "save")} |`,
    ),
    "",
    "So Rust helps with the first scan of a project. For a single save the difference is a few",
    "milliseconds either way, and the build and the upload take most of the time.",
  );
}
const about = live[0]?.result ?? index;
if (about) {
  out.push(
    "",
    `Measured on ${about.date.slice(0, 10)} on this laptop: ${about.processor}, ${about.memoryGb} GB of memory, ${about.system.replace(/^win32 10\.0\.(?=2[2-9]\d{3})/, "Windows 11, build ")} and Node.js ${about.node}.`,
    "The [raw data](bench/results) has every single run. To repeat it, see [bench/](bench).",
  );
}

const path = join(repo, "README.md");
const readme = readFileSync(path, "utf8");
const [start, end] = ["<!-- speed:start -->", "<!-- speed:end -->"];
const next = `${readme.slice(0, readme.indexOf(start) + start.length)}\n${out.join("\n")}\n${readme.slice(readme.indexOf(end))}`;
if (process.argv.includes("--check")) {
  if (next !== readme) {
    console.error("The speed section is out of date. Run: node scripts/speed-table.mjs");
    const [old, now] = [readme.split("\n"), next.split("\n")];
    const line = now.findIndex((text, i) => text !== old[i]);
    console.error(`Line ${line + 1}\n  is:        ${old[line]}\n  should be: ${now[line]}`);
    process.exit(1);
  }
} else {
  writeFileSync(path, next);
}
