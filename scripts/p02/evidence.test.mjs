import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDenseRenderer, checkRenderer, terrainReadyInOrder } from "./renderer-evidence.mjs";
import { record, checkFullCapture } from "./pipeline-recording.mjs";

const web = "Viewport forge3d-web · WebGPU available";
const compat = "Viewport compatibility editor";
test("delayed presses must not mask early readiness even when the drag succeeds", () => {
  const press = { pressAfter: 30, readyMs: 78.146, firstPresentMs: 88, earlyReadyMs: 38.539, visibleAtPress: true };
  assert.equal(terrainReadyInOrder(press), false);
  assert.equal(terrainReadyInOrder({ ...press, earlyReadyMs: 0 }), false);
  assert.equal(terrainReadyInOrder({ ...press, firstPresentMs: 70 }), false);
  const valid = { ...press, readyMs: 200, earlyReadyMs: 0, firstTerrainMs: 100, visibleAtResponse: true };
  assert.equal(terrainReadyInOrder(valid), true);
  assert.equal(terrainReadyInOrder({ ...valid, visibleAtPress: false }), false);
  assert.equal(terrainReadyInOrder({ ...valid, firstPresentMs: null }), false);
});
for (const renderer of ["compatibility", "forge3d-web"]) {
  test("dense rejects an incorrect status for " + renderer, () => {
    const row = { id: "dense-high-" + renderer, variant: "reload", warmup: [], compatibilityFrames: 0 };
    assert.throws(() => checkDenseRenderer({ ...row, status: renderer === "compatibility" ? web : compat }));
    assert.throws(() => checkDenseRenderer(row));
  });
}
for (const check of [checkDenseRenderer, checkRenderer]) {
  test(check.name + " rejects even a temporary fallback", () => {
    const row = { id: "dense-eco-forge3d-web", status: web, variant: "reload", warmup: [], compatibilityFrames: 0 };
    check(row, "forge3d-web");
    check({ id: "dense-high-compatibility", status: compat, variant: "reload", warmup: [], compatibilityFrames: 2 }, "compatibility");
    assert.throws(() => check({ ...row, compatibilityFrames: 1 }, "forge3d-web"));
  });
}

function capture(t) {
  class Device {
    createRenderPipeline() { return {}; }
    createRenderPipelineAsync() { return Promise.resolve({}); }
    createShaderModule() { return {}; }
  }
  globalThis.window = {};
  globalThis.GPUDevice = Device;
  globalThis.GPUAdapter = class {};
  t.after(() => {
    delete globalThis.window;
    delete globalThis.GPUDevice;
    delete globalThis.GPUAdapter;
  });
  record();
  const found = window.__pipelines;
  const device = new Device();
  const module = device.createShaderModule({ label: "blit.wgsl" });
  device.createRenderPipelineAsync({ label: "scatter-pipeline" });
  device.createRenderPipelineAsync({ label: "wgpu::util::TextureBlitter::pipeline", vertex: { module },
    fragment: { module, targets: [{ format: "rgba16float" }] } });
  device.createRenderPipelineAsync({ label: "pick-objects", vertex: { entryPoint: "pick" } });
  found.phase = "open";
  return { device, found };
}

test("full capture tags async calls even when a synchronous descriptor came first", t => {
  const { device, found } = capture(t);
  device.createRenderPipeline({ label: "unexpected", vertex: { entryPoint: "unknown" } });
  device.createRenderPipelineAsync({ label: "unexpected", vertex: { entryPoint: "unknown" } });
  assert.deepEqual(found.asyncRender, ["render:0", "render:1", "render:2", "render:3"]);
});

test("full capture rejects unassigned async work outside the object and pick lanes", t => {
  const { device, found } = capture(t);
  checkFullCapture(found);
  device.createRenderPipelineAsync({ label: "unexpected", vertex: { entryPoint: "unknown" } });
  assert.throws(() => checkFullCapture(found), /unexpected/);
});

test("full capture rejects a new pipeline first requested by a click", t => {
  const { device, found } = capture(t);
  found.phase = "pick";
  device.createRenderPipelineAsync({ label: "pick-terrain", vertex: { entryPoint: "late" } });
  assert.throws(() => checkFullCapture(found), /first-use/);
});

test("the terrain resolve exemption requires the half-float blitter", t => {
  const { found } = capture(t);
  found.render[1].fragment.targets[0].format = "bgra8unorm";
  assert.throws(() => checkFullCapture(found), /TextureBlitter/);
});

const request = "forge3d:load:runtime-request", created = "forge3d:load:runtime-created";
const adopted = "forge3d:warmup:adopted", timeout = "forge3d:warmup:retire-timeout";
const marks = (...names) => names.map((name, startTime) => ({ name, startTime }));
const warmup = marks("forge3d:warmup:start", "forge3d:warmup:device", "forge3d:warmup:ready", adopted);
const launcher = {
  variant: "launcher", id: "dense-eco-forge3d-web", status: web, compatibilityFrames: 0,
  warmup, runtime: marks(request, adopted, created),
  projectSwitch: {
    clickedAt: 20, shownMs: 500, terrainMs: 5000, label: "Elevation source Bryce", runningAtTimeout: 0, worstGapMs: 5000,
    warmup, runtime: marks(request, adopted, created, request, adopted, created),
    frames: [{ session: 1, startTime: 10 }, { session: 1, startTime: 20 }, { session: 2, startTime: 5020, terrain: true }]
      .map(frame => ({ ...frame, backend: "webgpu" })),
  },
};

test("dense requires actual adoption only for launcher WebGPU", () => {
  const row = launcher;
  assert.throws(() => checkDenseRenderer({ ...row, warmup: [] }));
  assert.throws(() => checkDenseRenderer({ ...row, warmup: warmup.slice(0, -1) }));
  checkDenseRenderer({ ...row, warmup });
  assert.throws(() => checkDenseRenderer({ ...row, variant: "reload", warmup }));
  const software = { ...row, id: "dense-high-compatibility", status: compat, runtime: [],
    projectSwitch: { ...row.projectSwitch, warmup: [], runtime: [], frames: row.projectSwitch.frames.map(frame => ({ ...frame, backend: "compatibility" })) } };
  checkDenseRenderer({ ...software, warmup: [] });
  assert.throws(() => checkDenseRenderer({ ...software, warmup }));
});

for (const [reason, sequence] of Object.entries({
  "missing request": [adopted, created],
  "missing adoption": [request, created],
  "missing creation": [request, adopted],
  "early adoption": [adopted, request, created],
  "late adoption": [request, created, adopted],
  "cold replacement": [request, adopted, created, request, created],
  "duplicate creation": [request, adopted, created, created],
  "retry": [request, request, adopted, created],
  "duplicate adoption": [request, adopted, adopted, created],
})) test("dense rejects " + reason, () => {
  assert.throws(() => checkDenseRenderer({ ...launcher, runtime: marks(...sequence) }), /exactly one adopted/);
});

test("dense accepts adjacent marks at the same clock tick in recorded order", () => {
  checkDenseRenderer({ ...launcher, runtime: launcher.runtime.map(entry => ({ ...entry, startTime: 10 })) });
});

test("dense records a switch timeout independently of the two latency gates", () => {
  assert.throws(() => checkDenseRenderer({ ...launcher, warmup: [...warmup, ...marks(timeout)] }));
  const probe = launcher.projectSwitch;
  checkDenseRenderer({ ...launcher, projectSwitch: { ...probe, runningAtTimeout: 3,
    warmup: [...warmup, {name: timeout, detail: {running: 3}}] } });
  for (const change of [{ label: "Swiss" }, { shownMs: 501 }, { shownMs: undefined }, { runningAtTimeout: 1 },
    { terrainMs: 5001, worstGapMs: 5001, frames: [...probe.frames.slice(0,2), {...probe.frames[2], startTime: 5021}] }]) {
    assert.throws(() => checkDenseRenderer({ ...launcher, projectSwitch: { ...probe, ...change } }));
  }
});

test("dense checks consecutive presentations through a real project change, including the boundary", () => {
  const probe = launcher.projectSwitch;
  const check = frames => checkDenseRenderer({ ...launcher, projectSwitch: { ...probe, frames } });
  check(probe.frames);
  assert.throws(() => check(probe.frames.slice(0, 2)));
  assert.throws(() => check([probe.frames[0], {...probe.frames[2],terrain:false}]), /terrain/);
  assert.throws(() => checkDenseRenderer({ ...launcher, projectSwitch: { ...probe, runtime: launcher.runtime } }));
  assert.throws(() => checkDenseRenderer({ ...launcher, projectSwitch: undefined }));
});

test("a placeholder or pre-selection terrain cannot prove readiness on either renderer", async () => {
  const row = { firstPresentMs:60, readyMs:78, earlyReadyMs:0, visibleAtResponse:true };
  assert.equal(terrainReadyInOrder(row), false);
  assert.equal(terrainReadyInOrder({...row, firstTerrainMs:100}), false);
  assert.equal(terrainReadyInOrder({...row, firstTerrainMs:-1}), false);
  assert.equal(terrainReadyInOrder({...row, firstTerrainMs:70}), true);
  const {firstTerrainMark} = await import("./renderer-evidence.mjs");
  for (const backend of ["webgpu","compatibility"]) {
    const name = "forge3d:viewport:frame:" + backend;
    assert.equal(firstTerrainMark([{name, at:-1, detail:true}, {name, at:60, detail:false},
      {name, at:70}, {name, at:100, detail:true}], backend), 100);
  }
});

test("blank press, drag retries and final captures count even after a visible response", async () => {
  const row = {firstPresentMs:60, firstTerrainMs:60, readyMs:78, earlyReadyMs:0, visibleAtResponse:false};
  assert.equal(terrainReadyInOrder(row), false);
  const {recordCapture, dragAnswered} = await import("./renderer-evidence.mjs");
  assert.equal(dragAnswered(true, 20, false), false);
  assert.equal(dragAnswered(true, 20, true), true);
  for (const phase of ["press", "drag", "after-drag"]) {
    const run = {...row, visibleAtResponse:true};
    recordCapture(run, "initial", 70, false);
    recordCapture(run, phase, 90, false);
    recordCapture(run, "drag", 100, true);
    assert.equal(run.lastBlankMs, 90);
    assert.equal(terrainReadyInOrder(run), false);
  }
});
