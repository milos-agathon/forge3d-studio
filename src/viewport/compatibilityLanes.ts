import { compatibilityProjection, compatibilityShadowMap, drawCompatibilityFrame, rasterScratch,
  type CompatibilityImage, type CompatibilityPickBuffer, type CompatibilitySurface, type Lighting, type RasterTiming,
  type ShadowSource } from "./compatibilityRaster.ts";
import type { ViewportCamera } from "./viewportState";

/** The Compatibility renderer split over threads. Every thread draws its own
 * interleaved rows into shared planes, so the pixels, depth and pick data are
 * byte-identical to a single-threaded draw. The caller's thread draws too and
 * waits for the rest, which keeps presentation synchronous. */

const claims = 0, finished = 1, failures = 2;
const laneBits = 8;
/** A worker that stops mid-lane must not hang the window. */
const stallMs = 2000;

export interface SharedPlanes {
  width: number;
  height: number;
  colour: Uint8ClampedArray;
  depth: Float64Array;
  picks: CompatibilityPickBuffer;
}

interface SharedScene {
  surfaces: readonly CompatibilitySurface[];
  lighting: Lighting;
  shadows?: ShadowSource;
}

interface FrameRequest {
  kind: "frame";
  epoch: number;
  lanes: number;
  camera: ViewportCamera;
  planes?: SharedPlanes;
  scene?: SharedScene;
  overlays: readonly CompatibilitySurface[];
}

export type LaneRequest = { kind: "start"; control: SharedArrayBuffer } | FrameRequest | { kind: "release" };

export interface LaneWorker {
  postMessage(message: LaneRequest): void;
  terminate(): unknown;
}

export class LaneFailure extends Error {
  constructor(reason: string) {
    super(`Compatibility raster threads stopped: ${reason}`);
    this.name = "LaneFailure";
  }
}

/** Claim the next lane of `epoch`. A worker that wakes late finds a newer epoch
 * and must not draw its stale camera into the current frame. */
function claim(control: Int32Array, epoch: number, lanes: number) {
  for (;;) {
    const current = Atomics.load(control, claims);
    const lane = current & ((1 << laneBits) - 1);
    if (current >>> laneBits !== epoch || lane >= lanes) return -1;
    if (Atomics.compareExchange(control, claims, current, current + 1) === current) return lane;
  }
}

interface Held {
  planes?: SharedPlanes;
  scene?: SharedScene;
  shadows?: ReturnType<typeof compatibilityShadowMap>;
}

function drawLanes(control: Int32Array, held: Held, request: FrameRequest, scratch: ReturnType<typeof rasterScratch>,
  timing?: RasterTiming) {
  for (;;) {
    const lane = claim(control, request.epoch, request.lanes);
    if (lane < 0) return;
    try {
      if (!held.planes || !held.scene) throw new Error("no shared frame");
      const { width, height, colour, depth, picks } = held.planes;
      const surfaces = request.overlays.length ? [...held.scene.surfaces, ...request.overlays] : held.scene.surfaces;
      drawCompatibilityFrame({ width, height, data: colour } as unknown as ImageData, depth, request.camera, surfaces,
        held.scene.lighting, held.shadows, picks, scratch, timing, { index: lane, count: request.lanes });
    } catch {
      Atomics.add(control, failures, 1);
    } finally {
      Atomics.add(control, finished, 1);
    }
  }
}

/** The worker side: one message handler, shared by the browser worker and tests. */
export function laneWorker() {
  const held: Held = {};
  const scratch = rasterScratch();
  let control: Int32Array | undefined;
  return (message: LaneRequest) => {
    if (message.kind === "start") {
      control = new Int32Array(message.control);
    } else if (message.kind === "release") {
      held.planes = held.scene = held.shadows = undefined;
      scratch.trim(0);
    } else if (control) {
      if (message.planes) held.planes = message.planes;
      if (message.scene) {
        held.scene = message.scene;
        held.shadows = message.scene.shadows && compatibilityShadowMap(message.scene.shadows);
      }
      drawLanes(control, held, message, scratch);
    }
  };
}

export interface LaneThreads {
  /** Threads that draw, including the caller's. */
  threads: number;
  /** Resolves once the worker can receive frames. Call `fail` if it stops later. */
  spawn(fail: () => void): Promise<LaneWorker>;
}

export async function startLanePool({ threads, spawn }: LaneThreads, signal: AbortSignal) {
  let epoch = 0, broken = false;
  const started = await Promise.allSettled(Array.from({ length: threads - 1 }, () => spawn(() => { broken = true; })));
  const workers = started.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  const stop = () => { for (const worker of workers.splice(0)) worker.terminate(); };
  if (signal.aborted || workers.length !== threads - 1) {
    stop();
    throw new LaneFailure("a worker did not start");
  }
  const memory = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
  const control = new Int32Array(memory);
  for (const worker of workers) worker.postMessage({ kind: "start", control: memory });
  const held: Held = {};
  return {
    threads,
    get usable() { return !broken && workers.length > 0; },
    draw(camera: ViewportCamera, planes: SharedPlanes, scene: SharedScene, overlays: readonly CompatibilitySurface[],
      scratch: ReturnType<typeof rasterScratch>, timing?: RasterTiming) {
      const lanes = threads;
      epoch = epoch % 0x7fffff + 1;
      const request: FrameRequest = { kind: "frame", epoch, lanes, camera, overlays,
        planes: held.planes === planes ? undefined : planes, scene: held.scene === scene ? undefined : scene };
      if (held.scene !== scene) held.shadows = scene.shadows && compatibilityShadowMap(scene.shadows);
      held.planes = planes;
      held.scene = scene;
      Atomics.store(control, finished, 0);
      Atomics.store(control, failures, 0);
      Atomics.store(control, claims, epoch << laneBits);
      try { for (const worker of workers) worker.postMessage(request); }
      catch (error) {
        broken = true;
        throw new LaneFailure(error instanceof Error ? error.message : String(error));
      }
      drawLanes(control, held, request, scratch, timing);
      const deadline = performance.now() + stallMs;
      for (let spins = 0; Atomics.load(control, finished) < lanes; spins++) {
        if ((spins & 1023) === 1023 && performance.now() > deadline) {
          broken = true;
          throw new LaneFailure("a worker stalled");
        }
      }
      if (Atomics.load(control, failures)) {
        broken = true;
        throw new LaneFailure("a worker could not draw");
      }
      return compatibilityProjection(camera, planes.width, planes.height);
    },
    /** Drop the frame and scene memory every thread holds. */
    release() {
      if (!held.planes && !held.scene) return;
      held.planes = held.scene = held.shadows = undefined;
      for (const worker of workers) worker.postMessage({ kind: "release" });
    },
    dispose() {
      broken = true;
      held.planes = held.scene = held.shadows = undefined;
      stop();
    },
  };
}
export type LanePool = Awaited<ReturnType<typeof startLanePool>>;

/** Threads for this window, or nothing where shared memory or spare cores are
 * missing. Physical cores are what helps, and browsers report logical ones. */
export function browserLanes(logical = navigator.hardwareConcurrency): LaneThreads | undefined {
  const threads = Math.min(12, Math.floor(logical / 2));
  if (!globalThis.crossOriginIsolated || threads < 2) return;
  return { threads, spawn: fail => new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./compatibilityRaster.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = () => resolve(worker);
    worker.onerror = event => {
      worker.terminate();
      fail();
      reject(new Error(event.message || "The raster worker did not load"));
    };
  }) };
}

type Numbers = Float64Array | Float32Array | Uint32Array | Uint8Array | Uint8ClampedArray;
const copies = new WeakMap<ArrayBufferLike, SharedArrayBuffer>();
/** The same values in shared memory. Views over one buffer keep sharing it. */
export function sharedView<T extends Numbers>(view: T): T {
  if (view.buffer instanceof SharedArrayBuffer) return view;
  let memory = copies.get(view.buffer);
  if (!memory) {
    memory = new SharedArrayBuffer(view.buffer.byteLength);
    new Uint8Array(memory).set(new Uint8Array(view.buffer));
    copies.set(view.buffer, memory);
  }
  const View = view.constructor as new (buffer: ArrayBufferLike, offset: number, length: number) => T;
  return new View(memory, view.byteOffset, view.length);
}

const images = new WeakMap<CompatibilityImage, CompatibilityImage>();
/** Parts that reuse one image object must keep reusing one shared image. */
export function sharedImage(image: CompatibilityImage): CompatibilityImage {
  let shared = images.get(image);
  if (!shared) images.set(image, shared = { ...image, data: sharedView(image.data) });
  return shared;
}
