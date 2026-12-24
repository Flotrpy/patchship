import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileHandler, limitMemory, readLimits, runHandler } from "../src/index.ts";

/**
 * Small programs in the WebAssembly text format would need another tool, so
 * these tests use Go, which every GitHub runner has.
 */
const folder = mkdtempSync(join(tmpdir(), "patchship-handler-"));
after(() => rmSync(folder, { recursive: true, force: true }));

const source = fileURLToPath(new URL("./handler", import.meta.url));
const file = join(folder, "test.wasm");
execFileSync("go", ["build", "-ldflags=-s -w", "-o", file, "."], {
  cwd: source,
  env: { ...process.env, GOOS: "wasip1", GOARCH: "wasm" },
});
const wasm = new Uint8Array(readFileSync(file));

async function call(what: string, settings: object = {}, init: RequestInit = {}) {
  const limits = readLimits(JSON.stringify(settings));
  const module = await compileHandler("test", limits, async () => wasm);
  const request = new Request(`https://site.example/api/test?do=${what}`, init);
  const response = await runHandler("test", module, limits, request, {
    SHARED: "yes",
    PRIVATE: "secret",
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

test("a handler gets the request and its answer is returned", async () => {
  const { status, text, headers } = await call("echo", {}, { method: "POST", body: "héllo" });
  assert.equal(status, 201);
  assert.equal(headers.get("x-from"), "handler");
  assert.equal(text, "POST /api/test héllo");
});

test("a handler sees only the variables that are listed", async () => {
  assert.equal((await call("env")).text, "SHARED= PRIVATE=");
  assert.equal((await call("env", { env: ["SHARED"] })).text, "SHARED=yes PRIVATE=");
});

test("a handler has no files and no network", async () => {
  const { text } = await call("files");
  assert.doesNotMatch(text, /opened|connected/);
});

test("a handler that never ends is stopped, and the next request works", async () => {
  const started = performance.now();
  assert.equal((await call("loop", { timeoutMs: 300 })).status, 500);
  assert.ok(performance.now() - started < 3_000);
  assert.equal((await call("echo")).status, 201);
});

test("a handler can wait, which Go does through a special call", async () => {
  assert.equal((await call("sleep")).text, "slept");
});

test("a handler that crashes, prints nonsense or answers too much is an error", async () => {
  for (const what of ["crash", "nonsense", "huge"]) {
    const { status, text } = await call(what, { timeoutMs: 20_000 });
    assert.deepEqual([what, status, text], [what, 500, '{"error":"handler-failed"}']);
  }
});

test("a handler cannot use more memory than allowed", async () => {
  assert.equal((await call("memory", { memoryMb: 64, timeoutMs: 20_000 })).status, 500);
  assert.equal((await call("memory", { memoryMb: 512, timeoutMs: 20_000 })).text, "allocated");
  assert.throws(() => limitMemory(wasm, 1), /needs more than 1 MB/);
});

test("settings outside of the allowed range fall back to the normal ones", () => {
  const { timeoutMs, memoryMb, env } = readLimits(
    '{"timeoutMs":999999,"memoryMb":-1,"env":[1,"A"]}',
  );
  assert.deepEqual([timeoutMs, memoryMb, env], [5_000, 128, ["A"]]);
});
