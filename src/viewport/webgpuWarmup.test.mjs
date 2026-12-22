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
  async createRenderPipelineAsync(entry) { assert.ok(entry.vertex.module.module && (entry.layout === "auto" || entry.layout.layout)); log.push("render"); return entry; }
  async createComputePipelineAsync(entry) { assert.ok(entry.compute.module.module); log.push("compute"); return entry; }
}
const compileRender = FakeDevice.prototype.createRenderPipelineAsync;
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
const total = recorded.render.length + recorded.compute.length;
// The terrain waits for every pipeline except the five object pipelines and the pick pipelines.
const terrainCount = total - 5 - recorded.picks.length;
const earlyPicks = recorded.render.filter(p => ["pick-terrain", "pick-resolve"].includes(p.label)).length;
const compiled = () => log.filter(x => x === "render" || x === "compute").length;

beforeEach(async () => {
  log = []; live = new Set(); fail = undefined; adapterInfo = info;
  FakeDevice.prototype.createRenderPipelineAsync = compileRender;
  GPUAdapter.prototype.requestDevice = native;
  Object.defineProperty(globalThis, "navigator", { configurable: true,
    value: { gpu: { requestAdapter: new Proxy(async () => fail === "adapter" ? null : new GPUAdapter("warm", info), {}) } } });
  warm = await import(`./webgpuWarmup.ts?${next++}`);
});

test("every recorded shader module is used by a pipeline", () => {
  const stages = [...recorded.render.flatMap(p => [p.vertex, p.fragment]), ...recorded.compute.map(p => p.compute)];
  const used = new Set(stages.map(stage => stage?.module?.$ref));
  recorded.modules.forEach(({ label }, i) => assert.ok(used.has(`modules:${i}`), `${i} ${label}`));
});

test("the record belongs to the vendored runtime", () => {
  const { dependencies } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const tarball = readFileSync(new URL(dependencies["@forge3d/web"].replace("file:", ""), root));
  assert.equal(recorded.runtime, createHash("sha256").update(tarball).digest("hex"));
  for (const { code, label } of recorded.modules) assert.ok(!code.includes("\r"), label);
  assert.deepEqual([recorded.render.length, recorded.compute.length, recorded.picks.length], [30, 13, 6]);
  for (const label of ["pick-objects","pick-terrain"]) {
    assert.deepEqual(recorded.render.filter((p,i) => p.label === label && recorded.picks.includes("render:" + i))
      .map(p => p.multisample?.count ?? 1).sort(), [1,4]);
  }
});

test("terrain picks start despite held scatter and never gate adoption or objects", async () => {
  const scatter = Promise.withResolvers(), terrainPick = Promise.withResolvers(), started = [];
  FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
    if (entry.label === "scatter-pipeline") await scatter.promise;
    if (["pick-terrain","pick-resolve"].includes(entry.label)) {
      started.push(entry.label);
      await terrainPick.promise;
    }
    return compileRender.call(this,entry);
  };
  try {
    warm.keepDeviceReady("low-power", load);
    const device = await warm.withPreparedDevice("low-power", runtime());
    assert.equal(device.from, "warm");
    assert.deepEqual(started, []);
    warm.startTerrainPicks(device);
    warm.startTerrainPicks(device);
    await settle();
    assert.equal(started.length, earlyPicks);
    scatter.resolve();
    await warm.pendingObjectPipelines(device);
    assert.ok(warm.pendingPickPipelines(device));
    terrainPick.resolve();
    await warm.pendingPickPipelines(device);
  } finally { scatter.resolve(); terrainPick.resolve(); }
});

for (const stuck of ["scatter-pipeline", "pick-terrain"]) {
  test("first terrain click with a never-settling " + stuck, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const mark = "forge3d:warmup:picks-ready";
    performance.clearMarks(mark);
    FakeDevice.prototype.createRenderPipelineAsync = function (entry) {
      if (entry.label === stuck) return new Promise(() => {});
      return compileRender.call(this, entry);
    };
    warm.keepDeviceReady("low-power", load);
    const device = await warm.withPreparedDevice("low-power", runtime());
    assert.equal(device.from, "warm");
    let started = false;
    const click = warm.pendingPickPipelines(device).then(() => { started = true; });
    warm.startTerrainPicks(device);
    await flush();
    if (stuck === "pick-terrain") {
      t.mock.timers.tick(warm.deferredLimitMs - 1);
      await flush();
      assert.equal(started, false);
      t.mock.timers.tick(1);
      await flush();
    } else assert.ok(warm.pendingObjectPipelines(device));
    assert.equal(started, true);
    await click;
    assert.equal(performance.getEntriesByName(mark).length, 0);
  });
}

test("abort releases the pick barrier before an active terrain compile drains", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  const device = new FakeDevice({ name: "warm" });
  device.createRenderPipelineAsync = async entry => {
    if (entry.label === "pick-terrain") {
      started.resolve();
      await held.promise;
    }
    return compileRender.call(device, entry);
  };
  const jobs = warm.compilePipelines(device, recorded);
  await jobs.terrain;
  const barrier = jobs.pickBarrier();
  jobs.firstFrame();
  await started.promise;
  const drain = jobs.abort();
  await barrier;
  assert.ok(jobs.running() > 0);
  held.resolve();
  await drain;
  assert.equal(jobs.running(), 0);
});

test("additional terrain picks queue on four lanes alongside four held objects", async () => {
  const extra = recorded.render.find(p => p.label === "pick-terrain");
  const device = new FakeDevice({ name: "warm" });
  const held = Promise.withResolvers();
  let active = 0, peak = 0, picks = 0;
  device.createRenderPipelineAsync = async entry => {
    if (["pick-terrain", "pick-resolve", "scatter-pipeline"].includes(entry.label)) {
      if (entry.label !== "scatter-pipeline") picks++;
      peak = Math.max(peak, ++active);
      await held.promise;
      active--;
    }
    return entry;
  };
  const jobs = warm.compilePipelines(device, { ...recorded, render: [...recorded.render, extra],
    picks: [...recorded.picks, "render:" + recorded.render.length] });
  try {
    await jobs.terrain;
    assert.equal(picks, 0);
    jobs.firstFrame();
    await settle();
    assert.equal(active, 8);
    assert.equal(picks, 4);
  } finally { held.resolve(); }
  await jobs.picks;
  assert.equal(peak, 8);
  assert.equal(picks, 5);
});

test("a runtime receives the prepared device once", async () => {
  warm.keepDeviceReady("low-power", load);
  const first = await warm.withPreparedDevice("low-power", runtime());
  assert.equal(first.from, "warm");
  warm.startTerrainPicks(first);
  await warm.pendingPickPipelines(first);
  assert.equal(compiled(), total);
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

test("the device is handed over before the object pipelines finish", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const original = compileRender;
  FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
    if (entry.label === "scatter-pipeline") await held;
    return original.call(this, entry);
  };
  try {
    warm.keepDeviceReady("low-power", load);
    const device = await warm.withPreparedDevice("low-power", runtime());
    assert.equal(device.from, "warm");
    // Every pipeline the terrain needs is compiled. The five object pipelines are still compiling.
    assert.equal(compiled(), terrainCount);
    const pending = warm.pendingObjectPipelines(device);
    assert.ok(pending instanceof Promise);
    release();
    await pending;
    warm.startTerrainPicks(device);
    await warm.pendingPickPipelines(device);
    assert.equal(compiled(), total);
    assert.equal(warm.pendingObjectPipelines(device), undefined);
  } finally { FakeDevice.prototype.createRenderPipelineAsync = original; }
});

test("a failed object pipeline settles, and the runtime compiles it itself", async () => {
  const original = compileRender;
  FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
    if (entry.label === "scatter-pipeline") throw Error("compile failed");
    return original.call(this, entry);
  };
  try {
    warm.keepDeviceReady("low-power", load);
    const device = await warm.withPreparedDevice("low-power", runtime());
    assert.equal(device.from, "warm");
    await warm.pendingObjectPipelines(device);
    assert.equal(warm.pendingObjectPipelines(device), undefined);
  } finally { FakeDevice.prototype.createRenderPipelineAsync = original; }
});

test("a device that wasn't prepared has no pending object pipelines", async () => {
  const device = await runtime()();
  assert.equal(warm.pendingObjectPipelines(device), undefined);
  assert.equal(warm.pendingObjectPipelines(undefined), undefined);
});

// One unique non-object pipeline stands in for a recorded pick pipeline.
const pickIndex = recorded.render.findIndex(entry => entry.label === "fs_surface");
const withPicks = async () => ({ ...recorded, picks: [`render:${pickIndex}`] });

test("pick pipelines hold neither the device nor the objects", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const original = compileRender;
  FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
    if (entry.label === "fs_surface") await held;
    return original.call(this, entry);
  };
  try {
    warm.keepDeviceReady("low-power", withPicks);
    const device = await warm.withPreparedDevice("low-power", runtime());
    assert.equal(device.from, "warm");
    await warm.pendingObjectPipelines(device);
    assert.equal(warm.pendingObjectPipelines(device), undefined);
    const picks = warm.pendingPickPipelines(device);
    assert.ok(picks instanceof Promise);
    warm.startTerrainPicks(device);
    release();
    await picks;
    assert.equal(warm.pendingPickPipelines(device), undefined);
    assert.equal(compiled(), total);
  } finally { FakeDevice.prototype.createRenderPipelineAsync = original; }
});

test("pick pipelines start after every object pipeline has started", async () => {
  const started = [], original = compileRender;
  FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
    started.push(entry.label);
    await settle();
    return original.call(this, entry);
  };
  try {
    warm.keepDeviceReady("low-power", withPicks);
    const device = await warm.withPreparedDevice("low-power", runtime());
    warm.startTerrainPicks(device);
    await warm.pendingPickPipelines(device);
    const lastObject = started.lastIndexOf("scatter-pipeline");
    assert.ok(lastObject >= 0 && started.indexOf("fs_surface") > lastObject);
  } finally { FakeDevice.prototype.createRenderPipelineAsync = original; }
});

test("a failed pick pipeline settles, and the runtime compiles it itself", async () => {
  const original = compileRender;
  FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
    if (entry.label === "fs_surface") throw Error("compile failed");
    return original.call(this, entry);
  };
  try {
    warm.keepDeviceReady("low-power", withPicks);
    const device = await warm.withPreparedDevice("low-power", runtime());
    warm.startTerrainPicks(device);
    await warm.pendingPickPipelines(device);
    assert.equal(warm.pendingPickPipelines(device), undefined);
    assert.equal(warm.pendingObjectPipelines(device), undefined);
  } finally { FakeDevice.prototype.createRenderPipelineAsync = original; }
});

test("a failed object pipeline doesn't release the objects while another still compiles", async () => {
  let release, calls = 0;
  const held = new Promise(resolve => { release = resolve; });
  FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
    if (entry.label === "scatter-pipeline") {
      calls++;
      if (calls === 1) throw Error("refused");
      if (calls === 2) await held;
    }
    return compileRender.call(this, entry);
  };
  warm.keepDeviceReady("low-power", load);
  const device = await warm.withPreparedDevice("low-power", runtime());
  const objects = warm.pendingObjectPipelines(device);
  assert.ok(objects instanceof Promise);
  let done = false;
  void objects.then(() => { done = true; });
  await settle();
  assert.equal(done, false);
  release();
  await objects;
  assert.equal(warm.pendingObjectPipelines(device), undefined);
  warm.startTerrainPicks(device);
  await warm.pendingPickPipelines(device);
});

test("a runtime holding the prepared device gets no second one beside it", async () => {
  warm.keepDeviceReady("low-power", load);
  assert.equal((await warm.withPreparedDevice("low-power", runtime())).from, "warm");
  warm.keepDeviceReady("low-power", load);
  await settle();
  assert.equal(log.filter(x => x === "device:warm").length, 1);
  warm.refillPreparedDevice();
  assert.equal((await warm.withPreparedDevice("low-power", runtime())).from, "warm");
  assert.equal(log.filter(x => x === "device:warm").length, 2);
});

test("no second device starts while the prepared one is being handed over", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const original = FakeDevice.prototype.createComputePipelineAsync;
  FakeDevice.prototype.createComputePipelineAsync = async function (entry) { await held; return original.call(this, entry); };
  try {
    warm.keepDeviceReady("low-power", load);
    const handover = warm.withPreparedDevice("low-power", runtime());
    await settle();
    warm.keepDeviceReady("low-power", load);
    await settle();
    release();
    assert.equal((await handover).from, "warm");
    assert.equal(log.filter(x => x === "device:warm").length, 1);
  } finally { FakeDevice.prototype.createComputePipelineAsync = original; }
});

test("a runtime that fails after taking the prepared device lets the warm-up start again", async () => {
  warm.keepDeviceReady("low-power", load);
  await assert.rejects(warm.withPreparedDevice("low-power", async () => {
    const device = await runtime()();
    assert.equal(device.from, "warm");
    device.destroy();
    throw Error("startup allocation refused");
  }), /refused/);
  warm.keepDeviceReady("low-power", load);
  await settle();
  assert.equal(log.filter(x => x === "device:warm").length, 2);
});

test("the adapter starts while the pipeline manifest is still in flight", async () => {
  const started = [];
  const adapter = navigator.gpu.requestAdapter;
  navigator.gpu.requestAdapter = new Proxy(adapter, {
    apply(target, receiver, args) {
      started.push("adapter");
      return Reflect.apply(target, receiver, args);
    },
  });
  const manifest = Promise.withResolvers();
  warm.keepDeviceReady("low-power", () => { started.push("manifest"); return manifest.promise; });
  try {
    assert.deepEqual(started.sort(), ["adapter", "manifest"]);
    assert.deepEqual(log, []);
  } finally {
    manifest.resolve(recorded);
    await settle();
    warm.dropPreparedDevice();
  }
});

test("postfx and expensive terrain variants lead the four terrain lanes", async () => {
  const device = new FakeDevice({ name: "warm" });
  const order = [];
  const gate = Promise.withResolvers();
  device.createComputePipelineAsync = device.createRenderPipelineAsync = async entry => {
    if (entry.label !== "scatter-pipeline") {
      order.push(entry.label);
      await gate.promise;
    }
    return entry;
  };
  const jobs = warm.compilePipelines(device, { ...recorded, render: recorded.render.filter((_, i) => !recorded.picks.includes(`render:${i}`)), picks: [] });
  try {
    await Promise.resolve();
    assert.deepEqual(order, ["postfx:compute", ...Array(3).fill("forge3d-web-terrain-pipeline")]);
  } finally {
    gate.resolve();
    await jobs.terrain;
    await jobs.abort();
  }
  assert.equal(order[4], "forge3d-web-terrain-pipeline");
  assert.ok(order.includes("wgpu::util::TextureBlitter::pipeline"));
  assert.equal(order.length, terrainCount);
});

test("an early runtime request cannot intercept the warm-up's own device request", async () => {
  const wait = Promise.withResolvers();
  navigator.gpu.requestAdapter = new Proxy(() => wait.promise, {});
  warm.keepDeviceReady("low-power", load);
  const opening = warm.withPreparedDevice("low-power", async () => {
    wait.resolve(new GPUAdapter("warm", info));
    await settle();
    return runtime()();
  }, 100);
  assert.equal((await opening).from, "warm");
  assert.deepEqual(log.filter(x => x.startsWith("device:")), ["device:warm"]);
});

for (const power of ["low-power", "high-performance"]) {
  test("a restored session skips bootstrap and idle warm-up on " + power, async () => {
    const session = Promise.withResolvers();
    const request = warm.launcherWarmup(session.promise);
    request(power, load);
    await settle();
    assert.equal(compiled(), 0, "wait for the native snapshot");
    session.resolve([7, { sessionId: 7 }]);
    await settle();
    request(power, load);
    await settle();
    warm.refillPreparedDevice();
    assert.equal((await warm.withPreparedDevice(power, runtime())).from, "runtime");
    assert.equal(compiled(), 0);
  });
}
test("a launcher with a previous generation still prepares a device", async () => {
  const request = warm.launcherWarmup(Promise.resolve([7, null]));
  request("low-power", load);
  await settle();
  request("low-power", load);
  assert.equal((await warm.withPreparedDevice("low-power", runtime())).from, "warm");
  assert.equal(compiled(), total - earlyPicks);
});

const retireTimeout = "forge3d:warmup:retire-timeout";
for (const stuck of [false, true]) {
  test("retirement lets pending compiles drain before destroy, bounded, stuck=" + stuck, async () => {
    const held = Promise.withResolvers();
    FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
      if (entry.label === "fs_surface") await held.promise;
      return compileRender.call(this, entry);
    };
    warm.keepDeviceReady("low-power", withPicks);
    const device = await warm.withPreparedDevice("low-power", runtime());
    await warm.pendingObjectPipelines(device);
    warm.keepDeviceReady(undefined);
    performance.clearMarks(retireTimeout);
    const retired = warm.retireDevice(device, stuck ? 15 : 1000);
    try {
      await settle();
      assert.ok(live.has(device), "destroy must not block presentation on a pending pipeline");
      if (!stuck) held.resolve();
      await retired;
      assert.equal(live.has(device), false);
      const marks = performance.getEntriesByName(retireTimeout);
      assert.equal(marks.length, stuck ? 1 : 0);
      if (stuck) assert.equal(marks[0].detail.running, 1);
    } finally { held.resolve(); }
  });
}

for (const switchTier of [false, true]) {
  test("retirement cancels queued picks and prevents a concurrent spare, tier switch=" + switchTier, async () => {
    const held = Promise.withResolvers();
    FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
      if (entry.label === "scatter-pipeline") await held.promise;
      return compileRender.call(this, entry);
    };
    warm.keepDeviceReady("low-power", load);
    const device = await warm.withPreparedDevice("low-power", runtime());
    const picks = warm.pendingPickPipelines(device);
    assert.ok(picks);
    const retired = warm.retireDevice(device);
    try {
      if (switchTier) warm.keepDeviceReady("high-performance", load);
      else warm.keepDeviceReady(undefined);
      await settle();
      assert.deepEqual([...live], [device]);
    } finally { held.resolve(); }
    await retired;
    await picks;
    if (switchTier) {
      assert.equal((await warm.withPreparedDevice("high-performance", runtime())).from, "warm");
    } else assert.equal(compiled(), terrainCount + 4, "queued object picks must never start");
  });
}

test("a stuck compile cannot hold the next runtime for seconds", async () => {
  performance.clearMarks(retireTimeout);
  const held = Promise.withResolvers();
  FakeDevice.prototype.createRenderPipelineAsync = async function (entry) {
    if (entry.label === "scatter-pipeline") await held.promise;
    return compileRender.call(this, entry);
  };
  warm.keepDeviceReady("low-power", load);
  const device = await warm.withPreparedDevice("low-power", runtime());
  warm.keepDeviceReady(undefined);
  const start = performance.now();
  try {
    await warm.retireDevice(device);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 600);
    const marks = performance.getEntriesByName(retireTimeout);
    assert.equal(marks.length, 1);
    const { waitedMs, running } = marks[0].detail;
    assert.ok(waitedMs >= 390 && waitedMs <= elapsed);
    assert.equal(running, 4, "queued object and pick jobs do not count");
    assert.ok(!live.has(device));
  } finally { held.resolve(); }
});
