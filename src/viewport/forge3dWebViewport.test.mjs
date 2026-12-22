import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { Box3, Vector3 } from "three";
import { deferredLimitMs } from "./webgpuWarmup.ts";

// Load the viewport's extensionless imports and TS parameter properties in Node.
const hooks = registerHooks({
  resolve(name, context, next) {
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

for (const event of ["success","retire","lose","error"]) {
  test("one pixel read under the submitted owner Â· " + event, async () => {
    const job = Promise.withResolvers(), loss = Promise.withResolvers(), token = {};
    let current = true, calls = 0;
    const owner = new ViewportReadback({
      getCapabilities: () => ({ deviceState: "ready" }),
      preparePickPipelines: () => ({ready:Promise.resolve()}),
      pickPixel(frame,x,y) {
        calls++;
        assert.equal(frame, token);
        assert.deepEqual([x,y], [7,11]);
        return job.promise;
      }
    }, null, null, null, null, { lost: loss.promise, queue: { onSubmittedWorkDone() {} } }, () => {});
    const result = owner.pickPixel(() => token, [7,11], () => current);
    await flush();
    assert.ok(owner.idle);
    assert.equal(calls, 1);
    if (event === "retire") current = false;
    if (event === "lose") loss.resolve();
    if (event === "error") job.reject(Error("map failed"));
    else job.resolve({id: 42});
    if (event === "success") assert.deepEqual(await result, {id: 42});
    else await assert.rejects(result, event === "error" ? /map failed/ : {name:"AbortError"});
    await flush();
    assert.equal(owner.idle, undefined);
  });
}

test("one GPU read preserves folded, back-slope and out-of-range depths without probing hints", async () => {
  // These samples previously needed marker probes at the two hints or a
  // bisection outside the predicted [.75, .96] footprint. The target now
  // reports the winning depth directly, even beyond that footprint.
  const depths = [.8, .900001, .985];
  let reads = 0;
  const owner = new ViewportReadback({
    getCapabilities: () => ({ deviceState: "ready" }),
    preparePickPipelines: () => ({ ready: Promise.resolve() }),
    async pickPixel() {
      return { kind: "terrain", id: 1, depth: Math.fround(depths[reads++]) };
    },
  });
  for (const [i, truth] of depths.entries()) {
    const sample = await owner.pickPixel(() => ({}), [7,11], () => true);
    assert.equal(reads, i + 1);
    assert.equal(sample.depth, Math.fround(truth));
    assert.ok(Math.abs(sample.depth - truth) <= .5 / 2 ** 24);
  }
});

test("preparation queues behind an active read but its ready promise leaves the queue free", async () => {
  const read = Promise.withResolvers(), pipeline = Promise.withResolvers();
  let prepared = false;
  const owner = new ViewportReadback({
    getCapabilities: () => ({ deviceState: "ready" }),
    readTerrainHeights: () => read.promise,
    preparePickPipelines() { prepared = true; return { ready: pipeline.promise }; },
    pickPixel: async () => ({ id: 1 }),
  });
  const active = owner.readTerrainHeights();
  await flush();
  const click = owner.pickPixel(() => ({}), [1,1], () => true);
  await flush();
  assert.equal(prepared, false);
  read.resolve();
  await active;
  await flush();
  assert.equal(prepared, true);
  assert.equal(owner.idle, undefined);
  pipeline.resolve();
  assert.deepEqual(await click, { id: 1 });
});

test("a queued click reads the token after a helper re-presents", async () => {
  const first = Promise.withResolvers();
  let token = {}, calls = 0;
  const owner = new ViewportReadback({
    getCapabilities: () => ({ deviceState: "ready" }),
    preparePickPipelines: () => ({ ready: Promise.resolve() }),
    pickPixel(frame) {
      assert.equal(frame, token);
      if (++calls === 1) return first.promise.then(() => { token = {}; });
      return { id: 17 };
    },
  });
  const click = () => owner.pickPixel(() => token, [1,1], () => true);
  const a = click(), b = click();
  first.resolve();
  await a;
  assert.deepEqual(await b, { id: 17 });
});

test("retiring a pending pick stops waiting without a GPU read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let current = true;
  const owner = new ViewportReadback({
    getCapabilities: () => ({ deviceState: "ready" }),
    preparePickPipelines: () => ({ ready: new Promise(() => {}) }),
    pickPixel: () => assert.fail("retired owner"),
  });
  const click = owner.pickPixel(() => ({}), [1,1], () => current);
  await flush();
  current = false;
  t.mock.timers.tick(100);
  await assert.rejects(click, { name: "AbortError" });
  await owner.idle;
});

function redraw(t, pickReady) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const invalidations = [];
  const viewport = new ForgeTerrainViewport({}, null, () => invalidations.push(viewport.readback));
  const owner = new ViewportReadback({
    getCapabilities: () => ({ deviceState: "ready" }),
    preparePickPipelines: () => ({ ready: pickReady }),
    pickPixel: () => assert.fail("stale click reached the GPU"),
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

test("objects redraw and retire a waiting click before pick compilation finishes", async t => {
  const pick = Promise.withResolvers();
  const h = redraw(t, pick.promise);
  const click = h.owner.pickPixel(() => assert.fail("stale token"), [1,1], () => !h.invalidations.length);
  await flush();
  assert.equal(h.owner.idle, undefined);
  await h.ready();
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, [h.owner]);
  t.mock.timers.tick(100);
  await assert.rejects(click, { name: "AbortError" });
  pick.resolve();
});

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
  const first = h.viewport.terrainSubmitted();
  assert.equal(first, fence.promise);
  const completed = h.viewport.completeTerrain(h.owner, first);
  h.viewport.terrainSubmitted();
  assert.equal(requests, 1);
  assert.equal(hold(true), pending, "navigation during the first frame keeps objects held");
  await h.yieldFrame();
  assert.deepEqual(h.invalidations, []);
  fence.resolve();
  await completed;
  await pending;
  await h.yieldFrame();
  assert.equal(hold(true), undefined);
  assert.deepEqual(h.invalidations, [h.owner]);
});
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

test("Vertical scale rebind hides the ready surface synchronously and needs a fresh paint", async () => {
  const {terrainReadiness} = await import("./presentation.ts");
  const {viewport:v, frame} = submitted();
  const host = {dataset:{}}, frames = [];
  const signal = terrainReadiness(host, cb => frames.push(cb));
  v.onSurfaceHidden = signal.retire;
  v.scope = {};
  const request = {objectId:"ground", zScale:1, terrainRevision:"same"};
  const grid = {request, preview:{}};
  v.uploaded = {terrain:grid};
  v.submitted.terrain.upload = v.uploaded;
  frame.objects[0].terrainRevision = "same";
  frame.objects[0].kind.zScale = 1;
  frame.terrains.set("ground", grid);
  signal.present(v.canvas, "ground");
  frames.shift()();
  frames.shift()();
  assert.equal(host.dataset.terrainReady, "true");
  const rebound = {...grid, request:{...request, zScale:2}};
  v.sync({frame:{...frame, objects:[{...frame.objects[0], kind:{type:"terrain", zScale:2}}],
    terrains:new Map([["ground", rebound]])}});
  assert.equal(v.canvas.hidden, true);
  assert.equal(v.uploaded.terrain, grid);
  assert.equal(host.dataset.terrainReady, undefined);
  v.canvas.hidden = false;
  signal.present(v.canvas, "ground");
  frames.shift()();
  assert.equal(host.dataset.terrainReady, undefined);
  frames.shift()();
  assert.equal(host.dataset.terrainReady, "true");
});

test("terrain-only submissions fence the configured device and reject a retired owner", async t => {
  const {viewport, owner} = redraw(t);
  const fence = Promise.withResolvers();
  let requests = 0;
  const device = {queue:{onSubmittedWorkDone() { requests++; return fence.promise; }}};
  viewport.canvas.getContext = () => ({getConfiguration: () => ({device})});
  const done = viewport.completeTerrain(owner);
  assert.equal(requests, 1);
  viewport.readback = undefined;
  fence.resolve();
  await assert.rejects(done, {name:"AbortError"});
});
