// The Next.js gate: a production build in a real browser. Any console error,
// page error or hydration error fails it.
//
//   node packages/next/test/gate.mjs
import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { compilePatch, readSnapshot } from "../dist/compile.js";

const app = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/next-app");
const SITE = "http://localhost:4800";
const LIVE = "http://localhost:4801";
const BUTTON = "components/BuyButton.tsx";

// What the live site would store and serve.
const files = new Map();
let live = null;
let scriptDelay = 0;
let browserScript = null;
const host = createServer(async (request, response) => {
  response.setHeader("access-control-allow-origin", "*");
  if (request.url === "/live.json") return response.end(JSON.stringify(live));
  let body = files.get(request.url);
  if (!body) return response.writeHead(404).end();
  const isBrowser = /Mozilla/.test(request.headers["user-agent"] ?? "");
  if (request.url.endsWith(".js") && isBrowser) {
    if (scriptDelay) await new Promise((done) => setTimeout(done, scriptDelay));
    body = browserScript ?? body;
  }
  response.setHeader("content-type", request.url.endsWith(".css") ? "text/css" : "text/javascript");
  response.end(body);
}).listen(4801);

const saved = new Map();
const edit = (path, change) => {
  const text = readFileSync(join(app, path), "utf8");
  if (!saved.has(path)) saved.set(path, text);
  const next = change(text);
  if (next === text) throw new Error(`The edit did not change ${path}`);
  writeFileSync(join(app, path), next);
};
const restore = () => {
  for (const [path, text] of saved) writeFileSync(join(app, path), text);
  saved.clear();
};

const deployed = readSnapshot(app);
let number = 0;
async function ship(changed) {
  const version = `v${++number}`;
  const started = performance.now();
  const compiled = await compilePatch({ root: app, changed, deployed, version });
  const ms = Math.round(performance.now() - started);
  if (compiled.kind === "deploy") return { ...compiled, ms };
  files.set(`/${version}.js`, compiled.script);
  const styles = compiled.styles.map((css, index) => {
    files.set(`/${version}-${index}.css`, css);
    return `${LIVE}/${version}-${index}.css`;
  });
  live = { version, modules: compiled.modules, script: `${LIVE}/${version}.js`, styles };
  await renew();
  return { ...compiled, version, ms };
}
const renew = async () => {
  const response = await fetch(`${SITE}/api/renew`, { method: "POST" });
  if (!response.ok) throw new Error(`renew failed: ${response.status}`);
};

const server = spawn(
  process.execPath,
  [join(app, "node_modules/next/dist/bin/next"), "start", "-p", "4800"],
  {
    cwd: app,
    env: { ...process.env, PATCHSHIP_LIVE_URL: `${LIVE}/live.json` },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let serverLog = "";
for (const stream of [server.stdout, server.stderr])
  stream.on("data", (data) => (serverLog += data));

const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : undefined),
});
async function open(path = "/", waitUntil = "load") {
  const page = await browser.newPage();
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
    const note = await run(async (path, waitUntil) => {
      const result = await open(path, waitUntil);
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
    for (const { page } of opened) await page.close();
    restore();
    scriptDelay = 0;
    browserScript = null;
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

  // An earlier run may have left a version in the app's cache.
  await renew();

  await gate("the deployed site hydrates without errors", async (visit) => {
    const { page } = await visit();
    await ready(page);
    await page.getByTestId("buy").click();
    equal(await text(page, "count"), "In your basket: 1");
  });

  await gate(
    "a moved button with a new Tailwind class, on the server and in the browser",
    async (visit) => {
      edit(BUTTON, (code) => code.replace("ml-0", "ml-40").replace("Add to basket", "Buy now"));
      const { kind, reasons, ms } = await ship([BUTTON]);
      equal(kind, "patch", reasons);
      const html = await (await fetch(SITE)).text();
      check(
        html.includes("Buy now") && !html.includes("Add to basket"),
        "the server's HTML is old",
      );
      const { page } = await visit();
      await ready(page);
      const margin = await page
        .getByTestId("buy")
        .evaluate((element) => getComputedStyle(element).marginLeft);
      equal(margin, "160px");
      return `compiled in ${ms} ms`;
    },
  );

  await gate("props and server-rendered children", async (visit) => {
    edit(BUTTON, (code) =>
      code.replace('tags.join(", ")', 'tags.map((tag) => `#${tag}`).join(" ")'),
    );
    await ship([BUTTON]);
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
    const { kind, reasons } = await ship([BUTTON]);
    equal(kind, "patch", reasons);
    const { page } = await visit();
    await ready(page);
    await page.getByTestId("buy").click();
    await page.getByTestId("buy").click();
    equal(await text(page, "count"), "In your basket: 20");
  });

  await gate("context shared between a new and an unchanged component", async (visit) => {
    edit(BUTTON, (code) => code.replace("The button sees:", "New button sees:"));
    await ship([BUTTON]);
    const { page } = await visit();
    await ready(page);
    equal(await text(page, "seen-theme"), "New button sees: light");
    await page.getByTestId("theme").click();
    equal(await text(page, "seen-theme"), "New button sees: dark");
  });

  await gate("next/link navigation keeps the version", async (visit) => {
    edit(BUTTON, (code) => code.replace("Add to basket", "Linked button"));
    await ship([BUTTON]);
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
    await ship([BUTTON]);
    const { page } = await visit();
    await ready(page);
    const image = page.getByAltText("Coffee beans");
    equal(
      await image.evaluate(
        (element) => `${element.width} ${element.complete && element.naturalWidth > 0}`,
      ),
      "96 true",
    );
  });

  await gate("a changed CSS Module", async (visit) => {
    edit("components/BuyButton.module.css", (code) =>
      code.replace("rgb(0, 0, 0)", "rgb(200, 30, 60)"),
    );
    const { kind, reasons, modules } = await ship(["components/BuyButton.module.css"]);
    equal(kind, "patch", reasons);
    equal(modules.join(), BUTTON);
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
    const { kind, reasons } = await ship(["lib/price.ts"]);
    equal(kind, "patch", reasons);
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
    const { kind, reasons, modules } = await ship(["components/theme.ts"]);
    equal(kind, "patch", reasons);
    equal(modules.length, 3);
    const { page } = await visit();
    await ready(page);
    await page.getByTestId("theme").click();
    equal(await text(page, "seen-theme"), "The button sees: dark!");
  });

  await gate("a new client component used by a changed one", async (visit) => {
    writeFileSync(
      join(app, "components/Badge.tsx"),
      '"use client";\nexport const Badge = () => <b data-testid="badge">New</b>;\n',
    );
    try {
      edit(BUTTON, (code) =>
        code
          .replace("import { useTheme }", 'import { Badge } from "./Badge";\nimport { useTheme }')
          .replace('<div data-testid="child">', '<Badge /><div data-testid="child">'),
      );
      const { kind, reasons } = await ship(["components/Badge.tsx", BUTTON]);
      equal(kind, "patch", reasons);
      const { page } = await visit();
      await ready(page);
      equal(await text(page, "badge"), "New");
    } finally {
      rmSync(join(app, "components/Badge.tsx"));
    }
  });

  await gate(
    "a slow script: the new HTML stays, without a flash of the old version",
    async (visit) => {
      edit(BUTTON, (code) => code.replace("Add to basket", "Slow button"));
      await ship([BUTTON]);
      scriptDelay = 1_500;
      // `load` only fires after the slow script, so watching starts much earlier.
      const { page } = await visit("/", "commit");
      await page.getByTestId("buy").waitFor();
      const seen = new Set();
      for (let i = 0; i < 25; i++) {
        seen.add(
          await page.evaluate(
            () =>
              `${document.querySelector('[data-testid="buy"]')?.textContent} ready=${document.querySelector('[data-testid="card"]')?.dataset.ready}`,
          ),
        );
        await page.waitForTimeout(100);
      }
      await ready(page);
      await page.getByTestId("buy").click();
      equal(await text(page, "count"), "In your basket: 1");
      equal([...seen].join(" -> "), "Slow button ready=false -> Slow button ready=true");
    },
  );

  // React reports the recovery, so this one is allowed to log errors.
  for (const [what, hide] of [
    ["missing", (path) => files.delete(path)],
    ["broken", (path) => files.set(path, "throw new Error('broken')")],
  ]) {
    await gate(`a ${what} script: the page still works, with the deployed version`, async () => {
      edit(BUTTON, (code) => code.replace("Add to basket", "Never arrives"));
      const { version } = await ship([BUTTON]);
      // The server keeps its own copy, so only the browser is affected.
      await (await fetch(SITE)).text();
      hide(`/${version}.js`);
      const { page } = await open();
      await ready(page);
      await page.getByTestId("buy").click();
      equal(await text(page, "count"), "In your basket: 1");
      equal(await text(page, "buy"), "Add to basket");
      await page.close();
    });
  }

  await gate("pages stay static", async () => {
    const first = await fetch(SITE);
    const second = await fetch(SITE);
    await first.text();
    await second.text();
    equal(second.headers.get("x-nextjs-cache"), "HIT");
  });

  await gate("server code and new packages are refused with a reason", async () => {
    edit("app/page.tsx", (code) => code.replace("Coffee beans", "Tea"));
    const page = await ship(["app/page.tsx"]);
    equal(page.kind, "deploy");
    restore();
    edit(BUTTON, (code) =>
      code
        .replace(
          'import Link from "next/link";',
          'import Link from "next/link";\nimport { useRouter } from "next/navigation";',
        )
        .replace("const id = useId();", "const id = useId(); useRouter();"),
    );
    const router = await ship([BUTTON]);
    equal(router.kind, "deploy");
    return [...page.reasons, ...router.reasons].join("; ");
  });

  // The detector itself: the browser gets other code than the server had.
  edit(BUTTON, (code) => code.replace("Add to basket", "From the server"));
  const { version } = await ship([BUTTON]);
  browserScript = files.get(`/${version}.js`).replace("From the server", "From the browser");
  const control = await open();
  await ready(control.page).catch(() => {});
  const caught = control.errors.some((error) => /418|hydrat/i.test(error));
  console.log(
    `${caught ? "pass " : "FAIL "} control: a real mismatch is detected  (${control.errors[0]?.slice(0, 80)})`,
  );
  if (!caught) failures += 1;
} finally {
  restore();
  await browser.close();
  server.kill();
  host.close();
}
console.log(failures === 0 ? "\nGATE PASSED" : `\nGATE FAILED: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
