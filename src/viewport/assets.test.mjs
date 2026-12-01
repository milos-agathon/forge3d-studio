import test from "node:test";
import assert from "node:assert/strict";

import { clearAssetCaches, loadAssetScene, putAssetBytes } from "./assets.ts";

test("raw asset bytes are evicted by byte budget before a viewport consumes them", async () => {
  const budget = 128 * 1024 * 1024;
  // A plain byteLength stand-in avoids allocating 128 MiB in the test runner.
  putAssetBytes("too-large", { byteLength: budget + 1 });

  let readCalled = false;
  await assert.rejects(
    loadAssetScene("too-large", async () => {
      readCalled = true;
      throw new Error("cache miss");
    }),
    /cache miss/,
  );
  assert.equal(readCalled, true, "an over-budget buffer must be evicted immediately");
  clearAssetCaches();
});

test("the byte budget keeps the newest buffer and makes the older path reread", async () => {
  const each = 96 * 1024 * 1024; // two fit the shell's 128 MiB cap, not the budget
  putAssetBytes("older.glb", { byteLength: each });
  putAssetBytes("newer.glb", { byteLength: each });

  const reads = [];
  const read = async (path) => {
    reads.push(path);
    throw new Error(`cache miss: ${path}`);
  };

  await assert.rejects(loadAssetScene("older.glb", read), /cache miss: older\.glb/);
  assert.deepEqual(reads, ["older.glb"], "the evicted buffer must be reread");

  // The newer buffer is still in memory, so the parse fails before any read.
  await assert.rejects(loadAssetScene("newer.glb", read));
  assert.deepEqual(reads, ["older.glb"], "the retained buffer must load from memory");
  clearAssetCaches();
});
