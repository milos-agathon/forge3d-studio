import test from "node:test";
import assert from "node:assert/strict";

import { clearAssetCaches, loadAssetScene, listGltfNodes, putAssetBytes, retainAssetCaches } from "./assets.ts";
import { assetKey, assetSource, assetRevision } from "./assetIdentity.ts";
import { gltfFixture } from "../../scripts/vp13/fixture.mjs";

function source(path, generation = 0, revision = 0) {
  const asset = { id: path, path, byteSize: 1 };
  return assetSource({ projectId: "test", projectGeneration: generation }, asset, assetRevision(asset, revision));
}

test("raw asset bytes are evicted by byte budget before a viewport consumes them", async () => {
  const budget = 128 * 1024 * 1024;
  // A plain byteLength stand-in avoids allocating 128 MiB in the test runner.
  putAssetBytes(source("too-large"), { byteLength: budget + 1 });

  let readCalled = false;
  await assert.rejects(
    loadAssetScene(source("too-large"), async () => {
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
  putAssetBytes(source("older.glb"), { byteLength: each });
  putAssetBytes(source("newer.glb"), { byteLength: each });

  const reads = [];
  const read = async (path) => {
    reads.push(path);
    throw new Error(`cache miss: ${path}`);
  };

  await assert.rejects(loadAssetScene(source("older.glb"), read), /cache miss: older\.glb/);
  assert.deepEqual(reads, ["older.glb"], "the evicted buffer must be reread");

  // The newer buffer is still in memory, so the parse fails before any read.
  await assert.rejects(loadAssetScene(source("newer.glb"), read));
  assert.deepEqual(reads, ["older.glb"], "the retained buffer must load from memory");
  clearAssetCaches();
});

test("the parser shares a live revision and retires it after the last clone releases it", async () => {
  const bytes = Uint8Array.from(gltfFixture({ surface: "rear" })).buffer;
  const old = source("mesh.glb", 1);
  const current = source("mesh.glb", 1, 1);
  let reads = 0;
  const read = async () => { reads++; return bytes; };
  const [whole, subtree, names] = await Promise.all([
    loadAssetScene(old, read), loadAssetScene(old, read, "Face"), listGltfNodes(old, read),
  ]);
  assert.deepEqual(names, ["Face"]);
  const geometry = whole.root.getObjectByName("Face").geometry;
  assert.equal(geometry, subtree.root.geometry);
  let disposals = 0;
  geometry.addEventListener("dispose", () => { disposals++; });
  retainAssetCaches(new Set([assetKey(current)]));
  whole.release();
  assert.equal(disposals, 0);
  const refreshed = await loadAssetScene(current, read, "Face");
  assert.notEqual(refreshed.root.geometry, geometry);
  assert.equal(reads, 2);
  subtree.release();
  subtree.release();
  assert.equal(disposals, 1);
  refreshed.release();
  clearAssetCaches();
});

test("a retired read cannot parse or evict the reopened project's copy of the same file", async () => {
  const old = source("mesh.glb", 1);
  const reopened = source("mesh.glb", 2);
  const { promise, resolve } = Promise.withResolvers();
  const pending = loadAssetScene(old, () => promise);
  await Promise.resolve();
  retainAssetCaches(new Set([assetKey(reopened)]));
  const read = async () => Uint8Array.from(gltfFixture({ surface: "rear" })).buffer;
  const current = await loadAssetScene(reopened, read, "Face");
  resolve(new ArrayBuffer(0));
  await assert.rejects(pending, { name: "AbortError" });
  const clone = await loadAssetScene(reopened, () => assert.fail("cache was evicted"), "Face");
  assert.equal(current.root.geometry, clone.root.geometry);
  clone.release();
  current.release();
  clearAssetCaches();
});
