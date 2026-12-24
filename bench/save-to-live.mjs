// A. How long from pressing save until the live site shows the change, compared
// with a full `vercel deploy --prod` of the same change on the same site?
//
//   node bench/save-to-live.mjs <kind> <connected folder> [--saves 50] [--deploys 10]
//
// kind: vite, next, rust or go. Uses the release build of the command and the
// upload key from the system keychain or PATCHSHIP_KEY.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { repo, save, summary } from "./lib.mjs";

const [kind, target, ...rest] = process.argv.slice(2);
const option = (name, normal) =>
  rest.includes(name) ? Number(rest[rest.indexOf(name) + 1]) : normal;
const SAVES = option("--saves", 50);
const DEPLOYS = option("--deploys", 0);
const folder = resolve(target);
const { url, host } = JSON.parse(readFileSync(join(folder, "patchship.json"), "utf8"));
const command = join(
  repo,
  "target/release",
  process.platform === "win32" ? "patchship.exe" : "patchship",
);

const kinds = {
  vite: { file: "src/BuyButton.tsx", from: "Add to basket" },
  next: { file: "components/BuyButton.tsx", from: "Add to basket" },
  rust: { file: "handlers/hello-rust/src/main.rs", from: '"Rust"', quote: true },
  go: { file: "handlers/hello-go/main.go", from: '"Go"', quote: true },
};
const { file, from, quote } = kinds[kind];
const name = host === "vercel" ? kind : `${host}-${kind}`;
const path = join(folder, file);
const original = readFileSync(path, "utf8");
let cookie = "";
/** A dropped connection is tried again. The lost time still counts. */
async function get(address) {
  for (let tries = 0; ; tries++) {
    try {
      return await (await fetch(url + address, { headers: cookie ? { cookie } : {} })).text();
    } catch (error) {
      if (tries === 20) throw error;
      dropped += 1;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
}
let dropped = 0;

/** Whether a visitor who reloads now gets the change. */
async function shows(label) {
  if (kind === "rust" || kind === "go") return (await get(`/api/hello-${kind}`)).includes(label);
  const page = await get("/");
  if (kind === "next") return page.includes(label);
  const script = /src="([^"]+\.js)"/.exec(page)?.[1];
  return script !== undefined && (await get(script)).includes(label);
}
const edit = (label) => writeFileSync(path, original.replace(from, quote ? `"${label}"` : label));
async function until(label, started, everyMs) {
  while (!(await shows(label))) {
    if (performance.now() - started > 180_000) throw new Error(`${label} never showed up`);
    if (everyMs) await new Promise((done) => setTimeout(done, everyMs));
  }
  return performance.now() - started;
}

// Deploys are slow, so finished ones are kept if a later step stops.
const partial = join(repo, "bench/results", `.deploys-${name}.json`);
const deploys = existsSync(partial) ? JSON.parse(readFileSync(partial, "utf8")) : [];
const saves = { visible: [], reported: [] };
try {
  for (let n = deploys.length + 1; n <= DEPLOYS; n++) {
    const label = `Deploy ${n} ${Date.now()}`;
    edit(label);
    const started = performance.now();
    // The commands that PatchShip itself tells people to run.
    const steps = {
      vercel: ["vercel deploy --prod --yes"],
      cloudflare: ["npx vite build", "npx wrangler deploy"],
      netlify: ["netlify deploy --prod"],
    }[host];
    for (const step of steps) {
      const { status } = spawnSync(step, { cwd: folder, shell: true, stdio: "ignore" });
      if (status !== 0) throw new Error(`${step} failed`);
    }
    deploys.push(await until(label, started, 250));
    writeFileSync(partial, JSON.stringify(deploys));
    console.log(`${kind} deploy ${n}: ${Math.round(deploys.at(-1))} ms`);
  }
  writeFileSync(path, original);

  const lines = [];
  const child = spawn(command, ["live", "--yes", "--no-open"], {
    cwd: folder,
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr])
    createInterface({ input: stream }).on("line", (line) => lines.push(line));
  const seen = async (pattern, at) => {
    for (const end = Date.now() + 120_000; ; ) {
      const line = lines.slice(at).find((text) => pattern.test(text));
      if (line) return line;
      if (Date.now() > end || child.exitCode !== null)
        throw new Error(`patchship stopped:\n${lines.slice(-8).join("\n")}`);
      await new Promise((done) => setTimeout(done, 2));
    }
  };
  try {
    await seen(/^Watching/, 0);
    // The developer's browser gets this cookie by opening the link once.
    const link = lines.join("\n").match(/https?:\S+token=\S+/)?.[0];
    if (link) {
      const response = await fetch(link, { redirect: "manual" });
      cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
    }
    // The first save after the start is run 0 and is reported on its own.
    for (let n = 0; n <= SAVES; n++) {
      const label = `Save ${n} ${Date.now()}`;
      const at = lines.length;
      const started = performance.now();
      edit(label);
      const line = await seen(/^live v|^not live|not changed by this save/, at);
      if (!line.startsWith("live v")) throw new Error(lines.slice(at).join("\n"));
      const reported = performance.now() - started;
      const visible = await until(label, started, 50);
      if (n === 0) saves.first = Math.round(visible);
      else {
        saves.reported.push(reported);
        saves.visible.push(visible);
      }
      // About as fast as a person can save again, and slow enough that the
      // host does not take it for an attack.
      await new Promise((done) => setTimeout(done, 1_500));
    }
  } finally {
    child.kill();
  }
} finally {
  writeFileSync(path, original);
}
const report = {
  what: `Milliseconds from writing the file until a reload of ${url} shows the change.`,
  kind,
  host,
  file,
  droppedConnections: dropped,
  saveToLive: { ...summary(saves.visible), firstAfterStart: saves.first, raw: saves.visible },
  saveUntilReported: { ...summary(saves.reported), raw: saves.reported },
  ...(deploys.length > 0 ? { fullDeploy: { ...summary(deploys), raw: deploys } } : {}),
};
console.log(
  kind,
  "save to live:",
  summary(saves.visible),
  deploys.length ? { fullDeploy: summary(deploys) } : "",
);
save(`save-to-live-${name}`, report);
rmSync(partial, { force: true });
