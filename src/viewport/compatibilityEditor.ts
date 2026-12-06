import type { Primitive } from "../bridge/types";
import { assetKey, assetSource, sameProject, type AssetSource } from "./assetIdentity";
import { rampColor, type RampStop } from "./colormap";
import { compatibilityBounds, compatibilityFit, compatibilityShadows,
  drawCompatibilityFrame, type CompatibilityGeometry, type CompatibilityImage, type CompatibilityMaterial,
  type CompatibilitySky, type CompatibilitySurface } from "./compatibilityRaster";
import type { ViewportFrame, ViewportModel, ViewportObject, ViewportTerrain } from "./viewportState";
import { TERRAIN_VIEW_SIZE } from "./viewMath";

type Point = [number, number, number];
type Drag = "orbit" | "pan" | "dolly";

export interface CompatibilityPart {
  geometry: CompatibilityGeometry;
  material: CompatibilityMaterial;
  matrix?: readonly number[];
}

export interface CompatibilityNavigation {
  enabled(): boolean;
  drag(kind: Drag, dx: number, dy: number, height: number): void;
  zoom(pixels: number): void;
  fit(eye: Point, target: Point, far: number): void;
  stop(): void;
}

interface Options {
  container: HTMLElement;
  model: ViewportModel;
  sky: CompatibilitySky;
  readPrimitive(primitive: Primitive): CompatibilityGeometry;
  readModel(source: AssetSource, node: string | null | undefined, signal: AbortSignal): Promise<CompatibilityPart[]>;
  readImage(source: AssetSource, drape: boolean, signal: AbortSignal): Promise<CompatibilityImage>;
  readRamp(name: string): Promise<RampStop[]>;
  worldMatrix(object: ViewportObject, hierarchy: ReadonlyMap<string, ViewportObject>): readonly number[];
  navigation: CompatibilityNavigation;
  invalidate(): void;
}

type TerrainFailures = ReadonlyMap<string, string>;

interface PresentedFrame {
  frame: ViewportFrame;
  ready: boolean;
  problem?: string;
}

export interface CompatibilityEditor {
  canvas: HTMLCanvasElement;
  present(frame: ViewportFrame, failedTerrains: TerrainFailures, environment?: CompatibilitySky): PresentedFrame;
  cancelNavigation(): void;
  fit(): void;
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
// Large high-DPR windows still use the same camera and CSS rectangle.
const maxPixels = 2_500_000;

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
  return { positions, indices, uv, colours };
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

function place(part: CompatibilityPart, matrix: readonly number[], terrain = false): CompatibilitySurface {
  const local = part.geometry.positions;
  const positions = new Float64Array(local.length);
  for (let index = 0; index < local.length; index += 3) {
    const x = local[index], y = local[index + 1], z = local[index + 2];
    const point = part.matrix ? multiplyPoint(part.matrix, x, y, z) : [x, y, z] as const;
    positions.set(multiplyPoint(matrix, ...point), index);
  }
  const mirrored = isMirrored(matrix) !== (part.matrix ? isMirrored(part.matrix) : false);
  return { geometry: { ...part.geometry, positions }, material: part.material, terrain, mirrored };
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
  const { container, model, navigation } = options;
  const canvas = container.ownerDocument.createElement("canvas");
  canvas.className = "viewport-canvas viewport-canvas--compatibility";
  canvas.setAttribute("aria-label", "Compatibility editor viewport");
  canvas.hidden = true;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Canvas 2D is unavailable");
  container.prepend(canvas);
  const events = new AbortController();
  const { signal } = events;
  const models = new Map<string, AssetEntry<CompatibilityPart[]>>();
  const images = new Map<string, AssetEntry<CompatibilityImage>>();
  const ramps = new Map<string, AssetEntry<RampStop[]>>();
  const primitives = new WeakMap<Primitive, CompatibilityGeometry>();
  const retained = new Set<string>();
  let assetVersion = 0;
  let pending = false;
  let problem: string | undefined;
  let image: ImageData | undefined;
  let depth = new Float32Array();
  let scene: ReturnType<typeof buildScene> | undefined;
  let drag: { pointer: number; kind: Drag; x: number; y: number } | undefined;

  function cancelNavigation() {
    const pointer = drag?.pointer;
    drag = undefined;
    if (pointer !== undefined && canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
  }

  function finish(event: PointerEvent) {
    if (drag?.pointer !== event.pointerId) return;
    cancelNavigation();
    navigation.stop();
  }

  canvas.addEventListener("pointerdown", event => {
    if (drag || !navigation.enabled() || !event.isPrimary || event.button < 0 || event.button > 2) return;
    const modified = event.shiftKey || event.ctrlKey || event.metaKey;
    const kind = event.button === 1 ? "dolly" : (event.button === 2) !== modified ? "pan" : "orbit";
    drag = { pointer: event.pointerId, kind, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
    event.preventDefault();
  }, { signal });
  canvas.addEventListener("pointermove", event => {
    if (!drag || drag.pointer !== event.pointerId) return;
    if (!navigation.enabled()) { cancelNavigation(); return; }
    navigation.drag(drag.kind, event.clientX - drag.x, event.clientY - drag.y, canvas.clientHeight);
    drag.x = event.clientX;
    drag.y = event.clientY;
  }, { signal });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
    canvas.addEventListener(type, finish, { signal });
  }
  canvas.addEventListener("wheel", event => {
    if (drag || !navigation.enabled()) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1;
    navigation.zoom(event.deltaY * unit);
    navigation.stop();
  }, { signal, passive: false });
  canvas.addEventListener("contextmenu", event => event.preventDefault(), { signal });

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
    return read(frame, images, `${assetKey(source)}:${drape}`, `Could not load ${asset.name}`,
      signal => options.readImage(source, drape, signal), source);
  }

  function prune<T>(cache: Map<string, AssetEntry<T>>) {
    for (const [key, entry] of cache) if (!retained.has(key)) {
      cache.delete(key);
      entry.abort.abort();
    }
  }

  function buildScene(frame: ViewportFrame, failed: TerrainFailures, environment?: CompatibilitySky) {
    retained.clear();
    pending = false;
    problem = undefined;
    const hierarchy = new Map(frame.objects.map(object => [object.id, object]));
    const surfaces: CompatibilitySurface[] = [];
    const markers: CompatibilitySurface[] = [];
    const solid = frame.settings.mode === "solid";
    const { imagery, elevationRamp } = frame.settings;
    for (const object of frame.objects) {
      if (!object.visible) continue;
      const { kind } = object;
      const matrix = options.worldMatrix(object, hierarchy);
      if (kind.type === "terrain") {
        const terrain = frame.terrains.get(object.id);
        const failure = failed.get(object.id);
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
        surfaces.push(place({ geometry: terrainGeometry(terrain, ramp),
          material: { colour, texture, doubleSided: true } }, matrix, true));
      } else if (kind.type === "mesh" && kind.source.type === "primitive") {
        const key = kind.source.primitive;
        let geometry = primitives.get(key);
        if (!geometry) {
          geometry = options.readPrimitive(kind.source.primitive);
          primitives.set(key, geometry);
        }
        const texture = !solid && kind.material.texture ? readImage(frame, kind.material.texture, false) : undefined;
        surfaces.push(place({ geometry, material: { colour: [...kind.material.baseColor, 1], texture,
          doubleSided: kind.source.primitive.type === "plane" } }, matrix));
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
          signal => options.readModel(source, node, signal), source);
        for (const part of parts ?? []) surfaces.push(place(part, matrix));
      } else {
        markers.push(place(objectMarker(object), matrix));
      }
    }
    prune(models);
    prune(images);
    prune(ramps);
    const bounds = compatibilityBounds(surfaces.length ? surfaces : markers);
    const lighting = {
      solid, exposure: frame.settings.exposure, sky: environment ?? options.sky,
      backdrop: environment, backdropIntensity: frame.settings.environmentBackgroundIntensity,
      ambientIntensity: frame.settings.iblIntensity, sun: frame.settings.sun ?? defaultSun,
      sunShadows: frame.settings.sunShadows, terrainShadows: frame.settings.terrainSunShadows,
      shadowResolution: frame.settings.shadowResolution,
    };
    const shadows = compatibilityShadows(surfaces, bounds, lighting);
    surfaces.push(...markers);
    if (frame.settings.gridVisible && !frame.objects.some(object => object.kind.type === "terrain")) surfaces.push(grid);
    return { frame, failed, environment, assetVersion, surfaces, bounds, lighting, shadows, pending, problem };
  }

  function present(frame: ViewportFrame, failed: TerrainFailures, environment?: CompatibilitySky): PresentedFrame {
    if (signal.aborted || !frame.dimensions || !frame.camera) return { frame, ready: false };
    const sameFailures = scene?.failed.size === failed.size && [...failed].every(([id, reason]) => scene?.failed.get(id) === reason);
    if (!scene || !sameProject(scene.frame, frame) || scene.frame.objects !== frame.objects ||
        scene.frame.terrains !== frame.terrains || scene.frame.settings !== frame.settings ||
        !sameFailures || scene.assetVersion !== assetVersion || scene.environment !== environment) {
      scene = buildScene(frame, failed, environment);
    }
    const size = frame.dimensions;
    const scale = Math.min(1, Math.sqrt(maxPixels / (size.width * size.height)));
    const width = Math.max(1, Math.floor(size.width * scale)), height = Math.max(1, Math.floor(size.height * scale));
    if (!image || image.width !== width || image.height !== height) {
      canvas.width = width;
      canvas.height = height;
      image = context!.createImageData(width, height);
      depth = new Float32Array(width * height);
    }
    drawCompatibilityFrame(image, depth, frame.camera, scene.surfaces, scene.lighting, scene.shadows);
    context!.putImageData(image, 0, 0);
    canvas.hidden = false;
    return { frame, ready: !scene.pending, problem: scene.problem };
  }

  return {
    canvas, present, cancelNavigation,
    fit() {
      const frame = model.current;
      if (!navigation.enabled() || !scene?.bounds || !sameProject(scene.frame, frame) ||
          scene.frame.objects !== frame.objects || scene.frame.terrains !== frame.terrains ||
          !frame.camera || !frame.dimensions) return;
      cancelNavigation();
      const fit = compatibilityFit(scene.bounds, frame.camera, frame.dimensions);
      navigation.fit(fit.eye, fit.target, fit.far);
    },
    dispose() {
      cancelNavigation();
      events.abort();
      retained.clear();
      prune(models);
      prune(images);
      prune(ramps);
      scene = image = undefined;
      depth = new Float32Array();
      canvas.width = canvas.height = 0;
      canvas.remove();
    },
  };
}
