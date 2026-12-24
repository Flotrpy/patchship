// Vite + React end to end: the real command, a real browser, and a small local
// host that behaves like Vercel (static files first, then the gateway).
//
//   cargo build -p patchship && pnpm build
//   node packages/vite/test/e2e.mjs
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { Gateway, parseKeys, serveAsset, servePage } from "../../gateway/dist/index.js";
import { LocalStore } from "../../store/dist/local.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const command = join(
  repo,
  "target/debug",
  process.platform === "win32" ? "patchship.exe" : "patchship",
);
const example = join(repo, "examples/vite-react");
const SITE = "http://localhost:4810";

// A copy, so that the example itself is never edited.
// The real path, because Windows can give a shortened one like RUNNER~1.
const work = realpathSync.native(mkdtempSync(join(tmpdir(), "patchship-e2e-")));
const app = join(work, "app");
const skipped = new Set(["node_modules", "dist", ".patchship", "handlers"]);
cpSync(example, app, { recursive: true, filter: (path) => !skipped.has(basename(path)) });
// Each package is linked to its real folder. pnpm's own links can be relative,
// and those lead nowhere when they are reached through another link.
const packages = join(example, "node_modules");
for (const name of readdirSync(packages).flatMap((entry) =>
  entry.startsWith("@")
    ? readdirSync(join(packages, entry)).map((part) => `${entry}/${part}`)
    : entry,
)) {
  if (name.startsWith(".")) continue;
  mkdirSync(dirname(join(app, "node_modules", name)), { recursive: true });
  symlinkSync(
    realpathSync.native(join(packages, name)),
    join(app, "node_modules", name),
    "junction",
  );
}
const env = {
  ...process.env,
  PATCHSHIP_KEY: `psk1_${randomBytes(4).toString("hex")}_${randomBytes(32).toString("hex")}`,
};
writeFileSync(
  join(app, "patchship.json"),
  JSON.stringify({ host: "vercel", framework: "vite", url: SITE }),
);
execFileSync(process.execPath, [join(example, "node_modules/vite/bin/vite.js"), "build"], {
  cwd: app,
  env,
  stdio: ["ignore", "ignore", "inherit"],
});

/** The host. `mode` switches on the failures that the tests need. */
const host = { deploys: 1, received: 0, storeOffline: false, forgetOldFiles: false };
const store = new LocalStore(join(work, "store"));
const reading = store.readPointer.bind(store);
store.readPointer = () => (host.storeOffline ? Promise.reject(new Error("offline")) : reading());
const base = JSON.parse(readFileSync(join(app, "dist/_patchship/base.json"), "utf8"));
const deployment = "local-1";
const gateway = new Gateway({
  store,
  keys: parseKeys(env.PATCHSHIP_KEY),
  deployment,
  baseManifest: async () => base,
  onLive: async () => {},
  cacheUntilLive: () => {},
  background: () => {},
});
const quiet = console.error;
async function answer(request) {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/_patchship/") && pathname !== "/_patchship/base.json")
    return gateway.handleApi(request);
  const isPage = !/\.[a-z0-9]+$/i.test(pathname);
  const read = async (path) =>
    (await gateway.handleApi(new Request(`${SITE}/_patchship/${path}`))).json();
  if (isPage) {
    const view = await read("live").catch(() => ({}));
    const result = view.files ? servePage(view, request, { deployment, singlePage: true }) : null;
    if (result && "response" in result) return result.response;
    return new Response(readFileSync(join(app, "dist/index.html")), {
      headers: { "content-type": "text/html" },
    });
  }
  const file = join(app, "dist", pathname);
  if (existsSync(file)) return staticFile(file);
  let index = await read("files");
  if (host.forgetOldFiles) {
    const live = (await read("live")).files ?? {};
    index = Object.fromEntries(Object.entries(index).filter(([path]) => live[path]));
  }
  return serveAsset(pathname.slice(1), index, store);
}
const types = { js: "text/javascript", css: "text/css", json: "application/json" };
const staticFile = (file) =>
  new Response(readFileSync(file), {
    headers: { "content-type": types[file.split(".").pop()] ?? "application/octet-stream" },
  });
const server = createServer(async (incoming, outgoing) => {
  const parts = [];
  for await (const part of incoming) parts.push(part);
  const body = Buffer.concat(parts);
  if (incoming.url === "/_patchship/push") host.received += body.length;
  const response = await answer(
    new Request(SITE + incoming.url, {
      method: incoming.method,
      headers: incoming.headers,
      ...(body.length > 0 ? { body } : {}),
    }),
  );
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}).listen(4810);

const lines = [];
let read = 0;
const RESULT = /^(?:live v|not live|no change|.*was not changed by this save)/;
async function result() {
  for (const end = Date.now() + 20_000; ; ) {
    if (lines.slice(read).some((line) => RESULT.test(line))) {
      await new Promise((done) => setTimeout(done, 200));
      const text = lines.slice(read).join("\n");
      read = lines.length;
      return text;
    }
    if (Date.now() > end) throw new Error(`patchship said nothing:\n${lines.slice(-5).join("\n")}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}
/** Runs the command without blocking the host above, which has to answer it. */
const run = (args, extra = {}) =>
  new Promise((done) => {
    const options = { cwd: app, env: { ...env, ...extra }, encoding: "utf8" };
    execFile(command, args, options, (error, stdout, stderr) =>
      done({ code: error ? 1 : 0, text: stdout + stderr }),
    );
  });
const originals = new Map();
async function save(path, change) {
  const file = join(app, path);
  const text = readFileSync(file, "utf8");
  if (!originals.has(file)) originals.set(file, text);
  writeFileSync(file, change(originals.get(file)));
  return result();
}
const check = (value, message) => {
  if (!value) throw new Error(message);
};
const equal = (found, wanted) =>
  check(found === wanted, `expected ${JSON.stringify(wanted)}, found ${JSON.stringify(found)}`);

const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : undefined),
});
async function open(path = "/") {
  const page = await browser.newPage();
  const errors = [];
  page.on(
    "console",
    (message) =>
      message.type() === "error" &&
      !/favicon/.test(message.location().url) &&
      errors.push(message.text()),
  );
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(SITE + path);
  await page.getByTestId("buy").waitFor();
  return { page, errors };
}
let failures = 0;
async function step(name, run) {
  try {
    const note = await run();
    console.log(`pass  ${name}${note ? `  (${note})` : ""}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${name}\n      ${error.message.split("\n").slice(0, 5).join("\n      ")}`);
  }
}

const patchship = spawn(command, ["live", "--yes", "--no-open"], {
  cwd: app,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
for (const stream of [patchship.stdout, patchship.stderr]) {
  createInterface({ input: stream }).on("line", (line) => lines.push(line));
}
try {
  for (const end = Date.now() + 40_000; !lines.some((line) => line.startsWith("Watching")); ) {
    if (Date.now() > end || patchship.exitCode !== null)
      throw new Error(`patchship did not start:\n${lines.join("\n")}`);
    await new Promise((done) => setTimeout(done, 50));
  }
  read = lines.length;

  await step("a moved button with a new Tailwind class goes live after a reload", async () => {
    const { page, errors } = await open();
    const margin = () =>
      page.getByTestId("buy").evaluate((button) => getComputedStyle(button).marginLeft);
    equal(await margin(), "0px");
    const said = await save("src/BuyButton.tsx", (code) => code.replace("ml-0", "ml-40"));
    check(/^live v1/m.test(said), said);
    await page.reload();
    equal(await margin(), "160px");
    equal(errors.join(), "");
    await page.close();
    return /, ([\d.]+ s)/.exec(said)?.[1];
  });

  await step(
    "problems 1 and 2: 10 small edits are 0 deploys and send only what changed",
    async () => {
      const before = host.received;
      for (let n = 1; n <= 10; n++) {
        const said = await save("src/Details.tsx", (code) => code.replace("Huila", `Farm ${n}`));
        check(/^live v/m.test(said), said);
      }
      equal(host.deploys, 1);
      const each = Math.round((host.received - before) / 10);
      const whole = Object.values(base.files).reduce((sum, file) => sum + file.size, 0);
      check(each < whole, `each edit sent ${each} of ${whole} bytes`);
      const { text: status } = await run(["status"]);
      check(/saves +11 this month, each without a deploy/.test(status), status);
      return `${each} bytes per edit, the whole site has ${whole}`;
    },
  );

  const threeVersionsLater = async () => {
    const { page, errors } = await open();
    for (const n of [1, 2, 3]) {
      await save("src/Details.tsx", (code) => code.replace("Huila", `Later ${n} ${Date.now()}`));
    }
    // This part of the page is only loaded now, under its old name.
    await page.getByText("Show details").click();
    const shown = await page
      .getByTestId("details")
      .textContent({ timeout: 3_000 })
      .catch(() => null);
    await page.close();
    return { shown, errors };
  };
  await step("problem 3 happens when a host forgets old files", async () => {
    host.forgetOldFiles = true;
    const { shown, errors } = await threeVersionsLater().finally(
      () => (host.forgetOldFiles = false),
    );
    equal(shown, null);
    check(
      errors.some((error) => /dynamically imported module|404/.test(error)),
      `errors: ${errors}`,
    );
  });
  await step("problem 3 is solved: a tab from three versions ago still works", async () => {
    const { shown, errors } = await threeVersionsLater();
    check(shown?.includes("Colombia"), `shown: ${shown}`);
    equal(errors.join(), "");
  });

  await step("problem 4: status --check sees that visitors get the live version", async () => {
    const { text: said } = await run(["status", "--check"]);
    check(/visitors get what should be live/.test(said), said);
  });

  await step("problem 5: doctor finds an import with the wrong case", async () => {
    writeFileSync(join(app, "src/Wrong.ts"), 'import "./buybutton";\n');
    await result();
    const { code, text: said } = await run(["doctor"]);
    equal(code, 1);
    rmSync(join(app, "src/Wrong.ts"));
    await result();
    check(
      /imports `\.\/buybutton`|imports `src\/buybutton/.test(said) && /BuyButton\.tsx/.test(said),
      said,
    );
  });

  await step("a broken build never reaches visitors", async () => {
    const said = await save("src/BuyButton.tsx", (code) => code.replace("</button>", "</buton>"));
    check(/BuyButton\.tsx:10:\d+/.test(said) && /was not changed/.test(said), said);
    const { page, errors } = await open();
    equal(errors.join(), "");
    await page.close();
    await save("src/BuyButton.tsx", (code) => code.replace("Add to basket", "Fixed"));
  });

  await step("two saves at the same moment end with the newer one live", async () => {
    writeFileSync(
      join(app, "src/Details.tsx"),
      'export default () => <p data-testid="details">first</p>;\n',
    );
    writeFileSync(
      join(app, "src/BuyButton.tsx"),
      originals.get(join(app, "src/BuyButton.tsx")).replace("Add to basket", "Both"),
    );
    await result();
    const { page } = await open();
    equal(await page.getByTestId("buy").textContent(), "Both");
    await page.getByText("Show details").click();
    equal(await page.getByTestId("details").textContent(), "first");
    await page.close();
  });

  await step("with the store offline, visitors get the last full deploy", async () => {
    console.error = () => {};
    host.storeOffline = true;
    const { page, errors } = await open("/settings");
    equal(await page.getByTestId("buy").textContent(), "Add to basket");
    equal(errors.join(), "");
    const said = await save("src/BuyButton.tsx", (code) =>
      code.replace("Add to basket", "Offline"),
    );
    check(/could not reach its storage/.test(said), said);
    host.storeOffline = false;
    console.error = quiet;
    await page.close();
  });

  await step("a wrong key is refused", async () => {
    const wrong = env.PATCHSHIP_KEY.replace(/.{8}$/, "00000000");
    const { code, text: said } = await run(["undo"], { PATCHSHIP_KEY: wrong });
    equal(code, 1);
    check(/upload key was not accepted/.test(said) && !said.includes(wrong), said);
  });
} catch (error) {
  failures += 1;
  console.log(`FAIL  ${error.message}`);
} finally {
  patchship.kill();
  await browser.close();
  server.close();
  await new Promise((done) => setTimeout(done, 500));
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failures === 0 ? "\nE2E PASSED" : `\nE2E FAILED: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
