import assert from "node:assert/strict";
import { test } from "node:test";
import { ConflictError, type Store } from "../src/index.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

/** Every adapter runs these tests, so all hosts behave the same. */
export function storeContract(
  name: string,
  open: () => Promise<Store>,
  /** Why this one cannot show what happens when many saves arrive at once. */
  noRaces?: string,
): void {
  test(`${name}: a new store is empty`, async () => {
    const store = await open();
    assert.equal(await store.readPointer(), null);
    assert.equal(await store.readPack("missing"), null);
  });

  test(`${name}: the pointer is fresh right after it moves`, async () => {
    const store = await open();
    let tag: string | null = null;
    for (const text of ["one", "two", "three", "two"]) {
      tag = (await store.movePointer(tag, text)).tag;
      const now = await store.readPointer();
      assert.deepEqual(now, { text, tag });
    }
  });

  test(`${name}: the tag from a read works for the next write, at any size`, async () => {
    const store = await open();
    // Hosts compress larger answers, which can change the tag they send.
    for (const size of [10, 5_000, 200_000]) {
      const before = await store.readPointer();
      await store.movePointer(before?.tag ?? null, "a".repeat(size));
    }
    assert.equal((await store.readPointer())?.text.length, 200_000);
  });

  test(`${name}: an old tag cannot move the pointer`, async () => {
    const store = await open();
    const first = await store.movePointer(null, "one");
    await store.movePointer(first.tag, "two");
    await assert.rejects(store.movePointer(first.tag, "three"), ConflictError);
    await assert.rejects(store.movePointer(null, "three"), ConflictError);
    assert.equal((await store.readPointer())?.text, "two");
  });

  test(`${name}: of many saves at once, exactly one wins`, { skip: noRaces ?? false }, async () => {
    const store = await open();
    const { tag } = await store.movePointer(null, "start");
    const saves = Array.from({ length: 8 }, (_, n) => store.movePointer(tag, `save ${n}`));
    const results = await Promise.allSettled(saves);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of results) {
      if (result.status === "rejected") assert.ok(result.reason instanceof ConflictError);
    }
  });

  test(`${name}: packs round trip and can be deleted`, async () => {
    const store = await open();
    await store.writePack("pack-1", bytes("button"));
    await store.writePack("pack-2", bytes("other"));
    assert.deepEqual(Buffer.from((await store.readPack("pack-1")) ?? []), Buffer.from("button"));
    await store.deletePacks(["pack-1", "never-existed"]);
    assert.equal(await store.readPack("pack-1"), null);
    assert.ok(await store.readPack("pack-2"));
  });

  test(`${name}: pack names cannot leave the store`, async () => {
    const store = await open();
    for (const bad of ["../live", "a/b", "", "A", "a.b", "a".repeat(101)]) {
      await assert.rejects(async () => store.writePack(bad, bytes("x")), /not a valid pack name/);
      await assert.rejects(async () => store.readPack(bad), /not a valid pack name/);
    }
  });
}
