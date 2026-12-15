/** Byte counts are for Studio's own allocations. Process and device memory
 * measurements are separate. A runtime report may increase this reservation,
 * but it cannot remove an unreported attachment or the resize overlap. */
export const ecoFrameBudget = {
  limit: 384 * 1024 ** 2,
  fixedReserve: 64 * 1024 ** 2,
  textureReserve: Math.ceil(4 * 1024 ** 2 * 4 * 4 / 3),
  bytesPerPixel: 96 + 8 + 20,
  generations: 2,
} as const;

export function ecoFrameBytes(pixels: number) {
  const b = ecoFrameBudget;
  return b.fixedReserve + b.textureReserve + pixels * b.bytesPerPixel * b.generations;
}

export const ecoMaxPixels = Math.floor(
  (ecoFrameBudget.limit - ecoFrameBytes(0)) /
  (ecoFrameBudget.bytesPerPixel * ecoFrameBudget.generations),
);

type Size = { width: number; height: number };
export function drapeMemory(source?: {
  levels: ReadonlyMap<number, {image?: {data: ArrayBufferView}}>;
  transferBytes?: number;
}) {
  const backing = new Set<ArrayBufferLike>();
  for (const {image} of source?.levels.values() ?? []) if (image) backing.add(image.data.buffer);
  return {cached: [...backing].reduce((sum, buffer) => sum + buffer.byteLength, 0), transfer: source?.transferBytes ?? 0};
}

/** Check the fixed PNG signature and IHDR before allocating decoded pixels.
 * The native drape producer uses the longer edge as the active tier limit. */
export function checkDrapeHeader(base64: string, limit: number) {
  let header: string;
  try { header = atob(base64.slice(0, 32)); }
  catch { throw new Error("Invalid imagery PNG header"); }
  const view = new DataView(Uint8Array.from(header, c => c.charCodeAt(0)).buffer);
  if (view.byteLength !== 24 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) {
    throw new Error("Invalid imagery PNG header");
  }
  const width = view.getUint32(16), height = view.getUint32(20);
  if (!width || !height || Math.max(width, height) > limit) {
    throw new Error("Imagery exceeded the active preview limit");
  }
}

type Limits = { eco: boolean; runtimeBytes: number; drape: number };
export interface Footprint { attachments: number; staging: number; readback: number; cpu: number }
export interface FrameConstraints {
  webGpu?: boolean;
  /** Requested edge for a single PCF/PCSS replacement map. Unknown keeps the 4096² bound. */
  shadowResolution?: number;
  previousGeneration?: number;
  texture?: number;
  pixels?: number;
  retained?: Footprint;
  extraBytes?: number;
  deviceBytes?: number;
}

function bytes(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid allocation byte count");
  return value;
}

export function runtimeFootprint(report: { currentBytes: number; categories: { staging: number; readback: number } },
  other: { depth: number; map: number; cpu: number }): Footprint {
  const staging = bytes(report.categories.staging ?? 0);
  const readback = bytes(report.categories.readback ?? 0);
  return {
    attachments: Math.max(0, bytes(report.currentBytes) - staging - readback) + bytes(other.depth) + bytes(other.map),
    staging, readback, cpu: bytes(other.cpu),
  };
}

export function frameLedger({width,height}: Size, budget: Limits, limits: FrameConstraints = {}) {
  const pixels = bytes(width * height);
  const textures = Math.ceil(4 * budget.drape ** 2 * 4 * 4/3);
  // The pinned W12 facade allocates a 4096² depth map plus ~10.5 MB
  // of IBL and fixed textures. Keep room for buffers too. The ready terrain
  // packet with the depth mip chain requires 191.33 B/px, versus 86 B/px
  // for the initial empty surface. Never use the empty cost for a resize.
  const gpu = !!limits.webGpu;
  const fixed = ecoFrameBudget.fixedReserve + (gpu ? 12 * 1024**2 : 0);
  const reserve = fixed + textures;
  const row = Math.ceil(4 * width / 256) * 256;
  const attachments = pixels * (gpu ? 192 : 96);
  const staging = row * height;
  const readback = row * height;
  const cpu = pixels * 20;
  const generation = attachments + staging + readback + cpu;
  const held = limits.retained;
  const live = held ? bytes(held.attachments) + bytes(held.staging) + bytes(held.readback) + bytes(held.cpu) : 0;
  const previous = bytes(limits.previousGeneration ?? 0);
  // Count the shared fixed allocations once. During replacement the entire
  // live report, including any larger scene, must also fit with the new size.
  const overlap = Math.max(budget.eco ? generation : 0, previous, gpu ? live - fixed : live);
  const resize = reserve + generation + overlap;
  // API-level traces also see startup overlap while W12 builds its first
  // terrain packet. Both shadow maps and 357.33 B/px can be live together.
  // Reserve the entire old 4096² depth map even on a downsize. W12
  // creates one depth32float layer for the replacement when cascades are
  // disabled. Both supported filters use depth only. Never reduce the
  // four-drape reserve, the two-generation floor or the staging allowance.
  const edge = limits.shadowResolution;
  const replacement = budget.eco && edge !== undefined && [256, 512, 1024, 2048, 4096].includes(edge)
    ? edge * edge * 4 : ecoFrameBudget.fixedReserve;
  const startup = gpu ? reserve + replacement + pixels * 358 + staging + readback + cpu : 0;
  const total = bytes(Math.max(resize, startup) + bytes(limits.extraBytes ?? 0));
  const admitted = total <= bytes(budget.runtimeBytes) &&
    (limits.deviceBytes === undefined || attachments + staging + readback <= bytes(limits.deviceBytes));
  return { reserve, attachments, staging, readback, cpu, generation, overlap, total, admitted,
    shared:gpu ? fixed : 0, startup, resize };
}

/** Before resize, total covers the measured live runtime and the replacement
 * targets. Afterwards the same runtime still owns the meshes, shadows, IBL,
 * etc. Count its new report plus the retired size-dependent targets. Adding
 * the entire previous runtime again would reserve two copies of shared data.
 * Keep the greater of both high-water values and the Eco two-frame floor. */
export function measuredFramePeak(ledger: ReturnType<typeof frameLedger>, actual: Footprint,
  previousGeneration: number, budget: Limits) {
  const committed = Math.max(ledger.attachments, bytes(actual.attachments)) +
    Math.max(ledger.staging, bytes(actual.staging)) + Math.max(ledger.readback, bytes(actual.readback)) +
    Math.max(ledger.cpu, bytes(actual.cpu));
  const oldTargets = Math.max(bytes(previousGeneration), budget.eco ? ledger.generation : 0);
  // W12's currentBytes already includes the shared textures. The larger
  // of its report and the reserved floor governs the submitted frame.
  return Math.max(ledger.total, bytes(ledger.reserve - ledger.shared + committed + oldTargets));
}

export class FrameAllocationError extends Error {
  readonly code = "RESOURCE_LIMIT_EXCEEDED";
  constructor(cause?: unknown, message = cause === undefined
    ? "Viewport memory budget exhausted. Reduce the window size, close unused assets or retry the renderer."
    : "WebGPU resize failed while replacing the frame buffers.") {
    super(message, {cause});
  }
}

// wgpu 29 unwraps createTexture inside a mutable WASM borrow. Letting a
// synchronous allocation exception cross that boundary traps the instance
// and even dispose() fails. Scope this guard to one device and one resize or
// startup. The document's GPUDevice prototype is never changed.
function guardTextures(device: GPUDevice | undefined, message: string) {
  const own = device && Object.getOwnPropertyDescriptor(device, "createTexture");
  const guard = { refusal: undefined as FrameAllocationError | undefined, release: () => {} };
  if (!device || !(own ? own.configurable : Object.isExtensible(device))) return guard;
  const create = device.createTexture.bind(device);
  const allocate = (descriptor: GPUTextureDescriptor) => {
    if (!guard.refusal) {
      try { return create(descriptor); }
      catch (error) {
        if (!allocationFailure(error)) throw error;
        guard.refusal = new FrameAllocationError(error, message);
        device.destroy();
      }
    }
    // On a destroyed device this produces an invalid handle. It can only
    // unwind the pending call. Never submit work or retry the failed size.
    return create({ ...descriptor, size: [1,1,1], mipLevelCount: 1 });
  };
  Object.defineProperty(device, "createTexture", {value: allocate, configurable: true});
  guard.release = () => {
    if (own) Object.defineProperty(device, "createTexture", own);
    else Reflect.deleteProperty(device, "createTexture");
  };
  return guard;
}

export function resizeFrame(resize: () => void, device?: GPUDevice) {
  const guard = guardTextures(device, "WebGPU resize failed while replacing the frame buffers.");
  try { resize(); }
  catch (error) {
    if (guard.refusal) throw guard.refusal;
    // Keep the existing trap fallback for non-extensible browser objects.
    if (error instanceof Error && "code" in error && error.code === "INTERNAL_ERROR" && error.message === "unreachable")
      throw new FrameAllocationError(error);
    throw error;
  } finally { guard.release(); }
  if (guard.refusal) throw guard.refusal;
}

/** Uploads map or helper vectors, which own attachments of the frame's size. */
export function uploadFrameVectors(upload: () => void, device?: GPUDevice) {
  const guard = guardTextures(device, "WebGPU ran out of memory while preparing the vector layers.");
  try { upload(); }
  catch (error) { throw guard.refusal ?? error; }
  finally { guard.release(); }
  if (guard.refusal) throw guard.refusal;
}

/** Creates a runtime, which requests one device. A refused frame buffer rejects
 * here. Unguarded, it traps the startup and its promise never settles. */
export async function startRuntime<T extends { dispose(): void }>(create: () => Promise<T>): Promise<T> {
  const prototype = GPUAdapter.prototype, request = prototype.requestDevice;
  let guard: ReturnType<typeof guardTextures> | undefined;
  const restore = () => { if (prototype.requestDevice === guarded) prototype.requestDevice = request; };
  async function guarded(this: GPUAdapter, descriptor?: GPUDeviceDescriptor) {
    restore();
    const device = await request.call(this, descriptor);
    guard = guardTextures(device, "WebGPU startup failed while allocating the frame buffers.");
    return device;
  }
  prototype.requestDevice = guarded;
  try {
    const runtime = await create();
    if (!guard?.refusal) return runtime;
    try { runtime.dispose(); } catch { /* Its device is already destroyed. */ }
    throw guard.refusal;
  } catch (error) {
    throw guard?.refusal ?? error;
  } finally {
    restore();
    guard?.release();
  }
}

export function planFrame(size: Size, budget: Limits, limits: FrameConstraints = {}) {
  if (size.width === 0 || size.height === 0) return undefined;
  const texture = limits.texture ?? 8192;
  const pixels = limits.pixels ?? Number.MAX_SAFE_INTEGER;
  if (![size.width, size.height, texture, pixels].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError("Invalid viewport dimensions or device limits");
  }
  const max = Math.min(1, texture/Math.max(size.width, size.height),
    Math.sqrt(pixels/(size.width * size.height)));
  const at = (scale: number) => {
    const width = Math.max(1, Math.floor(size.width * scale));
    const height = Math.max(1, Math.floor(size.height * scale));
    const ledger = frameLedger({width,height}, budget, limits);
    return {width,height,ledger};
  };
  const full = at(max);
  if (full.ledger.admitted && full.width*full.height <= pixels) return full;
  // Search only the monotone byte calculation. No trial allocation is made.
  let lo = 0, hi = max, best = at(0);
  if (!best.ledger.admitted) throw new FrameAllocationError();
  for (let i=0; i<24; i++) {
    const mid = (lo + hi)/2, sample = at(mid);
    if (sample.ledger.admitted && sample.width*sample.height <= pixels) {
      lo = mid;
      best = sample;
    } else hi = mid;
  }
  return best;
}

export function allocationFailure(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const {name,code,message} = error as {name?: string;code?: string;message?: string};
  return code === "RESOURCE_LIMIT_EXCEEDED" || code === "OUT_OF_MEMORY" ||
    name === "GPUOutOfMemoryError" || name === "QuotaExceededError" ||
    (code === "INTERNAL_ERROR" && /allocation (refus|fail)|out of memory|array buffer allocation/i.test(message ?? "")) ||
    ((name === "RangeError" || name === "InvalidStateError") &&
      /allocat|memory|array (buffer|length)|typed array|image data/i.test(message ?? ""));
}

/** Owned by one renderer. Failed sizes stay retired until an explicit retry
 * or a new owner. Gesture redraws cannot trigger a grow/shrink loop. */
export class AllocationRecovery {
  private reductions = 0;
  private ceiling = Number.MAX_SAFE_INTEGER;
  get attempt() { return this.reductions; }
  plan(size: Size, budget: Limits, limits: FrameConstraints = {}) {
    return planFrame(size, budget, {...limits, pixels: Math.min(this.ceiling, limits.pixels ?? this.ceiling)});
  }
  reduce(size: Size, error: unknown) {
    if (!allocationFailure(error) || this.reductions >= 3 || size.width * size.height <= 1) return false;
    this.ceiling = Math.max(1, Math.floor(Math.min(this.ceiling,size.width * size.height) / 2));
    this.reductions++;
    return true;
  }
  reset() {
    this.reductions = 0;
    this.ceiling = Number.MAX_SAFE_INTEGER;
  }
}

type FrameSize = { width: number; height: number };
type Memory = {
  limit: number;
  liveBytes?: number;
  drapeBytes?: number;
  stagingBytes?: number;
  readbackBytes?: number;
  scratchBytes?: number;
};

/** Reserve the measured live generation or the original allowance, whichever
 * is larger. Application-owned buffers outside the renderer are extra. */
export function admitFrame(pixels: number, memory: Memory) {
  const { limit, liveBytes = 0, drapeBytes = 0, stagingBytes = 0, readbackBytes = 0, scratchBytes = 0 } = memory;
  const b = ecoFrameBudget;
  const next = pixels * b.bytesPerPixel;
  const total = b.fixedReserve + Math.max(b.textureReserve, drapeBytes) +
    Math.max(next * (b.generations - 1), liveBytes) + next + stagingBytes + readbackBytes + scratchBytes;
  const ok = pixels > 0 && total <= limit &&
    [total, limit, pixels, liveBytes, drapeBytes, stagingBytes, readbackBytes, scratchBytes]
      .every(n => Number.isSafeInteger(n) && n >= 0);
  return { ok, total, limit };
}

export function frameSize(width: number, height: number, maxPixels: number, maxDimension = 8192): FrameSize {
  if (![width,height,maxPixels,maxDimension].every(n => Number.isFinite(n) && n >= 1))
    return { width: 0, height: 0 };
  const scale = Math.min(1, maxDimension / width, maxDimension / height, Math.sqrt(maxPixels / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

function isMemoryError(error: unknown) {
  return error instanceof RangeError ||
    (typeof error === "object" && !!error && "code" in error && error.code === "RESOURCE_LIMIT_EXCEEDED") ||
    (error instanceof Error && /out of memory|allocation|quota|memory budget/i.test(error.name + " " + error.message));
}

class LegacyFrameAllocationError extends Error {}

export function withFrameLimit<T>(requested: FrameSize, maxPixels: number, maxDimension: number, memory: Memory,
  allocate: (size: FrameSize, attempt: number, reserved: number) => T, firstAttempt = 0): T {
  let cause: unknown;
  for (let attempt = firstAttempt; attempt < 3; attempt++) {
    const size = frameSize(requested.width, requested.height, Math.floor(maxPixels / 4 ** attempt), maxDimension);
    const admission = admitFrame(size.width * size.height, memory);
    if (!admission.ok) continue;
    try { return allocate(size, attempt, admission.total); }
    catch (error) {
      if (!isMemoryError(error)) throw error;
      cause = error;
    }
  }
  throw new LegacyFrameAllocationError(cause ? "Viewport allocation failed. Reduce the window size or retry." :
    "Viewport exceeds the memory budget. Reduce the window size or retry.", { cause });
}

function createFrame(image: ImageData) {
  const count = image.width * image.height;
  const depth = new Float64Array(count);
  const picks = { owners: new Uint32Array(count), inverseDepth: new Float64Array(count), elevation: new Float64Array(count) };
  const bytes = image.data.byteLength + depth.byteLength + picks.owners.byteLength +
    picks.inverseDepth.byteLength + picks.elevation.byteLength;
  return { image, depth, picks, bytes };
}

type RasterFrame = ReturnType<typeof createFrame>;

/** The current display is immutable until synchronous Canvas presentation.
 * The spare is reusable at the next motion/settle or same-size submission. */
export class RasterFrames {
  private current?: RasterFrame;
  private spare?: RasterFrame;
  private pending?: RasterFrame;
  private reduced?: { key: string; pixels: number };
  private exhausted?: { key: string; error: LegacyFrameAllocationError };
  get active() { return this.current; }
  get retainedBytes() {
    return (this.current?.bytes ?? 0) + (this.spare?.bytes ?? 0) + (this.pending?.bytes ?? 0);
  }

  stage(width: number, height: number, maxPixels: number, create: (w: number,h: number) => ImageData,
    limit: number, auxiliary: Omit<Memory, "limit" | "liveBytes"> = {}) {
    this.pending = undefined;
    const key = [width, height, maxPixels, limit, auxiliary.drapeBytes ?? 0, auxiliary.stagingBytes ?? 0,
      auxiliary.readbackBytes ?? 0, auxiliary.scratchBytes ?? 0].join("/");
    // Unrelated paints must not restart a failed sequence at full resolution.
    if (this.exhausted?.key === key) throw this.exhausted.error;
    this.exhausted = undefined;
    const pixels = this.reduced?.key === key ? this.reduced.pixels : Math.min(width * height, maxPixels);
    try {
      return withFrameLimit({ width, height }, pixels, 8192,
        { ...auxiliary, limit, liveBytes: this.current?.bytes }, (size, attempt, reserved) => {
        const spare = this.spare;
        this.spare = undefined;
        const reuse = spare?.image.width === size.width && spare.image.height === size.height;
        const candidate = reuse ? spare : createFrame(create(size.width, size.height));
        if (candidate.image.width !== size.width || candidate.image.height !== size.height ||
            candidate.bytes !== size.width * size.height * 32) throw new RangeError("Invalid raster allocation");
        this.pending = candidate;
        if (attempt) this.reduced = { key, pixels: Math.floor(pixels / 4 ** attempt) };
        if (!reuse) traceAllocation("compatibility", { ...size, ...auxiliary, attempt, reserved, limit,
          liveBytes: this.current?.bytes ?? 0, rasterBytes: candidate.bytes, retainedBytes: this.retainedBytes });
        return candidate;
      });
    } catch (error) {
      if (error instanceof LegacyFrameAllocationError) this.exhausted = { key, error };
      throw error;
    }
  }

  publish(frame: RasterFrame) {
    if (frame !== this.pending) throw new Error("Cannot publish a retired raster buffer");
    this.spare = this.current;
    this.current = frame;
    this.pending = undefined;
  }

  trim() { this.spare = this.pending = undefined; }
  retry() { this.exhausted = this.reduced = undefined; }
  dispose() {
    this.trim();
    this.retry();
    this.current = undefined;
  }
}

export function traceAllocation(backend: string, detail: Record<string, unknown>) {
  if ((globalThis as { forge3dTraceAllocations?: boolean }).forge3dTraceAllocations) {
    performance.mark("forge3d:allocation:" + backend, { detail });
  }
}
