import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";

const root = new URL("../../", import.meta.url);
const recorded = JSON.parse(readFileSync(new URL("./webgpuPipelines.json", import.meta.url), "utf8"));
const info = { vendor: "v", architecture: "a", device: "d", description: "x" };
let log, live, warm, next = 0, fail;

class FakeDevice {
  constructor(adapter) { this.from = adapter.name; live.add(this); this.lost = new Promise(resolve => { this.lose = resolve; }); }
  destroy() { live.delete(this); this.lose({ reason: "destroyed" }); }
  pushErrorScope() {}
  async popErrorScope() { return fail === "validation" ? { message: "bad shader" } : null; }
  createShaderModule(entry) { return { module: entry }; }
  createBindGroupLayout(entry) { return { group: entry }; }
  createPipelineLayout(entry) { assert.ok(entry.bindGroupLayouts.every(x => x.group)); return { layout: entry }; }
  async createRenderPipelineAsync(entry) { assert.ok(entry.vertex.module.module && entry.layout.layout); log.push("render"); return entry; }
  async createComputePipelineAsync(entry) { assert.ok(entry.compute.module.module); log.push("compute"); return entry; }
}
globalThis.GPUAdapter = class {
  constructor(name, info) { Object.assign(this, { name, info }); }
  async requestDevice() { log.push(`device:${this.name}`); if (fail === "device") throw Error("refused"); return new FakeDevice(this); }
};
// A proxied function reads as native code.
const native = GPUAdapter.prototype.requestDevice = new Proxy(GPUAdapter.prototype.requestDevice, {});
let adapterInfo = info;
const runtime = (descriptor = recorded.device, described = adapterInfo) => async () =>
  new GPUAdapter("runtime", described).requestDevice(descriptor);
const load = async () => recorded;
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

beforeEach(async () => {
  log = []; live = new Set(); fail = undefined; adapterInfo = info;
  GPUAdapter.prototype.requestDevice = native;
  Object.defineProperty(globalThis, "navigator", { configurable: true,
    value: { gpu: { requestAdapter: new Proxy(async () => fail === "adapter" ? null : new GPUAdapter("warm", info), {}) } } });
  warm = await import(`./webgpuWarmup.ts?${next++}`);
});

test("the record belongs to the vendored runtime", () => {
  const { dependencies } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const tarball = readFileSync(new URL(dependencies["@forge3d/web"].replace("file:", ""), root));
  assert.equal(recorded.runtime, createHash("sha256").update(tarball).digest("hex"));
  assert.deepEqual([recorded.render.length, recorded.compute.length], [19, 13]);
});

test("a runtime receives the prepared device once", async () => {
  warm.keepDeviceReady("low-power", load);
  const first = await warm.withPreparedDevice("low-power", runtime());
  assert.equal(first.from, "warm");
  assert.equal(log.filter(x => x === "render" || x === "compute").length, 32);
  assert.equal(GPUAdapter.prototype.requestDevice, native);
  assert.equal((await warm.withPreparedDevice("low-power", runtime())).from, "runtime");
  warm.refillPreparedDevice();
  assert.equal((await warm.withPreparedDevice("low-power", runtime())).from, "warm");
});

test("key order and typed lists don't matter, but values do", async () => {
  const reordered = { ...Object.fromEntries(Object.entries(recorded.device).reverse()),
    requiredFeatures: new Set(recorded.device.requiredFeatures), defaultQueue: undefined };
  warm.keepDeviceReady("low-power", load);
  assert.equal((await warm.withPreparedDevice("low-power", runtime(reordered))).from, "warm");
  warm.refillPreparedDevice();
  const other = { ...recorded.device, requiredFeatures: [] };
  assert.equal((await warm.withPreparedDevice("low-power", runtime(other))).from, "runtime");
  await settle();
  assert.equal([...live].filter(device => device.from === "warm").length, 1, "the unused device is destroyed");
});

test("another adapter or power preference uses the normal path", async () => {
  warm.keepDeviceReady("low-power", load);
  assert.equal((await warm.withPreparedDevice("low-power", runtime(recorded.device, { ...info, device: "second" }))).from, "runtime");
  warm.keepDeviceReady("low-power", load);
  assert.equal((await warm.withPreparedDevice("high-performance", runtime())).from, "runtime");
  await settle();
  assert.ok([...live].every(device => device.from === "runtime"));
});

test("a replaced requestDevice still sees the viewport's request", async () => {
  warm.keepDeviceReady("low-power", load);
  await settle();
  GPUAdapter.prototype.requestDevice = async () => { throw Error("injected"); };
  await assert.rejects(warm.withPreparedDevice("low-power", runtime()), /injected/);
  assert.equal(live.size, 0);
});

for (const fault of ["adapter", "device", "validation"]) test(`a ${fault} failure falls back and stays off`, async () => {
  fail = fault;
  warm.keepDeviceReady("low-power", load);
  await settle();
  assert.equal(live.size, 0);
  fail = undefined; log = [];
  warm.refillPreparedDevice();
  assert.equal((await warm.withPreparedDevice("low-power", runtime())).from, "runtime");
  assert.deepEqual(log, ["device:runtime"]);
});

test("a lost or released device isn't handed over", async () => {
  warm.keepDeviceReady("low-power", load);
  await settle();
  [...live][0].destroy();
  await settle();
  assert.equal((await warm.withPreparedDevice("low-power", runtime())).from, "runtime");
  live.clear();
  warm.refillPreparedDevice();
  warm.keepDeviceReady(undefined);
  await settle();
  assert.equal(live.size, 0);
  warm.refillPreparedDevice();
  await settle();
  assert.equal(live.size, 0);
});

test("a compile that takes too long uses the normal path", async () => {
  FakeDevice.prototype.createRenderPipelineAsync = () => new Promise(() => {});
  warm.keepDeviceReady("low-power", load);
  assert.equal((await warm.withPreparedDevice("low-power", runtime(), 20)).from, "runtime");
  assert.ok([...live].every(device => device.from === "runtime"));
});

test("a failed creation releases the prepared device", async () => {
  warm.keepDeviceReady("low-power", load);
  await settle();
  await assert.rejects(warm.withPreparedDevice("low-power", async () => { throw Error("no canvas"); }), /no canvas/);
  assert.equal(live.size, 0);
  assert.equal(GPUAdapter.prototype.requestDevice, native);
});

test("replaced WebGPU entry points see no warm-up", async () => {
  const replaced = async function () { log.push("replaced"); throw Error("injected"); };
  GPUAdapter.prototype.requestDevice = replaced;
  warm.keepDeviceReady("low-power", load);
  await settle();
  assert.deepEqual(log, []);
  await assert.rejects(warm.withPreparedDevice("low-power", runtime()), /injected/);
  assert.deepEqual(log, ["replaced"]);
  GPUAdapter.prototype.requestDevice = native;
  navigator.gpu.requestAdapter = async () => { log.push("adapter"); return null; };
  warm.keepDeviceReady("low-power", load);
  await settle();
  assert.deepEqual(log, ["replaced"]);
});
