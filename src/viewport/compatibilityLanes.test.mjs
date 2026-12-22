import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { laneWorker, sharedImage, sharedView, startLanePool } from "./compatibilityLanes.ts";
import { compatibilityBounds, compatibilityShadows, drawCompatibilityFrame, rasterScratch } from "./compatibilityRaster.ts";
import { mountCompatibilityEditor } from "./compatibilityEditor.ts";
import { resolveBudget } from "../state/performanceProfile.ts";

const I = [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
const lanesUrl = new URL("./compatibilityLanes.ts", import.meta.url).href;
/** The browser worker's two lines, on a Node thread. `mode` injects a fault. */
function thread(mode = "") {
  return fail => new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.url).then(({ laneWorker }) => {
        const receive = laneWorker();
        parentPort.on("message", message => {
          if (message.kind === "frame" && workerData.mode === "scene") message = { ...message, scene: { surfaces: null } };
          if (message.kind === "frame" && workerData.mode === "hold") {
            const until = performance.now() + 60;
            while (performance.now() < until);
          }
          receive(message);
        });
        parentPort.postMessage("ready");
      });`, { eval: true, workerData: { url: lanesUrl, mode }, execArgv: ["--experimental-strip-types", "--no-warnings"] });
    worker.once("message", () => resolve(worker));
    worker.once("error", error => { fail(); reject(error); });
  });
}
const pool = (threads, spawn = thread()) => startLanePool({ threads, spawn }, new AbortController().signal);

function scene() {
  const grid = 24, count = grid * grid;
  const positions = new Float64Array(count * 3), uv = new Float32Array(count * 2), colours = new Float32Array(count * 4);
  const elevations = new Float64Array(count), indices = [];
  for (let row = 0; row < grid; row++) for (let col = 0; col < grid; col++) {
    const at = row * grid + col, x = col / (grid - 1) * 2 - 1, z = row / (grid - 1) * 2 - 1;
    const y = 0.3 * Math.sin(x * 5) * Math.cos(z * 4);
    positions.set([x, y, z], at * 3);
    uv.set([x * 2, z * 1.5], at * 2);
    colours.set([0.5 + x / 2, 0.5 + z / 2, 0.8, 0.4 + y], at * 4);
    elevations[at] = y * 1000;
    if (row < grid - 1 && col < grid - 1) indices.push(at, at + grid, at + 1, at + 1, at + grid, at + grid + 1);
  }
  const data = Uint8Array.from({ length: 32 * 32 * 4 }, (_, i) => i * 37 & 255);
  const texture = { width: 32, height: 32, data, wrapU: "repeat", wrapV: "mirror-repeat" };
  const geometry = { positions, uv, elevations, indices: Uint32Array.from(indices) };
  const raised = Float64Array.from(positions, (value, i) => i % 3 === 1 ? value + 0.25 : value * 0.6);
  return [
    { terrain: true, objectId: "terrain", geometry, material: { colour: [1, 1, 1, 1], texture, doubleSided: true } },
    { objectId: "cutout", geometry: { ...geometry, positions: raised }, material: { colour: [1, 0.8, 0.5, 1], texture, alpha: "mask" } },
    { objectId: "glass", geometry: { ...geometry, colours, positions: raised.map(value => value * 1.1) },
      material: { colour: [0.2, 0.5, 1, 0.6], alpha: "blend", doubleSided: true } },
    { objectId: "outline", geometry: { topology: "lines", positions: Float64Array.of(-1, 0.5, -1, 1, 0.4, 1, 1, 0.2, -1, -1, 0.6, 1) },
      material: { colour: [1, 0.3, 0, 1], unlit: true } },
  ];
}
const sky = { width: 8, height: 4, data: Float32Array.from({ length: 128 }, (_, i) => 0.2 + i % 7 / 5) };
const sun = { direction: [-0.4, -0.8, -0.45].map(value => value / Math.hypot(0.4, 0.8, 0.45)), intensity: 3, color: [1, 0.95, 0.9] };
const lighting = { solid: false, exposure: 1.1, sky, backdrop: sky, backdropIntensity: 1, ambientIntensity: 0.9, sun,
  sunShadows: true, terrainShadows: true, shadowResolution: 256 };
const cameras = [
  { eye: [2.2, 1.3, 1.1], aim: { orbitTarget: [0, 0, 0] }, up: [0, 1, 0], fovYDegrees: 45, near: 0.01, far: 50 },
  { eye: [0.2, 0.35, 0.9], aim: { forward: [-0.1, -0.2, -1] }, up: [0, 1, 0], fovYDegrees: 70, near: 0.3, far: 50 },
  { eye: [0, 3, 0.01], aim: { orbitTarget: [0, 0, 0] }, up: [0, 1, 0], fovYDegrees: 50, near: 0.05, far: 3.1 },
];
function planes(width, height, Memory = SharedArrayBuffer) {
  const count = width * height;
  return { width, height, colour: new Uint8ClampedArray(new Memory(count * 4)), depth: new Float64Array(new Memory(count * 8)),
    picks: { owners: new Uint32Array(new Memory(count * 4)), inverseDepth: new Float64Array(new Memory(count * 8)),
      elevation: new Float64Array(new Memory(count * 8)) } };
}
const contents = ({ colour, depth, picks }) => [colour, depth, picks.owners, picks.inverseDepth, picks.elevation]
  .map(view => Buffer.from(view.buffer, view.byteOffset, view.byteLength));
const same = (a, b) => contents(a).every((plane, i) => plane.equals(contents(b)[i]));
function prepare() {
  const surfaces = scene();
  const shadows = compatibilityShadows(surfaces, compatibilityBounds(surfaces), lighting);
  return { surfaces, shadows, shared: { surfaces, lighting, shadows: shadows.source } };
}
function whole(camera, width, height, { surfaces, shadows }) {
  const out = planes(width, height, ArrayBuffer);
  drawCompatibilityFrame({ width, height, data: out.colour }, out.depth, camera, surfaces, lighting, shadows, out.picks);
  return out;
}

test("every lane count draws the same bytes as one thread, over stale planes and in any order", () => {
  const input = prepare();
  for (const camera of cameras) for (const [width, height] of [[160, 101], [97, 64], [3, 2], [1, 1]]) {
    const expected = whole(camera, width, height, input);
    for (const count of [1, 2, 5, 12]) {
      const actual = planes(width, height, ArrayBuffer);
      for (const view of [actual.colour, actual.depth, ...Object.values(actual.picks)]) view.fill(7);
      for (let index = count - 1; index >= 0; index--) drawCompatibilityFrame({ width, height, data: actual.colour },
        actual.depth, camera, input.surfaces, lighting, input.shadows, actual.picks, rasterScratch(), undefined, { index, count });
      assert.ok(same(expected, actual), `${count} lanes at ${width}×${height}`);
    }
  }
});

test("threads match one thread while the camera, size, scene and selection change", async () => {
  const threads = await pool(4), scratch = rasterScratch();
  try {
    const input = prepare(), other = { ...input, surfaces: input.surfaces.slice(0, 2) };
    other.shared = { ...input.shared, surfaces: other.surfaces };
    const held = new Map();
    for (let frame = 0; frame < 60; frame++) {
      const camera = { ...cameras[frame % 3], fovYDegrees: 40 + frame % 11 };
      const [width, height] = frame % 20 < 10 ? [320, 203] : [200, 120];
      const { surfaces, shadows, shared } = frame % 14 < 9 ? input : other;
      const overlays = frame % 5 ? [] : [{ ...input.surfaces[3], objectId: "selected" }];
      const target = held.get(width) ?? held.set(width, planes(width, height)).get(width);
      const projection = threads.draw(camera, target, shared, overlays, scratch);
      const expected = whole(camera, width, height, { surfaces: [...surfaces, ...overlays], shadows });
      assert.ok(same(expected, target), `frame ${frame}`);
      assert.equal(projection.focal, height / (2 * Math.tan(camera.fovYDegrees * Math.PI / 360)));
      if (frame === 30) threads.release();
    }
    assert.ok(threads.usable);
  } finally { threads.dispose(); }
  assert.equal(threads.usable, false);
});

test("a thread that wakes after its frame finished cannot draw into a later one", () => {
  const input = prepare(), control = new Int32Array(new SharedArrayBuffer(12)), receive = laneWorker();
  receive({ kind: "start", control: control.buffer });
  const target = planes(64, 48);
  const stale = { kind: "frame", epoch: 4, lanes: 3, camera: cameras[0], overlays: [], planes: target, scene: input.shared };
  control[0] = 5 << 8; // Frame 5 is current and none of its lanes are claimed.
  receive(stale);
  assert.deepEqual([...control], [5 << 8, 0, 0]);
  assert.ok(target.depth.every(value => value === 0));
  receive({ ...stale, epoch: 5 });
  assert.deepEqual([...control], [5 << 8 | 3, 3, 0]);
  assert.ok(same(whole(cameras[0], 64, 48, input), target));
});

test("a thread that cannot draw ends the pool instead of publishing a partial frame", async () => {
  const threads = await pool(3, thread("scene")), input = prepare();
  let failure;
  // The calling thread may claim every lane before a worker wakes.
  for (let frame = 0; frame < 200 && !failure; frame++) {
    try { threads.draw(cameras[0], planes(640, 400), input.shared, [], rasterScratch()); }
    catch (error) { failure = error; }
  }
  assert.equal(failure?.name, "LaneFailure");
  assert.equal(threads.usable, false);
  threads.dispose();
});

test("a pool does not start short of threads or after its owner is gone", async () => {
  let stopped = 0, started = 0;
  const worker = () => Promise.resolve({ postMessage() {}, terminate() { stopped++; } });
  await assert.rejects(pool(4, () => ++started === 2 ? Promise.reject(new Error("blocked")) : worker()), /did not start/);
  assert.equal(stopped, 2);
  const owner = new AbortController();
  const late = startLanePool({ threads: 3, spawn: worker }, owner.signal);
  owner.abort();
  await assert.rejects(late, /did not start/);
  assert.equal(stopped, 4);
});

test("shared copies keep values, offsets and reuse", () => {
  const memory = Float32Array.from({ length: 12 }, (_, i) => i / 3), part = memory.subarray(4, 9);
  const all = sharedView(memory), some = sharedView(part);
  assert.deepEqual([...some], [...part]);
  assert.ok(all.buffer instanceof SharedArrayBuffer && all.buffer === some.buffer);
  assert.equal(sharedView(all), all);
  const image = { width: 1, height: 1, data: Uint8Array.of(1, 2, 3, 4), wrapU: "repeat" };
  assert.equal(sharedImage(image), sharedImage(image));
  assert.deepEqual({ ...sharedImage(image), data: [...sharedImage(image).data] }, { ...image, data: [1, 2, 3, 4] });
});

const size = { width: 800, height: 500, cssWidth: 800, cssHeight: 500, pixelRatio: 1 };
function editor(lanes) {
  let shown, wake;
  const context = {
    createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData(image) { shown = image.data.slice(); },
  };
  const canvas = { setAttribute() {}, getContext: () => context, remove() {}, dataset: {} };
  const heights = Array.from({ length: 48 * 48 }, (_, i) => 500 + 90 * Math.sin(i / 37) + i % 48);
  const terrain = { id: "terrain", visible: true, kind: { type: "terrain" } };
  const mesh = { id: "mesh", visible: true, kind: { type: "mesh", source: { type: "primitive", primitive: { type: "plane" } },
    material: { baseColor: [1, 0.2, 0.1] } } };
  const frame = { projectId: "P", projectGeneration: 1, camera: cameras[0], dimensions: size, objects: [terrain, mesh], assets: [],
    terrains: new Map([["terrain", { zScale: 1, preview: { resolution: 48, heights, minElevation: 410, maxElevation: 640,
      spanXz: [5000, 5000] } }]]),
    settings: { mode: "textured", exposure: 1, iblIntensity: 1, sunShadows: true, terrainSunShadows: true, shadowResolution: 256 } };
  const model = { current: frame };
  const mounted = mountCompatibilityEditor({ container: { ownerDocument: { createElement: () => canvas }, prepend() {} }, model, sky,
    budget: resolveBudget("high"), readPrimitive: () => ({ positions: Float64Array.of(-1, 0.4, 0, 1, 0.4, 0, 0, 1, 0) }),
    worldMatrix: () => I, previewSun: () => sun, invalidate() { wake?.(); }, lanes });
  return { mounted, show(camera, selection = []) {
    const next = { ...frame, camera };
    model.current = next;
    assert.ok(mounted.present({ frame: next, selection, failedTerrains: new Map() }).ready);
    const picks = [];
    for (let y = 5; y < 500; y += 45) for (let x = 5; x < 800; x += 45) picks.push(mounted.pick(next, [x, y], 1));
    return { pixels: shown, picks };
  } };
}

test("the editor shows and picks the same frame with threads, without them and after they fail", async () => {
  const requests = [];
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  let running = 0, workers = [];
  const spawn = fail => thread()(fail).then(worker => {
    workers.push(worker);
    if (++running === 3) ready();
    return { terminate: () => worker.terminate(), postMessage(message) { requests.push(message.kind); worker.postMessage(message); } };
  });
  const plain = editor(), threaded = editor({ threads: 4, spawn });
  await started;
  await new Promise(resolve => setImmediate(resolve));
  for (let step = 0; step < 12; step++) {
    const camera = { ...cameras[0], eye: [2.2 + step / 10, 1.3, 1.1] }, selection = step % 3 ? [] : ["mesh"];
    const expected = plain.show(camera, selection), actual = threaded.show(camera, selection);
    assert.ok(Buffer.from(expected.pixels.buffer).equals(Buffer.from(actual.pixels.buffer)), `frame ${step}`);
    assert.deepEqual(actual.picks, expected.picks);
  }
  assert.equal(requests.filter(kind => kind === "frame").length, 12 * 3);
  // Stop the threads. The next frame waits for nothing and is complete.
  await Promise.all(workers.map(worker => worker.terminate()));
  for (let step = 0; step < 3; step++) {
    const camera = { ...cameras[0], eye: [1.9, 1.3, 1.1 + step / 10] };
    const expected = plain.show(camera), actual = threaded.show(camera);
    assert.ok(Buffer.from(expected.pixels.buffer).equals(Buffer.from(actual.pixels.buffer)), `frame ${step} after a stop`);
    assert.deepEqual(actual.picks, expected.picks);
  }
  threaded.mounted.dispose();
  plain.mounted.dispose();
  assert.equal(threaded.mounted.memory().retained, 0);
});

test("a stalled thread costs one bounded wait, then the editor draws alone", async () => {
  let ready, running = 0;
  const started = new Promise(resolve => { ready = resolve; });
  // This worker claims a lane and never finishes it.
  const spawn = () => {
    let control;
    if (++running === 2) ready();
    return Promise.resolve({ terminate() {}, postMessage(message) {
      if (message.kind === "start") control = new Int32Array(message.control);
      else if (message.kind === "frame") Atomics.add(control, 0, 1);
    } });
  };
  const plain = editor(), stalled = editor({ threads: 3, spawn });
  await started;
  await new Promise(resolve => setImmediate(resolve));
  const before = performance.now();
  const expected = plain.show(cameras[0]), actual = stalled.show(cameras[0]);
  assert.ok(performance.now() - before > 1900);
  assert.ok(Buffer.from(expected.pixels.buffer).equals(Buffer.from(actual.pixels.buffer)));
  const again = performance.now();
  stalled.show(cameras[1]);
  assert.ok(performance.now() - again < 1500);
  stalled.mounted.dispose();
  plain.mounted.dispose();
});
