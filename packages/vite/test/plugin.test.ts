import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { build } from "vite";
import patchship, { EnvUse } from "../src/index.ts";

const folders: string[] = [];
after(() => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))));

async function buildSite(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "patchship-vite-"));
  folders.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await build({ root, configFile: false, logLevel: "silent", plugins: [patchship()] });
  return JSON.parse(await readFile(join(root, "dist/_patchship/base.json"), "utf8"));
}

const HTML = '<title>%VITE_TITLE%</title><script type="module" src="/main.js"></script>';

test("records every file of a build, including public files", async () => {
  const base = await buildSite({
    "index.html": HTML,
    "main.js": "document.body.append('hi')",
    "public/logo.svg": "<svg/>",
    ".env": "VITE_TITLE=Shop",
  });
  const names = Object.keys(base.files).map((name) => name.replace(/-[\w-]{8}\./, "-HASH."));
  assert.deepEqual(names, ["assets/index-HASH.js", "index.html", "logo.svg"]);
  assert.match(base.id, /^[0-9a-f]{64}$/);
});

test("problem 5: records the variables the site uses, never their values", async () => {
  const base = await buildSite({
    "index.html": HTML,
    "main.js": "document.body.append(import.meta.env.VITE_API, import.meta.env.MODE)",
    ".env":
      "VITE_API=https://api.example\nVITE_TITLE=Shop\nVITE_VERCEL_URL=x\nVITE_UNUSED=1\nSECRET=2",
  });
  assert.deepEqual(base.env, ["VITE_API", "VITE_TITLE"]);
  assert.doesNotMatch(JSON.stringify(base), /api\.example|Shop/);
});

test("when the whole object is used, only the host's own variables are left out", () => {
  const available = ["VITE_API", "VITE_VERCEL_URL"];
  for (const code of ["start(import.meta.env)", "import.meta.env[name]"]) {
    const use = new EnvUse();
    use.scan(code);
    assert.deepEqual(use.filter(available), ["VITE_API"], code);
  }
  const named = new EnvUse();
  named.scan("import.meta.env.VITE_VERCEL_URL; import.meta.env?.MODE");
  assert.deepEqual(named.filter(available), ["VITE_VERCEL_URL"]);
});

test("a failed build shows its own error, not one from this plugin", async () => {
  const broken = buildSite({ "index.html": HTML, "main.js": "import './missing.js'" });
  await assert.rejects(broken, (error: Error) => {
    assert.match(error.message, /missing\.js/);
    assert.doesNotMatch(error.message, /scandir/);
    return true;
  });
});
