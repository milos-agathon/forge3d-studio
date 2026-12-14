// WebGPU BRDF ownership on the embedded production renderer.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const frameId = "rev3-ibl-lifetime";
const iblTags = [0, 1, 14];
const hex = /^[0-9a-f]{64}$/;

async function packagedAssets(origin) {
  if (location.href !== "about:srcdoc" || origin !== new URL(document.baseURI).origin ||
      !isSecureContext || document.body.childElementCount) {
    throw Error("Expected an empty, secure packaged test frame");
  }
  const hashes = {};
  for (const name of ["index.js", "forge3d_web.js", "forge3d_web_bg.wasm"]) {
    const url = new URL("/forge3d-web/" + name, origin);
    const response = await fetch(url, { redirect: "error", cache: "no-store" });
    if (!response.ok || response.url !== url.href) throw Error("Missing packaged WebView asset " + name);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await response.arrayBuffer()));
    hashes[name] = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  }
  return hashes;
}

async function installIblHarness(origin) {
  const moduleUrl = new URL("/forge3d-web/index.js", origin);
  const { Forge3DRuntime, ImageBasedLighting } = await import(moduleUrl.href);
  const width = 240;
  const height = 160;
  const skyWidth = 8;
  const skyHeight = 4;
  const sky = new Float32Array(skyWidth * skyHeight * 4);
  for (let i = 0; i < sky.length; i += 4) {
    sky[i] = 0.3 + i / sky.length;
    sky[i + 1] = 0.6;
    sky[i + 2] = 0.8;
    sky[i + 3] = 1;
  }
  const ibl = await ImageBasedLighting.fromLinear({ width: skyWidth, height: skyHeight, data: sky },
    { quality: "low", intensity: 1 });
  const snapshot = ibl.snapshot();
  if (ibl.prepared || snapshot.prepared || snapshot.report.effectiveMode !== "runtime-precompute") {
    throw Error("The fixture must exercise the native BRDF computation");
  }
  const records = [];
  const failures = [];
  const unsafe = [];
  const history = [];
  const devices = new WeakMap();
  const live = new Set();
  const textureMethod = Object.getOwnPropertyDescriptor(GPUDevice.prototype, "createTexture");
  const createTexture = textureMethod.value;
  const onError = event => unsafe.push({ type: event.type });
  addEventListener("error", onError);
  addEventListener("unhandledrejection", onError);
  GPUDevice.prototype.createTexture = function (...args) {
    const texture = createTexture.apply(this, args);
    const record = devices.get(this);
    if (record && args[0]?.label === "forge3d-ibl-brdf-lut") {
      record.luts.push(new WeakRef(texture));
      record.lutSizes.push([texture.width, texture.height]);
    }
    return texture;
  };

  function makeCanvas(w, h) {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    document.body.appendChild(canvas);
    return canvas;
  }

  async function create(enabled) {
    const canvas = makeCanvas(width, height);
    let runtime, context, device;
    try {
      runtime = await Forge3DRuntime.create(canvas, {
        width, height, devicePixelRatio: 1, memoryBudgetBytes: 384 * 1024 * 1024, powerPreference: "high-performance",
      });
      context = canvas.getContext("webgpu");
      device = context?.getConfiguration()?.device;
      if (!device) throw Error("Missing real WebGPU device on the fixture canvas");
    } catch (error) {
      try { runtime?.dispose(); }
      finally {
        try { context?.unconfigure(); }
        finally { device?.destroy(); canvas.remove(); }
      }
      throw error;
    }
    const record = { tag: records.length, created: performance.now(), ibl: enabled, runtime: new WeakRef(runtime),
      device: new WeakRef(device), luts: [], lutSizes: [], draws: [] };
    records.push(record);
    devices.set(device, record);
    const onUncaptured = event => unsafe.push({ type: "gpu-error", tag: record.tag, name: event.error.name });
    const owner = { canvas, runtime, device, context, record, onUncaptured };
    live.add(owner);
    device.addEventListener("uncapturederror", onUncaptured);
    void device.lost.then(message => {
      record.lost = performance.now();
      record.reason = message.reason;
    });
    runtime.setCamera({ position: [8, 14, 24], target: [8, 0, 8], up: [0, 1, 0], fovYDegrees: 45, near: .05, far: 1000 });
    runtime.setTerrain({ width: 17, height: 17, heights: Float32Array.from({ length: 17 * 17 }, (_, i) => Math.sin(i * .1)) });
    const ready = runtime.getCapabilities();
    if (ready.deviceState !== "ready" || ready.isFallbackAdapter === true) throw Error("A real ready WebGPU runtime is required");
    if (enabled) {
      record.iblBeforeBytes = runtime.getMemoryReport().currentBytes;
      runtime.setIbl(snapshot);
      record.iblAfterBytes = runtime.getMemoryReport().currentBytes;
      await device.queue.onSubmittedWorkDone();
    }
    return owner;
  }

  async function draw(owner, phase, readback = false) {
    const { runtime, device, record } = owner;
    const rendered = runtime.render();
    await device.queue.onSubmittedWorkDone();
    const event = { phase, rendered, state: runtime.getCapabilities().deviceState };
    if (readback) {
      const pixels = await runtime.readRgba();
      event.bytes = pixels.length;
      event.values = new Set(pixels).size;
      event.sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pixels)),
        byte => byte.toString(16).padStart(2, "0")).join("");
    }
    record.draws.push(event);
    return event;
  }

  async function release(owner) {
    const { runtime, device, context, canvas, record, onUncaptured } = owner;
    try {
      await device.queue.onSubmittedWorkDone();
      // Do not disable IBL before dispose. That clears the singleton in the old runtime.
      runtime.dispose();
      record.failure = "";
    } catch (error) {
      record.failure = error?.name ?? "Error";
      failures.push({ tag: record.tag, name: record.failure });
      throw error;
    } finally {
      record.released = performance.now();
      record.disposed = runtime.disposed;
      device.removeEventListener("uncapturederror", onUncaptured);
      try {
        try { context.unconfigure(); }
        finally { device.destroy(); canvas.remove(); }
        record.reason = (await device.lost).reason;
      } finally { live.delete(owner); }
    }
  }

  async function sharedCanvasDraw(owner, context) {
    const { device } = owner;
    device.pushErrorScope("validation");
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(),
      clearValue: [0.2, 0.35, 0.5, 1], loadOp: "clear", storeOp: "store" }] });
    pass.end();
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    const error = await device.popErrorScope();
    return { sameDevice: context.getConfiguration().device === device, submitted: true, validationError: error?.name ?? null };
  }

  async function pair() {
    const a = await create(true);
    const b = await create(true);
    const differentDevices = a.device !== b.device;
    await draw(a, "A-initial");
    const before = await draw(b, "B-before-dispose-A", true);
    const auxiliaryCanvas = makeCanvas(8, 8);
    const auxiliary = auxiliaryCanvas.getContext("webgpu");
    auxiliary.configure({ device: b.device, format: navigator.gpu.getPreferredCanvasFormat() });
    let sharedBefore;
    let sharedAfter;
    let after;
    try {
      sharedBefore = await sharedCanvasDraw(b, auxiliary);
      await release(a);
      after = await draw(b, "B-after-dispose-A", true);
      sharedAfter = await sharedCanvasDraw(b, auxiliary);
    } finally {
      auxiliary.unconfigure();
      auxiliaryCanvas.remove();
    }
    await release(b);
    history.push({ differentDevices, before, after, sharedBefore, sharedAfter, a: a.record.tag, b: b.record.tag,
      sourceHash: snapshot.source.sourceHash });
    return history[0];
  }

  async function cycle(index) {
    if (records.length !== index || index < 2 || index > 14) throw Error("Unexpected lifetime generation order");
    const entry = await create(index === 14);
    await draw(entry, `cycle-${index}`);
    await release(entry);
    return { tag: entry.record.tag, disposed: entry.record.disposed, reason: entry.record.reason,
      ibl: entry.record.ibl, lutSizes: entry.record.lutSizes };
  }

  globalThis.__rev3Ibl = {
    pair, cycle,
    snapshot() {
      return { records: records.map(({ runtime, device, luts, ...entry }) => ({ ...entry,
        runtimeReachable: !!runtime.deref(), deviceReachable: !!device.deref(), lutReachable: luts.map(lut => !!lut.deref()) })),
        failures: [...failures], unsafe: [...unsafe], history: [...history] };
    },
    async cleanup() {
      const remaining = live.size;
      const errors = [];
      try {
        for (const owner of live) {
          try { await release(owner); }
          catch (error) { errors.push(error?.name ?? "Error"); }
        }
      } finally {
        Object.defineProperty(GPUDevice.prototype, "createTexture", textureMethod);
        removeEventListener("error", onError);
        removeEventListener("unhandledrejection", onError);
        delete globalThis.__rev3Ibl;
      }
      return { remaining, errors };
    },
  };
  return { width, height, sourceHash: snapshot.source.sourceHash, effect: snapshot.report.effectiveMode };
}

export function verifyLifetime(before, settled, gc) {
  assert.deepEqual(gc, [{ collection: 1, waitMs: 500 }, { collection: 2, waitMs: 500 }]);
  assert.deepEqual(before.unsafe, []);
  assert.deepEqual(settled.unsafe, []);
  assert.equal(settled.failures.length, settled.records.filter(entry => entry.failure).length);
  assert.equal(before.records.length, 15);
  assert.equal(settled.records.length, 15);
  assert.deepEqual(settled.records.map(entry => entry.tag), Array.from({ length: 15 }, (_, i) => i));
  assert.deepEqual(settled.records.filter(entry => entry.ibl).map(entry => entry.tag), iblTags);
  assert.deepEqual(settled.records.map(entry => entry.created), before.records.map(entry => entry.created));
  assert.ok(settled.records.every(entry => entry.created <= entry.released
    && entry.created <= entry.lost && entry.disposed && entry.reason === "destroyed"));
  assert.ok(settled.records.every(entry => entry.draws.length > 0
    && entry.draws.every(draw => draw.rendered === true && draw.state === "ready")));
  for (const entry of settled.records) {
    assert.equal(entry.lutReachable.length, entry.lutSizes.length);
    if (entry.ibl) {
      assert.ok(entry.iblAfterBytes > entry.iblBeforeBytes);
      assert.deepEqual(entry.lutSizes, [[512, 512]], `Expected real BRDF computation for tag ${entry.tag}`);
    } else {
      assert.deepEqual(entry.lutSizes, []);
    }
  }
  const [pair] = settled.history;
  assert.equal(settled.history.length, 1);
  assert.deepEqual([pair.a, pair.b, pair.differentDevices], [0, 1, true]);
  assert.deepEqual([pair.before.phase, pair.after.phase], ["B-before-dispose-A", "B-after-dispose-A"]);
  for (const readback of [pair.before, pair.after]) {
    assert.equal(readback.bytes, 240 * 160 * 4);
    assert.ok(readback.values > 1, "B readback did not contain scene pixels");
    assert.match(readback.sha256, hex);
  }
  assert.equal(pair.before.sha256, pair.after.sha256, "Disposing A changed B's uninterrupted scene");
  for (const state of [pair.sharedBefore, pair.sharedAfter]) {
    assert.deepEqual(state, { sameDevice: true, submitted: true, validationError: null });
  }
  assert.deepEqual(settled.records.filter(entry => entry.runtimeReachable).map(entry => entry.tag), []);
  assert.deepEqual(settled.records.filter(entry => entry.deviceReachable || entry.lutReachable.some(Boolean))
    .map(entry => ({ tag: entry.tag, device: entry.deviceReachable, lut: entry.lutReachable })), []);
  assert.deepEqual(settled.failures, []);
}


async function isolatedFrame(c, ev) {
  const contexts = new Map();
  const event = "Runtime.executionContextCreated";
  const previous = c.listeners.get(event);
  c.on(event, (message, sessionId) => {
    previous?.(message, sessionId);
    const context = message.context;
    if (context.auxData?.isDefault) contexts.set(context.auxData.frameId, context.id);
  });
  const inject = `new Promise(resolve => {
    const frame = document.createElement("iframe");
    frame.id = ${JSON.stringify(frameId)};
    if (document.getElementById(frame.id)) throw Error("IBL frame already exists");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;inset:0;width:650px;height:340px;z-index:10000;border:0;pointer-events:none";
    frame.addEventListener("load", () => resolve(true), { once: true });
    frame.srcdoc = "<!doctype html><meta charset=utf-8><title>IBL retirement fixture</title><body></body>";
    document.body.append(frame);
  })`;
  try {
    await c.send("Runtime.enable");
    await c.send("Page.enable");
    const baseline = (await c.send("Page.getFrameTree")).frameTree.childFrames ?? [];
    const baselineIds = new Set(baseline.map(({frame}) => frame.id));
    await ev(inject);
    const children = (await c.send("Page.getFrameTree")).frameTree.childFrames ?? [];
    const added = children.filter(({frame}) => !baselineIds.has(frame.id));
    assert.equal(added.length, 1, "Expected one new IBL frame");
    const [frame] = added;
    assert.equal(frame.frame.url, "about:srcdoc");
    const contextId = contexts.get(frame.frame.id);
    assert.ok(contextId, "No default CDP realm for the isolated child");
    return async expression => {
      const result = await c.send("Runtime.evaluate", { contextId, expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? "IBL fixture evaluation failed");
      return result.result.value;
    };
  } finally {
    if (previous) c.on(event, previous);
    else c.listeners.delete(event);
  }
}

export async function verifyIblCache({c, ev, state, ui, data}, sleep = delay) {
  const proof = { mode: "packaged-default", edition: data.edition, exeSha256: data.exeSha256, gc: [], cycles: [], passed: false };
  let run;
  let frameRequested = false;
  let failure;
  try {
    assert.equal(data.dev, false);
    assert.match(proof.exeSha256, hex);
    const origin = new URL(c.page.url).origin;
    assert.ok(["http://tauri.localhost", "https://tauri.localhost"].includes(origin));
    assert.equal(await state(), null, "Run before creating the Studio project");
    assert.equal(await ev("!!document.querySelector('.viewport-canvas--terrain')"), false);
    frameRequested = true;
    run = await isolatedFrame(c, ev);
    const location = JSON.stringify(origin);
    proof.packaged = await run(`(${packagedAssets})(${location})`);
    for (const name of ["index.js", "forge3d_web.js", "forge3d_web_bg.wasm"]) assert.match(proof.packaged[name], hex);
    proof.fixture = await run(`(${installIblHarness})(${location})`);
    assert.equal(proof.fixture.effect, "runtime-precompute");
    assert.deepEqual([proof.fixture.width, proof.fixture.height], [240, 160]);
    assert.match(proof.fixture.sourceHash, hex);
    proof.pair = await run("__rev3Ibl.pair()");
    for (let tag = 2; tag < 15; tag++) proof.cycles.push(await run(`__rev3Ibl.cycle(${tag})`));
    proof.beforeCollection = await run("__rev3Ibl.snapshot()");
    for (let collection = 1; collection <= 2; collection++) {
      await c.send("HeapProfiler.collectGarbage");
      await sleep(500);
      proof.gc.push({ collection, waitMs: 500 });
    }
    proof.settled = await run("__rev3Ibl.snapshot()");
    verifyLifetime(proof.beforeCollection, proof.settled, proof.gc);
    assert.deepEqual(proof.pair, proof.settled.history[0]);
    assert.equal(proof.pair.sourceHash, proof.fixture.sourceHash);
  } catch (error) {
    failure = error;
    proof.error = String(error);
  }
  try {
    if (run) {
      proof.cleanup = await run("globalThis.__rev3Ibl?.cleanup()");
      if (proof.fixture) assert.deepEqual(proof.cleanup, { remaining: 0, errors: [] });
    }
  } catch (error) {
    failure ??= error;
    proof.cleanupError = String(error);
  } finally {
    try {
      if (frameRequested) {
        proof.frameRemoved = await ev(`(() => {
          document.getElementById(${JSON.stringify(frameId)})?.remove();
          return !document.getElementById(${JSON.stringify(frameId)});
        })()`);
        assert.equal(proof.frameRemoved, true);
        assert.equal(await state(), null);
      }
    } catch (error) {
      failure ??= error;
      proof.frameError = String(error);
    }
  }
  proof.passed = !failure;
  data.iblLifetime = { artifact: "ibl-lifetime.json", passed: proof.passed };
  await ui.write("ibl-lifetime", proof);
  await ui.record("ibl-lifetime", { ...data.iblLifetime, owners: proof.settled?.records.length ?? 0, iblTags });
  if (failure) throw failure;
}
