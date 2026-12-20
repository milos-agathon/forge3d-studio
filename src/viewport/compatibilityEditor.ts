import type { Primitive } from "../bridge/types";
import { assetKey, assetSource, sameProject, type AssetSource } from "./assetIdentity.ts";
import { rampColor, type RampStop } from "./colormap.ts";
import { compatibilityBounds, compatibilityFit, compatibilityShadows,
  scratchVertexLimit, vertexBytes,
  drawCompatibilityFrame, rasterScratch, type CompatibilityGeometry, type CompatibilityImage, type CompatibilityMaterial,
  type CompatibilityBounds, type CompatibilityPickBuffer, type CompatibilitySky, type CompatibilitySurface, type RasterTiming } from "./compatibilityRaster.ts";
import { LaneFailure, sharedImage, sharedView, startLanePool, type LanePool, type LaneThreads,
  type SharedPlanes } from "./compatibilityLanes.ts";
import type { DisplayedPose } from "./transformRig";
import type { Pixel, StudioHit } from "./viewportPicking";
import type { TransformPreview, ViewportFrame, ViewportModel, ViewportObject, ViewportTerrain } from "./viewportState";
import { TERRAIN_VIEW_SIZE } from "./viewMath.ts";
import { AllocationRecovery, allocationFailure, frameLedger, FrameAllocationError, traceAllocation } from "./frameMemory.ts";
import type { Budget } from "../state/performanceProfile";

type Point = [number, number, number];
type Size = { width: number; height: number };

export { browserLanes } from "./compatibilityLanes.ts";

export interface CompatibilityPart {
  geometry: CompatibilityGeometry;
  material: CompatibilityMaterial;
  matrix?: readonly number[];
}

interface Options {
  budget: Budget;
  container: HTMLElement;
  model: ViewportModel;
  sky: CompatibilitySky;
  readPrimitive(primitive: Primitive): CompatibilityGeometry;
  readModel(source: AssetSource, node: string | null | undefined, signal: AbortSignal): Promise<CompatibilityPart[]>;
  readImage(source: AssetSource, drape: boolean, signal: AbortSignal): Promise<CompatibilityImage>;
  readRamp(name: string): Promise<RampStop[]>;
  worldMatrix(object: ViewportObject, hierarchy: ReadonlyMap<string, ViewportObject>): readonly number[];
  previewSun(objects: readonly ViewportObject[]): ViewportFrame["settings"]["sun"];
  invalidate(): void;
  /** Threads for large frames. Without them every frame draws on this thread. */
  lanes?: LaneThreads;
}

/** Waking the threads costs more than it saves on a small frame. */
const laneMinPixels = 200_000;

type TerrainFailures = ReadonlyMap<string, string>;

interface Presentation {
  frame: ViewportFrame;
  failedTerrains: TerrainFailures;
  selection: readonly string[];
  objectPreview?: TransformPreview;
  environment?: CompatibilitySky;
}

interface PresentedFrame {
  size?: Size;
  terrainId?: string;
  ready: boolean;
  problem?: string;
}

export interface CompatibilityEditor {
  canvas: HTMLCanvasElement;
  readonly drape: (Size & {level: number; settled: boolean}) | undefined;
  memory(): { retained: number; peak: number; raster: number; scratch: number; scene: number };
  present(view: Presentation, maxPixels?: number, memoryLimit?: number): PresentedFrame;
  pick(frame: ViewportFrame, pixel: Pixel, revision: number): StudioHit | null | undefined;
  displayedObject(frame: ViewportFrame, id: string, allowPrevious: boolean): (Size & {
    object: ViewportObject;
    hierarchy: ReadonlyMap<string, ViewportObject>;
    camera: DisplayedPose["camera"];
  }) | undefined;
  fit(): ReturnType<typeof compatibilityFit> | undefined;
  retry(): void;
  dispose(): void;
}

interface AssetEntry<T> {
  abort: AbortController;
  pending: boolean;
  value?: T;
  problem?: string;
}

const defaultSun = { direction: [-6 / Math.sqrt(133), -9 / Math.sqrt(133), -4 / Math.sqrt(133)] as Point,
  color: [1, 1, 1] as Point, intensity: 3 };
const clay = [0.254, 0.296, 0.323, 1] as const;
// The original 20 B/px raster plus 12 B/px for double-precision depth,
// inverse depth and elevation. The browser canvas is separate.
const bytesPerPixel = 4 + Uint32Array.BYTES_PER_ELEMENT + 3 * Float64Array.BYTES_PER_ELEMENT;
const vertexBookkeeping = 512;
const blendRecordBudget = 3 * 512;
function rasterPlanes(context: CanvasRenderingContext2D, width: number, height: number, colour?: Uint8ClampedArray) {
  const count = width * height;
  const image = context.createImageData(width, height);
  const memory = (bytes: number) => colour ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes);
  const depth = new Float64Array(memory(count * 8));
  const picks: CompatibilityPickBuffer = { owners: new Uint32Array(memory(count * 4)),
    inverseDepth: new Float64Array(memory(count * 8)), elevation: new Float64Array(memory(count * 8)) };
  const shared: SharedPlanes | undefined = colour && { width, height, colour, depth, picks };
  const bytes = image.data.byteLength + depth.byteLength + picks.owners.byteLength +
    picks.inverseDepth.byteLength + picks.elevation.byteLength;
  if (bytes !== count * bytesPerPixel) throw new FrameAllocationError();
  return { image, depth, picks, bytes, shared };
}
type Planes = ReturnType<typeof rasterPlanes>;

/** Count shared backing buffers once. The fixed reserve covers JS bookkeeping,
 * the separate scratch allowance includes transient blended surface data. */
function sceneStorage(surfaces: readonly CompatibilitySurface[], solid: boolean, sourceBuffers: ReadonlySet<ArrayBufferLike>) {
  const buffers = new Set(sourceBuffers);
  const textures = new Set<ArrayBufferLike>();
  const heights = new Set<ArrayLike<number>>();
  let opaque = 0, blended = 0, records = 0, large = 0;
  for (const {geometry, material} of surfaces) {
    const n = geometry.positions.length / 3;
    if (material.texture) textures.add(material.texture.data.buffer);
    for (const view of [geometry.positions, geometry.uv, geometry.indices, geometry.colours, material.texture?.data]) {
      if (view) buffers.add(view.buffer);
    }
    if (geometry.elevations) heights.add(geometry.elevations);
    if (!solid && material.alpha === "blend") {
      blended += n;
      records += Math.floor((geometry.indices?.length ?? n) / 3);
    } else if (n > scratchVertexLimit) large = Math.max(large, n);
    else opaque = Math.max(opaque, n);
  }
  const geometry = [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0) +
    [...heights].reduce((sum, values) => sum + values.length * Float64Array.BYTES_PER_ELEMENT, 0);
  const transient = (large + blended) * vertexBytes;
  // Upper bounds for per-vertex JS views and deferred clip fan records.
  const overhead = (opaque + large + blended) * vertexBookkeeping + records * blendRecordBudget;
  const textureBytes = [...textures].reduce((sum, buffer) => sum + buffer.byteLength, 0);
  return {geometry, opaque, transient, overhead, textureBytes};
}


function shareGeometry(geometry: CompatibilityGeometry): CompatibilityGeometry {
  const { positions, indices, uv, colours } = geometry;
  return { ...geometry, positions: sharedView(positions), indices: indices && sharedView(indices),
    uv: uv && sharedView(uv), colours: colours && sharedView(colours) };
}

function terrainGeometry(terrain: ViewportTerrain, ramp?: { stops: RampStop[]; strength: number }): CompatibilityGeometry {
  const { preview, zScale } = terrain;
  const { resolution, heights, minElevation, maxElevation, spanXz } = preview;
  const metres = preview.spanMetresPerUnit ?? 1;
  const units = TERRAIN_VIEW_SIZE / (Math.max(...spanXz) * metres);
  const width = spanXz[0] * metres * units, depth = spanXz[1] * metres * units;
  const count = resolution ** 2;
  const positions = new Float64Array(count * 3);
  const uv = new Float32Array(count * 2);
  const colours = ramp && new Float32Array(count * 4);
  const last = resolution - 1;
  for (let row = 0; row < resolution; row++) for (let col = 0; col < resolution; col++) {
    const vertex = row * resolution + col;
    const u = col / last, v = row / last;
    const elevation = heights[vertex] - minElevation;
    positions.set([(u - 0.5) * width, elevation * zScale * units, (v - 0.5) * depth], vertex * 3);
    uv.set([u, v], vertex * 2);
    if (ramp && colours) colours.set([...rampColor(ramp.stops, elevation / Math.max(1e-6, maxElevation - minElevation),
      ramp.strength, [clay[0], clay[1], clay[2]]), 1], vertex * 4);
  }
  const indices = new Uint32Array(last * last * 6);
  for (let row = 0; row < last; row++) for (let col = 0; col < last; col++) {
    const nw = row * resolution + col, sw = nw + resolution;
    // Keep the accepted terrain's NE/SW diagonal.
    indices.set([nw, sw, nw + 1, sw, sw + 1, nw + 1], (row * last + col) * 6);
  }
  return { positions, indices, uv, colours, elevations: heights };
}

function multiplyPoint(matrix: readonly number[], x: number, y: number, z: number): Point {
  return [
    matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
    matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
    matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14],
  ];
}

function isMirrored(m: readonly number[]): boolean {
  return m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) +
    m[8] * (m[1] * m[6] - m[2] * m[5]) < 0;
}

function place(part: CompatibilityPart, matrix: readonly number[], object: ViewportObject, share: boolean): CompatibilitySurface {
  const local = part.geometry.positions;
  const positions = share ? new Float64Array(new SharedArrayBuffer(local.byteLength)) : new Float64Array(local.length);
  for (let index = 0; index < local.length; index += 3) {
    const x = local[index], y = local[index + 1], z = local[index + 2];
    const point = part.matrix ? multiplyPoint(part.matrix, x, y, z) : [x, y, z] as const;
    positions.set(multiplyPoint(matrix, ...point), index);
  }
  const mirrored = isMirrored(matrix) !== (part.matrix ? isMirrored(part.matrix) : false);
  return { geometry: { ...part.geometry, positions }, material: part.material, objectId: object.id,
    terrain: object.kind.type === "terrain", mirrored };
}

function selectionBox(bounds: CompatibilityBounds): CompatibilitySurface {
  const positions: number[] = [];
  const corner = (index: number) => [1, 2, 4].map((bit, axis) => (index & bit ? bounds.max : bounds.min)[axis]);
  for (let index = 0; index < 8; index++) for (const bit of [1, 2, 4]) {
    if (!(index & bit)) positions.push(...corner(index), ...corner(index | bit));
  }
  return { geometry: { positions: Float64Array.from(positions), topology: "lines" },
    material: { colour: [0.863, 0.352, 0.019, 1], unlit: true } };
}

const grid: CompatibilitySurface = {
  geometry: { topology: "lines", positions: Float64Array.from(Array.from({ length: 21 }, (_, index) => {
    const axis = index - 10;
    return [axis, 0, -10, axis, 0, 10, -10, 0, axis, 10, 0, axis];
  }).flat()) },
  material: { colour: [0.032, 0.041, 0.052, 1], unlit: true },
};

function objectMarker(object: ViewportObject): CompatibilityPart {
  if (object.kind.type === "camera") {
    const height = Math.tan(object.kind.fovDeg * Math.PI / 360) * 1.15;
    const corners = [[-height, -height, -1.15], [height, -height, -1.15], [height, height, -1.15], [-height, height, -1.15]];
    return { geometry: { topology: "lines", positions: Float64Array.from(corners.flatMap((corner, i) =>
      [0, 0, 0, ...corner, ...corner, ...corners[(i + 1) % corners.length]])) },
    material: { colour: [0.31, 0.58, 0.9, 1], unlit: true } };
  }
  return { geometry: { topology: "lines", positions: Float64Array.of(
    -0.24, 0, 0, 0.24, 0, 0, 0, -0.24, 0, 0, 0.24, 0, 0, 0, -0.45, 0, 0, 0.24,
  ) }, material: { colour: [0.95, 0.7, 0.28, 1], unlit: true } };
}

export function mountCompatibilityEditor(options: Options): CompatibilityEditor {
  const { container, model } = options;
  const canvas = container.ownerDocument.createElement("canvas");
  canvas.className = "viewport-canvas viewport-canvas--compatibility";
  canvas.setAttribute("aria-label", "Compatibility editor viewport");
  canvas.hidden = true;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Canvas 2D is unavailable");
  container.prepend(canvas);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const models = new Map<string, AssetEntry<CompatibilityPart[]>>();
  const images = new Map<string, AssetEntry<CompatibilityImage>>();
  const ramps = new Map<string, AssetEntry<RampStop[]>>();
  const retained = new Set<string>();
  let assetVersion = 0;
  let pending = false;
  let problem: string | undefined;
  const recovery = new AllocationRecovery();
  const traceCosts = (globalThis as { forge3dTraceRasterCosts?: boolean }).forge3dTraceRasterCosts === true;
  let exhausted: { request: readonly unknown[]; error: FrameAllocationError } | undefined;
  let spare: Planes | undefined;
  let peak = 0;
  let reduced = false;
  const scratch = rasterScratch();
  let sharing = !!options.lanes;
  let pool: LanePool | undefined;
  let colour: Uint8ClampedArray = new Uint8ClampedArray();
  if (options.lanes) void startLanePool(options.lanes, signal).then(started => {
    if (signal.aborted) started.dispose();
    else pool = started;
  }, () => { sharing = false; });
  /** One colour buffer serves every generation. Each frame is copied into its own ImageData. */
  function sharedColour(pixels: number) {
    if (colour.length !== pixels * 4) colour = new Uint8ClampedArray(new SharedArrayBuffer(pixels * 4));
    return colour;
  }
  /** Each distinct colour buffer counts once: the lanes' current one and any a kept generation still holds. */
  function retainedMemory() {
    const colours = new Set([colour, displayed?.planes.shared?.colour, spare?.shared?.colour]);
    const colourBytes = [...colours].reduce((sum, buffer) => sum + (buffer?.byteLength ?? 0), 0);
    const raster = (displayed?.planes.bytes ?? 0) + (spare?.bytes ?? 0) + colourBytes;
    const canvasBytes = displayed ? displayed.size.width * displayed.size.height * 4 : 0;
    const sceneBytes = displayed?.storage ?? 0;
    return {retained:raster + scratch.bytes + sceneBytes + canvasBytes, raster, scratch:scratch.bytes, scene:sceneBytes};
  }
  function stopLanes() {
    sharing = false;
    pool?.dispose();
    pool = undefined;
    colour = new Uint8ClampedArray();
  }
  let scene: ReturnType<typeof buildScene> | undefined;
  let displayed: { frame: ViewportFrame; size: Size; scene: ReturnType<typeof buildScene>; planes: Planes; storage: number;
    surfaces: readonly CompatibilitySurface[]; projection: ReturnType<typeof drawCompatibilityFrame> } | undefined;

  function read<T>(frame: ViewportFrame, cache: Map<string, AssetEntry<T>>, key: string, label: string,
    load: (signal: AbortSignal) => Promise<T>, asset?: AssetSource) {
    retained.add(key);
    let entry = cache.get(key);
    if (!entry) {
      const request: AssetEntry<T> = { pending: true, abort: new AbortController() };
      cache.set(key, request);
      entry = request;
      const current = () => !signal.aborted && !request.abort.signal.aborted && cache.get(key) === request &&
        sameProject(frame, model.current) && (!asset || model.current.assetRevisions.get(asset.assetId) === asset.assetRevision);
      void Promise.resolve().then(() => {
        request.abort.signal.throwIfAborted();
        return load(request.abort.signal);
      }).then(value => {
        if (current()) request.value = value;
      }, cause => {
        if (current()) request.problem = `${label} · ${cause instanceof Error ? cause.message : String(cause)}`;
      }).finally(() => {
        if (!current()) return;
        request.pending = false;
        assetVersion++;
        options.invalidate();
      });
    }
    pending ||= entry.pending;
    problem ??= entry.problem;
    return entry.value;
  }

  function readImage(frame: ViewportFrame, assetId: string, drape: boolean) {
    const asset = frame.assets.find(file => file.id === assetId), revision = frame.assetRevisions.get(assetId);
    if (!asset || !revision) {
      problem ??= "Missing image asset · relink it in the Assets panel";
      return;
    }
    const source = assetSource(frame, asset, revision);
    return read(frame, images, `${assetKey(source)}:${drape ? options.budget.drape : "texture"}`, `Could not load ${asset.name}`,
      signal => options.readImage(source, drape, signal).then(image => sharing ? sharedImage(image) : image), source);
  }

  function prune<T>(cache: Map<string, AssetEntry<T>>) {
    for (const [key, entry] of cache) if (!retained.has(key)) {
      cache.delete(key);
      entry.abort.abort();
    }
  }

  function buildScene({ frame, failedTerrains, environment, objectPreview }: Presentation, previewKey: string | undefined,
    budget: Budget, costs?: { shadowsMs: number }) {
    retained.clear();
    pending = false;
    problem = undefined;
    const objects = objectPreview ? frame.objects.map(object => object.id === objectPreview.id
      ? { ...object, ...objectPreview } : object) : frame.objects;
    const hierarchy = new Map(objects.map(object => [object.id, object]));
    const surfaces: CompatibilitySurface[] = [];
    const markers: CompatibilitySurface[] = [];
    // History can keep primitive keys alive long after a scene is replaced.
    // Keep source coordinates only for parts still used by this scene.
    const primitives = new Map<Primitive, CompatibilityGeometry>();
    const sourceBuffers = new Set<ArrayBufferLike>();
    const solid = frame.settings.mode === "solid";
    const { imagery, elevationRamp } = frame.settings;
    // Reserve room for the previous presentation and the smallest legal
    // replacement before cloning or transforming any vertex data. Resizing
    // the canvas cannot make an oversized scene fit.
    const active = displayed?.planes.bytes ?? 0;
    const ceiling = budget.runtimeBytes - frameLedger({width:1,height:1},budget).total
      - active - active / bytesPerPixel * 4 - (displayed?.storage ?? 0)
      - (environment ?? options.sky).data.byteLength;
    const held = new Set<ArrayBufferLike>();
    let sceneBytes = frame.settings.sunShadows || frame.settings.terrainSunShadows ? 512 * 512 * 4 : 0;
    let deferred = 0, opaque = 0;
    function checkStorage(additional: number) {
      const required = sceneBytes + deferred + Math.max(opaque, scratch.bytes) + additional;
      if (required + (spare?.bytes ?? 0) > ceiling) spare = undefined;
      if (!Number.isSafeInteger(required) || required > ceiling) throw new FrameAllocationError();
    }
    function stage(part: CompatibilityPart, matrix: readonly number[], object: ViewportObject) {
      const {geometry, material} = part;
      if (object.kind.type === "mesh") sourceBuffers.add(geometry.positions.buffer);
      for (const data of [geometry.positions, geometry.uv, geometry.indices, geometry.colours, material.texture?.data]) {
        if (data && !held.has(data.buffer)) {
          sceneBytes += data.buffer.byteLength;
          held.add(data.buffer);
        }
      }
      const n = geometry.positions.length / 3;
      const working = n * (vertexBytes + vertexBookkeeping);
      if (!solid && material.alpha === "blend") {
        deferred += working + Math.floor((geometry.indices?.length ?? n) / 3) * blendRecordBudget;
      } else opaque = Math.max(opaque, working);
      sceneBytes += geometry.positions.byteLength + (geometry.elevations?.length ?? 0) * Float64Array.BYTES_PER_ELEMENT;
      checkStorage(0);
      return place(part, matrix, object, sharing);
    }
    for (const object of objects) {
      if (!object.visible) continue;
      const { kind } = object;
      const matrix = options.worldMatrix(object, hierarchy);
      if (kind.type === "terrain") {
        const terrain = frame.terrains.get(object.id);
        const failure = failedTerrains.get(object.id);
        if (!terrain) {
          pending ||= !failure;
          problem ??= failure;
          continue;
        }
        const texture = !solid && imagery ? readImage(frame, imagery.asset.id, true) : undefined;
        const stops = !solid && !imagery && elevationRamp
          ? read(frame, ramps, JSON.stringify([frame.projectGeneration, elevationRamp.colormap]), "Could not load elevation ramp",
            () => options.readRamp(elevationRamp.colormap))
          : undefined;
        const ramp = stops && elevationRamp ? { stops, strength: elevationRamp.strength } : undefined;
        const colour = texture || ramp ? [1, 1, 1, 1] as const : clay;
        const side = terrain.preview.resolution;
        // Position, transformed position, UV and optional RGBA, plus indices.
        checkStorage(side ** 2 * (48 + 8 + 8 + (ramp ? 16 : 0) + vertexBytes + vertexBookkeeping) + (side-1) ** 2 * 24);
        const geometry = terrainGeometry(terrain, ramp);
        if (sharing) geometry.elevations = sharedView(Float64Array.from(terrain.preview.heights));
        surfaces.push(stage({ geometry: sharing ? shareGeometry(geometry) : geometry,
          material: { colour, texture, doubleSided: true } }, matrix, object));
      } else if (kind.type === "mesh" && kind.source.type === "primitive") {
        const key = kind.source.primitive;
        let geometry = primitives.get(key) ?? scene?.primitives.get(key) ?? options.readPrimitive(key);
        if (sharing) geometry = shareGeometry(geometry);
        primitives.set(key, geometry);
        const texture = !solid && kind.material.texture ? readImage(frame, kind.material.texture, false) : undefined;
        surfaces.push(stage({ geometry, material: { colour: [...kind.material.baseColor, 1], texture,
          doubleSided: kind.source.primitive.type === "plane" } }, matrix, object));
      } else if (kind.type === "mesh") {
        if (kind.source.type !== "gltf") continue;
        const { asset, node } = kind.source;
        const file = frame.assets.find(candidate => candidate.id === asset);
        if (!file || !object.meshRevision) {
          problem ??= "Missing glTF asset · relink it in the Assets panel";
          continue;
        }
        const source = assetSource(frame, file, object.meshRevision);
        const parts = read(frame, models, JSON.stringify([assetKey(source), node]), `Could not load ${file.name}`,
          signal => options.readModel(source, node, signal).then(parts => !sharing ? parts : parts.map(part => ({ ...part,
            geometry: shareGeometry(part.geometry), material: !part.material.texture ? part.material
              : { ...part.material, texture: sharedImage(part.material.texture) } }))), source);
        for (const part of parts ?? []) surfaces.push(stage(part, matrix, object));
      } else {
        markers.push(stage(objectMarker(object), matrix, object));
      }
    }
    prune(models);
    prune(images);
    prune(ramps);
    const bounds = compatibilityBounds(surfaces);
    const lighting = {
      solid, exposure: frame.settings.exposure, sky: environment ?? options.sky,
      backdrop: environment, backdropIntensity: frame.settings.environmentBackgroundIntensity,
      ambientIntensity: frame.settings.iblIntensity,
      sun: (objectPreview ? options.previewSun(objects) : frame.settings.sun) ?? defaultSun,
      sunShadows: frame.settings.sunShadows, terrainShadows: frame.settings.terrainSunShadows,
      shadowResolution: frame.settings.shadowResolution,
    };
    const shadowStart = costs ? performance.now() : 0;
    const shadows = compatibilityShadows(surfaces, bounds, lighting);
    if (costs) costs.shadowsMs = performance.now() - shadowStart;
    surfaces.push(...markers);
    if (frame.settings.gridVisible && !frame.objects.some(object => object.kind.type === "terrain")) surfaces.push(grid);
    const outlines = new Map<string, CompatibilitySurface | undefined>();
    const shareSky = (sky: CompatibilitySky) => ({ ...sky, data: sharedView(sky.data) });
    const lanes = !sharing ? undefined : { surfaces,
      lighting: { ...lighting, sky: shareSky(lighting.sky), backdrop: environment && shareSky(environment) },
      shadows: shadows && { ...shadows.source, depth: sharedView(shadows.source.depth) } };
    return { lanes, frame, failedTerrains, environment, previewKey, assetVersion, hierarchy, surfaces, bounds,
      lighting, shadows, pending, problem, outlines, primitives, sourceBuffers };
  }

  function resetAllocation() {
    recovery.reset();
    exhausted = undefined;
    reduced = false;
  }

  function retireFrame() {
    displayed = spare = undefined;
    scratch.trim(0);
    resetAllocation();
    canvas.hidden = true;
    canvas.width = canvas.height = 0;
    pool?.release();
    colour = new Uint8ClampedArray();
  }

  function present(view: Presentation, maxPixels = 2_500_000, memoryLimit = options.budget.runtimeBytes): PresentedFrame {
    const { frame, failedTerrains, environment, selection, objectPreview } = view;
    if (signal.aborted || !frame.dimensions || !frame.camera) return { ready: false };
    const size = frame.dimensions;
    if (scene && !sameProject(scene.frame, frame)) {
      retireFrame();
      scene = undefined;
    }
    if (!size.width || !size.height) {
      retireFrame();
      return {ready:false};
    }
    const limit = Math.min(memoryLimit, options.budget.runtimeBytes);
    const budget = limit === options.budget.runtimeBytes ? options.budget : { ...options.budget, runtimeBytes: limit };
    const costs: (RasterTiming & { shadowsMs: number }) | undefined = traceCosts ? { shadowsMs: 0 } : undefined;
    const start = costs ? performance.now() : 0;
    const previewKey = objectPreview && JSON.stringify(objectPreview);
    const request = [size.width, size.height, maxPixels, limit, frame.objects, frame.terrains,
      frame.settings, environment, previewKey, assetVersion, JSON.stringify([...failedTerrains])];
    if (exhausted?.request.every((value, index) => value === request[index])) throw exhausted.error;
    if (exhausted) resetAllocation();
    const sameFailures = scene?.failedTerrains.size === failedTerrains.size &&
      [...failedTerrains].every(([id, reason]) => scene?.failedTerrains.get(id) === reason);
    if (!scene || scene.frame.objects !== frame.objects ||
        scene.frame.terrains !== frame.terrains || scene.frame.settings !== frame.settings ||
        scene.previewKey !== previewKey || !sameFailures || scene.assetVersion !== assetVersion || scene.environment !== environment) {
      try { scene = buildScene(view, previewKey, budget, costs); }
      catch (error) {
        if (error instanceof FrameAllocationError) exhausted = { request, error };
        throw error;
      }
    }
    const stagedAt = costs ? performance.now() : 0;
    const surfaces = [...scene.surfaces];
    let retiredOutlines = 0;
    const selected = new Set(selection);
    for (const [id, outline] of scene.outlines) if (!selected.has(id)) {
      if (displayed?.scene === scene && outline) retiredOutlines += outline.geometry.positions.byteLength;
      scene.outlines.delete(id);
    }
    for (const id of selection) {
      if (!scene.outlines.has(id)) {
        const bounds = compatibilityBounds(scene.surfaces.filter(surface => surface.objectId === id));
        scene.outlines.set(id, bounds && selectionBox(bounds));
      }
      const outline = scene.outlines.get(id);
      if (outline) surfaces.push(outline);
    }
    const storage = sceneStorage(surfaces, scene.lighting.solid, scene.sourceBuffers);
    // Threads read their own shared copies of the sky and shadow map.
    const copies = scene.lanes ? scene.lighting.sky.data.byteLength + (scene.shadows?.bytes ?? 0) : 0;
    const sceneBytes = storage.geometry + (scene.shadows?.bytes ?? 0) + scene.lighting.sky.data.byteLength + copies;
    const previous = displayed;
    const previousScene = previous && previous.scene !== scene ? previous.storage : retiredOutlines;
    const activeBytes = previous?.planes.bytes ?? 0;
    const retained = { cpu: activeBytes, attachments: activeBytes / bytesPerPixel * 4, staging: 0, readback: 0 };
    scratch.trim(storage.opaque);
    const extraBytes = sceneBytes + previousScene + storage.transient + storage.overhead +
      Math.max(scratch.bytes, storage.opaque * vertexBytes) +
      // The old and new colour buffers overlap during a resize.
      (sharing ? colour.byteLength + Math.min(maxPixels, size.width * size.height) * 4 : 0);
    const limits = { pixels: maxPixels, retained, extraBytes };
    const outlinedAt = costs ? performance.now() : 0;
    for (;;) {
      let plan;
      try { plan = recovery.plan(size, budget, limits); }
      catch (error) {
        if (error instanceof FrameAllocationError) exhausted = { request, error };
        throw error;
      }
      if (!plan) return {ready:false};
      const {width, height} = plan;
      const resize = canvas.width !== width || canvas.height !== height;
      if (spare && (spare.image.width !== width || spare.image.height !== height)) spare = undefined;
      try {
        const reuse = !!spare;
        if (!reuse) traceAllocation("compatibility-offer", {
          width, height, attempt: recovery.attempt, requestedWidth: size.width, requestedHeight: size.height,
        });
        const shared = !spare && sharing ? sharedColour(width * height) : undefined;
        // The staged scene and the shared colour buffer are live even if the planes are refused.
        const before = new Set([shared, previous?.planes.shared?.colour]);
        peak = Math.max(peak, activeBytes + sceneBytes + previousScene + storage.transient + scratch.bytes +
          [...before].reduce((sum, buffer) => sum + (buffer?.byteLength ?? 0), 0));
        const next = spare ?? rasterPlanes(context!, width, height, shared);
        spare = undefined;
        scratch.prepare(storage.opaque);
        // The lanes' shared colour buffers live outside the planes. A resize holds the old and the new one.
        const colours = new Set([next.shared?.colour, previous?.planes.shared?.colour]);
        const colourBytes = [...colours].reduce((sum, buffer) => sum + (buffer?.byteLength ?? 0), 0);
        const live = activeBytes + next.bytes + sceneBytes + previousScene + storage.transient +
          scratch.bytes + retained.attachments + width * height * 4 + colourBytes;
        peak = Math.max(peak, live);
        const drawStart = costs ? performance.now() : 0;
        const threaded = !!pool?.usable && !!scene.lanes && !!next.shared && width * height >= laneMinPixels;
        const projection = threaded
          ? pool!.draw(frame.camera, next.shared!, scene.lanes!, surfaces.slice(scene.surfaces.length), scratch, costs)
          : drawCompatibilityFrame(next.image, next.depth, frame.camera, surfaces, scene.lighting,
            scene.shadows, next.picks, scratch, costs);
        if (threaded) next.image.data.set(next.shared!.colour);
        const resizeStart = costs ? performance.now() : 0;
        // Until putImageData succeeds, picking must see the old planes. A
        // canvas resize clears its bitmap, so restore it on failed transfer.
        if (resize) {
          canvas.width = width;
          canvas.height = height;
        }
        const copyStart = costs ? performance.now() : 0;
        try {
          context!.putImageData(next.image, 0, 0);
        } catch (error) {
          if (resize && previous) {
            canvas.width = previous.size.width;
            canvas.height = previous.size.height;
            try { context!.putImageData(previous.planes.image, 0, 0); }
            catch { canvas.hidden = true; displayed = undefined; }
          }
          throw error;
        }
        const copiedAt = costs ? performance.now() : 0;
        canvas.hidden = false;
        const bufferSize = { width, height };
        displayed = { frame, size: bufferSize, scene, surfaces, projection, planes: next, storage: sceneBytes };
        spare = previous && previous.planes.bytes <= next.bytes * 4 ? previous.planes : undefined;
        const retainedBytes = next.bytes + (spare?.bytes ?? 0);
        const scratchBytes = storage.transient + storage.overhead + scratch.bytes;
        if (!reuse) traceAllocation("compatibility", {
          width, height, attempt: recovery.attempt, reserved: plan.ledger.total, limit, ledger: plan.ledger, limits,
          liveBytes: activeBytes, rasterBytes: next.bytes, retainedBytes, scratchBytes, drapeBytes: storage.textureBytes,
        });
        if (costs) {
          const end = performance.now();
          performance.mark("forge3d:raster:frame", { detail: {
            ...costs, threads: threaded ? pool!.threads : 1, sceneMs: Math.max(0, stagedAt - start - costs.shadowsMs), stageMs: drawStart - outlinedAt,
            outlinesMs: outlinedAt - stagedAt, drawMs: resizeStart - drawStart, resizeMs: copyStart - resizeStart,
            copyMs: copiedAt - copyStart, publishMs: end - copiedAt, totalMs: end - start,
            width, height, retainedBytes, scratchVertices: scratch.vertices.length,
            drapeBytes: storage.textureBytes, scratchBytes, generation: frame.projectGeneration,
          } });
        }
        const warning = reduced ? "Preview reduced after a memory refusal. Retry the renderer to restore full size." : undefined;
        return {size:bufferSize, terrainId:surfaces.find(surface => surface.terrain)?.objectId,
          ready:!scene.pending, problem:scene.problem ?? warning};
      } catch (error) {
        if (error instanceof LaneFailure) {
          // A stopped thread may still write to this generation. Abandon it
          // and draw the same frame here.
          stopLanes();
          spare = undefined;
          continue;
        }
        if (!allocationFailure(error)) throw error;
        spare = undefined;
        scratch.trim(0);
        if (!recovery.reduce(plan, error)) {
          scene = previous?.scene;
          const failure = new FrameAllocationError(error,
            "Viewport allocation failed within the memory budget. Reduce the window size or retry the renderer.");
          exhausted = { request, error: failure };
          throw failure;
        }
        reduced = true;
      }
    }
  }

  return {
    canvas, present, retry: resetAllocation,
    get drape() {
      const image = displayed?.surfaces.find(surface => surface.terrain && surface.material.texture)?.material.texture;
      return image && {width:image.width,height:image.height,level:0,settled:!displayed?.scene.pending};
    },
    memory() {
      const current = retainedMemory();
      return {...current, peak: Math.max(peak, current.retained)};
    },
    pick(frame, [x, y], revision) {
      const start = traceCosts ? performance.now() : 0;
      if (canvas.hidden || displayed?.frame !== frame || !frame.camera) return;
      const { size, surfaces, projection, scene, planes: { picks } } = displayed;
      if (x < 0 || y < 0 || x >= size.width || y >= size.height) return;
      const pixel = y * size.width + x;
      const id = surfaces[picks.owners[pixel] - 1]?.objectId;
      const object = id && scene.hierarchy.get(id);
      if (!object) return null;
      const inverseDepth = picks.inverseDepth[pixel];
      const offset = projection.ray(x + 0.5, y + 0.5).map(axis => axis / inverseDepth);
      const kind = object.kind.type;
      const hit = { id: object.id, kind, frameRevision: revision, distance: Math.hypot(...offset),
        worldPosition: frame.camera.eye.map((axis, i) => axis + offset[i]) as Point,
        elevation: kind === "terrain" ? picks.elevation[pixel] : undefined };
      if (traceCosts) performance.mark("forge3d:raster:pick", { detail: {
        revision, generation: frame.projectGeneration, pickMs: performance.now() - start,
      } });
      return hit;
    },
    displayedObject(frame, id, allowPrevious) {
      const camera = displayed?.frame.camera;
      if (canvas.hidden || !displayed || !camera || !sameProject(displayed.frame, frame) ||
          (!allowPrevious && displayed.frame !== frame) || !displayed.scene.surfaces.some(surface => surface.objectId === id)) return;
      const { hierarchy } = displayed.scene;
      const object = hierarchy.get(id), live = frame.objects.find(candidate => candidate.id === id);
      if (!object || !live?.visible || live.meshRevision !== object.meshRevision || live.textureRevision !== object.textureRevision) return;
      const { projection, size } = displayed;
      return { object, hierarchy, ...size, camera: {
        position: camera.eye, forward: projection.forward, up: projection.up, far: camera.far, fovYDegrees: camera.fovYDegrees,
        worldToScreen(point) {
          const hit = projection.project([point[0], point[1], point[2]]);
          if (hit) return { ...hit, depth: (hit.depth - camera.near) / (camera.far - camera.near) };
        },
        screenRay(x, y) {
          const ray = projection.ray(x, y), length = Math.hypot(...ray);
          return { origin: camera.eye, direction: ray.map(axis => axis / length) as Point };
        },
      } };
    },
    fit() {
      const frame = model.current;
      if (canvas.hidden || !scene?.bounds || scene.pending || !sameProject(scene.frame, frame) ||
          scene.frame.objects !== frame.objects || scene.frame.terrains !== frame.terrains ||
          !frame.camera || !frame.dimensions) return;
      return compatibilityFit(scene.bounds, frame.camera, frame.dimensions);
    },
    dispose() {
      lifetime.abort();
      retained.clear();
      prune(models);
      prune(images);
      prune(ramps);
      retireFrame();
      scene = undefined;
      stopLanes();
      traceAllocation("compatibility-dispose", {
        retainedBytes: 0, scratchVertices: scratch.vertices.length, retainedAssets: models.size + images.size + ramps.size,
      });
      canvas.remove();
    },
  };
}
