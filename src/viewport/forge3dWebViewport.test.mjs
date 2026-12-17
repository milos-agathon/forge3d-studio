import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { Box3, Vector3 } from "three";
import { deferredLimitMs } from "./webgpuWarmup.ts";

// Load the viewport's extensionless imports and TS parameter properties in Node.
// Keep the desktop bridge out and give each fake device an independent, stuck
// pick compile. The warm-up group's own timeout mustn't rescue the read.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "./webgpuWarmup" || name === "./webgpuWarmup.ts") {
      const real = new URL("./webgpuWarmup.ts", import.meta.url);
      return next(`data:text/javascript,export * from "${real}"; export const pendingPickPipelines = device => device.pending;`, context);
    }
    if (name.startsWith(".") && !/\.\w+$/.test(name) && !name.includes("?")) name += ".ts";
    return next(name, context);
  },
  load(url, context, next) {
    const module = source => ({ format: "module", source, shortCircuit: true });
    if (url.endsWith("/bridge/env.ts")) return module("export const bridge = {};");
    if (url.endsWith("?raw")) return module("export default '';");
    if (url.endsWith(".ts")) return module(stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" }));
    return next(url, context);
  },
});
const { ForgeTerrainViewport, ViewportReadback } = await import("./forge3dWebViewport.ts");
hooks.deregister();

function stuckPick(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0, current = true, reads = 0;
  t.mock.method(performance, "now", () => now);
  const loss = Promise.withResolvers();
  const device = { lost: loss.promise, pending: new Promise(() => {}) };
  const runtime = {
    getCapabilities: () => ({ deviceState: "ready" }),
    setLighting() {}, setMaterials() {}, setScatterBatches() {},
    async readRgba() { reads++; return Uint8Array.of(255, 0, 0, 255); },
  };
  const owner = new ViewportReadback(runtime, null, null, null, null, device, () => {});
  const module = {
    LightCollection: class { setExposure() {} snapshot() {} },
    MaterialCollection: class { set() {} snapshot() {} },
  };
  const pick = owner.readObjectMask(module, "mesh", { scene: { drawn: [] } }, {}, {}, () => current);
  // Observe rejection immediately, even when the device is lost between polls.
  const result = pick.catch(error => error);
  const idle = owner.idle;
  return {
    owner, idle, result, reads: () => reads,
    retire() { current = false; },
    lose: loss.resolve,
    async advance(ms) {
      now += ms;
      t.mock.timers.tick(ms);
      await flush();
    },
  };
}

for (const event of ["retire", "lose"]) {
  test(`a stuck mask pick releases idle on ${event === "retire" ? "owner retirement" : "device loss"}`, async t => {
    const p = stuckPick(t);
    await flush();
    assert.ok(p.idle && p.owner.idle === p.idle);
    p[event]();
    await flush();
    await p.advance(100);
    assert.equal(p.owner.idle, undefined);
    await p.idle;
    assert.equal((await p.result).name, "AbortError");
    assert.equal(p.reads(), 0);
  });
}

test("a live pick proceeds at the deferred limit even if compilation never settles", async t => {
  const p = stuckPick(t);
  await flush();
  await p.advance(deferredLimitMs - 100);
  assert.ok(p.owner.idle);
  assert.equal(p.reads(), 0);
  await p.advance(100);
  assert.equal(p.owner.idle, undefined);
  await p.idle;
  assert.deepEqual(await p.result, Uint8Array.of(255));
  assert.equal(p.reads(), 1);
});

function redraw(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const invalidations = [];
  const viewport = new ForgeTerrainViewport({}, null, () => invalidations.push(viewport.readback));
  const owner = new ViewportReadback({
    getCapabilities: () => ({ deviceState: "ready" }),
    readTerrainHeights: () => read.promise,
  });
  const pipelines = Promise.withResolvers();
  let read;
  viewport.readback = owner;
  viewport.redrawWhenObjectsReady(owner, pipelines.promise);
  return {
    viewport, owner, invalidations,
    startRead() {
      read = Promise.withResolvers();
      void owner.readTerrainHeights();
      return read.resolve;
    },
    async ready() { pipelines.resolve(); await flush(); },
    async yieldFrame() { t.mock.timers.tick(0); await flush(); },
  };
}

test("objects-ready redraw waits for reads both before and during the yield", async t => {
  const h = redraw(t);
  const finishFirst = h.startRead();
  await h.ready();
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, []);
  finishFirst();
  await flush();
  assert.deepEqual(h.invalidations, []);

  const finishSecond = h.startRead();
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, []);
  finishSecond();
  await flush();
  assert.deepEqual(h.invalidations, []);
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, [h.owner]);
});

test("objects-ready redraw rechecks owner liveness after yielding", async t => {
  const h = redraw(t);
  await h.ready();
  h.owner.deviceLost = true;
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, []);
});

test("release drops the pending redraw before a replacement takes over", async t => {
  const h = redraw(t);
  h.viewport.release();
  h.viewport.readback = { live: true };
  await h.ready();
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, []);
  assert.equal(h.viewport.awaitedObjectPipelines, undefined);
});

function submitted() {
  const viewport = new ForgeTerrainViewport({});
  const owner = { live: true };
  const frame = { objects: [{ id: "ground", visible: true, kind: { type: "terrain" } }],
    terrains: new Map(), settings: {}, dimensions: {} };
  const bounds = new Box3(new Vector3(-2, 0, -3), new Vector3(2, 4, 3));
  viewport.readback = owner;
  viewport.currentFrame = frame;
  viewport.uploadsCurrent = true;
  viewport.submitted = {
    owner, source: frame, mapRevision: 0, placement: { translation: [0, 0, 0], scale: 1 },
    terrain: {
      transform: { gridHalfSpanXz: [2, 3] },
      upload: { dataset: { domain: [0, 4], exaggeration: 1, statistics: { min: 0, max: 4 } } },
    },
    scene: { records: new Map() }, visibleIds: ["ground"],
  };
  return { viewport, frame, bounds, presentation: { submitted: true, owner } };
}

test("changing only objectsHeld requires another post-present memory check", () => {
  const { viewport, frame } = submitted();
  viewport.submitted.importsInstalled = 0;
  const check = held => viewport.needsMemoryCheck(frame, held, 0);
  assert.equal(check(false), false);
  viewport.submitted.objectsHeld = true;
  assert.equal(check(false), true, "installing deferred geometry");
  assert.equal(check(true), false);
});

test("every glTF import that installs requires another memory check, even while others load", () => {
  const { viewport, frame } = submitted();
  viewport.submitted.importsInstalled = 1;
  assert.equal(viewport.needsMemoryCheck(frame, false, 1), false);
  // A second import arrives while a third still loads: importsPending stays true throughout.
  viewport.submitted.importsPending = true;
  assert.equal(viewport.needsMemoryCheck(frame, false, 2), true);
});

test("only Fit waits for held objects, other camera actions use the displayed bounds", () => {
  const { viewport, bounds, presentation } = submitted();
  viewport.submitted.objectsHeld = true;
  assert.equal(viewport.fitBounds(), undefined);
  assert.equal(viewport.cameraBounds(presentation, "fit"), undefined);
  assert.deepEqual(viewport.fitBounds(false), bounds);
  for (const action of ["snap", "orbit", "zoom", "capture"]) {
    assert.deepEqual(viewport.cameraBounds(presentation, action), bounds, action);
  }
  viewport.submitted.objectsHeld = false;
  assert.deepEqual(viewport.cameraBounds(presentation, "fit"), bounds);
});

test("Fit waits for a loading glTF and resumes on success or failure", () => {
  const { viewport, frame, bounds, presentation } = submitted();
  frame.assets = [{ id: "file" }];
  const mesh = { id: "mesh", meshRevision: "v1", kind: { type: "mesh", source: { type: "gltf", asset: "file" } } };
  const fit = entry => {
    viewport.imports.set(mesh.id, entry);
    const { importsPending } = viewport.prepareImports({ frame }, [mesh]);
    viewport.submitted.importsPending = importsPending;
    return viewport.cameraBounds(presentation, "fit");
  };
  assert.equal(fit({ started: performance.now() }), undefined);
  assert.deepEqual(viewport.cameraBounds(presentation, "capture"), bounds);
  assert.deepEqual(fit({ draws: [], started: performance.now() }), bounds);
  assert.deepEqual(fit({ error: "bad mesh", started: performance.now() }), bounds);
  // An import that never settles stops holding Fit after 30 s.
  assert.deepEqual(fit({ started: performance.now() - 31_000 }), bounds);
});
