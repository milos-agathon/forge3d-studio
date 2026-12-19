// Precompile the runtime's fixed pipelines on one device. The viewport can
// adopt it when terrain is ready, while scatter and pick work continues on
// separate lanes. Keep both lane limits low to bound GPU process memory.
//
// `webgpuPipelines.json` records what the vendored runtime asks for. It never
// changes what is drawn: the runtime still makes its own requests. An
// unexpected request, an unsupported device or any failure uses the normal path.
// Regenerate it with `scripts/capture-webgpu-pipelines.mjs`.

type Ref = { $ref: string };
interface Recorded { label?: string }
export interface PipelineManifest {
  runtime: string;
  device: GPUDeviceDescriptor;
  modules: GPUShaderModuleDescriptor[];
  groups: GPUBindGroupLayoutDescriptor[];
  layouts: (Recorded & { bindGroupLayouts: Ref[] })[];
  render: Recorded[];
  compute: Recorded[];
  /** Pipelines first used by picks, such as `render:19` (P02). Terrain picks follow the first submission, object picks follow scatter. */
  picks?: string[];
}

/** One prepared device. `ready` settles to undefined when it can't be used. */
interface Prepared {
  power: GPUPowerPreference;
  request: GPUAdapter["requestDevice"];
  adapter: Promise<string | undefined>;
  ready: Promise<GPUDevice | undefined>;
  discard(): void;
}

// The compiled pipelines only need to outlive the runtime's own requests.
const deviceCompiles = new WeakMap<GPUDevice, { abort(): Promise<unknown>; running(): number; firstFrame(): void }>();
const pipelinesOf = new WeakMap<GPUDevice, unknown[]>();
// Object pipelines still compiling on a handed-over device.
const objectCompiles = new WeakMap<GPUDevice, Promise<void>>();
// Bounded wait for recorded terrain picks on the adopted device.
const pickCompiles = new WeakMap<GPUDevice, () => Promise<void>>();
/** Pipelines that only scene objects use. They can finish after the terrain is shown. */
const objectPipeline = (entry: { label?: string }) => entry.label === "scatter-pipeline";
const compileLimitMs = 20_000;
/** The longest that objects and picks wait for their deferred pipelines. */
export const deferredLimitMs = 30_000;
// Each object pipeline compiles on its own lane (P01). Object picks follow on the same lanes.
const objectLanes = 4;
// The terrain group shares four lanes.
const terrainLanes = 4;
let manifest: Promise<PipelineManifest | undefined> | undefined;
let prepared: Prepared | undefined;
// One failure ends warm-ups for this session. The viewport reports real faults.
let unavailable = false;

/** Plain, key-sorted data. Iterables become arrays. */
export function plainDescriptor(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Symbol.iterator in value) return Array.from(value as Iterable<unknown>, plainDescriptor);
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, plainDescriptor(entry)]));
}
const key = (value: unknown) => JSON.stringify(plainDescriptor(value));
const adapterKey = ({ info }: GPUAdapter) =>
  JSON.stringify([info.vendor, info.architecture, info.device, info.description]);

async function loadManifest(): Promise<PipelineManifest | undefined> {
  const reply = await fetch(new URL("./webgpuPipelines.json", import.meta.url));
  return reply.ok ? await reply.json() as PipelineManifest : undefined;
}

/**
 * Builds every recorded pipeline on `device`. `terrain` settles when every
 * pipeline except the object and pick pipelines is ready, and rejects if one
 * doesn't validate. `objects` settles once the object pipelines finish or
 * fail, and `picks` once the pick pipelines also have. The runtime compiles
 * any that failed itself.
 */
export function compilePipelines(device: GPUDevice, recorded: PipelineManifest) {
  const made = new Map<string, unknown>();
  const live = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    if ("$ref" in value) return made.get(value.$ref as string);
    return Array.isArray(value) ? value.map(live)
      : Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, live(entry)]));
  };
  device.pushErrorScope("validation");
  recorded.modules.forEach((entry, i) => made.set(`modules:${i}`, device.createShaderModule(entry)));
  recorded.groups.forEach((entry, i) => made.set(`groups:${i}`, device.createBindGroupLayout(entry)));
  recorded.layouts.forEach((entry, i) => made.set(`layouts:${i}`,
    device.createPipelineLayout(live(entry) as GPUPipelineLayoutDescriptor)));
  const invalid = device.popErrorScope();
  const pipelines: (GPURenderPipeline | GPUComputePipeline)[] = [];
  type Job = () => Promise<GPURenderPipeline | GPUComputePipeline>;
  let running = 0;
  const compile = async (job: Job) => {
    const start = performance.now();
    running++;
    try {
      const pipeline = await job();
      pipelines.push(pipeline);
      // Per-pipeline compile times separate GPU compilation from the rest of scene opening (P01).
      performance.measure("forge3d:warmup:pipeline", { start, end: performance.now(), detail: pipeline.label });
    } finally { running--; }
  };
  const run = (jobs: Job[], lanes: number) => Promise.all(Array.from({ length: Math.min(lanes, jobs.length) }, async () => {
    for (let job; (job = jobs.shift());) await compile(job);
  }));
  const picked = new Set(recorded.picks ?? []);
  const render = (entry: Recorded) => () => device.createRenderPipelineAsync(live(entry) as GPURenderPipelineDescriptor);
  const computed = (entry: Recorded) => () => device.createComputePipelineAsync(live(entry) as GPUComputePipelineDescriptor);
  const renders = recorded.render.map((entry, i) => ({ entry, pick: picked.has(`render:${i}`) }));
  const computes = recorded.compute.map((entry, i) => ({ entry, pick: picked.has(`compute:${i}`) }));
  // The object pipelines start at once on lanes of their own, so at most eight
  // compiles run together. Compiling all pipelines at once needed 175 MB more in the
  // GPU process; the P01 runs record the process memory of this schedule.
  // Reuse terrain lanes after the first frame. Never include pick promises in
  // either the terrain or scatter readiness barrier.
  const terrainPick = (entry: Recorded) => entry.label === "pick-terrain" || entry.label === "pick-resolve";
  const terrainPicks = renders.filter(({ entry, pick }) => pick && terrainPick(entry)).map(({ entry }) => render(entry));
  const taskFor = (job: Job) => {
    let start!: (run: boolean) => void;
    const result = new Promise<boolean>(go => { start = go; }).then(run => run ? compile(job) : undefined);
    return { start, result };
  };
  const afterTerrain = terrainPicks.map(taskFor);
  const deferred = [
    ...renders.filter(({ entry, pick }) => !pick && objectPipeline(entry)).map(({ entry }) => render(entry)),
    ...renders.filter(({ entry, pick }) => pick && !terrainPick(entry)).map(({ entry }) => render(entry)),
    ...computes.filter(({ pick }) => pick).map(({ entry }) => computed(entry)),
  ].map(taskFor);
  const schedule = (queue: typeof deferred, lanes: number) => {
    for (let lane = 0; lane < lanes && queue.length; lane++) {
      void (async () => {
        for (let task; (task = queue.shift());) {
          task.start(true);
          await task.result.catch(() => {});
        }
      })();
    }
  };
  const queue = [...deferred], terrainPickQueue = [...afterTerrain];
  schedule(queue, objectLanes);
  // A spare can sit on the launcher indefinitely. Reuse the freed terrain
  // lanes only after the adopted runtime submits.
  let submit!: (run: boolean) => void;
  const submitted = new Promise<boolean>(resolve => { submit = resolve; });
  const firstFrame = () => submit(true);
  const objectCount = renders.filter(({ entry, pick }) => !pick && objectPipeline(entry)).length;
  // Actual completion drives diagnostics. The runtime can compile its own
  // variants if a speculative request stalls, fails or is abandoned.
  const settle = (tasks: typeof deferred, name: "object" | "pick") =>
    Promise.allSettled(tasks.map(task => task.result)).then(results => {
      const failed = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failed.length) console.info(`WebGPU ${name} pipeline warm-up incomplete`, failed);
    });
  const releases: (() => void)[] = [];
  const bounded = (work: Promise<void>, name: string) => {
    let timer: ReturnType<typeof setTimeout>;
    const limit = new Promise<void>(resolve => {
      timer = setTimeout(() => { console.info(`WebGPU ${name} pipeline warm-up timed out`); resolve(); }, deferredLimitMs);
      releases.push(() => { clearTimeout(timer); resolve(); });
    });
    return Promise.race([work, limit]).finally(() => clearTimeout(timer));
  };
  const objectReady = settle(deferred.slice(0, objectCount), "object");
  const objects = bounded(objectReady, "object");
  const terrainReady = submitted.then(run => {
    if (!run) return;
    schedule(terrainPickQueue, terrainLanes);
    return settle(afterTerrain, "pick");
  });
  // Time spent on the launcher must not consume the runtime's deadline.
  let barrier: Promise<void> | undefined;
  const pickBarrier = () => barrier ??= bounded(terrainReady, "pick");
  const picks = Promise.all([terrainReady, objectReady, settle(deferred.slice(objectCount), "pick")]).then(() => {});
  // Cold P01 traces: postfx ~550 ms, terrain variants ~400 ms, expand
  // and highlight ~90 ms. Schedule by cost, preserving ties in record order.
  const priority = ({ label }: Recorded) => {
    switch (label) {
      case "postfx:compute": return 3;
      case "forge3d-web-terrain-pipeline": return 2;
      case "expand": case "fs_highlight": return 1;
      default: return 0;
    }
  };
  const jobs = [
    ...renders.filter(({ entry, pick }) => !pick && !objectPipeline(entry)).map(({ entry }) => ({ entry, job: render(entry) })),
    ...computes.filter(({ pick }) => !pick).map(({ entry }) => ({ entry, job: computed(entry) })),
  ].sort((a, b) => priority(b.entry) - priority(a.entry));
  const terrainQueue = jobs.map(({ job }) => job);
  const terrain = run(terrainQueue, terrainLanes).then(async () => {
    const error = await invalid;
    if (error) throw Error(error.message);
    return pipelines;
  });
  void terrain.catch(() => submit(false));
  // Handover already waited for terrain. Resolve unstarted tasks without
  // submitting them and drain the remaining lanes independently of deadlines.
  const abort = () => {
    submit(false);
    releases.forEach(release => release());
    terrainQueue.length = 0;
    for (const task of [...queue.splice(0), ...terrainPickQueue.splice(0)]) task.start(false);
    return Promise.allSettled([...deferred, ...afterTerrain].map(task => task.result));
  };
  return { terrain, objects, picks, pickBarrier, firstFrame, abort, running: () => running };
}

/** Release recorded terrain picks once, after the first successful submission. */
export function startTerrainPicks(device: GPUDevice | undefined) {
  if (device) deviceCompiles.get(device)?.firstFrame();
}

/** Object pipelines still compiling on this device, or undefined once they are done. */
export function pendingObjectPipelines(device: GPUDevice | undefined): Promise<void> | undefined {
  return device ? objectCompiles.get(device) : undefined;
}

/** Wait for recorded terrain picks only, up to the deferred limit. */
export function pendingPickPipelines(device: GPUDevice | undefined): Promise<void> | undefined {
  if (!device) return;
  const pending = pickCompiles.get(device);
  if (!pending) return;
  const barrier = pending();
  void barrier.then(() => {
    if (pickCompiles.get(device) === pending) pickCompiles.delete(device);
  });
  return barrier;
}

// A replaced entry point belongs to whoever replaced it, for example a fault
// check that counts the viewport's own requests. Leave those alone.
const isNative = (f: unknown) => typeof f === "function" && /\[native code\]/.test(Function.prototype.toString.call(f));

/** Prepares a device for the next runtime. Does nothing while one is waiting. */
function prepareDevice(power: GPUPowerPreference, load = loadManifest) {
  if (unavailable || prepared?.power === power || typeof navigator === "undefined" || !navigator.gpu) return;
  if (!isNative(navigator.gpu.requestAdapter) || !isNative(GPUAdapter.prototype.requestDevice)) return;
  prepared?.discard();
  // Handover can install its interceptor while requestAdapter is in flight.
  // Never send the spare's own request through that interceptor.
  const request = GPUAdapter.prototype.requestDevice;
  let device: GPUDevice | undefined, abandoned = false;
  let named: (value: string | undefined) => void = () => {};
  const adapter = new Promise<string | undefined>(resolve => { named = resolve; });
  let abortWarmup = () => {};
  const discard = () => {
    abortWarmup();
    abandoned = true;
    if (prepared?.discard === discard) prepared = undefined;
    device?.destroy();
  };
  const prepare = async () => {
    performance.mark("forge3d:warmup:start");
    try {
      const [recorded, found] = await Promise.all([
        manifest ??= load(),
        navigator.gpu.requestAdapter({ powerPreference: power }).then(value => {
          performance.mark("forge3d:warmup:adapter");
          return value;
        }),
      ]);
      if (abandoned) return undefined;
      if (!recorded || !found) throw Error("No pipeline record or adapter");
      named(adapterKey(found));
      const created = device = await request.call(found, recorded.device);
      if (abandoned) { created.destroy(); return undefined; }
      performance.mark("forge3d:warmup:device");
      let lost = false;
      void created.lost.then(() => {
        lost = true;
        if (prepared?.discard === discard) prepared = undefined;
      });
      const { terrain, objects, picks, pickBarrier, firstFrame, abort, running } = compilePipelines(created, recorded);
      abortWarmup = abort;
      deviceCompiles.set(created, { abort, running, firstFrame });
      void created.lost.then(abort);
      const pending = objects.then(() => {
        if (objectCompiles.get(created) === pending) objectCompiles.delete(created);
        performance.mark("forge3d:warmup:objects-ready");
      });
      objectCompiles.set(created, pending);
      void picks.then(() => performance.mark("forge3d:warmup:picks-ready"));
      pickCompiles.set(created, pickBarrier);
      pipelinesOf.set(created, await terrain);
      performance.mark("forge3d:warmup:ready");
      if (!lost && !abandoned) return created;
    } catch (error) {
      if (!abandoned) {
        unavailable = true;
        console.info("WebGPU warm-up skipped", error);
      }
    } finally { named(undefined); }
    discard();
    return undefined;
  };
  prepared = { power, request, adapter, discard, ready: prepare() };
}

let wanted: GPUPowerPreference | undefined;
/** A runtime adopted the prepared device and has not released it yet. */
let claimed = false;

/** Keeps one device ready for this preference. Undefined releases it. */
export function keepDeviceReady(power: GPUPowerPreference | undefined, load = loadManifest) {
  // A runtime that took the spare refills it when it retires (refillPreparedDevice).
  // Remember tier changes during handover and drain. Only retirement can
  // release the claim and start the latest requested spare.
  wanted = power;
  if (claimed) return;
  if (power) prepareDevice(power, load);
  else dropPreparedDevice();
}

/** Frees the prepared device, for example when memory is short. */
export function dropPreparedDevice() { prepared?.discard(); }

/** Replaces a device that a runtime has taken, for the next project. */
export function refillPreparedDevice() {
  claimed = false;
  if (wanted) prepareDevice(wanted);
}

/**
 * Runs `create`, which requests exactly one adapter and device. The prepared
 * device answers that request when the descriptor and adapter both match.
 */
export async function withPreparedDevice<T>(power: GPUPowerPreference, create: () => Promise<T>,
  limitMs = compileLimitMs): Promise<T> {
  const spare = prepared;
  if (!spare) return create();
  prepared = undefined;
  // Claimed from the moment the spare is taken, so a repeated keepDeviceReady can't
  // prepare a second device during the handover. Released unless a runtime adopts it.
  claimed = true;
  const prototype = GPUAdapter.prototype, request = prototype.requestDevice;
  // A replaced requestDevice must see the viewport's own request.
  if (spare.power !== power || spare.request !== request) { claimed = false; spare.discard(); return create(); }
  let used = false;
  const restore = () => { if (prototype.requestDevice === answer) prototype.requestDevice = request; };
  async function answer(this: GPUAdapter, descriptor?: GPUDeviceDescriptor) {
    restore();
    const recorded = await manifest;
    if (recorded && key(descriptor) === key(recorded.device) && await spare!.adapter === adapterKey(this)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>(resolve => { timer = setTimeout(resolve, limitMs); });
      const device = await Promise.race([spare!.ready, late]);
      clearTimeout(timer);
      if (device) { used = true; return device; }
    }
    return request.call(this, descriptor);
  }
  prototype.requestDevice = answer;
  let adopted = false;
  try {
    const result = await create();
    adopted = used;
    if (adopted) performance.mark("forge3d:warmup:adopted");
    return result;
  } finally {
    restore();
    // A failed creation destroyed or never took the device: warm up again on request.
    if (!adopted) claimed = false;
    if (!used) spare.discard();
  }
}

/** Decide once per document. A restored project compiles on demand. */
export function launcherWarmup(session: Promise<[number, unknown]>): typeof keepDeviceReady {
  const launcher = session.then(([, snapshot]) => snapshot === null, () => false);
  return (power, load) => {
    void launcher.then(enabled => { if (enabled) keepDeviceReady(power, load); });
  };
}

// Destroying a device during asynchronous compilation can stall WebView2's
// compositor until the driver finishes. Keep the creation slot while draining,
// but bound the delay to the next viewport even if a pipeline never settles.
export async function retireDevice(device: GPUDevice | undefined, limitMs = 400) {
  const compiles = device && deviceCompiles.get(device);
  if (device && compiles) {
    const pending = compiles.abort();
    const start = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        const running = compiles.running();
        if (running) performance.mark("forge3d:warmup:retire-timeout", {
          detail: { waitedMs: performance.now() - start, running },
        });
        resolve();
      }, limitMs);
    });
    try { await Promise.race([pending, device.lost, timeout]); }
    finally { clearTimeout(timer); }
  }
  device?.destroy();
  refillPreparedDevice();
}
