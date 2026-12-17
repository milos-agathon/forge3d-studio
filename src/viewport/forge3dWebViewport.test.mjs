import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { Box3, BoxGeometry, Vector3 } from "three";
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
    if (url.endsWith(".ts")) return module(stripTypeScriptTypes(readFileSync(new URL(url), "utf8")
      .replace("export class ForgeTerrainViewport {", "export class ForgeTerrainViewport { set testRuntime(web) { this.#web = web; }"), { mode: "transform" }));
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
    prepareObjectPipelines: () => ({ pending: 0, ready: Promise.resolve(), generation: 1 }),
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
  viewport.currentView = { frame };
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

function coldMask() {
  const calls = [], job = Promise.withResolvers();
  let current = true, cold = true, marker = false, reads = 0;
  const display = { batches: ["original"], materials: "original", drawn: [] };
  const runtime = {
    getCapabilities: () => ({ deviceState: "ready" }),
    setLighting(value) { calls.push("light " + value); },
    setMaterials(value) { calls.push("material " + value); },
    setScatterBatches(value) { marker = value !== display.batches; calls.push(marker ? "marker" : "display"); },
    prepareObjectPipelines() {
      return marker && cold ? { generation: 1, pending: 1, ready: job.promise }
        : { generation: 2, pending: 0, ready: Promise.resolve() };
    },
    async readRgba() { reads++; return Uint8Array.of(255, 0, 0, 255); },
  };
  const owner = new ViewportReadback(runtime, null, () => {}, null, null, { lost: new Promise(() => {}) });
  const module = {
    LightCollection: class { setExposure() {} snapshot() { return "dark"; } },
    MaterialCollection: class { set() {} snapshot() { return "marker"; } },
  };
  const result = owner.readObjectMask(module, "mesh", { scene: display }, "original", {}, () => current);
  return { owner, calls, result, reads: () => reads, cancel() { current = false; },
    finish() { cold = false; job.resolve(); }, fail: job.reject };
}

test("cold pick restores display before waiting outside the read fence, then retries once", async () => {
  const p = coldMask();
  await flush();
  assert.equal(p.owner.idle, undefined);
  assert.equal(p.reads(), 0);
  assert.deepEqual(p.calls.slice(-3), ["light original", "material original", "display"]);
  p.finish();
  assert.deepEqual(await p.result, Uint8Array.of(255));
  assert.equal(p.reads(), 1);
});

test("a superseded marker never reads a newer submission", async () => {
  const p = coldMask();
  await flush();
  p.cancel();
  p.finish();
  await assert.rejects(p.result, { name: "AbortError" });
  assert.equal(p.reads(), 0);
});

test("a rejected marker cannot become a background hit", async () => {
  const p = coldMask();
  await flush();
  p.fail(new Error("compile failed"));
  await assert.rejects(p.result, /compile failed/);
  assert.equal(p.reads(), 0);
});

test("held generations invalidate exactly once for the current scene", async t => {
  const h = redraw(t);
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  h.viewport.holdObjects(h.owner, "old", { generation: 4, pending: 1, ready: a.promise });
  h.viewport.holdObjects(h.owner, "new", { generation: 6, pending: 2, ready: b.promise });
  a.resolve();
  await flush();
  await h.yieldFrame();
  assert.equal(h.viewport.preparing.generation, 6);
  assert.deepEqual(h.invalidations, []);
  b.resolve();
  await flush();
  await h.yieldFrame();
  assert.equal(h.viewport.preparing, undefined);
  assert.deepEqual(h.invalidations, [h.owner]);
});

test("terrain resolve wakes a held viewport once before object warm-up finishes", async t => {
  const h = redraw(t);
  const resolve = Promise.withResolvers();
  let pending = 1;
  const web = { prepareObjectPipelines: () => ({ generation: 1, pending, ready: resolve.promise }) };
  assert.equal(h.viewport.terrainReady(h.owner, "scene", web), false);
  assert.equal(h.viewport.terrainReady(h.owner, "scene", web), false);
  pending = 0;
  resolve.resolve();
  await flush();
  assert.deepEqual(h.invalidations, [h.owner]);
  assert.equal(h.viewport.terrainReady(h.owner, "scene", web), true);
  await h.ready();
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, [h.owner, h.owner]);
});

test("objects wait for the first successful terrain submission and its GPU fence", async t => {
  const h = redraw(t);
  const fence = Promise.withResolvers();
  let requests = 0;
  const device = { queue: { onSubmittedWorkDone() { requests++; return fence.promise; } } };
  const hold = terrain => h.viewport.beforeObjects(h.owner, device, terrain);
  assert.equal(hold(false), undefined, "object-only scenes have no terrain to wait for");
  const pending = hold(true);
  assert.ok(pending instanceof Promise);
  h.viewport.redrawWhenObjectsReady(h.owner, pending);
  assert.equal(requests, 0, "a declined draw cannot arm a fence");
  h.viewport.terrainSubmitted();
  h.viewport.terrainSubmitted();
  assert.equal(requests, 1);
  assert.equal(hold(true), pending, "navigation during the first frame keeps objects held");
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, []);
  fence.resolve();
  await pending;
  await h.yieldFrame();
  assert.equal(hold(true), undefined);
  assert.deepEqual(h.invalidations, [h.owner]);
});
for (const failure of ["none", "prepare", "restore", "async"]) {
  test("marker warm-up leaves vectors and presentation alone · " + failure, async t => {
    const warn = t.mock.method(console, "warn", () => {});
    const scene = { drawn: [{ object: { id: "mesh" }, surface: { geometry: new BoxGeometry() }, scatter: {} }],
      batches: ["original"], materials: "original" };
    const module = {
      LightCollection: class { setExposure() {} snapshot() { return "dark"; } },
      MaterialCollection: class { set() {} snapshot() { return "mask"; } },
      MeshLayer: class { toBatch() { return { snapshot: () => "mask" }; } dispose() {} },
    };
    let invalidated = 0, vectors = 0, presents = 0, prepared = 0, batches;
    const runtime = {
      getCapabilities: () => ({ deviceState: "ready" }),
      setLighting() {}, setMaterials() {},
      setScatterBatches(value) {
        if (failure === "restore" && value === scene.batches) throw Error("restore");
        batches = value;
      },
      prepareObjectPipelines() {
        prepared++;
        if (failure === "prepare") throw Error("prepare");
        if (failure === "async" && batches !== scene.batches) {
          return { pending: prepared === 1 ? 1 : 0, failed: prepared > 1, ready: Promise.reject(Error("compile")) };
        }
        return { pending: 0, ready: Promise.resolve() };
      },
    };
    const { viewport } = submitted();
    const displayed = viewport.submitted;
    const owner = new ViewportReadback(runtime, null, () => {
      invalidated++;
      viewport.hide();
    }, () => presents++, () => vectors++, { lost: new Promise(() => {}) });
    viewport.readback = displayed.owner = owner;
    runtime.readRgba = t.mock.fn();
    owner.warmMarkers(module, { scene }, { snapshot: () => "light" }, () => true);
    if (failure === "async") {
      const current = () => viewport.submissionCurrent(displayed);
      const pending = owner.readObjectMask(module, "mesh", { scene }, "light", {}, current);
      await assert.rejects(pending, /compile/);
      assert.equal(runtime.readRgba.mock.callCount(), 0);
      assert.ok(!viewport.canvas.hidden);
      assert.ok(prepared >= 2);
      assert.ok(current());
    }
    await flush();
    assert.ok(prepared >= 1);
    assert.equal(vectors, 0);
    assert.equal(presents, 0);
    assert.equal(invalidated > 0, failure === "prepare" || failure === "restore");
    assert.equal(warn.mock.callCount() > 0, failure !== "none");
    if (failure === "none") assert.equal(batches, scene.batches);
  });
}

for (const kind of ["objects", "terrain"]) {
  function wait(h, job, view) {
    h.viewport.onStatus = () => {};
    h.viewport.currentView = view;
    const packet = { generation: 1, pending: 1, ready: job.promise };
    if (kind === "terrain") h.viewport.terrainReady(h.owner, "scene", { prepareObjectPipelines: () => packet });
    else h.viewport.holdObjects(h.owner, "scene", packet);
  }

  test(kind + " renews twice and falls back at the total deadline", async t => {
    const h = redraw(t), job = Promise.withResolvers(), view = {};
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const fallback = t.mock.method(h.viewport, "rejectDisplay", () => h.viewport.release());
    wait(h, job, view);
    for (let i = 0; i < 2; ++i) {
      now += deferredLimitMs;
      t.mock.timers.tick(deferredLimitMs);
      await flush();
      await h.yieldFrame();
      assert.equal(fallback.mock.callCount(), 0);
      assert.ok(kind === "terrain" ? h.viewport.terrainWait : h.viewport.preparing);
      assert.deepEqual(h.invalidations, []);
    }
    now += deferredLimitMs;
    t.mock.timers.tick(deferredLimitMs);
    await flush();
    assert.equal(fallback.mock.callCount(), 1);
    const [target, error] = fallback.mock.calls[0].arguments;
    assert.equal(target, view);
    assert.match(error.message, /timed out/);
    job.resolve();
    await flush();
    await h.yieldFrame();
    assert.deepEqual(h.invalidations, []);
  });

  test(kind + " falls back on a rejected compile", async t => {
    const h = redraw(t), job = Promise.withResolvers(), view = {};
    const fallback = t.mock.method(h.viewport, "rejectDisplay", () => h.viewport.release());
    wait(h, job, view);
    const error = Error("bad shader");
    job.reject(error);
    await flush();
    await h.yieldFrame();
    assert.equal(fallback.mock.callCount(), 1);
    assert.deepEqual(fallback.mock.calls[0].arguments, [view, error, "preparation"]);
    assert.deepEqual(h.invalidations, []);
  });
}

test("preview failure with no upload bypasses the first terrain fence in draw", t => {
  const h = redraw(t), v = h.viewport;
  const device = { queue: {} };
  v.canvas.getContext = () => ({ getConfiguration: () => ({ device }) });
  v.testRuntime = { width: 10, height: 10, setPostFx() {} };
  v.admitted = { requestedWidth: 10, requestedHeight: 10, target: { width: 10, height: 10 } };
  v.sync = () => {};
  v.backend = () => ({ terrain: { preview: { spanXz: [1, 1], resolution: 2 } },
    object: { translation: [0,0,0], scale: [1,1,1] }, objects: [{}] });
  const stop = Error("stop after deciding whether to gate");
  let reached = false;
  const before = v.beforeObjects.bind(v);
  v.beforeObjects = (...args) => { before(...args); reached = true; throw stop; };
  v.rejectDisplay = (_, error) => assert.equal(error, stop);
  v.draw({ frame: { camera: { fovYDegrees: 45 }, settings: { exposure: 1 },
    dimensions: { width: 10, height: 10, cssWidth: 10, cssHeight: 10 } } }, "preview failed");
  assert.ok(reached);
  assert.equal(v.firstTerrain, undefined);
});

test("owner retirement cancels renewed display waits even if ready never settles", async t => {
  const h = redraw(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const packet = { generation: 1, pending: 1, ready: new Promise(() => {}) };
  const wait = h.viewport.holdObjects(h.owner, "scene", packet);
  h.viewport.terrainReady(h.owner, "scene", { prepareObjectPipelines: () => packet });
  now = deferredLimitMs;
  t.mock.timers.tick(now);
  await flush();
  h.viewport.release();
  t.mock.timers.tick(100);
  await wait;
  await flush();
  assert.equal(h.viewport.terrainWait, undefined);
  assert.equal(h.viewport.preparing, undefined);
  assert.deepEqual(h.invalidations, []);
});

for (const kind of ["objects", "terrain", "fence", "draw"]) {
  for (const fault of kind === "draw" ? ["error"] : ["rejection", "timeout"]) {
    test(kind + " " + fault + " retries WebGPU once on the appropriate input change", async t => {
      const { viewport: v, owner } = redraw(t);
      let now = 0;
      t.mock.method(performance, "now", () => now);
      const gpu = Object.getOwnPropertyDescriptor(navigator, "gpu");
      Object.defineProperty(navigator, "gpu", { configurable: true, value: {} });
      t.after(() => gpu ? Object.defineProperty(navigator, "gpu", gpu) : delete navigator.gpu);
      v.onStatus = v.onPresentationInterrupted = () => {};
      const start = t.mock.method(v, "start", () => { v.holdsRuntimeSlot = true; });
      const mesh = { id: "mesh", visible: true, meshRevision: "v1",
        kind: { type: "mesh", source: { type: "gltf", asset: "file" }, material: { roughness: 0.3 } },
        translation: [0, 0, 0], rotationDeg: [0, 0, 0], scale: [1, 1, 1] };
      const frame = { projectId: "p", projectGeneration: 1, settings: { mode: "solid" }, objects: [mesh],
        assetRevisions: new Map([["file", "v1"]]), terrains: new Map(), dimensions: { width: 10, height: 10 }, camera: { x: 0 } };
      const view = { frame, preference: "forge3d-web", compatibilityReady: true };
      v.sync(view);
      v.readback = owner;
      const job = Promise.withResolvers();
      const packet = { generation: 1, pending: 1, ready: job.promise };
      if (kind === "objects") v.holdObjects(owner, "scene", packet);
      if (kind === "terrain") v.terrainReady(owner, "scene", { prepareObjectPipelines: () => packet });
      if (kind === "fence") {
        v.beforeObjects(owner, { queue: { onSubmittedWorkDone: () => job.promise } }, true);
        v.terrainSubmitted();
      }
      const latest = { ...view, frame: { ...frame, settings: { ...frame.settings, exposure: 2 }, camera: { x: 1 } } };
      v.sync(latest);
      if (kind === "draw") v.rejectDisplay(latest, Error("draw"));
      else if (fault === "timeout") {
        now = 3 * deferredLimitMs;
        t.mock.timers.tick(now);
      } else job.reject(Error("compile"));
      await flush();
      const moved = { ...latest, frame: { ...latest.frame, camera: { x: 2 } } };
      if (kind === "draw") {
        assert.equal(v.prepare(latest).backend, "unavailable");
      } else {
        const preview = { id: mesh.id, translation: [1, 2, 3], rotationDeg: [0, 45, 0], scale: [2, 2, 2] };
        const committed = { ...mesh, ...preview };
        const placed = { ...moved.frame, objects: [committed] };
        for (const pose of [latest, moved, { ...moved, sampling: { terrainResolution: 64 },
          frame: { ...moved.frame, dimensions: { width: 20, height: 20 } } },
          { ...moved, objectPreview: preview }, { ...moved, frame: placed }]) {
          assert.equal(v.prepare(pose).backend, "compatibility");
          assert.equal(start.mock.callCount(), 0);
        }
        if (kind === "terrain") moved.frame = { ...placed, assetRevisions: new Map([["file", "v2"]]),
          objects: [{ ...committed, meshRevision: "v2" }] };
        else if (kind === "objects") moved.frame = { ...placed, objects: [{ ...committed,
          kind: { ...mesh.kind, material: { roughness: 0.8 } } }] };
        else moved.frame = { ...placed, settings: { ...placed.settings, exposure: 3 } };
      }
      assert.equal(v.prepare(moved).backend, "forge3d-web");
      assert.equal(v.prepare(moved).backend, "forge3d-web");
      assert.equal(start.mock.callCount(), 1);
    });
  }
}
