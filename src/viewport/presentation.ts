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
  private readonly clock: Clock;
  private readonly redraw: () => void;
  private timer?: number;
  private generation = 0;

  constructor(clock: Clock, redraw: () => void) {
    this.clock = clock;
    this.redraw = redraw;
  }
  get moving() { return this.timer !== undefined; }

  moved(backend: string, eco: boolean) {
    this.cancel();
    if (backend !== "compatibility" || !eco) return;
    const generation = this.generation;
    this.timer = this.clock.setTimeout(() => {
      if (this.generation !== generation || !this.moving) return;
      this.timer = undefined;
      this.redraw();
    }, 120);
  }

  cancel() {
    this.generation++;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }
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
