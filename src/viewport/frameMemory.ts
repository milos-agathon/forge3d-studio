import { ecoFrameBudget } from "../state/performanceProfile.ts";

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

export function readbackReserve(width: number, height: number) {
  // Two readback planes (identity and depth) with WebGPU row padding.
  return Math.ceil(width * 4 / 256) * 256 * height * 2;
}

class FrameAllocationError extends Error {}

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
  throw new FrameAllocationError(cause ? "Viewport allocation failed. Reduce the window size or retry." :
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
  private exhausted?: { key: string; error: FrameAllocationError };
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
      if (error instanceof FrameAllocationError) this.exhausted = { key, error };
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
