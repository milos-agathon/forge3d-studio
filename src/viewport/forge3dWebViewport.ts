import { resolveBudget, type Budget } from "../state/performanceProfile";
import type { CameraMove } from "../state/agentCommands";
import { ReplacedTextures } from "./deviceCalls";
import { AllocationRecovery, allocationFailure, checkDrapeHeader, drapeMemory, FrameAllocationError, measuredFramePeak, resizeFrame, runtimeFootprint, startRuntime, uploadFrameVectors, traceAllocation, type FrameConstraints } from "./frameMemory";
import { disposeViewportResources } from "./presentation";
import { addMapStrokes, type MapStrokeLayer } from "./mapStrokes";
import { diffuseEnvironment } from "./polygonEnvironment";
import { EnvironmentBackdrop } from "./environmentBackdrop";
import { addMapFills, orderFills, type FillLight, type MapFillLayer } from "./mapPolygons";
import { sceneSun } from "./lighting";
import { deferredLimitMs, dropPreparedDevice, pendingObjectPipelines, pendingPickPipelines, refillPreparedDevice, withPreparedDevice } from "./webgpuWarmup";
import { frustumCrossings, frustumMembers, frustumOnlyRebuild } from "./batchRebuilds";
import { declineWaitingDraw, presentStaged, type Staged } from "./frameStaging";
import { warmMarkerPass, buildObjects, orderedObjectDraws, submitObjectBatches, objectMaskPass, helperVectors, updateFaces, updateRasterPrimitives, type DisplayedDraw } from "./viewportObjects";
import { base64ToArrayBuffer, loadAssetScene, type ReadMesh } from "./assets";
import { assetSource, sameProject, type AssetSource, type ProjectScope } from "./assetIdentity";
import { bridge } from "../bridge/env";
import type { RampStop } from "./colormap";
import { importedPrimitives, type ImportedPrimitive } from "./gltfPrimitives";
import { MaterialHelpers } from "./materialHelpers";
import { MapPresentation, uploadCompactMap, type MapScratch } from "./mapPresentation";
import { MODELLING_GRID_DIVISIONS, MODELLING_GRID_SIZE, nearMapEdges, terrainMapFrame } from "./mapGrid";
import { terrainGridArtwork, ViewportGrid, type GridDraw, type TerrainGridArtwork } from "./viewportGrid";
import * as THREE from "three";
import type { Camera, CameraInput, Forge3DRuntime, LightCollection, LightingSnapshot, TerrainDataset, TerrainMaterialImage, IblSnapshot, RgbeImage, SunVisibilityOptions } from "@forge3d/web";
import { cameraInput, framebufferProjection, studioToRuntime, imageryMipLevel, queryTerrainDataset, runtimeToStudio, terrainInput, terrainOverlays, terrainTransform,
  type RendererPreference, type TerrainTransform } from "./forge3dWebMapping";
import { depthTieWindow, measurePixelDepth, surfacePositionAtDepth, pickSurfaces, strokeNearPixel, terrainOccludes, terrainRayMetres, projectMeshFaces, type PickSurfaces, type Pixel, type StudioHit, type PixelDepthHints } from "./viewportPicking";
import { hillshadePixels } from "./hillshade";
import type { DrapeMipRequest } from "./drapeMip.worker";
import { cameraTarget, modellingGridVisible, terrainRequestObject, validateTerrainPreview, viewportTerrainBackend,
  type ViewportFrame, type ViewportObject, type ViewportTerrain } from "./viewportState";

export type TerrainPresentation = { submitted: false } | { submitted: true; owner: ViewportReadback; width: number; height: number };
interface DrapeLevel { image?: TerrainMaterialImage; error?: string }
interface DrapeSource extends ProjectScope {
  resolution: number;
  owner: ViewportReadback;
  abort: AbortController;
  objectId: string;
  terrainRevision: string;
  layerId: string;
  assetRevision: string;
  levels: Map<number, DrapeLevel>;
  transferBytes?: number;
  presented?: { image: TerrainMaterialImage; level: number };
}
interface RampRequest { layerId: string; colormap: string; stops?: RampStop[]; error?: string }
interface PresentedAppearance {
  skyIntensity: number;
  iblEnvironmentRevision?: string;
  backgroundIntensity: number;
  backgroundEnvironmentRevision?: string;
  mapDisplayBytes?: number;
  drape?: { width: number; height: number; level: number; settled: boolean };
}

type WebModule = typeof import("@forge3d/web");
type DisplayVectors = ReturnType<typeof helperVectors>;
interface SelectionFrame {
  key: string;
  boxes: Map<string, THREE.Box3>;
  display: DisplayVectors;
}
interface ImportedDraws {
  source: AssetSource;
  node: string | null;
  owner: ViewportReadback;
  draws?: ImportedPrimitive[];
  error?: string;
  started: number;
}
interface EnvironmentIbl { snapshot?: IblSnapshot; error?: string }

export interface ViewportEnvironment extends AssetSource {
  pixels: RgbeImage;
  irradiance?: FillLight["irradiance"];
}

interface View {
  environment?: ViewportEnvironment;
  failedTerrains?: ReadonlyMap<string, string>;
  mapStrokes?: MapStrokeLayer[];
  mapFills?: MapFillLayer[];
  mapTerrain?: ViewportTerrain;
  mapGridOn: boolean;
  preference: RendererPreference;
  compatibilityReady?: boolean;
  compatibilityError?: string;
  background: THREE.Color;
  clay: THREE.Color;
  projectionCamera: THREE.PerspectiveCamera;
  frame: ViewportFrame;
  selection: readonly string[];
  objectPreview?: Pick<ViewportObject, "id" | "translation" | "rotationDeg" | "scale">;
  sampling: { terrainResolution: number; remoteRung: number };
  readMesh: ReadMesh;
}

interface UploadedTerrain {
  terrain: ViewportTerrain;
  image?: TerrainMaterialImage;
  ramp?: { stops: RampStop[]; strength: number };
  hillshade?: Uint8Array;
  sunVisibilityKey: string;
  dataset: TerrainDataset;
  heightRange: [number,number];
  mapGrid?: TerrainGridArtwork;
}

interface SubmittedFrame {
  owner: ViewportReadback;
  mapRevision: number;
  sequence: number;
  source: ViewportFrame;
  camera: Camera;
  placement: typeof emptyTransform;
  ground?: PickSurfaces["terrain"];
  scene: ReturnType<typeof buildObjects>;
  projected: Map<DisplayedDraw, ReturnType<typeof projectMeshFaces>>;
  masks: Map<string, Promise<Uint8Array>>;
  pixelDepths?: Map<string, Promise<number>>;
  visibleIds: string[];
  /** Objects waiting for their pipelines are left out of this frame (P01). */
  objectsHeld?: boolean;
  /** A glTF import of this frame is still loading. Its bounds aren't known yet. */
  importsPending?: boolean;
  /** Imports whose draws this frame installed. Each new one is memory-verified. */
  importsInstalled?: number;
  projectId: string | null;
  projectGeneration: number;
  width: number;
  height: number;
  terrain?: { upload: UploadedTerrain; transform: TerrainTransform };
  grid?: GridDraw;
  backdrop?: { camera: THREE.PerspectiveCamera; intensity: number };
}

const emptyTransform = { translation: [0, 0, 0] as [number, number, number], scale: 1 };
const selectionWarningPrefix = "Selection outline unavailable · ";
/** The longest Fit waits for a glTF import that hasn't settled. */
const importWaitMs = 30_000;
const skippedFrame = Symbol("WebGPU skipped a frame");
const maxSurfaceRetries = 3;

function samePlacement(transform: TerrainTransform, object: ViewportObject) {
  return transform.objectScale === object.scale[0] &&
    transform.translation.every((value, axis) => value === object.translation[axis]);
}
const defaultSun = { direction: new THREE.Vector3(-6, -9, -4).normalize().toArray(), color: [1, 1, 1] as [number, number, number], intensity: 3 };

function terrainBounds({ upload, transform }: NonNullable<SubmittedFrame["terrain"]>) {
  const [x, z] = transform.gridHalfSpanXz;
  const grid = upload.dataset;
  const y = (height: number) => (height - grid.domain[0]) * grid.exaggeration;
  return new THREE.Box3(new THREE.Vector3(-x, y(grid.statistics.min), -z),
    new THREE.Vector3(x, y(grid.statistics.max), z));
}

export function viewportErrorReason(error: unknown): string {
  const cause = error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
  return error && typeof error === "object" && "code" in error ? `${error.code} · ${cause}` : cause;
}

function compatibilityReason(reason: string) {
  if (reason.startsWith("WebGPU recovery failed · ")) return "WebGPU recovery failed · Device recreation rejected";
  if (reason.startsWith("WebGPU startup failed · WEBGPU_ADAPTER_UNAVAILABLE · ")) {
    return "WebGPU startup failed · No compatible WebGPU adapter is available";
  }
  if (reason.startsWith("WebGPU startup failed · DEVICE_REQUEST_FAILED · ")) {
    return "WebGPU startup failed · Device request failed";
  }
  return reason;
}

function resourceLimit(error: unknown) {
  return !!error && typeof error === "object" && "code" in error && error.code === "RESOURCE_LIMIT_EXCEEDED";
}

// The desktop retained-dataset control exercises the same query as the viewport.
export { queryTerrainDataset };

// Display mutations on the pinned facade are synchronous only outside a capture.
// All Studio GPU reads go through this handle, including development diagnostics.
class PendingMarker extends Error {
  readonly ready: Promise<void>;
  constructor(ready: Promise<void>) { super("Preparing pick pipelines"); this.ready = ready; }
}

// The timer belongs to the waiter. A retired owner never depends on a
// browser compilation promise settling before it can finish teardown.
function waitForPreparation(ready: Promise<void>, current: () => boolean, end: number, renew = false) {
  const deadline = renew ? end + 2 * deferredLimitMs : end;
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const poll = () => {
      if (!current()) return reject(new DOMException("Retired pipeline request", "AbortError"));
      const now = performance.now();
      if (now >= end) {
        if (now >= deadline) return reject(new Error("Object pipeline preparation timed out"));
        // Display waits renew without retaining another listener on a stuck job.
        end = Math.min(deadline, now + deferredLimitMs);
      }
      timer = setTimeout(poll, Math.min(100, end - now));
    };
    poll();
    ready.then(() => { clearTimeout(timer); resolve(); }, error => { clearTimeout(timer); reject(error); });
  });
}

export class ViewportReadback {
  #web: Forge3DRuntime;
  #idle?: Promise<void>;
  deviceLost = false;
  get idle() { return this.#idle; }

  overlay?: MaterialHelpers;
  map?: MapPresentation;
  grid?: ViewportGrid;
  constructor(web: Forge3DRuntime, private encodePng: WebModule["encodePng"],
    private invalidateUploads: () => void, private presentDisplay: () => boolean,
    private setVectors: (vectors: DisplayVectors["vectors"]) => void, private device: GPUDevice | undefined,
    private onDeviceLost: () => void) {
    this.#web = web;
    void this.device?.lost.then(() => this.markDeviceLost());
  }
  get width() { return this.#web.width; }
  get height() { return this.#web.height; }
  get disposed() { return this.#web.disposed; }
  get live() { return !this.deviceLost && !this.#web.disposed && this.#web.getCapabilities().deviceState === "ready"; }
  clearColor() { return this.#web.clearColor(); }
  getCapabilities() { return this.#web.getCapabilities(); }
  getTerrainOverlayReport() { return this.#web.getTerrainOverlayReport(); }
  getTerrainGeometryReport() { return this.#web.getTerrainGeometryReport(); }
  getShadowReport() { return this.#web.getShadowReport(); }
  getScatterStats() { return this.#web.getScatterStats(); }
  getMemoryReport() { return this.#web.getMemoryReport(); }

  private markDeviceLost() {
    if (this.deviceLost) return;
    this.deviceLost = true;
    this.onDeviceLost();
  }

  private checkCurrent(current?: () => boolean) {
    if (!this.live || current?.() === false) throw new DOMException("The readback owner was retired", "AbortError");
  }

  private track<T>(operation: () => Promise<T>, current?: () => boolean) {
    const result = (this.#idle ?? Promise.resolve()).then(() => {
      this.checkCurrent(current);
      return operation();
    }).then(value => {
      this.checkCurrent(current);
      return value;
    });
    const idle = result.then(() => {}, () => {});
    this.#idle = idle;
    void idle.then(() => { if (this.#idle === idle) this.#idle = undefined; });
    return result;
  }

  // A warm-up device may still be compiling the object and pick pipelines
  // (P01, P02). A mask or depth-marker pass drawn before they finish makes the
  // runtime compile them on the GPU process's main thread, which stalls every
  // frame for seconds. Wait inside the tracked read: draws hold the displayed frame meanwhile.
  // The wait ends early when the owner retires or the device is lost, so that a
  // compile which never settles cannot hold this read and the owner's teardown.
  private async objectPipelines(current?: () => boolean) {
    const pending = pendingPickPipelines(this.device);
    if (!pending) return;
    try {
      await waitForPreparation(pending, () => this.live && current?.() !== false, performance.now() + deferredLimitMs);
    } catch (error) {
      // Fixed warm-up is advisory. Exact marker readiness is required below.
      this.checkCurrent(current);
    }
    this.checkCurrent(current);
  }

  private async readGpu<T>(result: Promise<T>) {
    try { return await result; }
    catch (error) {
      // A failed mapAsync can settle before GPUDevice.lost is delivered.
      // Let the queue report its state before attempting any restore setters.
      if (this.device && !this.#web.disposed) {
        try { await this.device.queue.onSubmittedWorkDone(); }
        catch { this.markDeviceLost(); }
      }
      throw error;
    }
  }

  drainBeforeResize() {
    const device = this.device;
    if (!device) return;
    // ResizeObserver can beat GPUDevice.lost. Drawing into a destroyed
    // surface can trap inside W12 and prevent even dispose() from returning.
    // Reuse the readback barrier so retirement and later draws see one fence.
    void this.track(() => device.queue.onSubmittedWorkDone()).catch(() => this.markDeviceLost());
  }

  private restore(operations: (() => void)[]) {
    if (!this.live) return;
    const retry: (() => void)[] = [];
    for (const operation of operations) {
      try { operation(); }
      catch { retry.push(operation); }
    }
    // A later setter can release temporary resources needed by an earlier
    // one. Retry only the failed restorations, after all the others have run.
    const errors = [];
    for (const operation of retry) {
      try { operation(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) {
      this.invalidateUploads?.();
      throw errors[0];
    }
  }

  private restoreScene(submitted: SubmittedFrame, lights: LightingSnapshot, display: DisplayVectors, current: () => boolean) {
    if (!this.live) return;
    if (!current()) {
      this.invalidateUploads();
      return;
    }
    const web = this.#web;
    this.restore([
      () => web.setLighting(lights),
      () => web.setMaterials(submitted.scene.materials),
      () => web.setScatterBatches(submitted.scene.batches),
      // Release the mask and depth marker allocations before readmitting the
      // framebuffer-sized vector pass under the original scene's budget.
      () => { if (display.vectors) this.setVectors(display.vectors); },
    ]);
    if (this.live) {
      this.requirePrepared();
      if (this.map || this.overlay || this.grid || display.vectors) this.presentDisplay();
    }
  }

  mapHit(pixel: Pixel, current: () => boolean) {
    return this.track(async () => {
      try {
        const result = await this.readGpu(this.#web.readVectorPickMap({x:pixel[0], y:pixel[1], width:1, height:1}));
        return { featureId: result.ids[0], depth: result.depth[0] };
      } finally {
        // The native read renders its own frame without Studio's display resolve.
        if ((this.map || this.grid) && this.live && current()) this.presentDisplay();
      }
    }, current);
  }

  private restoreVectors(display: DisplayVectors, current: () => boolean) {
    if (!this.live) return;
    if (!current()) {
      this.invalidateUploads();
      return;
    }
    this.restore([() => this.setVectors(display.vectors)]);
    this.presentDisplay();
  }

  vectorHit(pixel: Pixel, icons: ReturnType<typeof helperVectors>, display: ReturnType<typeof helperVectors>, current: () => boolean) {
    return this.track(async () => {
      const web = this.#web;
      const region = { x: pixel[0], y: pixel[1], width: 1, height: 1 };
      // Material paints its decorations after tone mapping. The native icon
      // read presents a frame of its own, so restore both the packet and pixels.
      if (this.overlay) {
        try {
          this.setVectors(icons.vectors);
          const map = await this.readGpu(web.readVectorPickMap(region));
          const id = icons.owners.get(map.ids[0]);
          return id && {id, depth: map.depth[0]};
        } finally { this.restoreVectors(display, current); }
      }
      let map = await this.readGpu(web.readVectorPickMap(region));
      this.checkCurrent(current);
      // Box features have IDs but no owner. Only a box-covered sample
      // needs a second pass to find a frustum or ray underneath.
      if (map.ids[0] && !display.owners.has(map.ids[0])) {
        try {
          this.setVectors(icons.vectors);
          map = await this.readGpu(web.readVectorPickMap(region));
        } finally { this.restoreVectors(display, current); }
      } else if ((this.map || this.grid) && this.live) {
        this.presentDisplay();
      }
      const id = icons.owners.get(map.ids[0]);
      return id && { id, depth: map.depth[0] };
    }, current);
  }

  private requirePrepared() {
    const preparation = this.#web.prepareObjectPipelines();
    if (preparation.failed || preparation.pending) throw new PendingMarker(preparation.ready);
  }

  private async markerRead<T>(operation: () => Promise<T>, current: () => boolean) {
    const end = performance.now() + deferredLimitMs;
    for (;;) {
      try { return await this.track(operation, current); }
      catch (error) {
        if (!(error instanceof PendingMarker)) throw error;
        // The operation's finally block has restored display state. Release
        // the tracked read before waiting, so a newer draw can cancel us.
        await waitForPreparation(error.ready, () => this.live && current(), end);
        this.checkCurrent(current);
      }
    }
  }

  warmMarkers(module: WebModule, submitted: SubmittedFrame, lights: LightCollection, current: () => boolean) {
    try {
      if (!current() || this.idle || !submitted.scene.drawn.length) return;
      const web = this.#web;
      const original = lights.snapshot();
      const dark = new module.LightCollection();
      dark.setExposure(0);
      const mask = warmMarkerPass(module, submitted.scene);
      // No read or presentation here. Leave the admitted vector pass alone.
      web.setLighting(dark.snapshot());
      web.setMaterials(mask.materials);
      web.setScatterBatches(mask.batches);
      void web.prepareObjectPipelines().ready.catch(error => { if (current()) console.warn("Marker preparation failed", error); });
      web.setLighting(original);
      web.setMaterials(submitted.scene.materials);
      web.setScatterBatches(submitted.scene.batches);
    } catch (error) {
      console.warn("Marker preparation failed", error);
      this.invalidateUploads();
    }
  }

  readObjectMask(module: WebModule, id: string, submitted: SubmittedFrame, lights: LightingSnapshot,
    display: ReturnType<typeof helperVectors>, current: () => boolean) {
    return this.markerRead(async () => {
      await this.objectPipelines(current);
      const web = this.#web;
      const dark = new module.LightCollection();
      dark.setExposure(0);
      const ground = id === submitted.ground?.id;
      try {
        if (display.vectors) this.setVectors(null);
        web.setLighting(dark.snapshot());
        const maskPass = objectMaskPass(module, submitted.scene, objectId => objectId === id, ground);
        web.setMaterials(maskPass.materials);
        web.setScatterBatches(maskPass.batches);
        this.requirePrepared();
        const rgba = await this.readGpu(web.readRgba()), mask = new Uint8Array(rgba.length / 4);
        for (let i = 0; i < mask.length; i++) {
          const p = i * 4;
          const red = Math.max(0, rgba[p] - rgba[p + 1]);
          mask[i] = red;
        }
        return mask;
      } finally {
        this.restoreScene(submitted, lights, display, current);
      }
    }, current);
  }

  // Compare a constant-depth marker against the original submitted draws.
  // Preserving their geometry, transforms and order includes the face the
  // GPU actually rasterized, even if the centre ray hits a different face.
  readPixelDepth(module: WebModule, submitted: SubmittedFrame, pixel: Pixel, depths: PixelDepthHints,
    display: ReturnType<typeof helperVectors>, lights: LightingSnapshot, current: () => boolean, owner?: string) {
    return this.markerRead(async () => {
      await this.objectPipelines(current);
      const web = this.#web, { camera } = submitted;
      const dark = new module.LightCollection();
      dark.setExposure(0);
      const ground = owner !== undefined && owner === submitted.ground?.id;
      const maskPass = objectMaskPass(module, submitted.scene, id => id === owner, ground);
      const materialIndex = ground ? 2 : owner ? 0 : 1;
      const { batches } = maskPass;
      const [x, y] = pixel;
      const offset = 4 * (y * submitted.width + x);
      try {
        web.setLighting(dark.snapshot());
        if (display.vectors) this.setVectors(null);
        web.setMaterials(maskPass.materials);
        // The marker spans the entire sample. Its plane moves by one 24-bit
        // depth increment in the last comparison and never reaches the canvas.
        return await measurePixelDepth(depths, async depth => {
          this.checkCurrent(current);
          const positions = new Float32Array([[x-4,y-4], [x-4,y+12], [x+12,y-4]]
            .flatMap(([sx,sy]) => camera.screenToWorld(sx, sy, depth, submitted)));
          const triangle = new module.MeshLayer({ positions,
            indices: new Uint32Array([0,1,2,0,2,1]), normals: new Float32Array([0,1,0,0,1,0,0,1,0]),
          }, { name: "pick-depth", materialIndex, color: [1, 1, 1, 1] });
          try {
            web.setScatterBatches([...batches, triangle.toBatch()]);
            this.requirePrepared();
            const rgba = await this.readGpu(web.readRgba());
            const red = rgba[offset] - rgba[offset + 1];
            // The black marker must hide every sample of the picked object.
            // The last visible red sample identifies its nearest depth.
            return owner ? red <= 0 : red > 0;
          } finally { triangle.dispose(); }
        });
      } finally {
        this.restoreScene(submitted, lights, display, current);
      }
    }, current);
  }

  private async pixels() {
    if (this.grid) return this.grid.readRgba(this.width, this.height, this.presentDisplay);
    const rgba = this.map ? await this.map.readRgba() : await this.#web.readRgba();
    return this.overlay ? this.overlay.compositeReadback(rgba) : rgba;
  }
  readRgba() { return this.track(() => this.pixels()); }
  readTerrainHeights() { return this.track(() => this.#web.readTerrainHeights()); }
  screenshot() { return this.track(() => this.overlay || this.map || this.grid
    ? this.pixels().then(pixels => this.encodePng(this.width, this.height, pixels)) : this.#web.screenshot()); }
}

// Kinds include materials and sources. Keep their frame revisions across runtime
// release, but ignore both live and committed poses during Compatibility edits.
function preparationInputs({ frame, mapGridOn, clay }: View) {
  const objects = frame.objects.map(({ id, kind, visible, meshRevision, textureRevision, terrainAssetRevision }) =>
    [id, kind, visible, meshRevision, textureRevision, terrainAssetRevision]);
  return JSON.stringify([frame.projectId, frame.projectGeneration, objects, frame.settings, clay, mapGridOn]);
}

function drawInputs({ frame, sampling, mapGridOn }: View) {
  // Capture only inputs to the failed scene. A corrected camera, placement or
  // sampling request may draw again, even when the editor backend is unavailable.
  return JSON.stringify([frame.objects, frame.camera, frame.dimensions, frame.settings, sampling, mapGridOn]);
}

// Presence of an entry reserves this document's Studio viewport runtime.
// A new canvas can mount while the previous runtime is still retiring.
const waitingHosts = new WeakMap<Document, Set<() => void>>();

type TerrainFence = { start?: () => void; pending?: Promise<void> };

export class ForgeTerrainViewport {
  #web?: Forge3DRuntime;
  private readback?: ViewportReadback;
  private waitingForReads?: { idle: Promise<void>; redraw: boolean };
  private surfaceRetries = 0;
  private uploadsCurrent = false;
  private incompleteSurface = false;
  private lights?: LightCollection;
  private holdsRuntimeSlot = false;
  private signalRelease?: () => void;
  private owner = 0;
  private mounted = true;
  private failure?: { reason: string; content?: string; inputs?: string; strokes?: MapStrokeLayer[]; fills?: MapFillLayer[] };
  private recovery?: string;
  private scope?: ProjectScope & { preference: RendererPreference };
  private currentView?: View;
  private get currentFrame() { return this.currentView?.frame; }
  private uploaded?: UploadedTerrain;
  private imports = new Map<string, ImportedDraws>();
  private objects?: ReturnType<typeof buildObjects>;
  private objectsKey?: string;
  // Object pipelines this viewport waits for before installing objects (P01).
  private awaitedObjectPipelines?: Promise<void>;
  private objectsInstalled?: Forge3DRuntime;
  private preparing?: { owner: ViewportReadback; revision: string; generation: number; ready: Promise<void> };
  private firstTerrain?: TerrainFence;
  private terrainWait?: { owner: ViewportReadback; revision: string; generation: number };
  private warmedMarkers?: string;
  // Objects inside the view frustum on the last traced frame (P02 rebuild census).
  private inFrustum?: Set<string>;
  private lastEye?: THREE.Vector3Tuple;
  private paletteSun?: string;
  private batchProjection?: string;
  private icons?: ReturnType<typeof helperVectors>;
  private display?: ReturnType<typeof helperVectors>;
  private materialHelpers?: MaterialHelpers;
  private mapPresentation?: MapPresentation;
  private viewportGrid?: ViewportGrid;
  private readonly compactMaps = new WeakSet<NonNullable<DisplayVectors["vectors"]>>();
  private mapScratch?: MapScratch;
  // Whether the current runtime has submitted a frame (declineWaitingDraw).
  private runtimePresented = false;
  private vectorUploads = 0;
  private mapFills: MapFillLayer[] = [];
  private mapRevision = 0;
  private fillLight?: FillLight;
  private diffuseSky?: FillLight["irradiance"];
  private fillLightKey?: string;
  private desiredMap?: MapStrokeLayer[];
  private desiredFills?: MapFillLayer[];
  private desiredTerrain?: ViewportTerrain;
  private readonly mapOwners = new WeakMap<NonNullable<DisplayVectors["vectors"]>, Map<number, string>>();
  private boxKey?: string;
  private mapStrokes?: MapStrokeLayer[];
  private mapPixelRatio = 1;
  private mapExposure = 1;
  private lastSelection?: readonly string[];
  private boxes = new Map<string, THREE.Box3>();
  private module?: WebModule;
  private sky?: EnvironmentIbl;
  private hdri?: { source: ViewportEnvironment; ibl?: EnvironmentIbl; backdrop?: EnvironmentBackdrop };
  private appliedIblKey?: string;
  private toneMapExposure?: number;
  private drape?: DrapeSource;
  private ramp?: RampRequest;
  private verifyUpload = false;
  private admittedRead?: { heights?: Float32Array; error?: Error };
  private center = new THREE.Vector3();
  private across = new THREE.Vector3();
  private down = new THREE.Vector3();
  private lightKey = "";
  private shadowFar?: number;
  private shadowKey?: string;
  private readonly textures = new ReplacedTextures();
  private maxDimension?: number;
  private readonly allocation = new AllocationRecovery();
  private admitted?: { requestedWidth: number; requestedHeight: number;
    previousGeneration?: number; peak?: number; shadowResolution?: number;
    limits: FrameConstraints; target: NonNullable<ReturnType<AllocationRecovery["plan"]>> };
  private depthAccounted = false;
  private status = "";
  private problem?: string;
  private presentedAppearance?: PresentedAppearance;
  private submitted?: SubmittedFrame;
  private readonly cameraToWorld = new THREE.Matrix4();
  private readonly clipToCamera = new THREE.Matrix4();
  private submissions = 0;

  constructor(private canvas: HTMLCanvasElement, private skyPixels: RgbeImage, private invalidate: () => void,
    private onStatus: (value: string, problem?: string) => void,
    private onPresentationInterrupted: () => void,
    private onAdmittedGrid: (source: ViewportTerrain, resolution: number, heights: Float32Array, owner: ViewportReadback) => void,
    private loadColormapStops: (colormap: string) => Promise<RampStop[]>, private scheduleFrame: () => void,
    private budget: Budget = resolveBudget("auto"),
    private onReleased?: (owner: object, data: object) => void,
    private onDeviceLost?: () => void) {}

  setBudget(next: Budget) {
    if (this.budget === next) return;
    this.release();
    this.budget = next;
    this.retryWebGpu();
  }

  cameraBounds(presentation: TerrainPresentation | undefined, action: CameraMove["kind"] | "capture") {
    if (presentation?.submitted && this.owns(presentation.owner)) return this.fitBounds(action === "fit");
  }

  /** Bounds of the submitted scene. `complete` (Fit) also waits for held-back objects. */
  fitBounds(complete = true) {
    const frame = this.submitted;
    // A frame without its held-back objects would fit the terrain alone: wait for them.
    if (!frame || !this.submissionCurrent(frame) || (complete && (frame.objectsHeld || frame.importsPending)) ||
        (!frame.terrain && frame.source.objects.some(o => o.visible && o.kind.type === "terrain"))) return;
    const bounds = frame.terrain ? terrainBounds(frame.terrain) : new THREE.Box3();
    for (const [id, record] of frame.scene.records) {
      if (frame.visibleIds.includes(id) && record.bounds) bounds.union(record.bounds);
    }
    // Without Fit, a scene whose objects are still held is navigable before its bounds are known.
    if (bounds.isEmpty()) return complete || !(frame.objectsHeld || frame.importsPending) ? undefined : bounds;
    const a = runtimeToStudio(bounds.min.toArray(), frame.placement);
    const b = runtimeToStudio(bounds.max.toArray(), frame.placement);
    return new THREE.Box3().setFromPoints([new THREE.Vector3(...a), new THREE.Vector3(...b)]);
  }

  private report(value: string, problem?: string) {
    if (!this.mounted) return;
    if (this.status !== value || this.problem !== problem) {
      this.status = value;
      this.problem = problem;
      this.onStatus(value, problem);
    }
  }

  private hide() {
    this.canvas.hidden = true;
    this.submitted = undefined;
    this.uploadsCurrent = false;
    this.incompleteSurface = false;
  }

  private waitForReads(redraw = false) {
    const idle = this.readback?.idle;
    if (!idle) return false;
    if (this.waitingForReads?.idle === idle) {
      this.waitingForReads.redraw ||= redraw;
    } else {
      const waiting = { idle, redraw };
      this.waitingForReads = waiting;
      void idle.then(() => {
        if (this.waitingForReads !== waiting) return;
        this.waitingForReads = undefined;
        if (!this.mounted) return;
        if (waiting.redraw || !this.submitted) this.invalidate();
        else this.scheduleFrame();
      });
    }
    return true;
  }

  private retrySkippedFrame() {
    if (this.lost()) return;
    if (this.incompleteSurface) this.hide();
    if (!this.waitForReads(true) && this.surfaceRetries < maxSurfaceRetries) {
      this.surfaceRetries++;
      this.invalidate();
    }
  }

  private release(reason?: string) {
    this.owner++;
    this.hide();
    const web = this.#web, readback = this.readback;
    this.#web = undefined;
    this.readback = undefined;
    this.waitingForReads = undefined;
    // An outgoing runtime's objects-ready callback must not redraw its replacement.
    this.firstTerrain = undefined;
    this.awaitedObjectPipelines = this.objectsInstalled = undefined;
    this.preparing = this.terrainWait = this.warmedMarkers = undefined;
    this.surfaceRetries = 0;
    if (readback) readback.overlay = readback.map = readback.grid = undefined;
    // A thrown JS GPU call can leave a borrowed WASM object that rejects
    // disposal. Retire each independent resource and always release the
    // document's creation slot. Keep teardown errors in the diagnostics.
    let errors: unknown[];
    try {
      errors = disposeViewportResources([
        this.materialHelpers, this.mapPresentation, this.viewportGrid, this.hdri?.backdrop ?? undefined, web,
      ]);
    } finally {
      this.signalRelease?.();
      this.signalRelease = undefined;
    }
    this.materialHelpers = this.mapPresentation = this.viewportGrid = undefined;
    this.hdri = this.sky = undefined;
    this.mapScratch = undefined;
    const cleanupErrors = errors.map(error => {
      console.warn("WebGPU viewport retirement", error);
      return viewportErrorReason(error);
    });
    this.lights = undefined;
    this.maxDimension = undefined;
    this.admitted = undefined;
    this.depthAccounted = false;
    this.uploaded = undefined;
    this.imports.clear();
    this.objects = this.icons = this.display = undefined;
    this.objectsKey = this.boxKey = undefined;
    this.lastEye = undefined;
    this.paletteSun = this.batchProjection = undefined;
    this.boxes.clear();
    this.lastSelection = undefined;
    this.mapStrokes = undefined;
    this.mapFills = [];
    this.fillLight = undefined;
    this.fillLightKey = undefined;
    this.retireDrape();
    this.ramp = undefined;
    this.presentedAppearance = undefined;
    this.verifyUpload = false;
    this.admittedRead = undefined;
    this.appliedIblKey = undefined;
    this.toneMapExposure = undefined;
    this.lightKey = "";
    this.shadowFar = undefined;
    this.shadowKey = undefined;
    this.textures.reset();
    if (readback) this.onReleased?.(readback,{backend:"webgpu",disposed:readback.disposed,cleanupErrors,reason,
      drape:drapeMemory(this.drape),imports:this.imports.size,boxes:this.boxes.size});
  }

  dispose() {
    this.mounted = false;
    waitingHosts.get(this.canvas.ownerDocument)?.delete(this.invalidate);
    this.release();
    this.currentView = undefined;
    this.desiredTerrain = this.desiredMap = this.desiredFills = undefined;
  }

  suspend() {
    this.release();
  }

  private start(requestedWidth: number, requestedHeight: number) {
    const doc = this.canvas.ownerDocument;
    const waiting = waitingHosts.get(doc);
    if (waiting) {
      waiting.add(this.invalidate);
      return;
    }
    const owner = this.owner;
    const current = () => this.mounted && owner === this.owner;
    const settings = this.currentFrame?.settings;
    const shadowResolution = settings?.sunShadows ? settings.shadowResolution : undefined;
    const limits = {webGpu:true, shadowResolution};
    let target;
    try { target = this.allocation.plan({width:requestedWidth, height:requestedHeight}, this.budget, limits); }
    catch (error) {
      this.failure = { reason: `WebGPU startup failed · ${viewportErrorReason(error)}` };
      this.invalidate();
      return;
    }
    if (!target) return;
    const {width,height} = target;
    const waiters = new Set<() => void>();
    waitingHosts.set(doc, waiters);
    this.holdsRuntimeSlot = true;
    const run = async () => {
      performance.mark("forge3d:load:runtime-start");
      const url = new URL("forge3d-web/index.js", doc.baseURI).href;
      const module: WebModule = await import(/* @vite-ignore */ url);
      if (!current()) return;
      const { r, g, b } = new THREE.Color(0x14181b);
      traceAllocation("webgpu-start", { width, height, attempt: this.allocation.attempt,
        reserved: target.ledger.total, limit: this.budget.runtimeBytes, ledger: target.ledger, limits });
      // After a device loss or a refused allocation, ask the adapter again.
      if (this.recovery || this.allocation.attempt) dropPreparedDevice();
      performance.mark("forge3d:load:runtime-request");
      const web = await withPreparedDevice(this.budget.power, () => startRuntime(() => module.Forge3DRuntime.create(this.canvas, {
        width, height, devicePixelRatio: 1, powerPreference: this.budget.power,
        // W12 allocates full-size vector depth, colour and pick attachments.
        // A 3840 x 2160 Solid frame requires about 680 MiB before readback.
        memoryBudgetBytes: this.budget.runtimeBytes, clearColor: [0, 0, 0, 0], alphaMode: "premultiplied",
        transmissionPreview: { backgroundColor: [r, g, b], exposureScale: 2 ** .75 },
      })));
      performance.mark("forge3d:load:runtime-created");
      const context = this.canvas.getContext("webgpu");
      const device = context?.getConfiguration()?.device;
      try {
        if (!current()) return;
        const caps = web.getCapabilities();
        this.lights = new module.LightCollection();
        this.maxDimension = caps.maxTextureDimension2D;
        if (width <= this.maxDimension && height <= this.maxDimension) {
          this.admitted = {requestedWidth, requestedHeight, target, limits, shadowResolution};
        }
        this.module = module;
        const readback = new ViewportReadback(web, module.encodePng, () => {
          if (this.#web !== web) return;
          this.objectsKey = this.boxKey = undefined;
          this.lightKey = "";
          this.hide();
          this.invalidate();
        }, () => {
          const frame = this.submitted;
          if (!frame || this.#web !== web || !this.submissionCurrent(frame)) return false;
          const ok = this.renderSubmitted(frame);
          if (!ok) this.retrySkippedFrame();
          return ok;
        }, vectors => this.setVectors(web,vectors), device, () => {
          if (this.#web === web) this.retireLostDevice("DEVICE_LOST");
        });
        // A browser allocation can return an invalid texture and report the
        // failure later. Only the device serving this owner may force a retry.
        const onDeviceError = (event: GPUUncapturedErrorEvent) => {
          if (this.#web !== web || !(event.error instanceof GPUOutOfMemoryError)) return;
          event.preventDefault();
          this.rejectAllocation(this.admitted?.target ?? target, new FrameAllocationError());
        };
        device?.addEventListener("uncapturederror", onDeviceError);
        const released = new Promise<void>(resolve => {
          this.signalRelease = () => {
            device?.removeEventListener("uncapturederror", onDeviceError);
            resolve();
          };
        });
        this.#web = web;
        this.runtimePresented = false;
        this.readback = readback;
        console.info("Forge3D viewport WebGPU capabilities", caps);
        this.invalidate();
        await released;
        // The facade is revoked synchronously by release(). The native finalizer
        // runs before the last outstanding public read settles.
        await readback.idle;
      } finally {
        // A cancelled creation never reached release() with an adopted runtime.
        try { if (!web.disposed) web.dispose(); }
        finally {
          // W12 requests a device for this canvas per creation. Drain the
          // last read before releasing it, including on a failed finalizer.
          try { context?.unconfigure(); }
          finally {
            device?.destroy();
            // Only now, so that there is never a second device beside a scene's.
            refillPreparedDevice();
          }
        }
      }
    };
    void run().catch(error => {
      if (current()) {
        if (allocationFailure(error)) traceAllocation("webgpu-refused", {
          phase: "startup", width, height, attempt: this.allocation.attempt,
        });
        if (this.allocation.reduce(target, error)) {
          traceAllocation("webgpu-recovery", { phase: "startup", attempt: this.allocation.attempt });
          this.report("WebGPU · Retrying at a smaller preview size");
          return;
        }
        this.failure = { reason: `WebGPU ${this.recovery ? "recovery" : "startup"} failed · ${viewportErrorReason(error)}` };
        this.recovery = undefined;
      }
    }).finally(() => {
      this.holdsRuntimeSlot = false;
      waitingHosts.delete(doc);
      for (const invalidate of waiters) invalidate();
      if (this.mounted) this.invalidate();
    });
  }

  private retireLostDevice(reason: string) {
    if (!this.#web) return;
    this.onDeviceLost?.();
    this.release(reason);
    this.onPresentationInterrupted();
    if (this.recovery) {
      this.failure = { reason: `WebGPU recovery failed · ${reason}` };
      this.recovery = undefined;
    } else {
      this.recovery = reason;
      traceAllocation("webgpu-recovery", { phase: "device", attempt: this.allocation.attempt });
      this.report(`Viewport forge3d-web · Recovering WebGPU · ${reason}`);
    }
    this.invalidate();
  }

  lost(): boolean {
    if (!this.#web || this.failure) return false;
    let reason: string;
    try {
      const state = this.#web.getCapabilities().deviceState;
      if (state === "ready" && !this.readback?.deviceLost) return false;
      reason = state === "disposed" ? "RUNTIME_DISPOSED" : "DEVICE_LOST";
    } catch (error) { reason = viewportErrorReason(error); }
    this.retireLostDevice(reason);
    return true;
  }

  retryWebGpu() {
    this.allocation.reset();
    this.admitted = undefined;
    this.failure = undefined;
    this.surfaceRetries = 0;
    this.invalidate();
  }

  private prepareIbl(pixels: RgbeImage, label: string, owner: ViewportReadback, isCurrent: (entry: EnvironmentIbl) => boolean) {
    const entry: EnvironmentIbl = {};
    const current = () => this.owns(owner) && isCurrent(entry);
    void this.module!.ImageBasedLighting.fromLinear(pixels).then(ibl => {
      if (!current()) return;
      entry.snapshot = ibl.snapshot();
      this.invalidate();
    }).catch(error => {
      if (!current()) return;
      entry.error = `${label} unavailable · ${viewportErrorReason(error)}`;
      this.invalidate();
    });
    return entry;
  }

  private drapeLevel(camera: THREE.PerspectiveCamera, width: number, height: number,
    terrain: ViewportTerrain, placement: TerrainTransform, image: TerrainMaterialImage) {
    // Keep detail along the longest projected texel axis in the uploaded image.
    // The GPU mip chain filters individual slopes and depths during rendering.
    camera.updateWorldMatrix(true, false);
    const relief = (terrain.preview.maxElevation - terrain.preview.minElevation) * terrain.zScale;
    const center = this.center.fromArray(placement.translation);
    center.y += relief * placement.scale * 0.5;
    const right = this.across.copy(center);
    const down = this.down.copy(center);
    right.x += 2 * placement.halfSpanXz[0] / image.width;
    down.z += 2 * placement.halfSpanXz[1] / image.height;
    for (const p of [center, right, down]) p.project(camera);
    return imageryMipLevel((right.x - center.x) * width / 2, (right.y - center.y) * height / 2,
      (down.x - center.x) * width / 2, (down.y - center.y) * height / 2,
      Math.max(image.width, image.height));
  }

  private drapeCurrent(source: DrapeSource) {
    const frame = this.currentFrame, imagery = frame?.settings.imagery;
    return this.drape === source && this.budget.drape === source.resolution &&
      this.owns(source.owner) && !!frame && sameProject(frame, source) &&
      imagery?.layerId === source.layerId && imagery?.revision === source.assetRevision &&
      frame.objects.some(object => object.id === source.objectId && object.visible && object.terrainRevision === source.terrainRevision);
  }

  private prepareDrape(imagery: NonNullable<ViewportFrame["settings"]["imagery"]>, { request }: ViewportTerrain, owner: ViewportReadback) {
    const previous = this.drape;
    if (previous?.objectId === request.objectId && this.drapeCurrent(previous)) return previous;
    this.retireDrape();
    const { projectId, projectGeneration, objectId, terrainRevision } = request;
    const source: DrapeSource = { projectId, projectGeneration, objectId, terrainRevision, owner, resolution:this.budget.drape,
      layerId: imagery.layerId, assetRevision: imagery.revision, abort: new AbortController(), levels: new Map() };
    this.drape = source;
    const { decodePng, decodeOverlayImage } = this.module!;
    this.loadDrapeLevel(source, 0, async () => {
      const { base64 } = await bridge.rasterPreview(imagery.asset.path, source.resolution);
      if (!this.drapeCurrent(source)) return;
      checkDrapeHeader(base64, source.resolution);
      // Decode straight RGBA to retain the PNG's row order and RGB under nodata alpha.
      const image = await decodeOverlayImage(decodePng(new Uint8Array(base64ToArrayBuffer(base64))));
      if (image.width > source.resolution || image.height > source.resolution) {
        throw new Error("Imagery exceeded the active preview limit");
      }
      for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
      return image;
    });
    return source;
  }

  private loadDrapeLevel(source: DrapeSource, level: number, load: () => Promise<TerrainMaterialImage | undefined>) {
    const entry: DrapeLevel = {};
    source.levels.set(level, entry);
    void load().then(image => {
      if (this.drapeCurrent(source)) {
        entry.image = image;
        if (image) traceAllocation("webgpu-drape", { level, width: image.width, height: image.height, bytes: image.data.byteLength });
      }
    }).catch(error => {
      if (this.drapeCurrent(source)) entry.error = `Imagery unavailable · ${viewportErrorReason(error)}`;
    }).finally(() => { if (this.drapeCurrent(source)) this.invalidate(); });
    return entry;
  }

  private retireDrape() {
    const retired = this.drape;
    this.drape = undefined;
    if (retired) {
      retired.abort.abort();
      const levels = retired.levels.size;
      retired.levels.clear();
      retired.presented = undefined;
      traceAllocation("webgpu-drape-dispose", { levels, retained: retired.levels.size });
    }
  }

  private filterDrape(source: DrapeSource, full: TerrainMaterialImage, level: number) {
    // Let the active filter finish before copying another full image. Its
    // completion schedules a frame which re-evaluates the latest camera.
    if (source.transferBytes) return;
    return this.loadDrapeLevel(source, level, async () => {
      const { signal } = source.abort;
      signal.throwIfAborted();
      const worker = new Worker(new URL("./drapeMip.worker.ts", import.meta.url), { type: "module" });
      let cancel: (() => void) | undefined;
      try {
        const image = await new Promise<TerrainMaterialImage>((resolve, reject) => {
          cancel = () => { worker.terminate(); reject(signal.reason); };
          signal.addEventListener("abort", cancel, { once: true });
          worker.onmessage = (event: MessageEvent<TerrainMaterialImage>) => resolve(event.data);
          worker.onerror = event => reject(new Error(event.message || "Could not filter terrain imagery"));
          worker.onmessageerror = () => reject(new Error("Could not read filtered terrain imagery"));
          const data = full.data.slice();
          source.transferBytes = data.byteLength;
          const request: DrapeMipRequest = { kind: "drape-mip", image: { ...full, data }, level };
          worker.postMessage(request, [data.buffer]);
        });
        return this.drapeCurrent(source) ? image : undefined;
      } finally {
        source.transferBytes = 0;
        if (cancel) signal.removeEventListener("abort", cancel);
        worker.terminate();
      }
    });
  }

  private prepareRamp({ layerId, colormap }: NonNullable<ViewportFrame["settings"]["elevationRamp"]>, owner: ViewportReadback) {
    if (this.ramp?.layerId === layerId && this.ramp.colormap === colormap) return this.ramp;
    const entry: RampRequest = { layerId, colormap };
    this.ramp = entry;
    const current = () => this.ramp === entry && this.owns(owner);
    void this.loadColormapStops(colormap).then(stops => { if (current()) entry.stops = stops; },
      error => { if (current()) entry.error = `Elevation ramp unavailable · ${viewportErrorReason(error)}`; })
      .finally(() => { if (current()) this.invalidate(); });
    return entry;
  }

  sync(view: View) {
    const { frame, preference } = view;
    const previous = this.currentFrame;
    this.currentView = view;
    const projectChanged = !this.scope || !sameProject(this.scope, frame);
    if (projectChanged || this.scope?.preference !== preference) {
      this.scope = { projectId: frame.projectId, projectGeneration: frame.projectGeneration, preference };
      this.failure = undefined;
      this.recovery = undefined;
      this.allocation.reset();
      this.status = "";
      this.release();
    } else if (this.uploaded && !terrainRequestObject(frame, this.uploaded.terrain.request)) {
      // W12 retains the terrain after setScene(empty), so losing the source
      // requires retirement. If the same accepted grid was rebound to a new
      // relief scale, setTerrain replaces its geometry on the next draw.
      const previousGrid = this.uploaded.terrain;
      if (frame.terrains.get(previousGrid.request.objectId)?.preview !== previousGrid.preview) this.release();
    }
    if (previous?.objects !== frame.objects || previous.dimensions !== frame.dimensions ||
        previous.terrains !== frame.terrains) this.surfaceRetries = 0;
    const environment = view.environment;
    const activeEnvironment = environment && sameProject(frame, environment) &&
      environment.assetId === frame.settings.environmentAssetId && environment.assetRevision === frame.settings.environmentRevision
      ? environment : undefined;
    if (this.hdri?.source !== activeEnvironment) {
      if (this.hdri?.backdrop && this.presentedAppearance?.backgroundIntensity) this.hide();
      this.hdri?.backdrop?.dispose();
      this.hdri = activeEnvironment && { source: activeEnvironment };
    }
    if (projectChanged || this.desiredMap !== view.mapStrokes || this.desiredFills !== view.mapFills ||
      this.desiredTerrain !== view.mapTerrain) {
      this.mapRevision++;
      this.desiredMap = view.mapStrokes;
      this.desiredFills = view.mapFills;
      this.desiredTerrain = view.mapTerrain;
    }
    if (this.drape && !this.drapeCurrent(this.drape)) this.retireDrape();
    const ramp = frame.settings.elevationRamp;
    if (ramp?.layerId !== this.ramp?.layerId || ramp?.colormap !== this.ramp?.colormap) this.ramp = undefined;
    if (previous?.objects !== frame.objects && this.imports.size) {
      const live = new Map(frame.objects.map(object => [object.id, object]));
      for (const [id, entry] of this.imports) {
        const object = live.get(id);
        const kind = object?.kind;
        if (!object?.visible || object.meshRevision !== entry.source.assetRevision ||
            kind?.type !== "mesh" || kind.source.type !== "gltf" || kind.source.asset !== entry.source.assetId ||
            kind.source.node !== entry.node) {
          this.imports.delete(id);
        }
      }
    }
    if (this.failure?.content !== undefined && this.failure.content !== preparationInputs(view)) this.failure = undefined;
    if (this.failure?.inputs !== undefined && (this.failure.inputs !== drawInputs(view) ||
      this.failure.strokes !== view.mapStrokes || this.failure.fills !== view.mapFills)) this.failure = undefined;
    if (this.submitted?.terrain && !this.visibleSubmission(frame)) {
      this.hide();
    }
  }

  backend(view: View) {
    return viewportTerrainBackend(view.frame, view.preference, {
      gpu: !!(navigator as Navigator & { gpu?: unknown }).gpu,
      failure: this.failure?.inputs === undefined ? this.failure?.reason : undefined,
      presentationFailure: this.failure?.inputs !== undefined ? this.failure.reason : undefined,
      failedTerrains: view.failedTerrains,
    });
  }

  prepare(view: View) {
    const { frame } = view;
    this.sync(view);
    const choice = this.backend(view);
    if (choice.backend !== "forge3d-web") {
      this.recovery = undefined;
      this.release();
    } else if (!this.holdsRuntimeSlot && frame.dimensions?.width && frame.dimensions.height && frame.camera) {
      this.start(frame.dimensions.width, frame.dimensions.height);
    }
    return { ...choice, runtime: this.readback, maxTextureDimension2D: this.maxDimension, runtimePending: this.holdsRuntimeSlot };
  }

  owns(runtime: Forge3DRuntime | ViewportReadback): boolean {
    return this.mounted && (runtime === this.readback || runtime === this.#web) && !!this.readback?.live;
  }

  private fallback(view: View, reason: string, previewError?: string) {
    const message = compatibilityReason(reason);
    if (view.compatibilityReady) this.report(`Viewport compatibility editor · ${message}`, previewError);
    else if (!view.compatibilityError) {
      this.report(`Viewport compatibility editor · Starting compatibility renderer · ${message}`, previewError);
    } else {
      const problem = `${message} · ${view.compatibilityError}`;
      this.report(`Viewport unavailable · ${problem}`, problem);
    }
  }

  private replaceShadows(web: Forge3DRuntime, shadows: Parameters<Forge3DRuntime["setShadows"]>[0]) {
    const device = this.canvas.getContext("webgpu")?.getConfiguration()?.device;
    this.textures.track(device, "forge3d-shadow-", () => web.setShadows(shadows));
  }

  /** The capture targets of a changed scene are made by its first render. */
  private renderNative(web: Forge3DRuntime) {
    const device = this.canvas.getContext("webgpu")?.getConfiguration()?.device;
    return this.textures.track(device, "forge3d-web-capture-", () => web.render());
  }

  private setCamera(web: Forge3DRuntime, camera: CameraInput) {
    const module = this.module!;
    this.shadowFar ??= new module.CascadedShadowConfig().snapshot().maxDistance;
    // The pinned runtime validates the cascade range before checking whether
    // shadows are enabled. Keep the range in the same units as the camera.
    if (Math.fround(camera.near) >= this.shadowFar) {
      const maxDistance = Math.fround(Math.min(camera.far, camera.near * 2));
      const scene = module.Forge3DScene.create();
      try {
        scene.setShadows({ enabled: false }, { enabled: false, maxDistance });
        this.replaceShadows(web, scene.snapshot().shadows);
        this.shadowFar = maxDistance;
        this.shadowKey = undefined;
      } finally {
        scene.dispose();
      }
    }
    web.setCamera(camera);
  }

  private setSunShadows(web: Forge3DRuntime, camera: Camera, settings: ViewportFrame["settings"],
    scale: number, ground: SubmittedFrame["terrain"]) {
    const enabled = settings.sunShadows;
    // Three's receiver bias is 0.05 Studio units. Both the map fit and the
    // receiver offset are expressed in the rebased runtime coordinates.
    const normalBias = enabled ? 0.05 / scale : 0;
    let depth = enabled ? 0 : 200;
    if (enabled) {
      const bounds = ground ? terrainBounds(ground) : new THREE.Box3();
      for (const draw of this.objects!.drawn) {
        if (draw.object.kind.type === "mesh") bounds.union(draw.bounds);
      }
      if (!bounds.isEmpty()) depth = camera.forward.reduce((sum, component, axis) =>
        sum + component * ((component >= 0 ? bounds.max : bounds.min).getComponent(axis) - camera.position[axis]), 0);
    }
    // Keep the map allocation stable during small camera moves. One map
    // covers the preview receivers, with the camera clipping the upper range.
    const maxDistance = Math.fround(Math.min(camera.far,
      2 ** Math.ceil(Math.log2(Math.max(camera.near * 2, depth + normalBias)))));
    const mapSize = enabled ? settings.shadowResolution : undefined;
    const key = [enabled, settings.shadowTechnique, mapSize, normalBias, maxDistance].join(",");
    if (key === this.shadowKey) return;
    const scene = this.module!.Forge3DScene.create();
    try {
      scene.setShadows({ enabled, filter: settings.shadowTechnique, mapSize, normalBias }, { enabled: false, maxDistance });
      this.replaceShadows(web, scene.snapshot().shadows);
      this.shadowFar = maxDistance;
      this.shadowKey = key;
    } finally {
      scene.dispose();
    }
  }

  private gridReady(web: Forge3DRuntime, source: ViewportTerrain) {
    // For the pinned dense grid this is the width and height of the committed
    // height texture. A successful setTerrain can reduce both under its budget.
    const geometry = web.getTerrainGeometryReport();
    const [width, height] = geometry.shadowCasterResolution;
    const requested = source.preview.resolution;
    if (geometry.mode !== "grid" || !Number.isInteger(width) || width !== height || width < 8 ||
        width > requested || geometry.vertexCount !== width * height) {
      throw new Error(`WebGPU committed an unusable ${width} × ${height} terrain grid for ${requested} × ${requested}`);
    }
    if (width === requested) return true;

    this.hide();
    const owner = this.readback!;
    const read = this.admittedRead;
    if (read?.error) throw read.error;
    if (read?.heights) {
      // draw runs after host synchronization. A changed project, object,
      // request or owner cannot publish the completed read into the new scene.
      this.onAdmittedGrid(source, width, read.heights, owner);
      this.admittedRead = undefined;
      this.invalidate();
    } else if (!read) {
      const pending: NonNullable<typeof this.admittedRead> = {};
      this.admittedRead = pending;
      const current = () => this.owns(owner) && this.admittedRead === pending &&
        this.currentFrame?.terrains.get(source.request.objectId) === source;
      void owner.readTerrainHeights().then(heights => { if (current()) pending.heights = heights; }, error => {
        if (current()) pending.error = new Error(`Could not read the committed terrain · ${viewportErrorReason(error)}`);
      }).finally(() => { if (current()) this.invalidate(); });
    }
    this.report(`Viewport forge3d-web · Preparing ${width} × ${height} terrain`);
    return false;
  }

  private prepareImports(view: View, objects: ViewportObject[]) {
    const ready = new Map<string, readonly ImportedPrimitive[]>();
    let error: string | undefined;
    for (const { id, kind, meshRevision } of objects) {
      if (kind.type !== "mesh" || kind.source.type !== "gltf") continue;
      const { asset, node } = kind.source;
      const file = view.frame.assets.find(candidate => candidate.id === asset);
      if (!file || !meshRevision) {
        error ??= "Missing glTF asset · relink it in the Assets panel";
        continue;
      }
      let cached = this.imports.get(id);
      if (!cached) {
        const owner = this.readback!;
        const source = assetSource(view.frame, file, meshRevision);
        const entry: ImportedDraws = { source, node, owner, started: performance.now() };
        this.imports.set(id, entry);
        cached = entry;
        const { decodePng } = this.module!;
        const current = () => this.imports.get(id) === entry && this.owns(entry.owner);
        void loadAssetScene(source, view.readMesh, node).then(async ({ root, release }) => {
          try {
            if (!current()) return;
            const draws = await importedPrimitives(root, decodePng);
            if (current()) entry.draws = draws;
          } finally { release(); }
        }).catch(cause => {
          if (current()) entry.error = `Could not load ${file.name} · ${viewportErrorReason(cause)}`;
        }).finally(() => { if (current()) this.invalidate(); });
        // Fit stops waiting for an import that never settles: redraw at the deadline.
        setTimeout(() => { if (current() && !entry.draws && !entry.error) this.invalidate(); }, importWaitMs);
      }
      if (cached.draws) ready.set(id, cached.draws);
      error ??= cached.error;
    }
    // Fit stops waiting for an import that hasn't settled after importWaitMs.
    const importsPending = objects.some(object => {
      const entry = object.kind.type === "mesh" && object.kind.source.type === "gltf" && !ready.has(object.id)
        ? this.imports.get(object.id) : undefined;
      return !!entry && !entry.error && performance.now() - entry.started < importWaitMs;
    });
    return { ready, error, importsPending };
  }

  /** Stage the object batches for this frame. The caller commits them once
   * the frame's shadow state is set (presentStaged). */
  private submitObjects(web: Forge3DRuntime, objects: ViewportObject[], imports: ReadonlyMap<string, readonly ImportedPrimitive[]>,
    placement: typeof emptyTransform, view: View, camera: Camera, sun: THREE.Vector3Tuple): Staged | undefined {
    const preview = view.objectPreview;
    const list = view.frame.objects.map(o => o.id === preview?.id ? { ...o, ...preview } : o);
    const hierarchy = new Map(list.map(o => [o.id,o]));
    const eye = studioToRuntime(view.frame.camera!.eye, placement);
    const key = JSON.stringify([view.frame.projectId, view.frame.projectGeneration, objects.map(o => [o.id, imports.has(o.id)]), list, placement.translation, placement.scale,
      view.frame.settings.mode, view.frame.settings.exposure]);
    const changed = key !== this.objectsKey;
    if (changed) {
      const scene = buildObjects(this.module!, objects.map(o => hierarchy.get(o.id)!), hierarchy, placement,
        view.clay, view.frame.settings, imports);
      this.objects = scene;
      this.objectsKey = key;
      this.icons = helperVectors(this.module!, scene.records, new Map());
      this.boxKey = undefined;
    }
    const scene = this.objects!;
    const moved = !this.lastEye?.every((v,i) => v === eye[i]);
    this.lastEye = eye;
    const projection = camera.viewProjectionMatrix(web.width/web.height);
    const projectionKey = [web.width, web.height, ...projection, ...sun].join(",");
    const projectionChanged = this.batchProjection !== projectionKey;
    const eyeChanged = changed || moved;
    const facesChanged = (eyeChanged || projectionChanged) && updateFaces(scene, eye, camera, eyeChanged);
    // Frame tracing counts frustum crossings and classifies each batch rebuild (P02).
    const traced = (globalThis as { forge3dTraceViewportFrames?: boolean }).forge3dTraceViewportFrames === true;
    let crossed = 0;
    if (traced && (changed || projectionChanged)) {
      const inside = frustumMembers([...scene.records].map(([id, record]) => [id, record.bounds] as const), projection);
      crossed = changed ? 0 : frustumCrossings(this.inFrustum, inside);
      this.inFrustum = inside;
      if (crossed) performance.mark("forge3d:viewport:frustum-crossing", { detail: crossed });
    }
    if (changed || facesChanged || projectionChanged) {
      const rasterChanged = (changed || projectionChanged) && updateRasterPrimitives(scene, camera, web);
      const records = orderedObjectDraws(scene, camera.forward);
      this.batchProjection = projectionKey;
      const orderChanged = records.length !== scene.drawn.length || records.some((r,i) => r !== scene.drawn[i]);
      const sunChanged = this.paletteSun !== sun.join(",");
      if (changed || facesChanged || rasterChanged || orderChanged || sunChanged) {
        if (traced) {
          const causes = { content: changed, faces: facesChanged, raster: rasterChanged, order: orderChanged, sun: sunChanged };
          performance.mark("forge3d:viewport:batch-rebuild", { detail: { ...causes, crossed, frustumOnly: frustumOnlyRebuild(causes, crossed) } });
        }
        submitObjectBatches(this.module!, scene, records, sun);
        this.paletteSun = sun.join(",");
        return {
          commit: () => {
            const compactMap = !!this.mapScratch;
            if (compactMap) {
              // Replacing materials may temporarily reserve an HDR capture for
              // the old batch list. Reinstall the map after both setters commit.
              this.setVectors(web,null);
              this.boxKey = undefined;
            }
            web.setMaterials(scene.materials);
            web.setScatterBatches(scene.batches);
          },
          // scene.drawn already holds the staged list. Rebuild it next draw.
          abandon: () => { this.objectsKey = undefined; },
        };
      }
    }
  }

  private settleMaterialCapture(web: Forge3DRuntime) {
    if (!this.renderNative(web)) {
      this.objectsKey = undefined;
      throw skippedFrame;
    }
    this.incompleteSurface = true;
  }

  private setBoxes(selection: readonly string[], ground?: SubmittedFrame["terrain"]): SelectionFrame | undefined {
    const boxes = new Map<string, THREE.Box3>();
    for (const id of selection) {
      const bounds = this.objects!.records.get(id)?.bounds;
      if (bounds) boxes.set(id,bounds);
      else if (ground?.upload.terrain.request.objectId === id) boxes.set(id, terrainBounds(ground));
    }
    const key = JSON.stringify([...boxes]);
    if (this.boxKey === key) return;
    const helpers = boxes.size ? helperVectors(this.module!, this.objects!.records, boxes) : this.icons!;
    return { key, boxes, display: this.installDisplay(helpers, ground) };
  }

  private setVectors(web: Forge3DRuntime, vectors: DisplayVectors["vectors"]) {
    uploadFrameVectors(() => {
      if (vectors && this.compactMaps.has(vectors)) {
        this.mapScratch = uploadCompactMap(this.canvas,web,vectors);
      } else {
        web.setVectorLayers(vectors);
        this.mapScratch = undefined;
      }
    }, this.canvas.getContext("webgpu")?.getConfiguration()?.device);
    this.vectorUploads++;
  }

  private installDisplay(helpers: DisplayVectors, ground: SubmittedFrame["terrain"]): DisplayVectors {
    let vectors = this.objects!.solid ? helpers.vectors : null;
    const maps = this.mapStrokes ?? [];
    const hasMap = maps.length > 0 || this.mapFills.length > 0;
    if (hasMap && ground) {
      vectors = new this.module!.VectorLayers();
      const nextId = addMapFills(vectors, this.mapFills, helpers.features.length + 1, maps.length, this.mapExposure, this.fillLight!);
      addMapStrokes(vectors, maps, ground.upload.terrain.preview, this.mapPixelRatio, nextId, this.mapExposure);
      const owners = new Map<number,string>();
      const layers = vectors.snapshot().layers;
      for (const layer of layers) {
        for (const feature of layer.features) owners.set(feature.id, layer.name);
      }
      this.mapOwners.set(vectors, owners);
      if (this.objects!.solid && helpers.features.length) {
        vectors.add({ name: "Studio helpers", style: { lineWidth: 1, depthBias: .01 }, features: helpers.features });
      }
    }
    const web = this.#web!;
    try {
      this.setVectors(web, vectors);
    } catch (error) {
      // W11 initially reserves its largest HDR capture when scene batches
      // change. Settle the actual capture before admitting the map again.
      // A refused texture has already ended this device.
      if (!vectors || !hasMap || this.objects!.solid || !resourceLimit(error) || error instanceof FrameAllocationError) throw error;
      this.setVectors(web, null);
      this.settleMaterialCapture(web);
      this.setVectors(web, vectors);
    }
    if (vectors && hasMap) {
      const { budgetBytes, currentBytes } = web.getMemoryReport();
      const pixels = web.width * web.height;
      const segments = maps.reduce((sum, layer) => sum + layer.lines.reduce((n, line) => n + line.endpoints.length / 6, 0),
        this.objects!.solid ? helpers.features.length : 0);
      const repairsCaps = maps.some(layer => layer.lines.some(line => line.colour[3] < .999999));
      const fillVertices = repairsCaps ? this.mapFills.reduce((sum, fill) => sum + fill.triangleVertices, 0) : 0;
      const resolveBytes = this.needsMapResolve() ? MapPresentation.allocationBytes(web.width, web.height, segments, fillVertices) : 0;
      // The vendored runtime first records the existing depth texture on resize.
      const unaccountedDepthBytes = this.depthAccounted ? 0 : 4 * pixels;
      if (resolveBytes + unaccountedDepthBytes > budgetBytes - currentBytes) {
        vectors.setCulling("cpu");
        this.compactMaps.add(vectors);
        this.setVectors(web, vectors);
      }
    }
    return { ...helpers, vectors };
  }

  private acceptSelection(selection: readonly string[], frame?: SelectionFrame) {
    this.lastSelection = selection;
    if (!frame) return;
    this.boxKey = frame.key;
    this.boxes = frame.boxes;
    this.display = frame.display;
  }

  // Selection acknowledgements can arrive during another click. Repaint only
  // decorations, preserving the scene revision that owns the in-flight pick.
  refreshSelection(selection: readonly string[]) {
    const submitted = this.submitted;
    if (!submitted || !this.submissionCurrent(submitted) || this.waitForReads()) return;
    if (selection === this.lastSelection) {
      if (this.problem?.startsWith(selectionWarningPrefix)) this.report(this.status);
      return;
    }
    const previous = this.display!, revision = this.vectorUploads;
    try {
      const frame = this.setBoxes(selection, submitted.terrain);
      if (frame && !this.renderSubmitted(submitted, frame.display)) throw skippedFrame;
      if (!this.submissionCurrent(submitted)) return;
      this.incompleteSurface = false;
      this.acceptSelection(selection, frame);
      if (this.problem?.startsWith(selectionWarningPrefix)) this.report(this.status);
    } catch (error) {
      if (this.lost()) return;
      if (this.vectorUploads !== revision) {
        // A setter admitted the provisional packet. Restore native picking
        // and repaint even if the failed render had already presented colour.
        try {
          this.setVectors(this.#web!,previous.vectors);
          if (error !== skippedFrame) {
            if (!this.renderSubmitted(submitted)) throw skippedFrame;
            this.incompleteSurface = false;
          }
        } catch {
          this.objectsKey = this.boxKey = undefined;
          this.hide();
          this.retrySkippedFrame();
        }
      }
      if (error === skippedFrame) {
        this.retrySkippedFrame();
        return;
      }
      this.report(this.status, selectionWarningPrefix + viewportErrorReason(error));
      return false;
    }
  }

  private needsMapResolve() {
    return !this.objects!.solid || this.mapFills.some(fill => fill.colour[3] < 1) ||
      this.mapStrokes?.some(layer => layer.lines.some(line => line.colour[3] < 1));
  }

  private renderSubmitted({ camera, terrain, grid, source, placement, backdrop }: SubmittedFrame, display?: DisplayVectors) {
    const exposure = source.settings.exposure;
    if (!this.render(camera, terrain, grid, exposure, placement.translation, display)) return false;
    if (backdrop) this.hdri?.backdrop?.draw(backdrop.camera, backdrop.intensity, exposure);
    return true;
  }

  private render(camera: Camera, ground: SubmittedFrame["terrain"], grid: GridDraw | undefined, exposure: number,
    origin: readonly number[], display = this.display!) {
    const web = this.#web!;
    const scene = this.objects!;
    if (grid) this.viewportGrid ??= new ViewportGrid(this.canvas);
    const native = () => this.renderNative(web);
    const draw = grid ? () => this.viewportGrid!.render(grid, camera, web.width, web.height, exposure, origin, native) : native;
    if (display.vectors && this.mapOwners.has(display.vectors) &&
      this.needsMapResolve()) {
      if (this.mapPresentation && this.mapPresentation.usesScratch !== !!this.mapScratch) {
        this.mapPresentation.dispose();
        this.mapPresentation = undefined;
      }
      this.mapPresentation ??= new MapPresentation(this.canvas,!!this.mapScratch);
      if (!this.mapPresentation.render(display.vectors,camera,web.width,web.height,
        draw,()=>this.mapScratch)) return false;
      this.readback!.map=this.mapPresentation;
    } else {
      if (!draw()) return false;
      this.readback!.map=undefined;
      this.mapPresentation?.dispose();
      this.mapPresentation=undefined;
    }
    if (!scene.solid && (display.features.length || scene.drawn.some(record => record.surface!.kind === "light"))) {
      this.materialHelpers ??= new MaterialHelpers(this.canvas);
      this.materialHelpers.draw(camera, web.width, web.height, scene, display, ground?.upload);
      this.readback!.overlay = this.materialHelpers;
    } else {
      this.readback!.overlay = undefined;
      this.materialHelpers?.dispose();
      this.materialHelpers = undefined;
    }
    this.readback!.grid = grid ? this.viewportGrid : undefined;
    return true;
  }

  // Keep the first terrain submission free of scene-specific pipeline work.
  // A declined draw can retry without signalling the gate. The fence does not
  // block camera updates or terrain-only resolve preparation.
  private beforeObjects(owner: ViewportReadback, device: GPUDevice | undefined, terrain: boolean) {
    if (!device) return;
    if (terrain && !this.firstTerrain) {
      const gate: TerrainFence = {};
      this.firstTerrain = gate;
      gate.pending = new Promise<void>(resolve => {
        gate.start = () => {
          gate.start = undefined;
          const current = () => this.firstTerrain === gate && this.owns(owner);
          void waitForPreparation(device.queue.onSubmittedWorkDone(), current, performance.now() + deferredLimitMs, true)
            .catch(error => { if (current()) this.rejectPreparation(new Error("First terrain frame failed", { cause: error })); })
            .then(() => { gate.pending = undefined; resolve(); });
        };
      });
    }
    return pendingObjectPipelines(device) ?? (terrain ? this.firstTerrain?.pending : undefined);
  }

  private terrainSubmitted() { this.firstTerrain?.start?.(); }

  // The terrain-only MSAA resolve uses a cached blitter too. Its completion
  // must wake the viewport independently of the much slower object shaders.
  private terrainReady(owner: ViewportReadback, revision: string, web: Forge3DRuntime) {
    const { pending, failed, ready, generation } = web.prepareObjectPipelines();
    if (!pending && !failed) {
      this.terrainWait = undefined;
      return true;
    }
    const last = this.terrainWait;
    if (last?.owner === owner && last.revision === revision && last.generation === generation) {
      void ready.catch(() => {});
      return false;
    }
    const request = this.terrainWait = { owner, revision, generation };
    const current = () => this.terrainWait === request && this.owns(owner);
    void waitForPreparation(ready, current, performance.now() + deferredLimitMs, true)
      .catch(error => { if (current()) this.rejectPreparation(error); })
      .then(() => {
        if (!current()) return;
        this.terrainWait = undefined;
        this.invalidate();
      });
    return false;
  }

  private holdObjects(owner: ViewportReadback, revision: string, preparation: ReturnType<Forge3DRuntime["prepareObjectPipelines"]>) {
    const { generation, ready } = preparation;
    const request = { owner, revision, generation, ready };
    this.preparing = request;
    const current = () => this.preparing === request && this.preparing.generation === generation &&
      this.preparing.revision === revision && this.owns(owner);
    const barrier = waitForPreparation(ready, current, performance.now() + deferredLimitMs, true)
      .catch(error => { if (current()) this.rejectPreparation(error); });
    this.redrawWhenObjectsReady(owner, barrier, current);
    return barrier;
  }

  private redrawWhenObjectsReady(owner: ViewportReadback, objectPipelines: Promise<void>, current = () => true) {
    if (this.awaitedObjectPipelines === objectPipelines) return;
    this.awaitedObjectPipelines = objectPipelines;
    void objectPipelines.then(async () => {
      if (this.awaitedObjectPipelines !== objectPipelines) return;
      // Let a pick commit on the displayed frame before the redraw retires it.
      // A read may start while yielding: wait again until none is running.
      do {
        for (let idle = this.readback?.idle; idle; idle = this.readback?.idle) await idle;
        await new Promise(resolve => setTimeout(resolve, 0));
        if (this.awaitedObjectPipelines !== objectPipelines || !this.owns(owner) || !current()) return;
      } while (this.readback?.idle);
      this.preparing = undefined;
      this.awaitedObjectPipelines = undefined;
      this.invalidate();
    });
  }

  private needsMemoryCheck(frame: ViewportFrame, objectsHeld: boolean, importsInstalled: number) {
    return this.submitted?.source.settings !== frame.settings || this.submitted?.source.objects !== frame.objects ||
      this.submitted?.source.terrains !== frame.terrains || this.submitted?.source.dimensions !== frame.dimensions ||
      this.verifyUpload || this.submitted?.mapRevision !== this.mapRevision ||
      // Installing held-back objects allocates their batches and materials (P01).
      // Each glTF import that installs allocates too, including while others still load.
      !!this.submitted?.objectsHeld !== objectsHeld || this.submitted?.importsInstalled !== importsInstalled;
  }

  draw(view: View, previewError?: string): TerrainPresentation | undefined {
    const { frame } = view;
    this.sync(view);
    const { backend, reason, terrain, object, objects } = this.backend(view);
    if (backend === "native") {
      this.report("Viewport native · Rendered mode");
      return;
    }
    if (backend === "compatibility") {
      this.fallback(view, reason, previewError);
      return;
    }
    if (backend === "unavailable") {
      this.report(`Viewport unavailable · ${reason}`, reason);
      return;
    }
    const { camera, dimensions, settings } = frame;
    const web = this.#web, owner = this.readback;
    if (!web || !owner || !this.owns(owner) || !camera || !dimensions) {
      if (!this.recovery) this.report("Viewport forge3d-web · Starting WebGPU", previewError);
      return { submitted: false };
    }
    if (previewError && this.uploaded) {
      this.release();
      this.report(`Viewport forge3d-web · ${previewError}`, previewError);
      this.invalidate();
      return { submitted: false };
    }

    if (this.waitForReads(true)) {
      // An upload queued inside the facade can fail after setTerrain returns.
      // Defer the entire draw so uploads, camera and render share one JS turn.
      if (!this.submitted && !this.recovery) this.report("Viewport forge3d-web · Waiting for WebGPU frame", previewError);
      return { submitted: false };
    }

    // The visible submission can outlive a declined draw. Native picking and
    // readback restores must wait until the new uploads have been presented.
    this.uploadsCurrent = false;
    const material = settings.mode === "material";
    const hdri = this.hdri;
    const skyIntensity = terrain || objects.some(o => o.kind.type === "mesh") ? settings.iblIntensity : 0;
    const backgroundIntensity = material && hdri && settings.environmentBackgroundIntensity > 0.001
      ? settings.environmentBackgroundIntensity : 0;
    try {
      if (skyIntensity) {
        if (hdri) hdri.ibl ??= this.prepareIbl(hdri.source.pixels, "Project HDRI lighting", owner, entry => this.hdri?.ibl === entry);
        else this.sky ??= this.prepareIbl(this.skyPixels, "Studio sky", owner, entry => this.sky === entry);
      }
      const ibl = hdri ? hdri.ibl : this.sky;
      if (skyIntensity && ibl?.error) throw new Error(ibl.error);
      // A shadow edit may replace the depth texture at the same CSS
      // size. Recheck the new allocation before calling setShadows.
      const shadowResolution = settings.sunShadows ? settings.shadowResolution : undefined;
      // Re-negotiate on size or shadow changes, never a camera change. Include
      // the live runtime and any out-of-band map/depth allocations before
      // releasing either generation. Readbacks have drained above.
      if (this.admitted?.requestedWidth !== dimensions.width || this.admitted.requestedHeight !== dimensions.height ||
          this.admitted.shadowResolution !== shadowResolution) {
        const report = web.getMemoryReport();
        const retained = this.memoryInUse(web, report);
        const limits = {
          webGpu:true, shadowResolution, previousGeneration:this.admitted?.target.ledger.generation,
          texture:this.maxDimension, retained, deviceBytes:report.budgetBytes,
        };
        const target = this.allocation.plan(dimensions, this.budget, limits);
        if (!target) return { submitted:false };
        this.admitted = {requestedWidth:dimensions.width, requestedHeight:dimensions.height, target, limits, shadowResolution,
          previousGeneration: this.admitted?.target.ledger.generation};
        if (web.width !== target.width || web.height !== target.height) {
          // Only a new backing size needs a drain. The next draw rechecks
          // the owner and dimensions, then submits the entire frame together.
          owner.drainBeforeResize();
          if (this.waitForReads(true)) return { submitted: false };
        }
      }
      const {width:requestedWidth, height:requestedHeight} = this.admitted.target;
      if (web.width !== requestedWidth || web.height !== requestedHeight) {
        this.hide();
        // W12 checks the new depth target against the still-live old packet.
        // Release size-dependent vectors before replacing both at the new size.
        if (this.mapStrokes?.length || this.mapFills.length) {
          this.setVectors(web,null);
          this.boxKey = undefined;
          this.mapPresentation?.dispose();
          this.mapPresentation = this.readback!.map = undefined;
        }
        const device = this.canvas.getContext("webgpu")?.getConfiguration()?.device;
        traceAllocation("webgpu-offer", {
          width: requestedWidth, height: requestedHeight, attempt: this.allocation.attempt,
          requestedWidth: dimensions.width, requestedHeight: dimensions.height,
        });
        resizeFrame(() => web.resize({ width: requestedWidth, height: requestedHeight, devicePixelRatio: 1 }), device);
        this.depthAccounted = true;
      }
      const { width, height } = web;
      const { stretchX, stretchY, fovYDegrees } = framebufferProjection({ ...dimensions, width, height }, camera.fovYDegrees);
      const previous = this.submitted?.terrain;
      const placement = terrain && (previous?.upload.terrain === terrain && samePlacement(previous.transform, object)
        ? previous.transform : terrainTransform(terrain.preview, object.translation, object.scale[0]));
      const imagery = material && terrain ? settings.imagery : null;
      const drape = imagery && terrain ? this.prepareDrape(imagery, terrain, owner) : undefined;
      const full = drape?.levels.get(0)?.image;
      const level = terrain && placement && full ? this.drapeLevel(view.projectionCamera, width / stretchX, height / stretchY,
        terrain, placement, full) : 0;
      const decoded = drape?.levels.get(level) ?? (drape && full ? this.filterDrape(drape, full, level) : undefined);
      const draped = decoded?.image ? { image: decoded.image, level } : drape?.presented;
      const image = draped?.image;
      const rampSettings = material && terrain && !image ? settings.elevationRamp : null;
      const rampRequest = rampSettings ? this.prepareRamp(rampSettings, owner) : undefined;
      const ramp = rampSettings && rampRequest?.stops
        ? { stops: rampRequest.stops, strength: rampSettings.strength } : undefined;
      const shade = settings.hillshade && !image;
      const appearanceError = decoded?.error ?? rampRequest?.error;
      // A warm-up device may still be compiling the scatter pipelines that draw
      // objects (P01). The terrain is shown without them until they finish, so
      // the runtime never compiles them on the GPU process's main thread.
      const waiting = object && !terrain ? "Loading terrain"
        : skyIntensity && !ibl?.snapshot ? (hdri ? "Preparing HDRI lighting" : "Preparing studio sky") : undefined;
      const drawsTerrain = !!terrain && !!placement && !waiting && !previewError;
      let objectPipelines = objects.length
        ? this.beforeObjects(owner, this.canvas.getContext("webgpu")?.getConfiguration()?.device, drawsTerrain) : undefined;
      if (objectPipelines) this.redrawWhenObjectsReady(owner, objectPipelines);
      const preparingAppearance = appearanceError ? undefined : drape && !image ? "Preparing imagery"
        : rampRequest && !ramp ? "Preparing elevation ramp" : objectPipelines ? "Preparing objects" : undefined;
      const ready = terrain?.admission
        ? `WebGPU available · ${terrain.preview.resolution} × ${terrain.preview.resolution} terrain (${terrain.admission.requestedResolution} × ${terrain.admission.requestedResolution} requested)`
        : "WebGPU available";
      const adjustment = width < dimensions.width || height < dimensions.height ? ` · Preview limited to ${width} × ${height}` : "";
      let status = `Viewport forge3d-web · ${previewError ?? waiting ?? preparingAppearance ?? ready}${adjustment}`;
      if (declineWaitingDraw({ waiting, previewError, uploaded: !!this.uploaded, recovery: !!this.recovery, presented: this.runtimePresented })) {
        if (!this.submitted && !this.recovery) this.report(status, previewError);
        return { submitted: false };
      }

      const snapshot = ibl?.snapshot;
      const appliedSky = !waiting && !previewError && snapshot ? skyIntensity : 0;
      const source = hdri?.source;
      const iblKey = appliedSky ? JSON.stringify([source?.projectId, source?.projectGeneration, source?.assetRevision, appliedSky]) : undefined;
      if (iblKey !== this.appliedIblKey) {
        web.setIbl(appliedSky && snapshot ? { ...snapshot, intensity: appliedSky } : null);
        this.appliedIblKey = iblKey;
      }
      // Apply the project's exposure after combining reflected and
      // emitted light. Emission textures then retain the authored linear range.
      const toneMapped = material || !!terrain;
      const toneMapExposure = toneMapped ? Math.log2(settings.exposure) : undefined;
      if (toneMapExposure !== this.toneMapExposure) {
        web.setPostFx(toneMapExposure === undefined ? null :
          [{ kind: "tonemap", operator: "aces-fitted", exposure: toneMapExposure }]);
        this.toneMapExposure = toneMapExposure;
      }
      // Rebase object-only frames near the camera before packing float transforms.
      const target = cameraTarget(camera);
      const preview = view.objectPreview;
      const sun = (preview ? sceneSun(view.frame.objects.map(o =>
        o.id === preview.id ? { ...o, ...preview } : o)) : settings.sun) ?? defaultSun;
      let transform = objects.length && !terrain ? { scale: 1,
        translation: target.map(v => Math.round(v / 1024) * 1024) as typeof camera.eye } : emptyTransform;
      let presentedTerrain: SubmittedFrame["terrain"];
      // Staged like the object batches: setTerrain compiles the terrain shader
      // for the runtime's current shadow state (presentStaged).
      let stagedTerrain: Staged | undefined;
      if (drawsTerrain) {
        const uploaded = this.uploaded;
        let upload = uploaded;
        let commitUpload: (() => void) | undefined;
        const appearance = { drape: image, ramp };
        const [dx, dy, dz] = sun.direction;
        const sunVisibility: SunVisibilityOptions = settings.terrainSunShadows ? {
          enabled: true, direction: [-dx, -dy, -dz], maxDistance: settings.sunVisibilityDistance,
          steps: settings.sunVisibilitySteps,
        } : { enabled: false };
        const sunVisibilityKey = JSON.stringify(sunVisibility);
        if (terrain !== uploaded?.terrain || sunVisibilityKey !== uploaded.sunVisibilityKey) {
          validateTerrainPreview(terrain.preview, this.maxDimension, terrain.request.resolution);
          const previousShade = uploaded?.terrain === terrain ? uploaded.hillshade : undefined;
          const hillshade = shade ? previousShade ?? hillshadePixels(terrain.preview) : undefined;
          const { r, g, b } = view.clay;
          const input = terrainInput(terrain.preview, terrain.zScale, [r, g, b], hillshade, appearance, terrain.heightOrigin);
          const dataset = this.module!.TerrainDataset.fromArray(input);
          const heightRange = input.material!.clamp!.heightRange!;
          const mapFrame = terrainMapFrame(terrain.preview);
          const next: UploadedTerrain = upload = { terrain, image, ramp, hillshade, sunVisibilityKey, dataset, heightRange,
            mapGrid: mapFrame && terrainGridArtwork(mapFrame, dataset, heightRange, terrain.preview.spanMetresPerUnit ?? 1) };
          commitUpload = () => {
            const start = performance.now();
            web.setTerrain({ ...input, sunVisibility });
            performance.measure("forge3d:load:set-terrain", { start, end: performance.now() });
            this.admittedRead = undefined;
            this.uploaded = next;
            this.verifyUpload = true;
          };
        } else if (image !== uploaded.image || ramp?.stops !== uploaded.ramp?.stops ||
            ramp?.strength !== uploaded.ramp?.strength || shade !== !!uploaded.hillshade) {
          const hillshade = shade ? uploaded.hillshade ?? hillshadePixels(terrain.preview) : undefined;
          const next: UploadedTerrain = upload = { ...uploaded, image, ramp, hillshade };
          commitUpload = () => {
            web.setTerrainOverlays(terrainOverlays(terrain.preview, hillshade, appearance) ?? { enabled: false });
            this.uploaded = next;
            this.admittedRead = undefined;
            this.verifyUpload = true;
          };
        }
        stagedTerrain = { abandon() {}, commit: () => {
          commitUpload?.();
          return !this.verifyUpload || this.gridReady(web, terrain);
        } };
        transform = placement;
        presentedTerrain = { upload: upload!, transform: placement };
      }

      const lightExposure = toneMapped ? 1 : settings.exposure;
      const key = [...sun.direction, ...sun.color, sun.intensity, lightExposure, settings.sunShadows].join(",");
      if (key !== this.lightKey) {
        const lights = this.lights!;
        lights.clear();
        lights.add({ type: "directional", ...sun, castsShadow: settings.sunShadows });
        lights.setExposure(lightExposure);
        web.setLighting(lights.snapshot());
        this.lightKey = key;
      }
      const input = cameraInput(camera.eye, target, camera.up, fovYDegrees,
        camera.near, camera.far, transform.translation, transform.scale);
      this.setCamera(web, input);
      const frameCamera = new this.module!.Camera(input);
      const mapGrid = presentedTerrain?.upload.mapGrid;
      const grid: GridDraw | undefined = view.mapGridOn && mapGrid
        ? { kind: "map", grid: mapGrid, edges: nearMapEdges(frameCamera.position[0], frameCamera.position[2]) }
        : modellingGridVisible(frame) ? { kind: "modelling" } : undefined;
      const { ready: imports, error: importError, importsPending } = this.prepareImports(view, objects);
      // Camera changes do not supersede a scene. Rebuild faces at the
      // current pose when installing the completed generation.
      const revision = JSON.stringify([frame.projectId, frame.projectGeneration, objects, view.objectPreview,
        [...imports.keys()], settings, iblKey, key, transform.translation, transform.scale]);
      if (this.preparing && (this.preparing.revision !== revision || this.preparing.owner !== owner)) {
        this.preparing = undefined;
      }
      if (this.preparing) objectPipelines = this.awaitedObjectPipelines;
      const displayed = objectPipelines ? [] : objects.filter(object => object.kind.type !== "mesh" || object.kind.source.type !== "gltf" || imports.has(object.id));
      const stage = (list: ViewportObject[]) => this.submitObjects(web, list, imports, transform, view, frameCamera, sun.direction);
      const compactMap = !!this.mapScratch;
      const stagedObjects = stage(displayed);
      const start = performance.now();
      if (!presentStaged([stagedTerrain, stagedObjects],
        () => this.setSunShadows(web, frameCamera, settings, transform.scale, presentedTerrain))) return { submitted: false };
      if (displayed.length) {
        const preparation = web.prepareObjectPipelines();
        if (preparation.failed || preparation.pending) {
          objectPipelines = this.holdObjects(owner, revision, preparation);
          stage([])?.commit();
        }
      }
      const objectsHeld = !!objectPipelines;
      if (objectsHeld) status = "Viewport forge3d-web · Preparing objects" + adjustment;
      if (this.objects!.batches.length) this.terrainWait = undefined;
      else if (!this.terrainReady(owner, revision, web)) {
        if (!this.submitted && !this.recovery) this.report(objectsHeld ? status : "Viewport forge3d-web · Preparing terrain");
        return { submitted: false };
      }
      if (compactMap && stagedObjects && !this.objects!.solid) this.settleMaterialCapture(web);
      if (!objectsHeld && this.objects!.records.size && this.objectsInstalled !== web) {
        this.objectsInstalled = web;
        performance.measure("forge3d:load:objects-installed", { start, end: performance.now(), detail: this.objects!.records.size });
      }
      previewError ??= importError;
      const mapped = presentedTerrain && presentedTerrain.upload.terrain === view.mapTerrain;
      const strokes = mapped ? view.mapStrokes : undefined;
      const fills = mapped && view.mapFills ? orderFills(view.mapFills, frameCamera) : [];
      if (fills.length) {
        const viewDirection = new THREE.Vector3(...frameCamera.forward).negate();
        const sky = settings.iblIntensity;
        if (sky && source && !source.irradiance) {
          const { data, width, height } = source.pixels;
          source.irradiance = diffuseEnvironment(data, width, height);
        } else if (sky && !source && !this.diffuseSky) {
          const { data, width, height } = this.skyPixels;
          this.diffuseSky = diffuseEnvironment(data, width, height, false);
        }
        const irradiance = source?.irradiance ?? this.diffuseSky;
        const lightKey = [key, sky, ...viewDirection.toArray(), ...frameCamera.position].join(",");
        if (lightKey !== this.fillLightKey || this.fillLight?.irradiance !== irradiance) {
          this.fillLightKey = lightKey;
          this.fillLight = { sun, view: viewDirection, eye: new THREE.Vector3(...frameCamera.position),
            sky, irradiance };
          this.boxKey = undefined;
        }
      }
      if (fills.length !== this.mapFills.length || fills.some((fill,i) => fill !== this.mapFills[i])) {
        this.mapFills = fills;
        this.boxKey = undefined;
      }
      const mapExposure = settings.exposure;
      const displayedPixelRatio = Math.min(width / dimensions.cssWidth, height / dimensions.cssHeight);
      if (this.mapStrokes !== strokes || this.mapPixelRatio !== displayedPixelRatio || this.mapExposure !== mapExposure) {
        this.mapExposure = mapExposure;
        this.boxKey = undefined;
        this.mapStrokes = strokes;
        this.mapPixelRatio = displayedPixelRatio;
      }
      let selection = view.selection;
      let selectionFrame: SelectionFrame | undefined;
      try {
        selectionFrame = this.setBoxes(selection, presentedTerrain);
      } catch (error) {
        if (!selection.length || !resourceLimit(error)) throw error;
        // The outline is optional. Rebuild the current camera's scene without
        // it, still applying any map edits or terrain changes in this draw.
        selection = [];
        selectionFrame = this.setBoxes(selection, presentedTerrain);
        previewError ??= selectionWarningPrefix + viewportErrorReason(error);
      }
      if (!this.render(frameCamera, presentedTerrain, grid, settings.exposure, transform.translation, selectionFrame?.display)) {
        throw skippedFrame;
      }
      if (this.currentFrame !== frame || !this.owns(owner) || this.uploaded !== presentedTerrain?.upload) {
        this.hide();
        this.invalidate();
        return { submitted: false };
      }
      if (this.needsMemoryCheck(frame, objectsHeld, imports.size)) {
        const report = web.getMemoryReport();
        const actual = this.memoryInUse(web, report);
        const {ledger} = this.admitted.target;
        const peak = measuredFramePeak(ledger, actual, this.admitted.previousGeneration ?? 0, this.budget);
        if (peak > this.budget.runtimeBytes) throw new FrameAllocationError();
        traceAllocation("webgpu", {
          width, height, attempt: this.allocation.attempt, reserved: ledger.total, limit: this.budget.runtimeBytes,
          ledger, report, actual, peak, limits: this.admitted.limits, previousGeneration: this.admitted.previousGeneration,
          readbackBytes: ledger.staging + ledger.readback, drapeBytes: drapeMemory(this.drape).cached,
        });
        this.admitted.peak = Math.max(this.admitted.peak ?? 0, peak);
        // The retiring targets belong only to this resize. A later scene
        // update at the same dimensions does not replace them again.
        this.admitted.previousGeneration = undefined;
      }
      // Check material and overlay support on the successfully submitted frame.
      if (this.verifyUpload) {
        if (!web.getTerrainMaterialReport().enabled) throw new Error("Material path unavailable");
        if (image) {
          const overlay = web.getTerrainOverlayReport();
          if (!overlay?.enabled || overlay.width !== image.width || overlay.height !== image.height) {
            throw new Error("Imagery resolution unavailable");
          }
        }
        this.verifyUpload = false;
      }
      const ground = presentedTerrain && { id: object.id, grid: presentedTerrain.upload.dataset };
      const backdrop = hdri && backgroundIntensity ? { camera: view.projectionCamera.clone(), intensity: backgroundIntensity } : undefined;
      if (hdri && backdrop) {
        hdri.backdrop ??= new EnvironmentBackdrop(this.canvas, hdri.source.pixels);
        hdri.backdrop.draw(backdrop.camera, backdrop.intensity, settings.exposure);
      }
      this.canvas.style.backgroundColor = backgroundIntensity ? "" : view.background.getStyle();
      this.canvas.style.transform = stretchX === 1 && stretchY === 1 ? "" : `scale(${stretchX}, ${stretchY})`;
      if (presentedTerrain) {
        const lens = view.projectionCamera;
        this.cameraToWorld.compose(lens.position, lens.quaternion, lens.scale);
        this.clipToCamera.copy(lens.projectionMatrixInverse);
      }
      this.acceptSelection(selection, selectionFrame);
      if (presentedTerrain) this.terrainSubmitted();
      if (!this.runtimePresented) performance.mark("forge3d:load:first-present", { detail: !!presentedTerrain });
      this.runtimePresented = true;
      this.submitted = { owner, mapRevision: this.mapRevision, sequence: ++this.submissions, projectId: frame.projectId,
        projectGeneration: frame.projectGeneration, width, height, source: frame, camera: frameCamera,
        placement: transform, scene: this.objects!, projected: new Map(), masks: new Map(),
        visibleIds: [...this.objects!.records.keys(), ...(ground ? [ground.id] : [])],
        ground, terrain: presentedTerrain, grid, backdrop, objectsHeld, importsPending, importsInstalled: imports.size };
      this.canvas.hidden = false;
      this.uploadsCurrent = true;
      this.incompleteSurface = false;
      this.surfaceRetries = 0;
      this.recovery = undefined;
      if (!objectsHeld && !importsPending && this.objects!.drawn.length && this.warmedMarkers !== revision) {
        const submitted = this.submitted;
        this.warmedMarkers = revision;
        owner.warmMarkers(this.module!, submitted, this.lights!, () => this.submissionCurrent(submitted));
      }
      if (presentedTerrain && drape && draped) drape.presented = draped;
      this.presentedAppearance = { skyIntensity: appliedSky, iblEnvironmentRevision: appliedSky ? source?.assetRevision : undefined,
        backgroundIntensity, backgroundEnvironmentRevision: backgroundIntensity ? source?.assetRevision : undefined,
        mapDisplayBytes: this.mapPresentation?.allocationBytes ?? 0,
        drape: presentedTerrain && draped && { width: draped.image.width, height: draped.image.height,
          level: draped.level, settled: draped.level === level } };
      this.report(status, previewError ?? appearanceError ?? view.failedTerrains?.values().next().value);
      return { submitted: true, owner, width, height };
    } catch (error) {
      if (error === skippedFrame) {
        this.boxKey = undefined;
        this.retrySkippedFrame();
        if (!this.submitted && this.#web && !this.recovery) this.report("Viewport forge3d-web · Waiting for WebGPU frame", previewError);
        return { submitted: false };
      }
      this.rejectDisplay(view, error);
      return { submitted: false };
    }
  }

  private memoryInUse(web: Forge3DRuntime, report: ReturnType<Forge3DRuntime["getMemoryReport"]>) {
    const {cached, transfer} = drapeMemory(this.drape);
    return runtimeFootprint(report, {
      depth: this.depthAccounted ? 0 : web.width * web.height * 4,
      map: this.mapPresentation?.allocationBytes ?? 0,
      cpu: this.skyPixels.data.byteLength + (this.hdri?.source.pixels.data.byteLength ?? 0) +
        (this.admittedRead?.heights?.byteLength ?? 0) + cached + transfer,
    });
  }

  private rejectAllocation(size: {width: number; height: number} | null, error: unknown, view?: View) {
    if (size) traceAllocation("webgpu-refused", {
      phase: "resizing", width: size.width, height: size.height, attempt: this.allocation.attempt,
    });
    const retry = size && this.allocation.reduce(size, error);
    if (retry) traceAllocation("webgpu-recovery", { phase: "resizing", attempt: this.allocation.attempt });
    this.release(viewportErrorReason(error));
    this.onPresentationInterrupted();
    if (retry) this.report("WebGPU · Retrying at a smaller preview size");
    else {
      this.failure = {reason: "WebGPU memory limit · Switch to a smaller window or retry WebGPU"};
      this.recovery = undefined;
      if (view) this.fallback(view, this.failure.reason);
    }
    this.invalidate();
  }

  private rejectPreparation(error: unknown) {
    // Navigation and scene edits may have arrived while this owner was waiting.
    if (this.currentView) this.rejectDisplay(this.currentView, error, "preparation");
  }

  private rejectDisplay(view: View, error: unknown, stage: "draw" | "preparation" = "draw") {
    const reason = viewportErrorReason(error);
    const deviceFailure = error && typeof error === "object" && "code" in error &&
      (error.code === "DEVICE_LOST" || error.code === "RUNTIME_DISPOSED");
    if (deviceFailure && this.#web) {
      this.retireLostDevice(reason);
      return;
    }
    // A throwing browser allocation can poison the WASM handle. Preserve
    // the original refusal before asking the same handle for capabilities.
    if (allocationFailure(error)) {
      this.rejectAllocation(this.admitted?.target ?? view.frame.dimensions, error, view);
      return;
    }
    if (this.lost()) return;
    this.failure = stage === "preparation" ? { reason, content: preparationInputs(view) }
      : this.recovery ? { reason: `WebGPU recovery failed · ${reason}` }
      : { reason, inputs: drawInputs(view), strokes: view.mapStrokes, fills: view.mapFills };
    this.recovery = undefined;
    this.release(reason);
    this.onPresentationInterrupted();
    const choice = this.backend(view);
    if (choice.backend === "compatibility") this.fallback(view, choice.reason);
    else if (choice.backend === "unavailable") this.report(`Viewport unavailable · ${choice.reason}`, choice.reason);
    this.invalidate();
  }

  displayedObject(frame: ViewportFrame, id: string, allowPreviousFrame = false) {
    const submitted = this.submitted;
    const record = submitted?.scene.records.get(id);
    const live = frame.objects.find(object => object.id === id);
    if (!this.uploadsCurrent || !submitted || (!allowPreviousFrame && submitted.source !== frame) ||
        !sameProject(submitted, frame) || !this.owns(submitted.owner) || !record || !live?.visible ||
        live.meshRevision !== record.object.meshRevision || live.textureRevision !== record.object.textureRevision || this.canvas.hidden) return;
    const { parent, object, axis, center, bounds, world } = record;
    return { parent, object, axis, center, bounds, world, camera: submitted.camera, localAxis: axis?.local,
      width: submitted.width, height: submitted.height, scale: submitted.placement.scale };
  }

  private visibleSubmission(frame: ViewportFrame) {
    const submitted = this.submitted;
    const terrain = submitted?.terrain;
    if (!terrain || !sameProject(submitted, frame) || !this.owns(submitted.owner)) return;
    const object = terrainRequestObject(frame, terrain.upload.terrain.request);
    if (!object || terrain.upload.terrain !== frame.terrains.get(object.id)) return;
    if (!samePlacement(terrain.transform, object)) return;
    return terrain;
  }

  mapGridView(layout: DOMRectReadOnly) {
    const submitted = this.submitted;
    const map = submitted?.terrain?.upload.mapGrid;
    if (!submitted || !map || this.canvas.hidden) return;
    const { grid, camera, width, height, placement } = submitted;
    const rect = this.canvas.getBoundingClientRect();
    const { position, forward } = camera;
    const project = (anchor: [number, number, number]): [number, number] | undefined => {
      const distance = (anchor[0] - position[0]) * forward[0] + (anchor[1] - position[1]) * forward[1] +
        (anchor[2] - position[2]) * forward[2];
      if (distance * placement.scale <= 0.05) return;
      const point = camera.worldToScreen(anchor, submitted);
      if (point) return [rect.left - layout.left + point.x / width * rect.width,
        rect.top - layout.top + point.y / height * rect.height];
    };
    return { rulers: map.rulers, interval: map.layout.interval, edges: grid?.kind === "map" ? grid.edges : undefined,
      cssWidth: layout.width, cssHeight: layout.height, project };
  }

  labelView(terrain: ViewportTerrain) {
    const submitted = this.submitted;
    if (!submitted?.ground || submitted.terrain?.upload.terrain !== terrain || this.canvas.hidden) return;
    const { camera, width, height, ground } = submitted;
    const { transform } = submitted.terrain;
    // The camera is already relative to the terrain's translation. Convert
    // the local anchor (including its lift) and the segment offset to ground units.
    const localScale = transform.objectScale / transform.scale;
    const eye = new THREE.Vector3(...camera.position);
    return {
      rect: this.canvas.getBoundingClientRect(),
      localToWorld: new THREE.Matrix4().makeScale(localScale, localScale, localScale),
      viewMatrix: new THREE.Matrix4().fromArray(camera.viewMatrix()),
      projectionMatrix: new THREE.Matrix4().fromArray(camera.projectionMatrix(width / height)),
      studioUnitsPerUnit: transform.scale,
      occludes: (anchor: THREE.Vector3, endOffset: number) => terrainOccludes(ground.grid, eye, anchor, endOffset / transform.scale),
    };
  }

  cursorElevation(frame: ViewportFrame, clientX: number, clientY: number) {
    const submission = this.submitted;
    const terrain = this.visibleSubmission(frame);
    if (!submission || !terrain || this.canvas.hidden) return null;
    const rect = this.canvas.getBoundingClientRect();
    const x = (clientX - rect.left) * submission.width / rect.width;
    const y = (clientY - rect.top) * submission.height / rect.height;
    if (!(x >= 0 && x < submission.width && y >= 0 && y < submission.height)) return null;
    const camera = submission.camera;
    const { direction } = camera.screenRay(x, y, submission);
    // The cursor extends the perspective ray back to its original Studio eye.
    // At the optical centre its direction is exactly forward, including on an inclusive DEM edge.
    const centre = x === submission.width / 2 && y === submission.height / 2;
    const eye = new THREE.Vector3().setFromMatrixPosition(this.cameraToWorld);
    const ray = new THREE.Ray(eye, new THREE.Vector3(...(centre ? camera.forward : direction)));

    // Field measures in the logical canvas before framebuffer presentation
    // scaling. Its layout box retains fractional CSS pixels on both axes.
    const layout = this.canvas.parentElement!.getBoundingClientRect();
    const u = (clientX - layout.left) / layout.width;
    const v = (clientY - layout.top) / layout.height;
    const through = new THREE.Vector3(2*u-1, 1-2*v, .5)
      .applyMatrix4(this.clipToCamera).applyMatrix4(this.cameraToWorld);
    const measurement = new THREE.Ray(eye, through.sub(eye).normalize());
    return terrainRayMetres(ray, measurement, terrain.upload.dataset, terrain.upload.terrain, terrain.transform);
  }

  /** Query the ground plane in Studio world units, against the submitted terrain. */
  queryTerrain(frame: ViewportFrame, x: number, z: number) {
    const terrain = this.visibleSubmission(frame);
    if (!terrain) return;
    return queryTerrainDataset(terrain.upload.dataset, terrain.upload.terrain, terrain.transform, x, z);
  }

  private submissionCurrent(submitted: SubmittedFrame) {
    return this.uploadsCurrent && this.submitted === submitted && this.currentFrame === submitted.source &&
      !this.canvas.hidden && this.owns(submitted.owner);
  }

  async pick(frame: ViewportFrame, pixel: Pixel) {
    const submitted = this.submitted;
    if (!submitted || frame !== submitted.source || !this.submissionCurrent(submitted)) return;
    const current = () => this.submissionCurrent(submitted);
    const { camera, placement, scene, sequence, visibleIds, terrain } = submitted;
    const result = (hit: StudioHit | null) => {
      if (!current()) return;
      if (hit?.kind === "terrain" && terrain) {
        // A ray intersection on the outer edge can round just outside the
        // inclusive ground-query footprint. The intersected triangle is inside.
        const [[west, east], [north, south]] = terrain.transform.boundsXz;
        const [x, , z] = hit.worldPosition;
        hit.elevation = this.queryTerrain(frame, Math.max(west, Math.min(east, x)), Math.max(north, Math.min(south, z)))?.elevation;
      }
      return { hit, visibleIds, revision: sequence };
    };
    const candidates: { hit: StudioHit; hints?: PixelDepthHints; selective?: boolean }[] = [];
    const collect = (surfaces: PickSurfaces, faces: ReturnType<typeof projectMeshFaces>, selective = false) => {
      const pick = pickSurfaces(camera, submitted, pixel, placement, surfaces, sequence, faces);
      if ("hit" in pick) {
        if (pick.hit) candidates.push({ hit: pick.hit, selective });
      } else {
        if (pick.mesh) candidates.push({ hit: pick.mesh, hints: pick.meshDepths, selective });
        if (pick.terrain) candidates.push({ hit: pick.terrain, hints: pick.terrainDepths });
      }
    };
    if (submitted.ground) collect({ terrain: submitted.ground }, []);
    for (const draw of scene.drawn) {
      const { surface } = draw;
      let faces = submitted.projected.get(draw);
      if (!faces) {
        faces = projectMeshFaces(camera, submitted, surface.geometry);
        submitted.projected.set(draw,faces);
      }
      const mode = draw.scatter.material.alphaMode;
      collect({ mesh: surface }, faces, mode === "mask" || mode === "blend");
    }
    candidates.sort((a,b) => a.hit.distance - b.hit.distance);
    const depthOf = (hit: StudioHit) => camera.worldToScreen(studioToRuntime(hit.worldPosition,placement),submitted)!.depth;
    const selective = candidates.some(c => c.selective);
    const ambiguous = selective || candidates.some(c => c.hints) || (candidates.length > 1 &&
      Math.abs(depthOf(candidates[0].hit) - depthOf(candidates[1].hit)) <= depthTieWindow(24));
    const authoredOwners = new Set(scene.drawn.filter(draw => draw.imported).map(draw => draw.object.id));
    const compareOwners = ambiguous && candidates.some(c => authoredOwners.has(c.hit.id)) &&
      new Set(candidates.map(c => c.hit.id)).size > 1;
    const index = pixel[1] * submitted.width + pixel[0];
    const display = this.display!, readback = submitted.owner, lights = this.lights!.snapshot();
    let nearest: StudioHit | null = null;
    const visible: { hit: StudioHit; depth: number; coverage: number; measured?: number }[] = [];
    const visited = new Set<string>();
    try {
      for (const { hit, hints } of candidates) {
        if (!current()) return;
        if (visited.has(hit.id)) continue;
        visited.add(hit.id);
        let coverage = 255;
        if (ambiguous) {
          let mask = submitted.masks.get(hit.id);
          if (!mask) {
            mask = readback.readObjectMask(this.module!, hit.id, submitted, lights, display, current);
            submitted.masks.set(hit.id, mask);
          }
          coverage = (await mask)[index];
          if (!current()) return;
          if (!coverage) continue;
        }
        const mesh = hit.kind !== "terrain";
        const selectiveOwner = mesh && candidates.some(entry => entry.selective && entry.hit.id === hit.id);
        let measured: number | undefined;
        if (hints || selectiveOwner || compareOwners) {
          const owner = compareOwners || (mesh && authoredOwners.has(hit.id)) ? hit.id : undefined;
          const key = `${index}:${owner ?? ""}`;
          const depths = submitted.pixelDepths ??= new Map();
          let depth = depths.get(key);
          if (!depth) {
            const predictions = candidates.flatMap(entry => [depthOf(entry.hit), ...entry.hints?.hints ?? []]);
            depth = readback.readPixelDepth(this.module!, submitted, pixel,
              hints ?? { minimum: Math.min(...predictions), maximum: Math.max(...predictions), hints: predictions },
              display, lights, current, owner);
            depths.set(key, depth);
          }
          measured = await depth;
          if (!current()) return;
        }
        // The CPU intersections seed the probes. Several faces can share one
        // UUID, so only the nearest contributing depth can order visible owners.
        visible.push({ hit, depth: measured ?? depthOf(hit), coverage, measured });
        if (!compareOwners) break;
      }
      if (visible.length) {
        const minimum = visible.reduce((depth, face) => Math.min(depth, face.depth), Infinity);
        const tied = visible.filter(face => face.depth <= minimum + depthTieWindow(24));
        const { hit, measured } = tied.reduce((best, face) => face.coverage > best.coverage ? face : best);
        nearest = hit;
        if (measured !== undefined) {
          let precise: THREE.Vector3Tuple | undefined;
          if (authoredOwners.size) {
            const surface = hit.kind === "terrain" && submitted.ground
              ? { terrain: submitted.ground.grid }
              : { meshes: scene.drawn.filter(draw => draw.object.id === hit.id).map(draw => draw.surface.geometry) };
            precise = surfacePositionAtDepth(camera, submitted, pixel, surface, measured);
          }
          const pos = precise ?? camera.screenToWorld(pixel[0]+.5, pixel[1]+.5, measured, submitted);
          nearest = { ...hit, worldPosition: runtimeToStudio(pos,placement),
            distance: new THREE.Vector3(...pos).distanceTo(new THREE.Vector3(...camera.position)) * placement.scale };
        }
      }
      if (!current()) return;
      if ([...scene.records.values()].some(o => o.segments.some(s => strokeNearPixel(camera, submitted, s, pixel)))) {
        const stroke = await readback.vectorHit(pixel, this.icons!, display, current);
        if (!current()) return;
        if (stroke) {
          const pos = camera.screenToWorld(pixel[0]+.5,pixel[1]+.5,stroke.depth,submitted);
          const distance = new THREE.Vector3(...pos).distanceTo(new THREE.Vector3(...camera.position)) * placement.scale;
          if (!nearest || distance <= nearest.distance) nearest = { id: stroke.id,
            kind: scene.records.get(stroke.id)!.object.kind.type, distance, worldPosition: runtimeToStudio(pos,placement), frameRevision: sequence };
        }
      }
      return result(nearest);
    } catch (error) {
      submitted.masks.clear();
      submitted.pixelDepths?.clear();
      if (current()) console.warn("Could not resolve viewport pick", error);
    }
  }

  async pickMapLayer(pixel: Pixel) {
    const frame = this.submitted, display = this.display, revision = this.mapRevision;
    const owners = display?.vectors && this.mapOwners.get(display.vectors);
    if (!frame || !owners || frame.mapRevision !== revision ||
        pixel.some((v,i) => !Number.isInteger(v) || v < 0 || v >= (i ? frame.height : frame.width))) return;
    const current = () => this.submissionCurrent(frame) && display === this.display && revision === this.mapRevision;
    if (!current()) return;
    try {
      const hit = await frame.owner.mapHit(pixel, current);
      if (!current()) return;
      const owner = owners.get(hit.featureId);
      if (owner) return { uuid: owner, ...hit };
    } catch (error) {
      if (current()) throw error;
    }
  }

  // Exposed by the development viewport's verification hook.
  get diagnosticRuntime() { return this.readback; }
  get frameMemory() {
    const web = this.#web;
    if (web && this.admitted) {
      const report = web.getMemoryReport();
      return { reported: report.currentBytes, deviceBudget: report.budgetBytes, ledger: this.admitted.target.ledger,
        categories: report.categories, peak: this.admitted.peak, drape:drapeMemory(this.drape),
        actual: this.memoryInUse(web, report) };
    }
  }
  get diagnosticAppearance() { return this.canvas.hidden ? undefined : this.presentedAppearance; }
  get diagnosticSubmission() {
    if (!this.submitted) return;
    const { sequence, projectId, projectGeneration, width, height, visibleIds, terrain, camera, placement, grid } = this.submitted;
    const { scene } = this.submitted;
    const slots = new Map(scene.materials.materials.map(m => [m.index,m.material]));
    const objects = [...scene.records.values()].map(o => {
      const material = o.draws[0]?.scatter.material;
      const draws = o.draws.map(draw => {
        const slot = scene.drawSlots.get(draw);
        const submitted = slot === undefined ? undefined : slots.get(slot);
        const authored = draw.scatter.material;
        const uv = draw.surface.geometry.getAttribute("uv");
        const texture = submitted?.textures.baseColor;
        return { ...draw.imported, triangles: (draw.surface.geometry.index?.count ?? 0) / 3,
          submitted: slot !== undefined, bounds: draw.bounds, slot, material: authored.id,
          alphaMode: authored.alphaMode, alphaCutoff: authored.alphaCutoff, doubleSided: authored.doubleSided,
          submittedMaterial: submitted && { id: submitted.id, alphaMode: submitted.alphaMode, alphaCutoff: submitted.alphaCutoff,
            doubleSided: submitted.doubleSided, baseColor: submitted.baseColor, roughness: submitted.roughness, metallic: submitted.metallic,
            clearcoat: submitted.clearcoat, clearcoatRoughness: submitted.clearcoatRoughness,
            specularFactor: submitted.specularFactor,
            specularColorFactor: submitted.specularColorFactor,
            ior: submitted.ior,
            transmissionFactor: submitted.transmissionFactor,
            sheenColorFactor: submitted.sheenColorFactor, sheenRoughness: submitted.sheenRoughness,
            iridescenceFactor: submitted.iridescenceFactor, iridescenceIor: submitted.iridescenceIor,
            iridescenceThicknessRange: submitted.iridescenceThicknessRange, anisotropy: submitted.anisotropy,
            anisotropyRotation: submitted.anisotropyRotation, thicknessFactor: submitted.thicknessFactor,
            attenuationColor: submitted.attenuationColor, attenuationDistance: submitted.attenuationDistance,
            baseColorTexture: texture && { width: texture.width, height: texture.height, colorSpace: texture.colorSpace },
            sampler: texture && (submitted.textures.samplers?.baseColor ?? submitted.textures.sampler),
            samplers: submitted.textures.samplers },
          uvCount: uv?.count ?? 0, firstUvs: uv && Array.from(uv.array.slice(0, 8)),
          firstTextureUvs: Object.fromEntries(Object.entries(draw.surface.geometry.attributes)
            .filter(([name]) => name.startsWith("uv") && name !== "uv")
            .map(([name, attribute]) => [name, Array.from(attribute.array.slice(0, 8))])) };
      });
      return { id: o.object.id, kind: o.object.kind.type, triangles: draws.reduce((count, draw) => count + draw.triangles, 0), draws,
        segments: o.segments.length, bounds: o.bounds, material: material?.baseColor,
        roughness: material?.roughness, metallic: material?.metallic };
    });
    const gridReport = grid?.kind === "modelling" ? { kind: grid.kind, size: MODELLING_GRID_SIZE, divisions: MODELLING_GRID_DIVISIONS }
      : grid && { kind: grid.kind, terrainId: terrain!.upload.terrain.request.objectId, edges: grid.edges,
        interval: grid.grid.layout.interval, projected: grid.grid.layout.frame.projected,
        eastings: grid.grid.layout.eastings, northings: grid.grid.layout.northings };
    return { sequence, projectId, projectGeneration, width, height, visibleIds, objects, grid: gridReport,
      surfaceCount: this.submitted.scene.drawn.length, scatterBatches: this.submitted.scene.batches.length,
      materialSlots: slots.size, selectionBoxes: [...this.boxes.keys()], camera: camera.toInput(), placement,
      terrain: terrain?.upload.terrain.request ?? null,
      requestedTerrainResolution: terrain?.upload.terrain.admission?.requestedResolution };
  }
}
