import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDenseRenderer, checkRenderer } from "./renderer-evidence.mjs";
import { record, checkFullCapture } from "./pipeline-recording.mjs";

const web = "Viewport forge3d-web · WebGPU available";
const compat = "Viewport compatibility editor";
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

test("dense requires actual adoption only for launcher WebGPU", () => {
  const row = { variant: "launcher", id: "dense-eco-forge3d-web", status: web, compatibilityFrames: 0 };
  const warmup = ["start", "device", "ready", "adopted"].map(name => ({ name: "forge3d:warmup:" + name }));
  assert.throws(() => checkDenseRenderer({ ...row, warmup: [] }));
  assert.throws(() => checkDenseRenderer({ ...row, warmup: warmup.slice(0, -1) }));
  checkDenseRenderer({ ...row, warmup });
  assert.throws(() => checkDenseRenderer({ ...row, variant: "reload", warmup }));
  const software = { ...row, id: "dense-high-compatibility", status: compat };
  checkDenseRenderer({ ...software, warmup: [] });
  assert.throws(() => checkDenseRenderer({ ...software, warmup }));
});
