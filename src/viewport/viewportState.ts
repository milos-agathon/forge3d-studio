import { ecoMaxPixels } from "../state/performanceProfile.ts";
import type { Asset, Project, SceneObject, ShadowTechnique, TerrainCompatibilityReason, TerrainPreview, ViewportMode } from "../bridge/types";
import { topImagery, topRamp } from "../state/cartography.ts";
import { terrainCompatibilityMessages } from "../state/terrainCompatibility.ts";
import { isRemoteDemPath } from "../state/terrainLadder.ts";
export { sceneObjectVisibility } from "./forge3dWebMapping.ts";
import { sceneObjectVisibility, viewportPose, chooseViewportBackend, studioToRuntime, supportsTransform, terrainGroundSpan, terrainHeightOrigin, type BackendState, type RendererPreference, type Triple } from "./forge3dWebMapping.ts";
import { sceneSun, type LightingSun } from "./lighting.ts";
import { computeRenderView } from "./viewMath.ts";
import { assetRevision, sameProject, type ProjectScope } from "./assetIdentity.ts";
export { assetRevision } from "./assetIdentity.ts";

export interface ViewportObject {
  id: string;
  parent?: string | null;
  visible: boolean;
  kind: SceneObject["kind"];
  translation: Triple;
  rotationDeg: Triple;
  scale: Triple;
  terrainRevision: string | null;
  terrainAssetRevision?: string;
  meshRevision?: string;
  textureRevision?: string;
}

export type TransformPreview = Pick<ViewportObject, "id" | "translation" | "rotationDeg" | "scale">;

export interface ViewportTerrainPreview extends Omit<TerrainPreview, "spanMetresPerUnit"> {
  spanMetresPerUnit: number | null;
}

export interface TerrainPreviewRequest extends ProjectScope {
  objectId: string;
  assetRevision: string;
  terrainRevision: string;
  resolution: number;
  zScale: number;
}

export interface ViewportTerrain {
  request: TerrainPreviewRequest;
  preview: ViewportTerrainPreview;
  /** Metre offset used to encode this grid, including GPU-admitted descendants. */
  heightOrigin: number;
  zScale: number;
  admission?: { owner: object; requestedResolution: number };
}

export interface ViewportCamera {
  eye: Triple;
  aim: { orbitTarget: Triple } | { forward: Triple };
  up: Triple;
  fovYDegrees: number;
  near: number;
  far: number;
}

export interface ViewportDimensions {
  cssWidth: number;
  cssHeight: number;
  width: number;
  height: number;
  pixelRatio: number;
}

export interface ViewportFrame extends ProjectScope {
  terrainCompatibility?: TerrainCompatibilityReason;
  objects: readonly ViewportObject[];
  assets: readonly Asset[];
  assetRevisions: ReadonlyMap<string, string>;
  settings: ViewportProjectSettings;
  terrains: ReadonlyMap<string, ViewportTerrain>;
  camera: ViewportCamera | null;
  dimensions: ViewportDimensions | null;
}

interface ViewportProjectSettings {
  mode: ViewportMode;
  gridVisible: boolean;
  hillshade: boolean;
  sunShadows: boolean;
  shadowTechnique: ShadowTechnique;
  shadowResolution: number;
  terrainSunShadows: boolean;
  sunVisibilityDistance: number;
  sunVisibilitySteps: number;
  imagery: { layerId: string; asset: Asset; revision: string } | null;
  elevationRamp: { layerId: string; colormap: string; strength: number } | null;
  environmentAssetId?: string;
  environmentRevision?: string;
  iblIntensity: number;
  environmentBackgroundIntensity: number;
  sun: LightingSun | null;
  exposure: number;
}

function viewportProjectSettings(project: Project | null, objects: ViewportObject[] = [],
  revisions: ReadonlyMap<string, string> = new Map()): ViewportProjectSettings {
  const imagery = topImagery(project);
  const asset = imagery && project?.assets.find(candidate => candidate.id === imagery.asset);
  const revision = asset && revisions.get(asset.id);
  const ramp = topRamp(project);
  const environmentAssetId = project?.render.environment ?? undefined;
  return { mode: project?.viewport.mode ?? "solid", gridVisible: project?.viewport.gridVisible ?? false,
    hillshade: project?.viewport.hillshade ?? true,
    sunShadows: project?.render.shadows ?? false,
    shadowTechnique: project?.render.shadowTechnique ?? "pcf", shadowResolution: project?.render.shadowResolution ?? 4096,
    terrainSunShadows: project?.render.sunVisibility ?? false,
    sunVisibilityDistance: project?.render.sunVisibilityDistance ?? 2000, sunVisibilitySteps: project?.render.sunVisibilitySteps ?? 32,
    imagery: imagery && asset && revision ? { layerId: imagery.id, asset, revision } : null,
    elevationRamp: ramp?.colormap ? { layerId: ramp.id, colormap: ramp.colormap, strength: ramp.strength ?? 1 } : null,
    environmentAssetId, environmentRevision: environmentAssetId ? revisions.get(environmentAssetId) : undefined,
    iblIntensity: project?.render.iblIntensity ?? 0,
    environmentBackgroundIntensity: project?.render.environmentBackgroundIntensity ?? 1,
    sun: sceneSun(objects), exposure: project?.render.exposure ?? 1.35 };
}

export function modellingGridVisible({ settings, objects }: ViewportFrame) {
  return settings.gridVisible && !objects.some(({ kind }) => kind.type === "terrain");
}

export function viewportTerrainBackend(frame: ViewportFrame, preference: RendererPreference,
  device: Pick<BackendState, "gpu" | "failure" | "presentationFailure"> & {
    failedTerrains?: ReadonlyMap<string, string>;
  }) {
  const { failedTerrains, ...capabilities } = device;
  const visible = frame.objects.filter(object => object.visible && object.kind.type === "terrain");
  const terrains = visible.filter(object => !failedTerrains?.has(object.id));
  const object = frame.settings.mode === "rendered" ? visible[0] : terrains[0] ?? visible[0];
  const terrain = object && frame.terrains.get(object.id);
  const { mode, sunShadows, shadowResolution } = frame.settings;
  if (frame.terrainCompatibility && mode !== "rendered") {
    return { backend: "compatibility" as const, reason: terrainCompatibilityMessages[frame.terrainCompatibility].reason,
      object, terrain, objects: [] };
  }
  const choice = chooseViewportBackend({ ...capabilities, preference, mode,
    terrainCount: terrains.length,
    transformSupported: !object || supportsTransform(object.rotationDeg, object.scale) });
  if (choice.backend !== "forge3d-web") return { ...choice, object, terrain, objects: [] as ViewportObject[] };
  if (sunShadows && (shadowResolution < 256 || shadowResolution > 4096 || (shadowResolution & (shadowResolution - 1)))) {
    return { backend: "unavailable" as const, reason: "WebGPU preview does not support this shadow map size",
      object, terrain, objects: [] as ViewportObject[] };
  }
  const objects = frame.objects.filter(item => item.visible &&
    (item.kind.type === "mesh" || item.kind.type === "camera" || item.kind.type === "light"));
  if (mode === "material" && objects.some(({ kind }) => kind.type === "mesh" && kind.source.type !== "gltf" && kind.material.texture)) {
    return { backend: "unavailable" as const, reason: "WebGPU Material preview does not support textured primitives",
      object, terrain, objects: [] as ViewportObject[] };
  }
  return { ...choice, object, terrain, objects };
}

// The shell's local and COG samplers both clamp requests to this range.
export function boundedTerrainResolution(requested: number, limit = 256): number | undefined {
  const resolution = Math.min(256, Math.floor(limit), Math.max(8, Math.floor(requested)));
  return Number.isFinite(resolution) && resolution >= 8 ? resolution : undefined;
}

/** The Inspector's terrain-resolution slider moves in steps of this many samples. */
export const TERRAIN_GRID_STEP = 32;

/** The slider steps next to `resolution` that the viewport may sample ahead, the finer one first.
 * Eco caps the slider at 64; the GPU texture limit caps both tiers. */
export function neighbourTerrainGrids(resolution: number, limit: number, eco: boolean): number[] {
  if (!Number.isInteger(resolution) || resolution % TERRAIN_GRID_STEP) return [];
  const top = Math.min(Math.floor(limit), eco ? 64 : 256);
  return [resolution + TERRAIN_GRID_STEP, resolution - TERRAIN_GRID_STEP].filter(grid => grid >= TERRAIN_GRID_STEP && grid <= top);
}

export function validateTerrainPreview(preview: TerrainPreview, limit = 256, expectedResolution?: number) {
  const { resolution, heights, spanXz, spanMetresPerUnit, minElevation, maxElevation } = preview;
  if (resolution > limit) throw new Error(`Terrain preview ${resolution} × ${resolution} exceeds the GPU texture limit of ${limit}`);
  // width/height are from the source or COG overview. The upload is the
  // sampler's square grid, whose dimensions come from resolution.
  if (!preview.ok || !Number.isInteger(resolution) || resolution < 8 || resolution > 256 ||
      !Array.isArray(heights) || heights.length !== resolution ** 2 || !heights.every(Number.isFinite)) {
    throw new Error("The DEM sampler returned an invalid height grid");
  }
  if (expectedResolution !== undefined && resolution !== expectedResolution) {
    throw new Error(`The DEM sampler returned ${resolution} × ${resolution} for a ${expectedResolution} × ${expectedResolution} request`);
  }
  if (!Array.isArray(spanXz) || spanXz.length !== 2 || !spanXz.every(value => Number.isFinite(value) && value > 0) ||
      (spanMetresPerUnit != null && (!Number.isFinite(spanMetresPerUnit) || spanMetresPerUnit <= 0)) ||
      !Number.isFinite(minElevation) || !Number.isFinite(maxElevation) || maxElevation < minElevation) {
    throw new Error("The DEM sampler returned an invalid footprint or elevation range");
  }
}

export function viewportDimensions(cssWidth: number, cssHeight: number, displayDpr: number, maxDpr = 2): ViewportDimensions {
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth <= 0 || cssHeight <= 0) {
    return { cssWidth, cssHeight, pixelRatio: 0, width: 0, height: 0 };
  }
  const dpr = Number.isFinite(displayDpr) && displayDpr > 0 ? displayDpr : 1;
  const pixelRatio = Math.min(maxDpr, dpr,
    maxDpr === 1 ? Math.sqrt(ecoMaxPixels / Math.max(1, cssWidth * cssHeight)) : Infinity);
  return { cssWidth, cssHeight, pixelRatio,
    width: Math.floor(cssWidth * pixelRatio), height: Math.floor(cssHeight * pixelRatio) };
}

export function cameraTarget(camera: ViewportCamera, distance = 1): Triple {
  if ("orbitTarget" in camera.aim) return camera.aim.orbitTarget;
  const [x, y, z] = camera.eye;
  const [dx, dy, dz] = camera.aim.forward;
  return [x + dx * distance, y + dy * distance, z + dz * distance];
}

export function firstVisibleTerrain<T extends Pick<SceneObject, "visible" | "kind">>(frame: { objects: readonly T[] }) {
  return frame.objects.find(object => object.visible && object.kind.type === "terrain");
}

/** Playback rebuilds the scene snapshot even when the same DEMs occupy the same places. */
export function sameCursorTerrain(a: ViewportFrame, b: ViewportFrame) {
  if (!sameProject(a, b) || a.terrains.size !== b.terrains.size) return false;
  if (a.terrains === b.terrains && a.objects === b.objects) return true;
  const next = new Map(b.objects.filter(o => b.terrains.has(o.id)).map(o => [o.id, o]));
  for (const before of a.objects) {
    const terrain = a.terrains.get(before.id);
    if (!terrain) continue;
    const after = next.get(before.id);
    if (b.terrains.get(before.id) !== terrain || !after || before.visible !== after.visible ||
        !before.translation.every((v,i) => v === after.translation[i]) ||
        !before.rotationDeg.every((v,i) => v === after.rotationDeg[i]) ||
        !before.scale.every((v,i) => v === after.scale[i])) return false;
  }
  return true;
}

export function viewportCameraObject(scene?: Project["scene"]) {
  return scene?.objects.find(o => o.id === scene.activeCamera && o.kind.type === "camera")
    ?? scene?.objects.find(o => o.kind.type === "camera");
}

export function nativeRenderView(frame: ViewportFrame, preview?: TerrainPreview) {
  const object = firstVisibleTerrain(frame);
  const terrain = object?.kind;
  const camera = frame.camera;
  if (!camera || !object || terrain?.type !== "terrain") return null;
  const legacyRemote = !terrain.worldSpanXz && isRemoteDemPath(frame.assets.find(asset => asset.id === terrain.asset)?.path);
  const measured = preview ?? frame.terrains.get(object.id)?.preview;
  // Legacy COG projects recorded source pixels without a world footprint.
  if (legacyRemote && !measured) return null;
  const span = terrain.worldSpanXz;
  const unit = terrain.spanMetresPerUnit ?? 1;
  const placement = supportsTransform(object.rotationDeg, object.scale)
    ? { translation: object.translation, scale: object.scale[0] } : null;
  const aim = cameraTarget(camera, 10);
  return computeRenderView({
    camera: placement ? studioToRuntime(camera.eye, placement) : camera.eye,
    aim: placement ? studioToRuntime(aim, placement) : aim,
    up: camera.up, fovDeg: camera.fovYDegrees, spanXz: measured ? terrainGroundSpan(measured) : span && [span[0] * unit, span[1] * unit],
    dimensions: terrain.dimensions,
    // Native camera keys use the project's full relief. A preview grid can
    // miss either extremum as its sampling resolution changes.
    elevationRange: terrain.elevationRange ?? null,
    zScale: terrain.zScale });
}

export function terrainSampleRevision(object: SceneObject, asset: Asset | undefined, generation?: number): string | null {
  if (object.kind.type !== "terrain" || !asset) return null;
  const { dimensions, worldOriginXz, worldSpanXz, elevationRange, spanMetresPerUnit } = object.kind;
  return JSON.stringify([assetRevision(asset, generation), dimensions, worldOriginXz, worldSpanXz, elevationRange,
    ...(spanMetresPerUnit == null ? [] : [spanMetresPerUnit])]);
}

export function terrainRequestObject(frame: ViewportFrame, request: TerrainPreviewRequest) {
  if (!sameProject(frame, request)) return;
  return frame.objects.find(object => object.id === request.objectId && object.visible &&
    object.terrainAssetRevision === request.assetRevision && object.terrainRevision === request.terrainRevision &&
    object.kind.type === "terrain" && object.kind.zScale === request.zScale);
}

/** Project previews have their own lifetime. Camera updates share the same
 * object list and accepted grids. A request token can only be completed once
 * for the terrain revision and project generation that issued it. */
export class ViewportModel {
  private requests = new Map<string, TerrainPreviewRequest>();
  private frame: ViewportFrame = { projectId: null, projectGeneration: 0, objects: [], assets: [], assetRevisions: new Map(),
    settings: viewportProjectSettings(null), terrains: new Map(), camera: null, dimensions: null };

  constructor(project: Project | null = null, generation = 0) {
    this.setProject(project, generation, false);
  }

  get current(): ViewportFrame { return this.frame; }

  setProject(project: Project | null, projectGeneration: number, cameraView: boolean, assetGenerations?: ReadonlyMap<string, number>,
    visibility = sceneObjectVisibility(project?.scene.objects), terrainCompatibility?: TerrainCompatibilityReason) {
    const projectId = project?.id ?? null;
    const assets = project?.assets ?? [];
    const byId = new Map(assets.map(asset => [asset.id, asset]));
    const assetRevisions = new Map(assets.map(asset => [asset.id, assetRevision(asset, assetGenerations?.get(asset.id))]));
    const viewCamera = cameraView ? viewportCameraObject(project?.scene)?.id : undefined;
    const objects = project?.scene.objects.map((object): ViewportObject => {
      const asset = object.kind.type === "terrain" ? byId.get(object.kind.asset) : undefined;
      const mesh = object.kind.type === "mesh" ? object.kind : undefined;
      const texture = mesh?.source.type === "primitive" ? mesh.material.texture : undefined;
      return { id: object.id, parent: object.parent, kind: object.kind,
        visible: visibility.get(object.id) === true && object.id !== viewCamera,
        ...viewportPose(object),
        meshRevision: mesh?.source.type === "gltf" ? assetRevisions.get(mesh.source.asset) : undefined,
        textureRevision: texture ? assetRevisions.get(texture) : undefined,
        terrainAssetRevision: asset && assetRevisions.get(asset.id),
        terrainRevision: terrainSampleRevision(object, asset, asset && assetGenerations?.get(asset.id)) };
    }) ?? [];
    const frame = { ...this.frame, projectId, projectGeneration, terrainCompatibility, objects, assets, assetRevisions,
      settings: viewportProjectSettings(project, objects, assetRevisions) };
    const terrains = new Map<string, ViewportTerrain>();
    for (const [id, request] of this.requests) {
      const accepted = this.frame.terrains.get(id);
      if (terrainRequestObject(frame, request)) {
        if (accepted) terrains.set(id, accepted);
        continue;
      }
      // Vertical exaggeration is applied on upload. Keep the immutable
      // sampled elevations for a relief-only edit, but retire the old token.
      // Pending reads, hidden objects, replacement projects and relinks
      // must still pass all the source/generation checks on a fresh request.
      const kind = accepted && objects.find(o => o.id === id)?.kind;
      if (accepted && kind?.type === "terrain" && kind.zScale !== request.zScale) {
        const next = { ...request, zScale: kind.zScale };
        if (terrainRequestObject(frame, next)) {
          this.requests.set(id, next);
          terrains.set(id, { ...accepted, request: next, zScale: next.zScale });
          continue;
        }
      }
      this.requests.delete(id);
    }
    frame.terrains = terrains;
    this.frame = frame;
  }

  setCamera(camera: ViewportCamera) {
    this.frame = { ...this.frame, camera };
  }

  setDimensions(dimensions: ViewportDimensions) {
    this.frame = { ...this.frame, dimensions };
  }

  beginTerrain(objectId: string, resolution: number): TerrainPreviewRequest | undefined {
    const object = this.frame.objects.find(object => object.id === objectId);
    if (!object?.visible || object.kind.type !== "terrain" || !object.terrainRevision || !object.terrainAssetRevision) return;
    const request = { projectId: this.frame.projectId, projectGeneration: this.frame.projectGeneration,
      objectId, terrainRevision: object.terrainRevision, assetRevision: object.terrainAssetRevision,
      resolution, zScale: object.kind.zScale };
    this.discardTerrain(objectId);
    this.requests.set(objectId, request);
    return request;
  }

  discardTerrain(objectId: string): boolean {
    this.requests.delete(objectId);
    if (!this.frame.terrains.has(objectId)) return false;
    const terrains = new Map(this.frame.terrains);
    terrains.delete(objectId);
    this.frame = { ...this.frame, terrains };
    return true;
  }

  isCurrent(request: TerrainPreviewRequest): boolean {
    return this.requests.get(request.objectId) === request && !!terrainRequestObject(this.frame, request);
  }

  /** Adopt the actual height texture without changing the project or its sampling preference. */
  admitTerrain(source: ViewportTerrain, resolution: number, heights: Float32Array, owner: object) {
    const { objectId } = source.request;
    if (this.frame.terrains.get(objectId) !== source || !this.isCurrent(source.request)) return;
    const origin = source.heightOrigin;
    // The dense runtime reduces by nearest source texel, including both
    // endpoints. Retain that texel's accepted metre elevation when it encodes
    // to the observed GPU value. This preserves sub-Float32 datum precision
    // for the editor mesh, drapes and subsequent uploads.
    const parent = source.preview;
    const sourceIndex = (i: number) => Math.round(i * (parent.resolution - 1) / (resolution - 1));
    const preview = { ...parent, resolution, heights: Array.from(heights, (height, i) => {
      const row = sourceIndex(Math.floor(i / resolution)), col = sourceIndex(i % resolution);
      const accepted = parent.heights[row * parent.resolution + col];
      return Math.fround(accepted - origin) === height ? accepted : height + origin;
    }) };
    validateTerrainPreview(preview, source.preview.resolution - 1, resolution);
    const request = this.beginTerrain(objectId, resolution);
    if (request) return this.acceptTerrain(request, preview, {
      owner, requestedResolution: source.admission?.requestedResolution ?? source.request.resolution,
    }, origin);
  }

  acceptTerrain(request: TerrainPreviewRequest, preview: TerrainPreview, admission?: ViewportTerrain["admission"],
    inheritedOrigin?: number): ViewportTerrain | undefined {
    if (!this.isCurrent(request)) return;
    if (this.frame.terrains.get(request.objectId)?.request === request) return;
    const terrain = { request, heightOrigin: inheritedOrigin ?? terrainHeightOrigin(preview), preview: { ...preview, spanMetresPerUnit: preview.spanMetresPerUnit ?? null }, zScale: request.zScale, admission };
    const terrains = new Map(this.frame.terrains);
    terrains.set(request.objectId, terrain);
    this.frame = { ...this.frame, terrains };
    return terrain;
  }
}
