import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MemoryStore } from "../src/index.ts";
import { LocalStore } from "../src/local.ts";
import { storeContract } from "./contract.ts";

const folders: string[] = [];
const newFolder = async () => {
  const folder = await mkdtemp(join(tmpdir(), "patchship-store-"));
  folders.push(folder);
  return folder;
};
after(() => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))));

storeContract("memory", async () => new MemoryStore());
storeContract("local", async () => new LocalStore(await newFolder()));

test("local: a lock left by a stopped process is cleared", async () => {
  const folder = await newFolder();
  const lock = join(folder, "live.lock");
  await writeFile(lock, "");
  const old = new Date(Date.now() - 60_000);
  await utimes(lock, old, old);
  await new LocalStore(folder).movePointer(null, "one");
  assert.deepEqual(await readdir(folder), ["live.json"]);
});
