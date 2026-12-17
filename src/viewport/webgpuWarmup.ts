// The runtime compiles its 32 pipelines on the GPU process's main thread, one
// after another. On a cold shader cache that holds the first picture back for
// about 8 s. This compiles the same pipelines in parallel on a device prepared
// in advance, and the runtime then receives that device.
//
// The four scatter pipelines draw scene objects, such as the sun's gizmo, and
// take about 3.7 s each on a cold cache (P01). The device is handed over once
// the other 28 are ready; the viewport installs objects when the scatter
// pipelines finish (pendingObjectPipelines), so the runtime never compiles
// them itself on the GPU process's main thread.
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
  /** Pipelines first used by picks, such as `render:19` (P02). They compile after the object pipelines. */
  picks?: string[];
  /** Pipelines first used by imported glTF materials (P02). They compile after the pick pipelines. */
  materials?: string[];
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
const pipelinesOf = new WeakMap<GPUDevice, unknown[]>();
// Object pipelines still compiling on a handed-over device.
const objectCompiles = new WeakMap<GPUDevice, Promise<void>>();
// Object and pick pipelines still compiling on a handed-over device.
const pickCompiles = new WeakMap<GPUDevice, Promise<void>>();
// Object, pick and material pipelines still compiling on a handed-over device.
const materialCompiles = new WeakMap<GPUDevice, Promise<void>>();
/** Pipelines that only scene objects use. They can finish after the terrain is shown. */
const objectPipeline = (entry: { label?: string }) => entry.label === "scatter-pipeline";
const compileLimitMs = 20_000;
// Each object pipeline compiles on its own lane (P01). The pick and material pipelines follow on the same lanes.
const objectLanes = 4;
// The other 28 pipelines share four lanes.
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
 * pipeline except the object, pick and material pipelines is ready, and
 * rejects if one doesn't validate. `objects` settles once the object
 * pipelines finish or fail, `picks` once the pick pipelines also have, and
 * `materials` once every pipeline has. The runtime compiles any that failed itself.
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
  const compile = async (job: Job) => {
    const start = performance.now();
    const pipeline = await job();
    pipelines.push(pipeline);
    // Per-pipeline compile times separate GPU compilation from the rest of scene opening (P01).
    performance.measure("forge3d:warmup:pipeline", { start, end: performance.now(), detail: pipeline.label });
  };
  const run = (jobs: Job[], lanes: number) => Promise.all(Array.from({ length: Math.min(lanes, jobs.length) }, async () => {
    for (let job; (job = jobs.shift());) await compile(job);
  }));
  const picked = new Set(recorded.picks ?? []), material = new Set(recorded.materials ?? []);
  const render = (entry: Recorded) => () => device.createRenderPipelineAsync(live(entry) as GPURenderPipelineDescriptor);
  const computed = (entry: Recorded) => () => device.createComputePipelineAsync(live(entry) as GPUComputePipelineDescriptor);
  // "pick" marks every pipeline that compiles after the terrain (P02); "group" orders them.
  const group = (id: string) => picked.has(id) ? 1 : material.has(id) ? 2 : 0;
  const renders = recorded.render.map((entry, i) => ({ entry, group: group(`render:${i}`), pick: group(`render:${i}`) > 0 }));
  const computes = recorded.compute.map((entry, i) => ({ entry, group: group(`compute:${i}`), pick: group(`compute:${i}`) > 0 }));
  // The object pipelines start at once on lanes of their own, so at most eight
  // compiles run together. Compiling all 32 at once needed 175 MB more in the
  // GPU process; the P01 runs record the process memory of this schedule.
  // The pick and then the material pipelines queue behind them, so they never delay the objects.
  const later = (wanted: number) => [
    ...renders.filter(entry => entry.group === wanted).map(({ entry }) => render(entry)),
    ...computes.filter(entry => entry.group === wanted).map(({ entry }) => computed(entry)),
  ];
  const deferred = [
    ...renders.filter(({ entry, pick }) => !pick && objectPipeline(entry)).map(({ entry }) => render(entry)),
    ...later(1), ...later(2),
  ].map(job => {
    let start = () => {};
    const result = new Promise<void>(go => { start = go; }).then(() => compile(job));
    return { start, result };
  });
  const queue = [...deferred];
  for (let lane = 0; lane < Math.min(objectLanes, queue.length); lane++) {
    void (async () => {
      for (let task; (task = queue.shift());) {
        task.start();
        await task.result.catch(() => {});
      }
    })();
  }
  const objectCount = renders.filter(({ entry, pick }) => !pick && objectPipeline(entry)).length;
  const settle = (tasks: typeof deferred, name: string) => Promise.all(tasks.map(task => task.result)).then(() => {}, error => {
    console.info(`WebGPU ${name} pipeline warm-up incomplete`, error);
  });
  const pickCount = objectCount + later(1).length;
  const objects = settle(deferred.slice(0, objectCount), "object");
  const picks = settle(deferred.slice(0, pickCount), "pick");
  const materials = settle(deferred, "material");
  const terrain = run([
    ...renders.filter(({ entry, pick }) => !pick && !objectPipeline(entry)).map(({ entry }) => render(entry)),
    ...computes.filter(({ pick }) => !pick).map(({ entry }) => computed(entry)),
  ], terrainLanes).then(async () => {
    const error = await invalid;
    if (error) throw Error(error.message);
    return pipelines;
  });
  return { terrain, objects, picks, materials };
}

/** Object pipelines still compiling on this device, or undefined once they are done. */
export function pendingObjectPipelines(device: GPUDevice | undefined): Promise<void> | undefined {
  return device ? objectCompiles.get(device) : undefined;
}

/** Object or pick pipelines still compiling on this device, or undefined once they are all done. */
export function pendingPickPipelines(device: GPUDevice | undefined): Promise<void> | undefined {
  return device ? pickCompiles.get(device) : undefined;
}

/** Any object, pick or material pipeline still compiling on this device, or undefined once they are all done. */
export function pendingMaterialPipelines(device: GPUDevice | undefined): Promise<void> | undefined {
  return device ? materialCompiles.get(device) : undefined;
}

// A replaced entry point belongs to whoever replaced it, for example a fault
// check that counts the viewport's own requests. Leave those alone.
const isNative = (f: unknown) => typeof f === "function" && /\[native code\]/.test(Function.prototype.toString.call(f));

/** Prepares a device for the next runtime. Does nothing while one is waiting. */
function prepareDevice(power: GPUPowerPreference, load = loadManifest) {
  if (unavailable || prepared?.power === power || typeof navigator === "undefined" || !navigator.gpu) return;
  if (!isNative(navigator.gpu.requestAdapter) || !isNative(GPUAdapter.prototype.requestDevice)) return;
  prepared?.discard();
  let device: GPUDevice | undefined, abandoned = false;
  let named: (value: string | undefined) => void = () => {};
  const adapter = new Promise<string | undefined>(resolve => { named = resolve; });
  const discard = () => {
    abandoned = true;
    if (prepared?.discard === discard) prepared = undefined;
    device?.destroy();
  };
  const prepare = async () => {
    performance.mark("forge3d:warmup:start");
    try {
      const recorded = await (manifest ??= load());
      if (abandoned) return undefined;
      const found = await navigator.gpu.requestAdapter({ powerPreference: power });
      if (abandoned) return undefined;
      if (!recorded || !found) throw Error("No pipeline record or adapter");
      named(adapterKey(found));
      const created = device = await found.requestDevice(recorded.device);
      if (abandoned) { created.destroy(); return undefined; }
      let lost = false;
      void created.lost.then(() => {
        lost = true;
        if (prepared?.discard === discard) prepared = undefined;
      });
      const { terrain, objects, picks, materials } = compilePipelines(created, recorded);
      const pending = objects.then(() => {
        if (objectCompiles.get(created) === pending) objectCompiles.delete(created);
        performance.mark("forge3d:warmup:objects-ready");
      });
      objectCompiles.set(created, pending);
      const picking = picks.then(() => {
        if (pickCompiles.get(created) === picking) pickCompiles.delete(created);
        performance.mark("forge3d:warmup:picks-ready");
      });
      pickCompiles.set(created, picking);
      const shading = materials.then(() => {
        if (materialCompiles.get(created) === shading) materialCompiles.delete(created);
        performance.mark("forge3d:warmup:materials-ready");
      });
      materialCompiles.set(created, shading);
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
  prepared = { power, request: GPUAdapter.prototype.requestDevice, adapter, discard, ready: prepare() };
}

let wanted: GPUPowerPreference | undefined;

/** Keeps one device ready for this preference. Undefined releases it. */
export function keepDeviceReady(power: GPUPowerPreference | undefined, load = loadManifest) {
  wanted = power;
  if (power) prepareDevice(power, load);
  else dropPreparedDevice();
}

/** Frees the prepared device, for example when memory is short. */
export function dropPreparedDevice() { prepared?.discard(); }

/** Replaces a device that a runtime has taken, for the next project. */
export function refillPreparedDevice() {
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
  const prototype = GPUAdapter.prototype, request = prototype.requestDevice;
  // A replaced requestDevice must see the viewport's own request.
  if (spare.power !== power || spare.request !== request) { spare.discard(); return create(); }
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
  try { return await create(); }
  finally {
    restore();
    if (!used) spare.discard();
  }
}
