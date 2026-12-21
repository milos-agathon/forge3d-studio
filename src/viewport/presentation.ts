import { firstVisibleTerrain, sameCursorTerrain, type ViewportFrame } from "./viewportState.ts";

type Size = {width: number; height: number};
type Rect = Size & {left: number; top: number};

/** Queue completion or image load can precede paint. Cross a paint
 * opportunity and discard callbacks belonging to a retired surface. */
export function terrainReadiness(host: HTMLElement, nextFrame = (run: () => void) => requestAnimationFrame(run)) {
  let current: {surface: HTMLElement; id: string} | undefined;
  let rendered: HTMLImageElement | undefined;
  function clear() {
    current = undefined;
    delete host.dataset.terrainReady;
  }
  function retire(surface: HTMLElement) {
    if (surface === current?.surface) clear();
  }
  function reset() {
    if (!rendered) clear();
  }
  function arm(surface: HTMLElement, id: string, completion?: () => Promise<void>) {
    if (current?.surface === surface && current.id === id) return;
    clear();
    const pending = current = {surface, id};
    const paint = () => {
      if (current !== pending) return;
      nextFrame(() => {
        if (current !== pending) return;
        nextFrame(() => {
          if (current !== pending) return;
          if (surface.hidden || surface.isConnected === false) return clear();
          host.dataset.terrainReady = "true";
        });
      });
    };
    if (completion) void completion().then(paint, () => { if (current === pending) clear(); });
    else paint();
  }
  function present(surface: HTMLCanvasElement | undefined, id: string | undefined, completion?: () => Promise<void>) {
    // Native draws publish no canvas, even when the PNG is already visible.
    if (rendered) return;
    if (!surface || surface.hidden || !id) return clear();
    arm(surface, id, completion);
  }
  function watchRendered(image: HTMLImageElement, id: string) {
    clear();
    rendered = image;
    const loaded = () => {
      if (image.complete && image.naturalWidth && !image.hidden) arm(image, id);
    };
    const failed = () => retire(image);
    image.addEventListener("load", loaded);
    image.addEventListener("error", failed);
    loaded();
    return () => {
      image.removeEventListener("load", loaded);
      image.removeEventListener("error", failed);
      rendered = undefined;
      retire(image);
    };
  }
  return {present, reset, retire, watchRendered};
}

/** Opt-in User Timing events for a local performance capture. Never expose a
 * renderer, a file name or an invocation surface through the trace. */
export function displayTrace(clock: Pick<Performance, "mark" | "clearMarks" | "getEntriesByName"> = performance) {
  if (!(globalThis as { forge3dTracePresentation?: boolean }).forge3dTracePresentation &&
      !clock.getEntriesByName("forge3d:trace:display", "mark").length) return;
  const owners = new WeakMap<object, number>();
  const counts = new Map<string, number>();
  let next = 0;
  return (kind: "present" | "retired" | "pick" | "hover" | "dispose" | "transform" | "remap" | "navigation" | "settle",
    owner: object | undefined, fields: object) => {
    if (!owner) return;
    if (!owners.has(owner)) owners.set(owner, ++next);
    const name = "forge3d:display:" + kind;
    const count = counts.get(name) ?? 0;
    if (count === 1024) clock.clearMarks(name);
    counts.set(name, count % 1024 + 1);
    clock.mark(name, { detail: { ...fields, generation: owners.get(owner) } });
  };
}

/** Store immutable layout values, not the live DOMRect or a CSS-size guess. */
export function displayMapping(rect: Rect, size: Size, dpr: number, owner: object, revision: number) {
  const {left, top, width, height} = rect;
  if (![width,height,size.width,size.height,dpr].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isFinite(left) || !Number.isFinite(top)) return;
  return {left,top,width,height,rasterWidth:size.width,rasterHeight:size.height,dpr,owner,revision,
    scaleX:size.width/width, scaleY:size.height/height};
}

export function mappingCurrent(saved: ReturnType<typeof displayMapping>, rect: Rect, size: Size,
  dpr: number, owner: object, revision: number) {
  return !!saved && saved.owner === owner && saved.revision === revision && saved.dpr === dpr &&
    saved.left === rect.left && saved.top === rect.top && saved.width === rect.width && saved.height === rect.height &&
    saved.rasterWidth === size.width && saved.rasterHeight === size.height;
}

/** A wheel event can truncate the coordinates of a stationary pen to CSS
 * pixels. Keep the more precise ray until the wheel reports a different
 * location. A fresh wheel event also works with no previous pointer move. */
export function wheelHoverPosition(pointer: [number, number] | undefined, x: number, y: number): [number, number] {
  return pointer && Math.floor(pointer[0]) === x && Math.floor(pointer[1]) === y
    ? pointer : [x, y];
}

type HoverDisplay = {frame: ViewportFrame; mapping: ReturnType<typeof displayMapping>};

/** A new timeline revision can present the same terrain under the same ray.
 * Compare the actual inputs to cursorElevation, including fractional layout.
 * Compatibility uses a scene-wide pick and cannot reuse this terrain-only result. */
export function sameHoverProjection(previous: HoverDisplay, next: HoverDisplay) {
  const a = previous.mapping, b = next.mapping;
  if (!a || !b || a.owner !== b.owner || a.dpr !== b.dpr ||
      a.left !== b.left || a.top !== b.top || a.width !== b.width || a.height !== b.height ||
      a.rasterWidth !== b.rasterWidth || a.rasterHeight !== b.rasterHeight) return false;
  const from = previous.frame.camera, to = next.frame.camera;
  if (!from || !to || from.fovYDegrees !== to.fovYDegrees || from.near !== to.near || from.far !== to.far ||
      !from.eye.every((v,i) => v === to.eye[i]) || !from.up.every((v,i) => v === to.up[i])) return false;
  const src = from.aim, dst = to.aim;
  const sameAim = "orbitTarget" in src
    ? "orbitTarget" in dst && src.orbitTarget.every((v,i) => v === dst.orbitTarget[i])
    : "forward" in dst && src.forward.every((v,i) => v === dst.forward[i]);
  return sameAim && firstVisibleTerrain(previous.frame)?.id === firstVisibleTerrain(next.frame)?.id &&
    sameCursorTerrain(previous.frame, next.frame);
}

type Activity = "drag" | "wheel" | "inertia" | "fly" | "blur" | "pointercancel" | "lostpointercapture";
type Timer = { schedule(callback: () => void, delay: number): number; cancel(id: number): void };

/** A held pointer/key can remain motionless for longer than 120ms. Start the
 * delay after release or the last inertial update. Retire queued callbacks
 * even if a platform timer was already delivered when the owner changed. */
export function motionQuality(settled: () => void, timer: Timer = {
  schedule: (callback,delay) => window.setTimeout(callback,delay),
  cancel: id => window.clearTimeout(id),
}) {
  let enabled = false, moving = false, generation = 0, pending: number | undefined;
  function cancel() {
    generation++;
    if (pending !== undefined) timer.cancel(pending);
    pending = undefined;
  }
  function reset() {
    cancel();
    moving = false;
  }
  return {
    configure(backend: string, eco: boolean) {
      const next = backend === "compatibility" && eco;
      if (enabled !== next) reset();
      enabled = next;
    },
    moving: () => moving,
    activity(_kind: Activity, held: boolean) {
      if (!enabled) return;
      cancel();
      moving = true;
      if (held) return;
      const expected = generation;
      pending = timer.schedule(() => {
        if (generation !== expected || !moving) return;
        reset();
        settled();
      }, 120);
    },
    reset,
  };
}

interface Clock {
  setTimeout(callback: () => void, delay: number): number;
  clearTimeout(timer: number): void;
}

// A synchronous WebGPU exception can leave the Wasm runtime unable to
// service even dispose(). Retire every independent resource regardless.
export function disposeViewportResources(resources: readonly ({ dispose(): void } | undefined)[]) {
  const failures: unknown[] = [];
  for (const resource of resources) {
    try { resource?.dispose(); }
    catch (error) { failures.push(error); }
  }
  return failures;
}

/** Only Eco CPU frames shrink during motion. Already queued callbacks from a
 * previous owner, tier, or gesture must never settle its successor. */
export class MotionSettle {
  private readonly quality: ReturnType<typeof motionQuality>;

  constructor(clock: Clock, redraw: () => void) {
    this.quality = motionQuality(redraw, {
      schedule: (callback, delay) => clock.setTimeout(callback, delay),
      cancel: timer => clock.clearTimeout(timer),
    });
  }
  get moving() { return this.quality.moving(); }

  moved(backend: string, eco: boolean) {
    this.quality.configure(backend, eco);
    this.quality.activity("inertia", false);
  }

  cancel() { this.quality.reset(); }
}

/** Do not yield between displaying a CPU frame and reading its pick plane.
 * The session rechecks ownership again at the actual selection commit. */
export async function presentedPick<Hit, Result>(
  readback: Promise<{ hit: Hit } | undefined> | undefined,
  sample: () => Hit | undefined,
  current: () => boolean,
  resolve: (hit: Hit) => Result,
): Promise<Result | undefined> {
  if (!current()) return;
  const hit = readback === undefined ? sample() : (await readback)?.hit;
  return hit === undefined || !current() ? undefined : resolve(hit);
}
