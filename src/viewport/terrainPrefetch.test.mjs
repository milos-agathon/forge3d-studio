import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerrainPrefetch } from "./terrainPrefetch.ts";

function scheduler(t) {
  const timers = [], idle = [], samples = [];
  globalThis.window = {
    setTimeout: run => timers.push(run),
    requestIdleCallback: run => idle.push(run),
  };
  t.after(() => { delete globalThis.window; });
  const scope = { projectId: "project", projectGeneration: 1 };
  const objects = ["a", "b"].map(id => ({ id, visible: true, terrainRevision: "v1" }));
  const frame = { ...scope, objects, terrains: new Map() };
  const state = { eco: false, resolution: 96, foreground: new Map() };
  const schedule = createTerrainPrefetch(() => frame, () => state.eco, state.foreground,
    async (_key, asset, _source, grid, same) => {
      samples.push({ id: asset.id, grid, same });
    });
  return {
    state, objects, idle, samples, frame,
    start(objectId) {
      schedule({ ...scope, objectId, terrainRevision: "v1", resolution: state.resolution },
        { id: objectId, path: objectId + ".tif" }, {}, 256, () => state.resolution);
    },
    delay() { timers.splice(0).forEach(run => run()); },
    async runIdle() { idle.splice(0).forEach(run => run()); await Promise.resolve(); },
  };
}

test("a new terrain schedule replaces only that terrain's ticket", async t => {
  const h = scheduler(t);
  h.start("a");
  h.start("b");
  h.start("a");
  h.delay();
  await h.runIdle();
  assert.deepEqual(h.samples.map(s => [s.id, s.grid]), [["b", 128], ["a", 128]]);
  h.state.foreground.set("a", {});
  await h.runIdle();
  assert.deepEqual(h.samples.map(s => [s.id, s.grid]), [["b", 128], ["a", 128], ["b", 64]]);
});

for (const [reason, change] of [
  ["terrain hidden", h => { h.objects[0].visible = false; }],
  ["tier changed", h => { h.state.eco = true; }],
  ["desired resolution changed", h => { h.state.resolution = 128; }],
  ["foreground request started", h => { h.state.foreground.set("a", {}); }],
  ["GPU reduced the grid", h => { h.frame.terrains.set("a", { admission: { requestedResolution: 96 }, preview: { resolution: 64 } }); }],
]) {
  test(`prefetch rechecks before launching the next grid: ${reason}`, async t => {
    const h = scheduler(t);
    h.start("a");
    h.delay();
    await h.runIdle();
    assert.deepEqual(h.samples.map(s => s.grid), [128]);
    assert.equal(h.idle.length, 1);
    change(h);
    await h.runIdle();
    assert.deepEqual(h.samples.map(s => s.grid), [128]);
    assert.equal(h.samples[0].same(), true, "the held sample is still reusable");
  });
}
