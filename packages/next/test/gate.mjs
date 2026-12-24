// The Next.js gate: a production build in a real browser, with the real
// `patchship live` command shipping each save. Any console error, page error or
// hydration error fails it.
//
//   cargo build -p patchship && pnpm build
//   node packages/next/test/gate.mjs
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const app = join(repo, "examples/next-app");
const command = join(
  repo,
  "target/debug",
  process.platform === "win32" ? "patchship.exe" : "patchship",
);
const next = join(app, "node_modules/next/dist/bin/next");
const SITE = "http://localhost:4800";
const BUTTON = "components/BuyButton.tsx";

const store = mkdtempSync(join(tmpdir(), "patchship-gate-"));
const env = {
  ...process.env,
  PATCHSHIP_LOCAL_STORE: store,
  PATCHSHIP_KEY: `psk1_${randomBytes(4).toString("hex")}_${randomBytes(32).toString("hex")}`,
};
const config = join(app, "patchship.json");
writeFileSync(config, JSON.stringify({ host: "vercel", framework: "next", url: SITE }));

const saved = new Map();
const edit = (path, change) => {
  const text = readFileSync(join(app, path), "utf8");
  if (!saved.has(path)) saved.set(path, text);
  const changed = change(text);
  if (changed === text) throw new Error(`The edit did not change ${path}`);
  writeFileSync(join(app, path), changed);
};
const restore = () => {
  const count = saved.size;
  for (const [path, text] of saved) writeFileSync(join(app, path), text);
  saved.clear();
  return count > 0;
};

/** Everything `patchship live` printed, and a way to wait for its next result. */
const lines = [];
let read = 0;
const RESULT = /^(?:live v|not live|no change|.*was not changed by this save)/;
async function result(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const at = lines.findIndex((line, index) => index >= read && RESULT.test(line));
    if (at >= 0) {
      // Reasons follow on their own lines. Two quick saves can give two results.
      await new Promise((done) => setTimeout(done, 250));
      const text = lines.slice(read).join("\n");
      read = lines.length;
      return text;
    }
    if (Date.now() > deadline)
      throw new Error(`patchship said nothing. Last lines:\n${lines.slice(-6).join("\n")}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}
async function live() {
  const text = await result();
  if (!/^live v/m.test(text)) throw new Error(`expected a live version, got: ${text}`);
  return /, ([\d.]+ s)/.exec(text)?.[1];
}

if (!process.argv.includes("--no-build"))
  execFileSync(process.execPath, [next, "build"], { cwd: app, env, stdio: "ignore" });
const server = spawn(process.execPath, [next, "start", "-p", "4800"], {
  cwd: app,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
for (const stream of [server.stdout, server.stderr])
  stream.on("data", (data) => (serverLog += data));
let patchship = null;

const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : undefined),
});
async function open(path = "/", { waitUntil = "load", script } = {}) {
  const page = await browser.newPage();
  if (script) await page.route("**/patch-*.js", script);
  const errors = [];
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type())) errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(SITE + path, { waitUntil });
  return { page, errors };
}
const ready = (page) =>
  page.locator('[data-testid="card"][data-ready="true"]').waitFor({ timeout: 8_000 });
const text = (page, id) => page.getByTestId(id).textContent();
const check = (value, message) => {
  if (!value) throw new Error(message);
};
const equal = (found, wanted) =>
  check(found === wanted, `expected ${JSON.stringify(wanted)}, found ${JSON.stringify(found)}`);

let failures = 0;
async function gate(name, run) {
  const logAt = serverLog.length;
  const opened = [];
  try {
    const note = await run(async (path, options) => {
      const result = await open(path, options);
      opened.push(result);
      return result;
    });
    const errors = opened.flatMap((result) => result.errors);
    check(errors.length === 0, `browser errors: ${errors.join(" | ").slice(0, 400)}`);
    const log = serverLog.slice(logAt).trim();
    check(!/error|patchship:/i.test(log), `server log: ${log.slice(0, 400)}`);
    console.log(`pass  ${name}${note ? `  (${note})` : ""}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${name}\n      ${error.message.split("\n").slice(0, 4).join("\n      ")}`);
  } finally {
    for (const { page } of opened) {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.close();
    }
    if (restore())
      await result().catch((error) => console.log(`      after restoring: ${error.message}`));
  }
}

try {
  for (let i = 0; ; i++) {
    if (
      await fetch(SITE).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (i > 100) throw new Error(`next start did not answer:\n${serverLog}`);
    await new Promise((done) => setTimeout(done, 100));
  }

  patchship = spawn(command, ["live", "--yes", "--no-open"], {
    cwd: app,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [patchship.stdout, patchship.stderr])
    createInterface({ input: stream }).on("line", (line) => lines.push(line));
  for (let i = 0; !lines.some((line) => line.startsWith("Watching")); i++) {
    if (i > 300 || patchship.exitCode !== null)
      throw new Error(`patchship did not start:\n${lines.join("\n")}`);
    await new Promise((done) => setTimeout(done, 100));
  }
  read = lines.length;

  await gate("the deployed site hydrates without errors", async (visit) => {
    const { page } = await visit();
    await ready(page);
    await page.getByTestId("buy").click();
    equal(await text(page, "count"), "In your basket: 1");
  });

  await gate("a moved button with a new Tailwind class, on both sides", async (visit) => {
    edit(BUTTON, (code) => code.replace("ml-0", "ml-40").replace("Add to basket", "Buy now"));
    const took = await live();
    const html = await (await fetch(SITE)).text();
    check(html.includes("Buy now") && !html.includes("Add to basket"), "the server's HTML is old");
    const { page } = await visit();
    await ready(page);
    const button = page.getByTestId("buy");
    equal(await button.evaluate((element) => getComputedStyle(element).marginLeft), "160px");
    return `live in ${took}`;
  });

  await gate("props and server-rendered children", async (visit) => {
    edit(BUTTON, (code) =>
      code.replace('tags.join(", ")', 'tags.map((tag) => `#${tag}`).join(" ")'),
    );
    await live();
    const { page } = await visit();
    await ready(page);
    equal(await text(page, "tags"), "#washed #2026");
    equal(await text(page, "child"), "Rendered on the server");
    equal(await page.locator("h2").textContent(), "Huila $14.50");
  });

  await gate("state and a hook the old version did not use", async (visit) => {
    edit(BUTTON, (code) =>
      code
        .replace("useEffect, useId, useState", "useEffect, useId, useReducer, useState")
        .replace("useState(0)", "useReducer((now: number) => now + 10, 0)")
        .replace("setCount((now) => now + 1)", "setCount()"),
    );
    await live();
    const { page } = await visit();
    await ready(page);
    await page.getByTestId("buy").click();
    await page.getByTestId("buy").click();
    equal(await text(page, "count"), "In your basket: 20");
  });

  await gate("context shared between a new and an unchanged component", async (visit) => {
    edit(BUTTON, (code) => code.replace("The button sees:", "New button sees:"));
    await live();
    const { page } = await visit();
    await ready(page);
    equal(await text(page, "seen-theme"), "New button sees: light");
    await page.getByTestId("theme").click();
    equal(await text(page, "seen-theme"), "New button sees: dark");
  });

  await gate("next/link navigation keeps the version", async (visit) => {
    edit(BUTTON, (code) => code.replace("Add to basket", "Linked button"));
    await live();
    const { page } = await visit();
    await ready(page);
    await page.evaluate(() => {
      window.sameDocument = true;
    });
    await page.getByTestId("link").click();
    await page.getByRole("heading", { name: "About us" }).waitFor();
    equal(await text(page, "buy"), "Linked button");
    check(await page.evaluate(() => window.sameDocument), "the link reloaded the whole page");
    await page.getByTestId("link").click();
    await page.getByRole("heading", { name: "Coffee beans" }).waitFor();
    equal(await text(page, "buy"), "Linked button");
  });

  await gate("next/image", async (visit) => {
    edit(BUTTON, (code) => code.replace("width={48} height={48}", "width={96} height={96}"));
    await live();
    const { page } = await visit();
    await ready(page);
    const shown = await page
      .getByAltText("Coffee beans")
      .evaluate((image) => `${image.width} ${image.complete && image.naturalWidth > 0}`);
    equal(shown, "96 true");
  });

  await gate("a changed CSS Module", async (visit) => {
    edit("components/BuyButton.module.css", (code) =>
      code.replace("rgb(0, 0, 0)", "rgb(200, 30, 60)"),
    );
    await live();
    const { page } = await visit();
    await ready(page);
    const style = await page.getByTestId("buy").evaluate((element) => {
      const { backgroundColor, paddingLeft } = getComputedStyle(element);
      return `${backgroundColor} ${paddingLeft}`;
    });
    equal(style, "rgb(200, 30, 60) 16px");
  });

  await gate("a helper used by a client component", async (visit) => {
    edit("lib/price.ts", (code) =>
      code.replace("`$${(cents / 100).toFixed(2)}`", "`${cents} cents`"),
    );
    await live();
    const { page } = await visit();
    await ready(page);
    equal(await page.locator("h2").textContent(), "Huila 1450 cents");
  });

  await gate("the module that creates the context", async (visit) => {
    edit("components/theme.ts", (code) =>
      code.replace(
        "useContext(ThemeContext);",
        '({ ...useContext(ThemeContext), name: `${useContext(ThemeContext).name}!` as "light" });',
      ),
    );
    await live();
    const { page } = await visit();
    await ready(page);
    await page.getByTestId("theme").click();
    equal(await text(page, "seen-theme"), "The button sees: dark!");
  });

  await gate("a new client component used by a changed one", async (visit) => {
    const badge = join(app, "components/Badge.tsx");
    writeFileSync(
      badge,
      '"use client";\nexport const Badge = () => <b data-testid="badge">New</b>;\n',
    );
    try {
      edit(BUTTON, (code) =>
        code
          .replace("import { useTheme }", 'import { Badge } from "./Badge";\nimport { useTheme }')
          .replace('<div data-testid="child">', '<Badge /><div data-testid="child">'),
      );
      await live();
      const { page } = await visit();
      await ready(page);
      equal(await text(page, "badge"), "New");
    } finally {
      rmSync(badge);
    }
  });

  await gate("undo shows the version before it", async (visit) => {
    const undo = () => execFileSync(command, ["undo"], { cwd: app, env, encoding: "utf8" });
    edit(BUTTON, (code) => code.replace("Add to basket", "First"));
    await live();
    edit(BUTTON, (code) => code.replace("First", "Second"));
    await live();
    check(/is live again/.test(undo()), "undo did not say what is live");
    const { page } = await visit();
    await ready(page);
    equal(await text(page, "buy"), "First");
  });

  await gate("a slow script: no flash of the old version", async (visit) => {
    edit(BUTTON, (code) => code.replace("Add to basket", "Slow button"));
    await live();
    // `load` only fires after the slow script, so watching starts much earlier.
    const { page } = await visit("/", {
      waitUntil: "commit",
      script: async (route) => {
        await new Promise((done) => setTimeout(done, 1_500));
        await route.continue();
      },
    });
    await page.getByTestId("buy").waitFor();
    const seen = new Set();
    for (let i = 0; i < 25; i++) {
      seen.add(
        await page.evaluate(() => {
          const find = (id) => document.querySelector(`[data-testid="${id}"]`);
          return `${find("buy")?.textContent} ready=${find("card")?.dataset.ready}`;
        }),
      );
      await page.waitForTimeout(100);
    }
    await ready(page);
    await page.getByTestId("buy").click();
    equal(await text(page, "count"), "In your basket: 1");
    equal([...seen].join(" -> "), "Slow button ready=false -> Slow button ready=true");
  });

  // React reports that it recovered, so these two are allowed to log errors.
  for (const [what, script] of [
    ["missing", (route) => route.fulfill({ status: 404, body: "" })],
    ["broken", (route) => route.fulfill({ body: "throw new Error('broken')" })],
  ]) {
    await gate(`a ${what} script: the page still works, with the deployed version`, async () => {
      edit(BUTTON, (code) => code.replace("Add to basket", "Never arrives"));
      await live();
      const { page } = await open("/", { script });
      await ready(page);
      await page.getByTestId("buy").click();
      equal(await text(page, "count"), "In your basket: 1");
      equal(await text(page, "buy"), "Add to basket");
      await page.close();
    });
  }

  await gate("pages stay static", async () => {
    // A save renews the pages once more after 1.5 seconds, on purpose.
    await new Promise((done) => setTimeout(done, 2_500));
    await (await fetch(SITE)).text();
    const second = await fetch(SITE);
    await second.text();
    equal(second.headers.get("x-nextjs-cache"), "HIT");
  });

  await gate("server code is refused with a reason and the command to run", async (visit) => {
    edit("app/page.tsx", (code) => code.replace("Coffee beans", "Tea"));
    const said = await result();
    check(/not live/.test(said) && /app\/page\.tsx runs on the server/.test(said), said);
    check(/Run: vercel deploy --prod/.test(said), said);
    const { page } = await visit();
    await ready(page);
    equal(await page.locator("h1").textContent(), "Coffee beans");
  });

  await gate("a package export that is new to a component is refused", async () => {
    edit(BUTTON, (code) =>
      code
        .replace(
          'import Link from "next/link";',
          'import Link from "next/link";\nimport { useRouter } from "next/navigation";',
        )
        .replace("const id = useId();", "const id = useId(); useRouter();"),
    );
    const said = await result();
    check(/useRouter from next\/navigation, which is new here/.test(said), said);
  });

  await gate("a syntax error is shown and never goes live", async (visit) => {
    edit(BUTTON, (code) => code.replace("</section>", "</sectoin>"));
    const said = await result();
    check(/was not changed by this save/.test(said) && /BuyButton/.test(said), said);
    const { page } = await visit();
    await ready(page);
  });

  // The detector itself: the browser gets other code than the server had.
  edit(BUTTON, (code) => code.replace("Add to basket", "From the server"));
  await live();
  const control = await open("/", {
    script: async (route) => {
      const body = await (await route.fetch()).text();
      await route.fulfill({ body: body.replace("From the server", "From the browser") });
    },
  });
  await ready(control.page).catch(() => {});
  await control.page.unrouteAll({ behavior: "ignoreErrors" });
  const caught = control.errors.some((error) => /418|hydrat/i.test(error));
  const first = control.errors[0]?.slice(0, 80);
  console.log(`${caught ? "pass " : "FAIL "} control: a real mismatch is detected  (${first})`);
  if (!caught) failures += 1;
} catch (error) {
  failures += 1;
  console.log(`FAIL  ${error.message}`);
} finally {
  restore();
  await browser.close();
  patchship?.kill();
  server.kill();
  rmSync(config, { force: true });
  rmSync(store, { recursive: true, force: true });
}
console.log(failures === 0 ? "\nGATE PASSED" : `\nGATE FAILED: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
