import type { MixedMapFrame } from "./editorMapComposite";
import { addMapStrokes, type MapStrokeLayer } from "./mapStrokes";
import { diffuseEnvironment } from "./polygonEnvironment";
import { EnvironmentBackdrop } from "./environmentBackdrop";
import { addMapFills, orderFills, type FillLight, type MapFillLayer } from "./mapPolygons";
import { sceneSun } from "./lighting";
import { buildObjects, submitObjectBatches, objectMaskPass, helperVectors, updateFaces, updateRasterPrimitives, type DisplayedDraw } from "./viewportObjects";
import { base64ToArrayBuffer, loadAssetScene } from "./assets";
import { bridge } from "../bridge/env";
import type { RampStop } from "./colormap";
import { importedPrimitives, type ImportedPrimitive } from "./gltfPrimitives";
import { MaterialHelpers } from "./materialHelpers";
import { MapPresentation, uploadCompactMap, type MapLayers, type MapScratch } from "./mapPresentation";
import { MODELLING_GRID_DIVISIONS, MODELLING_GRID_SIZE, nearMapEdges, terrainMapFrame } from "./mapGrid";
import { terrainGridArtwork, ViewportGrid, type GridDraw, type TerrainGridArtwork } from "./viewportGrid";
import * as THREE from "three";
import type { Camera, CameraInput, Forge3DRuntime, LightCollection, LightingSnapshot, TerrainDataset, TerrainMaterialImage, IblSnapshot, RgbeImage, SunVisibilityOptions } from "@forge3d/web";
import { cameraInput, framebufferProjection, studioToRuntime, imageryMipLevel, queryTerrainDataset, runtimeToStudio, terrainInput, terrainOverlays, terrainTransform,
  type RendererPreference, type TerrainTransform } from "./forge3dWebMapping";
import { depthTieWindow, measurePixelDepth, surfacePositionAtDepth, pickSurfaces, strokeNearPixel, terrainOccludes, terrainRayMetres, projectMeshFaces, type PickSurfaces, type Pixel, type StudioHit, type PixelDepthHints } from "./viewportPicking";
import { hillshadePixels } from "./hillshade";
import type { DrapeMipRequest } from "./drapeMip.worker";
import { cameraTarget, modellingGridVisible, validateTerrainPreview, viewportTerrainBackend,
  type ViewportFrame, type ViewportObject, type ViewportTerrain } from "./viewportState";

export type TerrainPresentation = { submitted: false } | { submitted: true; terrain?: ViewportTerrain; objectIds: string[]; editorMapStrokes: boolean;
  mixedMap?: MixedMapFrame };
interface DrapeLevel { image?: TerrainMaterialImage; error?: string }
interface DrapeSource {
  revision: string;
  levels: Map<number, DrapeLevel>;
  presented?: { image: TerrainMaterialImage; level: number };
}
interface RampRequest { colormap: string; stops?: RampStop[]; error?: string }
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
  editorMapStrokes: boolean;
}
interface ImportedDraws { draws?: ImportedPrimitive[]; error?: string }
interface EnvironmentIbl { snapshot?: IblSnapshot; error?: string }

export interface ViewportEnvironment {
  projectId: string;
  projectGeneration: number;
  revision: string;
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
  background: THREE.Color;
  clay: THREE.Color;
  projectionCamera: THREE.PerspectiveCamera;
  frame: ViewportFrame;
  selection: readonly string[];
  objectPreview?: Pick<ViewportObject, "id" | "translation" | "rotationDeg" | "scale">;
  sampling: { terrainResolution: number; remoteRung: number };
  editor?: {
    objects: Map<string, THREE.Group>;
  };
  editorError?: string;
  readMesh: (path: string) => Promise<ArrayBuffer>;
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
  projectId: string | null;
  projectGeneration: number;
  width: number;
  height: number;
  terrain?: { upload: UploadedTerrain; transform: TerrainTransform };
  grid?: GridDraw;
}

const emptyTransform = { translation: [0, 0, 0] as [number, number, number], scale: 1 };
const selectionWarningPrefix = "Selection outline unavailable · ";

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

function resourceLimit(error: unknown) {
  return !!error && typeof error === "object" && "code" in error && error.code === "RESOURCE_LIMIT_EXCEEDED";
}

function visibleSource(frame: ViewportFrame, terrain: ViewportTerrain): ViewportObject | undefined {
  const request = terrain.request;
  if (frame.projectGeneration !== request.projectGeneration) return;
  return frame.objects.find(object => object.id === request.objectId && object.visible &&
    object.kind.type === "terrain" && object.terrainRevision === request.terrainRevision && object.kind.zScale === request.zScale);
}

// The desktop retained-dataset control exercises the same query as the viewport.
export { queryTerrainDataset };

// Display mutations on the pinned facade are synchronous only outside a capture.
// All Studio GPU reads go through this handle, including development diagnostics.
class ViewportReadback {
  #web: Forge3DRuntime;
  #idle?: Promise<void>;
  deviceLost = false;
  get idle() { return this.#idle; }

  overlay?: MaterialHelpers;
  map?: MapPresentation;
  grid?: ViewportGrid;
  constructor(web: Forge3DRuntime, private encodePng: WebModule["encodePng"],
    private invalidateUploads: () => void, private presentDisplay: () => boolean,
    private setVectors = (vectors: DisplayVectors["vectors"]) => web.setVectorLayers(vectors), private device?: GPUDevice) {
    this.#web = web;
    void this.device?.lost.then(() => { this.deviceLost = true; });
  }
  get width() { return this.#web.width; }
  get height() { return this.#web.height; }
  get disposed() { return this.#web.disposed; }
  private get live() { return !this.deviceLost && !this.#web.disposed && this.#web.getCapabilities().deviceState === "ready"; }
  clearColor() { return this.#web.clearColor(); }
  getCapabilities() { return this.#web.getCapabilities(); }
  getTerrainOverlayReport() { return this.#web.getTerrainOverlayReport(); }
  getTerrainGeometryReport() { return this.#web.getTerrainGeometryReport(); }
  getShadowReport() { return this.#web.getShadowReport(); }
  getScatterStats() { return this.#web.getScatterStats(); }
  getMemoryReport() { return this.#web.getMemoryReport(); }

  private track<T>(operation: () => Promise<T>) {
    const result = (this.#idle ?? Promise.resolve()).then(operation);
    const idle = result.then(() => {}, () => {});
    this.#idle = idle;
    void idle.then(() => { if (this.#idle === idle) this.#idle = undefined; });
    return result;
  }

  private async readGpu<T>(result: Promise<T>) {
    try { return await result; }
    catch (error) {
      // A failed mapAsync can settle before GPUDevice.lost is delivered.
      // Let the queue report its state before attempting any restore setters.
      if (this.device && !this.#web.disposed) {
        try { await this.device.queue.onSubmittedWorkDone(); }
        catch { this.deviceLost = true; }
      }
      throw error;
    }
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

  private restoreScene(submitted: SubmittedFrame, lights: LightingSnapshot, display: DisplayVectors) {
    const web = this.#web;
    this.restore([
      () => web.setScatterBatches(submitted.scene.batches),
      () => web.setMaterials(submitted.scene.materials),
      () => web.setLighting(lights),
      // Release the mask and depth marker allocations before readmitting the
      // framebuffer-sized vector pass under the original scene's budget.
      () => { if (display.vectors) this.setVectors(display.vectors); },
    ]);
    if (this.live && (this.map || this.overlay || this.grid || display.vectors)) this.presentDisplay();
  }

  mapHit(pixel: Pixel) {
    return this.track(async () => {
      try {
        const result = await this.readGpu(this.#web.readVectorPickMap({x:pixel[0], y:pixel[1], width:1, height:1}));
        return { featureId: result.ids[0], depth: result.depth[0] };
      } finally {
        // The native read renders its own frame without Studio's display resolve.
        if ((this.map || this.grid) && this.live) this.presentDisplay();
      }
    });
  }

  private restoreVectors(display: DisplayVectors) {
    if (!this.live) return;
    this.restore([() => this.setVectors(display.vectors)]);
    this.presentDisplay();
  }

  vectorHit(pixel: Pixel, icons: ReturnType<typeof helperVectors>, display: ReturnType<typeof helperVectors>) {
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
        } finally { this.restoreVectors(display); }
      }
      let map = await this.readGpu(web.readVectorPickMap(region));
      // Box features have IDs but no owner. Only a box-covered sample
      // needs a second pass to find a frustum or ray underneath.
      if (map.ids[0] && !display.owners.has(map.ids[0])) {
        try {
          this.setVectors(icons.vectors);
          map = await this.readGpu(web.readVectorPickMap(region));
        } finally { this.restoreVectors(display); }
      } else if ((this.map || this.grid) && this.live) {
        this.presentDisplay();
      }
      const id = icons.owners.get(map.ids[0]);
      return id && { id, depth: map.depth[0] };
    });
  }

  readObjectMask(module: WebModule, id: string, submitted: SubmittedFrame, lights: LightingSnapshot,
    display: ReturnType<typeof helperVectors>) {
    return this.track(async () => {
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
        const rgba = await this.readGpu(web.readRgba()), mask = new Uint8Array(rgba.length / 4);
        for (let i = 0; i < mask.length; i++) {
          const p = i * 4;
          const red = Math.max(0, rgba[p] - rgba[p + 1]);
          mask[i] = red;
        }
        return mask;
      } finally {
        this.restoreScene(submitted, lights, display);
      }
    });
  }

  // Compare a constant-depth marker against the original submitted draws.
  // Preserving their geometry, transforms and order includes the face the
  // GPU actually rasterized, even if the centre ray hits a different face.
  readPixelDepth(module: WebModule, submitted: SubmittedFrame, pixel: Pixel, depths: PixelDepthHints,
    display: ReturnType<typeof helperVectors>, lights: LightingSnapshot, owner?: string) {
    return this.track(async () => {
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
          const positions = new Float32Array([[x-4,y-4], [x-4,y+12], [x+12,y-4]]
            .flatMap(([sx,sy]) => camera.screenToWorld(sx, sy, depth, submitted)));
          const triangle = new module.MeshLayer({ positions,
            indices: new Uint32Array([0,1,2,0,2,1]), normals: new Float32Array([0,1,0,0,1,0,0,1,0]),
          }, { name: "pick-depth", materialIndex, color: [1, 1, 1, 1] });
          try {
            web.setScatterBatches([...batches, triangle.toBatch()]);
            const rgba = await this.readGpu(web.readRgba());
            const red = rgba[offset] - rgba[offset + 1];
            // The black marker must hide every sample of the picked object.
            // The last visible red sample identifies its nearest depth.
            return owner ? red <= 0 : red > 0;
          } finally { triangle.dispose(); }
        });
      } finally {
        this.restoreScene(submitted, lights, display);
      }
    });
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

function drawInputs({ frame, sampling, mapGridOn }: View) {
  // Capture only inputs to the failed scene. A corrected camera, placement or
  // sampling request may draw again, even when the editor backend is unavailable.
  return JSON.stringify([frame.objects, frame.camera, frame.dimensions, frame.settings, sampling, mapGridOn]);
}

// Presence of an entry reserves this document's Studio viewport runtime.
// A new canvas can mount while the previous runtime is still retiring.
const waitingHosts = new WeakMap<Document, Set<() => void>>();

export class ForgeTerrainViewport {
  #web?: Forge3DRuntime;
  private readback?: ViewportReadback;
  private waitingForReads?: Promise<void>;
  private lights?: LightCollection;
  private holdsRuntimeSlot = false;
  private signalRelease?: () => void;
  private owner = 0;
  private mounted = true;
  private failure?: { reason: string; inputs?: string; strokes?: MapStrokeLayer[]; fills?: MapFillLayer[] };
  private scope?: { id: string | null; generation: number; preference: RendererPreference };
  private uploaded?: UploadedTerrain;
  private imports = new Map<string, Map<string | null, ImportedDraws>>();
  private objects?: ReturnType<typeof buildObjects>;
  private objectsKey?: string;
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
  private vectorUploads = 0;
  private mapFills: MapFillLayer[] = [];
  private mapRevision = 0;
  private fillLight?: FillLight;
  private diffuseSky?: FillLight["irradiance"];
  private fillLightKey?: string;
  private desiredMap?: MapStrokeLayer[];
  private desiredFills?: MapFillLayer[];
  private desiredTerrain?: ViewportTerrain;
  private readonly mapPackets = new WeakMap<NonNullable<DisplayVectors["vectors"]>, {
    owners: Map<number, string>;
    mixedLayers?: MapLayers;
    mixedBytes?: number;
  }>();
  private boxKey?: string;
  private mapStrokes?: MapStrokeLayer[];
  private mapPixelRatio = 1;
  private mapExposure = 1;
  private editorMapStrokes = false;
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
  private maxDimension?: number;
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
    private onAdmittedGrid: (source: ViewportTerrain, resolution: number, heights: Float32Array, owner: ViewportReadback) => void,
    private editorCoversMap: (pixel: Pixel, frame: ViewportFrame, depth?: number) => boolean,
    private loadColormapStops: (colormap: string) => Promise<RampStop[]>) {}

  private report(value: string, problem?: string) {
    if (this.status !== value || this.problem !== problem) {
      this.status = value;
      this.problem = problem;
      this.onStatus(value, problem);
    }
  }

  private hide() {
    this.canvas.hidden = true;
    this.hdri?.backdrop?.hide();
    this.submitted = undefined;
  }

  private waitForReads() {
    const idle = this.readback?.idle;
    if (!idle) return false;
    if (this.waitingForReads !== idle) {
      this.waitingForReads = idle;
      void idle.then(() => {
        if (this.waitingForReads !== idle) return;
        this.waitingForReads = undefined;
        if (this.mounted) this.invalidate();
      });
    }
    return true;
  }

  private release() {
    this.owner++;
    this.hide();
    const web = this.#web;
    this.#web = undefined;
    this.materialHelpers?.dispose();
    this.materialHelpers = undefined;
    this.mapPresentation?.dispose();
    this.mapPresentation = undefined;
    this.viewportGrid?.dispose();
    this.viewportGrid = undefined;
    this.hdri?.backdrop?.dispose();
    if (this.hdri) this.hdri.backdrop = undefined;
    this.mapScratch = undefined;
    this.readback = undefined;
    web?.dispose();
    this.signalRelease?.();
    this.signalRelease = undefined;
    this.lights = undefined;
    this.maxDimension = undefined;
    this.depthAccounted = false;
    this.uploaded = undefined;
    this.objects = this.icons = this.display = undefined;
    this.objectsKey = this.boxKey = undefined;
    this.boxes.clear();
    this.drape = undefined;
    this.ramp = undefined;
    this.presentedAppearance = undefined;
    this.verifyUpload = false;
    this.admittedRead = undefined;
    this.appliedIblKey = undefined;
    this.toneMapExposure = undefined;
    this.lightKey = "";
    this.shadowFar = undefined;
    this.shadowKey = undefined;
  }

  dispose() {
    this.mounted = false;
    waitingHosts.get(this.canvas.ownerDocument)?.delete(this.invalidate);
    this.release();
    this.hdri = this.sky = undefined;
  }

  private start(width: number, height: number) {
    const doc = this.canvas.ownerDocument;
    const waiting = waitingHosts.get(doc);
    if (waiting) {
      waiting.add(this.invalidate);
      return;
    }
    const waiters = new Set<() => void>();
    waitingHosts.set(doc, waiters);
    this.holdsRuntimeSlot = true;
    const owner = this.owner;
    const current = () => this.mounted && owner === this.owner;
    const run = async () => {
      const url = new URL("forge3d-web/index.js", doc.baseURI).href;
      const module: WebModule = await import(/* @vite-ignore */ url);
      if (!current()) return;
      const { r, g, b } = new THREE.Color(0x14181b);
      const web = await module.Forge3DRuntime.create(this.canvas, {
        width, height, devicePixelRatio: 1, powerPreference: "high-performance",
        // W12 allocates full-size vector depth, colour and pick attachments.
        // A 3840 x 2160 Solid frame requires about 680 MiB before readback.
        memoryBudgetBytes: 1024 ** 3, clearColor: [0, 0, 0, 0], alphaMode: "premultiplied",
        transmissionPreview: { backgroundColor: [r, g, b], exposureScale: 2 ** .75 },
      });
      try {
        if (!current()) return;
        const caps = web.getCapabilities();
        this.lights = new module.LightCollection();
        this.maxDimension = caps.maxTextureDimension2D;
        this.module = module;
        const readback = new ViewportReadback(web, module.encodePng, () => {
          if (this.#web !== web) return;
          this.objectsKey = this.boxKey = undefined;
          this.lightKey = "";
          this.hide();
          this.invalidate();
        }, () => {
          const frame = this.submitted;
          if (!frame || this.#web !== web) return false;
          const ok = this.renderSubmitted(frame);
          if (!ok) this.invalidate();
          return ok;
        }, vectors => this.setVectors(web,vectors), this.canvas.getContext("webgpu")?.getConfiguration()?.device);
        const released = new Promise<void>(resolve => { this.signalRelease = resolve; });
        this.#web = web;
        this.readback = readback;
        console.info("Forge3D viewport WebGPU capabilities", caps);
        this.invalidate();
        await released;
        // The facade is revoked synchronously by release(). The native finalizer
        // runs before the last outstanding public read settles.
        await readback.idle;
      } finally {
        // A cancelled creation never reached release() with an adopted runtime.
        if (!web.disposed) web.dispose();
      }
    };
    void run().catch(error => {
      if (current()) this.failure = { reason: `WebGPU startup failed · ${viewportErrorReason(error)}` };
    }).finally(() => {
      this.holdsRuntimeSlot = false;
      waitingHosts.delete(doc);
      for (const invalidate of waiters) invalidate();
      if (this.mounted) this.invalidate();
    });
  }

  // Check health on idle frames too. Device loss must restore colour even
  // when the user has stopped moving the camera.
  lost(): boolean {
    if (!this.#web || this.failure) return false;
    try {
      const state = this.#web.getCapabilities().deviceState;
      if (state === "ready" && !this.readback?.deviceLost) return false;
      this.failure = { reason: state === "disposed" ? "RUNTIME_DISPOSED" : "DEVICE_LOST" };
    } catch (error) { this.failure = { reason: viewportErrorReason(error) }; }
    return true;
  }

  private prepareIbl(pixels: RgbeImage, label: string, isCurrent: (entry: EnvironmentIbl) => boolean) {
    const entry: EnvironmentIbl = {};
    void this.module!.ImageBasedLighting.fromLinear(pixels).then(ibl => {
      if (!this.mounted || !isCurrent(entry)) return;
      entry.snapshot = ibl.snapshot();
      this.invalidate();
    }).catch(error => {
      if (!this.mounted || !isCurrent(entry)) return;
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

  private prepareDrape(path: string, revision: string) {
    if (this.drape?.revision === revision) return this.drape;
    const source: DrapeSource = { revision, levels: new Map() };
    this.drape = source;
    const { decodePng, decodeOverlayImage } = this.module!;
    this.loadDrapeLevel(source, 0, async () => {
      const { base64 } = await bridge.rasterPreview(path, 2048);
      if (this.drape !== source) return;
      // Decode straight RGBA to retain the PNG's row order and RGB under nodata alpha.
      const image = await decodeOverlayImage(decodePng(new Uint8Array(base64ToArrayBuffer(base64))));
      for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
      return image;
    });
    return source;
  }

  private loadDrapeLevel(source: DrapeSource, level: number, load: () => Promise<TerrainMaterialImage | undefined>) {
    const entry: DrapeLevel = {};
    source.levels.set(level, entry);
    void load().then(image => {
      if (this.drape === source) entry.image = image;
    }).catch(error => { entry.error = `Imagery unavailable · ${viewportErrorReason(error)}`; })
      .finally(() => { if (this.mounted && this.drape === source) this.invalidate(); });
    return entry;
  }

  private filterDrape(source: DrapeSource, full: TerrainMaterialImage, level: number) {
    return this.loadDrapeLevel(source, level, async () => {
      const worker = new Worker(new URL("./drapeMip.worker.ts", import.meta.url), { type: "module" });
      try {
        const image = await new Promise<TerrainMaterialImage>((resolve, reject) => {
          worker.onmessage = (event: MessageEvent<TerrainMaterialImage>) => resolve(event.data);
          worker.onerror = event => reject(new Error(event.message || "Could not filter terrain imagery"));
          worker.onmessageerror = () => reject(new Error("Could not read filtered terrain imagery"));
          const data = full.data.slice();
          const request: DrapeMipRequest = { kind: "drape-mip", image: { ...full, data }, level };
          worker.postMessage(request, [data.buffer]);
        });
        return this.drape === source ? image : undefined;
      } finally {
        worker.terminate();
      }
    });
  }

  private prepareRamp(colormap: string) {
    if (this.ramp?.colormap === colormap) return this.ramp;
    const entry: RampRequest = { colormap };
    this.ramp = entry;
    void this.loadColormapStops(colormap).then(stops => { entry.stops = stops; },
      error => { entry.error = `Elevation ramp unavailable · ${viewportErrorReason(error)}`; })
      .finally(() => { if (this.mounted && this.ramp === entry) this.invalidate(); });
    return entry;
  }

  sync(view: View) {
    const { frame, preference } = view;
    if (this.hdri?.source !== view.environment) {
      this.hdri?.backdrop?.dispose();
      this.hdri = view.environment && { source: view.environment };
    }
    const projectChanged = this.scope?.id !== frame.projectId || this.scope.generation !== frame.projectGeneration;
    if (projectChanged || this.desiredMap !== view.mapStrokes || this.desiredFills !== view.mapFills ||
      this.desiredTerrain !== view.mapTerrain) {
      this.mapRevision++;
      this.desiredMap = view.mapStrokes;
      this.desiredFills = view.mapFills;
      this.desiredTerrain = view.mapTerrain;
    }
    if (projectChanged || this.scope?.preference !== preference) {
      this.owner++;
      this.failure = undefined;
      this.scope = { id: frame.projectId, generation: frame.projectGeneration, preference };
      this.hide();
    }
    if (projectChanged || frame.settings.imagery?.revision !== this.drape?.revision) this.drape = undefined;
    if (projectChanged || frame.settings.elevationRamp?.colormap !== this.ramp?.colormap) this.ramp = undefined;
    if (projectChanged) this.imports.clear();
    else if (this.imports.size) {
      const revisions = new Set(frame.objects.map(object => object.meshRevision));
      for (const key of this.imports.keys()) if (!revisions.has(key)) this.imports.delete(key);
    }
    if (this.failure?.inputs !== undefined && (this.failure.inputs !== drawInputs(view) ||
      this.failure.strokes !== view.mapStrokes || this.failure.fills !== view.mapFills)) this.failure = undefined;
    if (this.uploaded && (projectChanged || !visibleSource(frame, this.uploaded.terrain))) {
      // The pinned runtime keeps the heightfield even after setScene(empty).
      // Disposing its owner is what removes it from the next frame.
      this.release();
    } else if (this.submitted?.terrain && !this.visibleSubmission(frame)) {
      this.hide();
    }
  }

  backend(view: View) {
    return viewportTerrainBackend(view.frame, view.preference, {
      gpu: !!(navigator as Navigator & { gpu?: unknown }).gpu,
      failure: this.failure?.reason,
      failedTerrains: view.failedTerrains,
      editorAvailable: !!view.editor,
    });
  }

  prepare(view: View) {
    const { frame } = view;
    this.sync(view);
    const choice = this.backend(view);
    if (choice.backend !== "forge3d-web") {
      this.release();
    } else if (!this.holdsRuntimeSlot && frame.dimensions && frame.camera) {
      this.start(frame.dimensions.width, frame.dimensions.height);
    }
    return { ...choice, runtime: this.readback, maxTextureDimension2D: this.maxDimension };
  }

  owns(runtime: Forge3DRuntime | ViewportReadback): boolean {
    return (runtime === this.readback || runtime === this.#web) && !runtime.disposed;
  }

  private fallback(view: View, reason: string, previewError?: string) {
    if (view.editor) this.report(`Viewport three.js · ${reason}`, previewError);
    else {
      const problem = `${reason} · ${view.editorError ?? "WebGL unavailable"}`;
      this.report(`Viewport unavailable · ${problem}`, problem);
    }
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
        web.setShadows(scene.snapshot().shadows);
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
      web.setShadows(scene.snapshot().shadows);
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
      void owner.readTerrainHeights().then(heights => { pending.heights = heights; }, error => {
        pending.error = new Error(`Could not read the committed terrain · ${viewportErrorReason(error)}`);
      }).finally(() => {
        if (this.mounted && this.admittedRead === pending) this.invalidate();
      });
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
      let nodes = this.imports.get(meshRevision);
      if (!nodes) { nodes = new Map(); this.imports.set(meshRevision, nodes); }
      let cached = nodes.get(node);
      if (!cached) {
        const entry: ImportedDraws = {};
        nodes.set(node, entry);
        cached = entry;
        void loadAssetScene(file.path, view.readMesh, node).then(root => importedPrimitives(root, this.module!.decodePng))
          .then(draws => { entry.draws = draws; }, cause => { entry.error = `Could not load ${file.name} · ${viewportErrorReason(cause)}`; })
          .finally(() => { if (this.mounted && this.imports.get(meshRevision) === nodes) this.invalidate(); });
      }
      if (cached.draws) ready.set(id, cached.draws);
      error ??= cached.error;
    }
    return { ready, error };
  }

  private submitObjects(web: Forge3DRuntime, objects: ViewportObject[], imports: ReadonlyMap<string, readonly ImportedPrimitive[]>,
    placement: typeof emptyTransform, view: View, camera: Camera, sun: THREE.Vector3Tuple) {
    const preview = view.objectPreview;
    const list = view.frame.objects.map(o => o.id === preview?.id ? { ...o, ...preview } : o);
    const hierarchy = new Map(list.map(o => [o.id,o]));
    const eye = studioToRuntime(view.frame.camera!.eye, placement);
    const key = JSON.stringify([view.frame.projectId, view.frame.projectGeneration, objects.map(o => [o.id, imports.has(o.id)]), list, placement.translation, placement.scale,
      view.frame.settings.mode, view.frame.settings.exposure, objects.map(o => {
        const group = view.editor?.objects.get(o.id);
        group?.updateWorldMatrix(true,false);
        return group?.matrixWorld.elements;
      })]);
    const changed = key !== this.objectsKey;
    if (changed) {
      const scene = buildObjects(this.module!, objects.map(o => hierarchy.get(o.id)!), hierarchy, placement,
        view.clay, view.frame.settings, view.editor?.objects, imports);
      this.objects = scene;
      this.objectsKey = key;
      this.icons = helperVectors(this.module!, scene.records, new Map());
      this.boxKey = undefined;
    }
    const scene = this.objects!;
    const forward = camera.forward;
    const moved = !this.lastEye?.every((v,i) => v === eye[i]);
    this.lastEye = eye;
    const projection = camera.viewProjectionMatrix(web.width/web.height);
    const projectionKey = [web.width, web.height, ...projection, ...sun].join(",");
    const facesChanged = (changed || moved) && updateFaces(scene, eye);
    if (changed || facesChanged || this.batchProjection !== projectionKey) {
      const rasterChanged = (changed || this.batchProjection !== projectionKey) && updateRasterPrimitives(scene, camera, web);
      const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().fromArray(projection),THREE.WebGPUCoordinateSystem);
      const records = [...scene.records.values()].flatMap(record => record.draws)
        .filter(draw => draw.surface.geometry.index?.count && (draw.imported?.thin || frustum.intersectsBox(draw.bounds)));
      const layer = ({ scatter: { material } }: DisplayedDraw) =>
        (material.transmissionFactor ?? 0) > 0 ? 1 : material.alphaMode === "blend" ? 2 : 0;
      const transparent = records.filter(draw => layer(draw) !== 0);
      if (transparent.length) {
        const center = new THREE.Vector3(), direction = new THREE.Vector3(...forward);
        const ordered = transparent.map(draw => ({ draw,
          layer: layer(draw),
          depth: (draw.sortCenter ? center.fromArray(draw.sortCenter) : draw.bounds.getCenter(center)).dot(direction) }));
        ordered.sort((a, b) => a.layer - b.layer || b.depth - a.depth);
        records.splice(0, records.length, ...records.filter(draw => layer(draw) === 0), ...ordered.map(item => item.draw));
      }
      if (changed || facesChanged || rasterChanged || records.length !== scene.drawn.length || records.some((r,i) => r !== scene.drawn[i])
          || this.paletteSun !== sun.join(",")) {
        submitObjectBatches(this.module!, scene, records, sun);
        const compactMap = !!this.mapScratch;
        if (compactMap) {
          // Replacing materials may temporarily reserve an HDR capture for
          // the old batch list. Reinstall the map after both setters commit.
          this.setVectors(web,null);
          this.boxKey = undefined;
        }
        web.setMaterials(scene.materials);
        web.setScatterBatches(scene.batches);
        // W11 sizes its actual HDR capture on the first draw with the new
        // batches. Resolve its temporary reservation before readmitting W12.
        if (compactMap && !scene.solid && !web.render()) throw new Error("Material capture was declined");
        this.paletteSun = sun.join(",");
      }
      this.batchProjection = projectionKey;
    }
  }

  private setBoxes(selection: readonly string[], ground?: SubmittedFrame["terrain"], editorAvailable = false): SelectionFrame | undefined {
    const boxes = new Map<string, THREE.Box3>();
    for (const id of selection) {
      const bounds = this.objects!.records.get(id)?.bounds;
      if (bounds) boxes.set(id,bounds);
      else if (ground?.upload.terrain.request.objectId === id) boxes.set(id, terrainBounds(ground));
    }
    const key = JSON.stringify([editorAvailable, ...boxes]);
    if (this.boxKey === key) return;
    const helpers = boxes.size ? helperVectors(this.module!, this.objects!.records, boxes) : this.icons!;
    return { key, boxes, ...this.installDisplay(helpers, ground, editorAvailable) };
  }

  private setVectors(web: Forge3DRuntime, vectors: DisplayVectors["vectors"]) {
    if (vectors && this.compactMaps.has(vectors)) {
      this.mapScratch = uploadCompactMap(this.canvas,web,vectors);
    } else {
      web.setVectorLayers(vectors);
      this.mapScratch = undefined;
    }
    this.vectorUploads++;
  }

  private installDisplay(helpers: DisplayVectors, ground: SubmittedFrame["terrain"], editorAvailable: boolean) {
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
      this.mapPackets.set(vectors, { owners, mixedLayers: editorAvailable && owners.size > 0 ? layers : undefined });
      if (this.objects!.solid && helpers.features.length) {
        vectors.add({ name: "Studio helpers", style: { lineWidth: 1, depthBias: .01 }, features: helpers.features });
      }
    }
    let editorMapStrokes = false;
    try {
      const web = this.#web!;
      try {
        this.setVectors(web,vectors);
      } catch (error) {
        // W11 initially reserves its largest HDR capture when scene batches
        // change. Settle the actual capture before admitting the map again.
        if (!vectors || !hasMap || this.objects!.solid || !resourceLimit(error)) throw error;
        this.setVectors(web,null);
        if (!web.render()) throw error;
        this.setVectors(web,vectors);
      }
      if (vectors && hasMap) {
        const { budgetBytes, currentBytes } = web.getMemoryReport();
        const pixels = web.width * web.height;
        const mapSegments = maps.reduce((sum,layer) =>
          sum + layer.lines.reduce((n,line) => n + line.endpoints.length/6, 0), 0);
        const fillVertices = this.mapFills.reduce((sum,fill) => sum + fill.triangleVertices, 0);
        const segments = mapSegments + (this.objects!.solid ? helpers.features.length : 0);
        const repairsCaps = maps.some(layer => layer.lines.some(line => line.colour[3] < .999999));
        const resolveBytes = this.needsMapResolve() ? MapPresentation.allocationBytes(web.width,web.height,
          segments, repairsCaps ? fillVertices : 0) : 0;
        // Mixed presentation owns an RGBA8 depth image, an alpha swapchain,
        // frame uniforms and the admitted vertices. Opaque fills also use
        // a D24 depth texture, an R8 colour attachment and position vertices.
        const opaqueVertices = this.mapFills.reduce((sum,fill) => sum + (fill.colour[3] === 1 ? fill.triangleVertices : 0), 0);
        const occlusionBytes = opaqueVertices ? 5 * pixels + opaqueVertices * 12 : 0;
        // Only opaque fills need nearest editor coverage. Partial fills and
        // strokes share the depth image of the original scene writers.
        const secondDepthBytes = opaqueVertices && (fillVertices > opaqueVertices || mapSegments) ? 4 * pixels : 0;
        const packet = this.mapPackets.get(vectors)!;
        const mixedBytes = packet.mixedLayers
          ? 8 * pixels + 80 + Math.max(48, mapSegments * 48 + fillVertices * 28) + occlusionBytes + secondDepthBytes : 0;
        packet.mixedBytes = mixedBytes;
        if (resolveBytes + mixedBytes > budgetBytes-currentBytes) {
          if (editorAvailable) throw new this.module!.Forge3DError("RESOURCE_LIMIT_EXCEEDED","Map display exceeds GPU memory budget");
          vectors.setCulling("cpu");
          this.compactMaps.add(vectors);
          this.setVectors(web,vectors);
        }
      }
    } catch (error) {
      // The vector pass needs framebuffer-sized targets even for a single line.
      // A small device budget can still admit the terrain and its editor depth proxy.
      if (!editorAvailable || !hasMap || !resourceLimit(error)) throw error;
      vectors = this.objects!.solid ? helpers.vectors : null;
      this.setVectors(this.#web!,vectors);
      editorMapStrokes = true;
    }
    return { display: { ...helpers, vectors }, editorMapStrokes };
  }

  private acceptSelection(selection: readonly string[], frame?: SelectionFrame) {
    this.lastSelection = selection;
    if (!frame) return;
    this.editorMapStrokes = frame.editorMapStrokes;
    this.boxKey = frame.key;
    this.boxes = frame.boxes;
    this.display = frame.display;
  }

  // Selection acknowledgements can arrive during another click. Repaint only
  // decorations, preserving the scene revision that owns the in-flight pick.
  refreshSelection(selection: readonly string[]) {
    if (!this.submitted || this.readback?.idle || this.canvas.hidden) return;
    if (selection === this.lastSelection) {
      if (this.problem?.startsWith(selectionWarningPrefix)) this.report(this.status);
      return;
    }
    const previous = this.display!, revision = this.vectorUploads;
    try {
      const frame = this.setBoxes(selection, this.submitted.terrain);
      if (frame && !this.renderSubmitted(this.submitted, frame.display))
        throw new Error("Selection frame was declined");
      this.acceptSelection(selection, frame);
      if (this.problem?.startsWith(selectionWarningPrefix)) this.report(this.status);
    } catch (error) {
      if (this.vectorUploads !== revision) {
        // A setter admitted the provisional packet. Restore native picking
        // and repaint even if the failed render had already presented colour.
        try {
          this.setVectors(this.#web!,previous.vectors);
          if (!this.renderSubmitted(this.submitted)) throw error;
        } catch {
          this.objectsKey = this.boxKey = undefined;
          this.hide();
          this.invalidate();
        }
      }
      this.report(this.status, selectionWarningPrefix + viewportErrorReason(error));
      return false;
    }
  }

  private needsMapResolve() {
    return !this.objects!.solid || this.mapFills.some(fill => fill.colour[3] < 1) ||
      this.mapStrokes?.some(layer => layer.lines.some(line => line.colour[3] < 1));
  }

  private renderSubmitted({ camera, terrain, grid, source, placement }: SubmittedFrame, display?: DisplayVectors) {
    return this.render(camera, terrain, grid, source.settings.exposure, placement.translation, display);
  }

  private render(camera: Camera, ground: SubmittedFrame["terrain"], grid: GridDraw | undefined, exposure: number,
    origin: readonly number[], display = this.display!) {
    const web = this.#web!;
    const scene = this.objects!;
    if (grid) this.viewportGrid ??= new ViewportGrid(this.canvas);
    const native = () => web.render();
    const draw = grid ? () => this.viewportGrid!.render(grid, camera, web.width, web.height, exposure, origin, native) : native;
    if (display.vectors && this.mapPackets.has(display.vectors) &&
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

  draw(view: View, previewError?: string): TerrainPresentation | undefined {
    const { frame, editor } = view;
    const { backend, reason, terrain, object, objects } = this.backend(view);
    if (backend === "native") {
      this.report("Viewport native · Rendered mode");
      return;
    }
    if (backend === "three") {
      this.fallback(view, reason, previewError);
      return;
    }
    const { camera, dimensions, settings } = frame;
    const web = this.#web;
    if (!web || !camera || !dimensions) {
      this.report("Viewport forge3d-web · Starting WebGPU", previewError);
      return { submitted: false };
    }
    if (previewError && this.uploaded) {
      this.release();
      this.report(`Viewport forge3d-web · ${previewError}`, previewError);
      this.invalidate();
      return { submitted: false };
    }

    if (this.waitForReads()) {
      // An upload queued inside the facade can fail after setTerrain returns.
      // Defer the entire draw so uploads, camera and render share one JS turn.
      this.hide();
      this.report("Viewport forge3d-web · Waiting for WebGPU frame", previewError);
      return { submitted: false };
    }

    const material = settings.mode === "material";
    const hdri = this.hdri;
    const skyIntensity = terrain || objects.some(o => o.kind.type === "mesh") ? settings.iblIntensity : 0;
    const backgroundIntensity = material && hdri && settings.environmentBackgroundIntensity > 0.001
      ? settings.environmentBackgroundIntensity : 0;
    try {
      if (skyIntensity) {
        if (hdri) hdri.ibl ??= this.prepareIbl(hdri.source.pixels, "Project HDRI lighting", entry => this.hdri?.ibl === entry);
        else this.sky ??= this.prepareIbl(this.skyPixels, "Studio sky", entry => this.sky === entry);
      }
      const ibl = hdri ? hdri.ibl : this.sky;
      if (skyIntensity && ibl?.error) throw new Error(ibl.error);
      const { width, height } = dimensions;
      const { stretchX, stretchY, fovYDegrees } = framebufferProjection(dimensions, camera.fovYDegrees);
      // The pinned runtime creates its initial depth texture, but first
      // charges it to the memory ledger on resize. Account for it before
      // admitting fills or compositing strokes over the editor at the initial size.
      const needsMapDepth = view.mapFills?.length || (editor && view.mapStrokes?.length);
      if (web.width !== width || web.height !== height || (!this.depthAccounted && needsMapDepth)) {
        // W12 checks the new depth target against the still-live old packet.
        // Release size-dependent vectors before replacing both at the new size.
        if (this.mapStrokes?.length || this.mapFills.length) {
          this.setVectors(web,null);
          this.boxKey = undefined;
          this.mapPresentation?.dispose();
          this.mapPresentation = this.readback!.map = undefined;
        }
        web.resize({ width, height, devicePixelRatio: 1 });
        this.depthAccounted = true;
      }
      const previous = this.submitted?.terrain;
      const placement = terrain && (previous?.upload.terrain === terrain && samePlacement(previous.transform, object)
        ? previous.transform : terrainTransform(terrain.preview, object.translation, object.scale[0]));
      const imagery = material && terrain ? settings.imagery : null;
      const drape = imagery ? this.prepareDrape(imagery.asset.path, imagery.revision) : undefined;
      const full = drape?.levels.get(0)?.image;
      const level = terrain && placement && full ? this.drapeLevel(view.projectionCamera, width / stretchX, height / stretchY,
        terrain, placement, full) : 0;
      const decoded = drape?.levels.get(level) ?? (drape && full ? this.filterDrape(drape, full, level) : undefined);
      const draped = decoded?.image ? { image: decoded.image, level } : drape?.presented;
      const image = draped?.image;
      const rampSettings = material && terrain && !image ? settings.elevationRamp : null;
      const rampRequest = rampSettings ? this.prepareRamp(rampSettings.colormap) : undefined;
      const ramp = rampSettings && rampRequest?.stops
        ? { stops: rampRequest.stops, strength: rampSettings.strength } : undefined;
      const shade = settings.hillshade && !image;
      const appearanceError = decoded?.error ?? rampRequest?.error;
      const preparingAppearance = appearanceError ? undefined : drape && !image ? "Preparing imagery"
        : rampRequest && !ramp ? "Preparing elevation ramp" : undefined;
      const waiting = object && !terrain ? "Loading terrain"
        : skyIntensity && !ibl?.snapshot ? (hdri ? "Preparing HDRI lighting" : "Preparing studio sky") : undefined;
      const ready = terrain?.admission
        ? `WebGPU available · ${terrain.preview.resolution} × ${terrain.preview.resolution} terrain (${terrain.admission.requestedResolution} × ${terrain.admission.requestedResolution} requested)`
        : "WebGPU available";
      const status = `Viewport forge3d-web · ${previewError ?? waiting ?? preparingAppearance ?? ready}`;
      if ((waiting || previewError) && this.uploaded) {
        this.hide();
        this.report(status, previewError);
        return { submitted: false };
      }

      const snapshot = ibl?.snapshot;
      const appliedSky = !waiting && !previewError && snapshot ? skyIntensity : 0;
      const source = hdri?.source;
      const iblKey = appliedSky ? JSON.stringify([source?.projectId, source?.projectGeneration, source?.revision, appliedSky]) : undefined;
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
      const sun = (preview || view.editor ? sceneSun(view.frame.objects.map(o =>
        o.id === preview?.id ? { ...o, ...preview } : o), view.editor?.objects) : settings.sun) ?? defaultSun;
      let transform = objects.length && !terrain ? { scale: 1,
        translation: target.map(v => Math.round(v / 1024) * 1024) as typeof camera.eye } : emptyTransform;
      let presentedTerrain: SubmittedFrame["terrain"];
      if (terrain && placement && !waiting && !previewError) {
        const uploaded = this.uploaded;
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
          web.setTerrain({ ...input, sunVisibility });
          this.admittedRead = undefined;
          const dataset = this.module!.TerrainDataset.fromArray(input);
          const heightRange = input.material!.clamp!.heightRange!;
          const mapFrame = terrainMapFrame(terrain.preview);
          this.uploaded = { terrain, image, ramp, hillshade, sunVisibilityKey, dataset, heightRange,
            mapGrid: mapFrame && terrainGridArtwork(mapFrame, dataset, heightRange, terrain.preview.spanMetresPerUnit ?? 1) };
          this.verifyUpload = true;
        } else if (image !== uploaded.image || ramp?.stops !== uploaded.ramp?.stops ||
            ramp?.strength !== uploaded.ramp?.strength || shade !== !!uploaded.hillshade) {
          const hillshade = shade ? uploaded.hillshade ?? hillshadePixels(terrain.preview) : undefined;
          web.setTerrainOverlays(terrainOverlays(terrain.preview, hillshade, appearance) ?? { enabled: false });
          Object.assign(uploaded, { image, ramp, hillshade });
          this.admittedRead = undefined;
          this.verifyUpload = true;
        }
        if (this.verifyUpload && !this.gridReady(web, terrain)) return { submitted: false };
        transform = placement;
        presentedTerrain = { upload: this.uploaded!, transform: placement };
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
      const { ready: imports, error: importError } = this.prepareImports(view, objects);
      const displayed = objects.filter(object => object.kind.type !== "mesh" || object.kind.source.type !== "gltf" || imports.has(object.id));
      this.submitObjects(web, displayed, imports, transform, view, frameCamera, sun.direction);
      this.setSunShadows(web, frameCamera, settings, transform.scale, presentedTerrain);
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
      if (this.mapStrokes !== strokes || this.mapPixelRatio !== dimensions.pixelRatio || this.mapExposure !== mapExposure) {
        this.mapExposure = mapExposure;
        this.boxKey = undefined;
        this.mapStrokes = strokes;
        this.mapPixelRatio = dimensions.pixelRatio;
      }
      let selection = view.editor ? [] : view.selection;
      let selectionFrame: SelectionFrame | undefined;
      try {
        selectionFrame = this.setBoxes(selection, presentedTerrain, !!view.editor);
      } catch (error) {
        if (!selection.length || !resourceLimit(error)) throw error;
        // The outline is optional. Rebuild the current camera's scene without
        // it, still applying any map edits or terrain changes in this draw.
        selection = [];
        selectionFrame = this.setBoxes(selection, presentedTerrain, !!view.editor);
        previewError ??= selectionWarningPrefix + viewportErrorReason(error);
      }
      if (!this.render(frameCamera, presentedTerrain, grid, settings.exposure, transform.translation, selectionFrame?.display)) {
        this.boxKey = undefined;
        this.hide();
        this.report("Viewport forge3d-web · Waiting for WebGPU frame", previewError);
        this.invalidate();
        return { submitted: false };
      }
      this.acceptSelection(selection, selectionFrame);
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
      if (hdri && backgroundIntensity) {
        hdri.backdrop ??= new EnvironmentBackdrop(this.canvas, hdri.source.pixels);
        hdri.backdrop.draw(view.projectionCamera, width, height, backgroundIntensity, settings.exposure);
      } else {
        hdri?.backdrop?.hide();
      }
      this.canvas.style.backgroundColor = backgroundIntensity ? "" : view.background.getStyle();
      this.canvas.style.transform = stretchX === 1 && stretchY === 1 ? "" : `scale(${stretchX}, ${stretchY})`;
      if (presentedTerrain) {
        const lens = view.projectionCamera;
        this.cameraToWorld.compose(lens.position, lens.quaternion, lens.scale);
        this.clipToCamera.copy(lens.projectionMatrixInverse);
      }
      this.submitted = { mapRevision: this.mapRevision, sequence: ++this.submissions, projectId: frame.projectId,
        projectGeneration: frame.projectGeneration, width, height, source: frame, camera: frameCamera,
        placement: transform, scene: this.objects!, projected: new Map(), masks: new Map(),
        visibleIds: [...this.objects!.records.keys(), ...(ground ? [ground.id] : [])],
        ground, terrain: presentedTerrain, grid };
      this.canvas.hidden = false;
      const vectors = this.display?.vectors;
      const packet = vectors ? this.mapPackets.get(vectors) : undefined;
      const mixedMap = editor && packet?.mixedLayers ? {
        device: this.canvas.getContext("webgpu")!.getConfiguration()!.device,
        layers: packet.mixedLayers, projection: frameCamera.viewProjectionMatrix(width / height), stretchX, stretchY,
      } : undefined;
      if (presentedTerrain && drape && draped) drape.presented = draped;
      this.presentedAppearance = { skyIntensity: appliedSky, iblEnvironmentRevision: appliedSky ? source?.revision : undefined,
        backgroundIntensity, backgroundEnvironmentRevision: backgroundIntensity ? source?.revision : undefined,
        mapDisplayBytes: (this.mapPresentation?.allocationBytes ?? 0) + (packet?.mixedBytes ?? 0),
        drape: presentedTerrain && draped && { width: draped.image.width, height: draped.image.height,
          level: draped.level, settled: draped.level === level } };
      const editorMapStrokes = this.editorMapStrokes;
      const strokeStatus = editorMapStrokes ? " · Editor map strokes (GPU memory limit)" : "";
      this.report(status + strokeStatus, previewError ?? appearanceError ?? view.failedTerrains?.values().next().value);
      return { submitted: true, editorMapStrokes, mixedMap, terrain: presentedTerrain?.upload.terrain, objectIds: displayed.map(o => o.id) };
    } catch (error) {
      this.rejectDisplay(view, error);
    }
  }

  rejectDisplay(view: View, error: unknown) {
    const reason = viewportErrorReason(error);
    const deviceFailure = error && typeof error === "object" && "code" in error &&
      (error.code === "DEVICE_LOST" || error.code === "RUNTIME_DISPOSED");
    this.failure = { reason, inputs: deviceFailure ? undefined : drawInputs(view), strokes: view.mapStrokes, fills: view.mapFills };
    this.release();
    this.fallback(view, reason);
    this.invalidate();
  }

  displayedObject(frame: ViewportFrame, id: string, allowPreviousFrame = false) {
    const submitted = this.submitted;
    const record = submitted?.scene.records.get(id);
    if (!submitted || (!allowPreviousFrame && submitted.source !== frame) ||
        submitted.projectGeneration !== frame.projectGeneration || submitted.projectId !== frame.projectId ||
        !record || this.canvas.hidden) return;
    const { parent, object, axis, center, bounds, world } = record;
    return { parent, object, axis, center, bounds, world, camera: submitted.camera, localAxis: axis?.local,
      width: submitted.width, height: submitted.height, scale: submitted.placement.scale };
  }

  private visibleSubmission(frame: ViewportFrame) {
    const submitted = this.submitted;
    const terrain = submitted?.terrain;
    if (!terrain || submitted.projectId !== frame.projectId || submitted.projectGeneration !== frame.projectGeneration || this.#web?.disposed !== false) return;
    const object = visibleSource(frame, terrain.upload.terrain);
    if (!object || terrain.upload.terrain !== frame.terrains.get(object.id)) return;
    if (!samePlacement(terrain.transform, object)) return;
    return terrain;
  }

  mapGridView() {
    const submitted = this.submitted;
    const map = submitted?.terrain?.upload.mapGrid;
    if (!submitted || !map || this.canvas.hidden) return;
    const { grid, camera, width, height, source, placement } = submitted;
    const dimensions = source.dimensions!;
    const { cssWidth, cssHeight } = dimensions;
    const { stretchX, stretchY } = framebufferProjection(dimensions, source.camera!.fovYDegrees);
    const { position, forward } = camera;
    const project = (anchor: [number, number, number]): [number, number] | undefined => {
      const distance = (anchor[0] - position[0]) * forward[0] + (anchor[1] - position[1]) * forward[1] +
        (anchor[2] - position[2]) * forward[2];
      if (distance * placement.scale <= 0.05) return;
      const point = camera.worldToScreen(anchor, submitted);
      if (point) return [(0.5 + (point.x / width - 0.5) * stretchX) * cssWidth,
        (0.5 + (point.y / height - 0.5) * stretchY) * cssHeight];
    };
    return { rulers: map.rulers, interval: map.layout.interval, edges: grid?.kind === "map" ? grid.edges : undefined,
      cssWidth, cssHeight, project };
  }

  labelView(terrain: ViewportTerrain) {
    const submitted = this.submitted;
    if (!submitted?.ground || submitted.terrain?.upload.terrain !== terrain || this.canvas.hidden) return;
    const { camera, width, height, ground, source } = submitted;
    const { transform } = submitted.terrain;
    const dimensions = source.dimensions!;
    const { stretchX, stretchY } = framebufferProjection(dimensions, source.camera!.fovYDegrees);
    // The camera is already relative to the terrain's translation. Convert
    // the local anchor (including its lift) and the segment offset to ground units.
    const localScale = transform.objectScale / transform.scale;
    const eye = new THREE.Vector3(...camera.position);
    return {
      cssWidth: dimensions.cssWidth, cssHeight: dimensions.cssHeight,
      localToWorld: new THREE.Matrix4().makeScale(localScale, localScale, localScale),
      viewMatrix: new THREE.Matrix4().fromArray(camera.viewMatrix()),
      projectionMatrix: new THREE.Matrix4().fromArray(camera.projectionMatrix(width / height))
        .premultiply(new THREE.Matrix4().makeScale(stretchX, stretchY, 1)),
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

  async pick(frame: ViewportFrame, pixel: Pixel) {
    const submitted = this.submitted;
    if (!submitted || frame !== submitted.source) return;
    const { camera, placement, scene, sequence, visibleIds, terrain } = submitted;
    const result = (hit: StudioHit | null) => {
      if (this.submitted !== submitted) return;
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
    const display = this.display!, readback = this.readback!, lights = this.lights!.snapshot();
    let nearest: StudioHit | null = null;
    const visible: { hit: StudioHit; depth: number; coverage: number; measured?: number }[] = [];
    const visited = new Set<string>();
    try {
      for (const { hit, hints } of candidates) {
        if (this.submitted !== submitted) return;
        if (visited.has(hit.id)) continue;
        visited.add(hit.id);
        let coverage = 255;
        if (ambiguous) {
          let mask = submitted.masks.get(hit.id);
          if (!mask) {
            mask = readback.readObjectMask(this.module!, hit.id, submitted, lights, display);
            submitted.masks.set(hit.id, mask);
          }
          coverage = (await mask)[index];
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
              display, lights, owner);
            depths.set(key, depth);
          }
          measured = await depth;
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
      if (this.submitted !== submitted) return;
      if ([...scene.records.values()].some(o => o.segments.some(s => strokeNearPixel(camera, submitted, s, pixel)))) {
        const stroke = await readback.vectorHit(pixel, this.icons!, display);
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
      if (this.submitted === submitted) console.warn("Could not resolve viewport pick", error);
    }
  }

  async pickMapLayer(pixel: Pixel) {
    const frame = this.submitted, display = this.display, reader = this.readback, revision = this.mapRevision;
    const packet = display?.vectors && this.mapPackets.get(display.vectors);
    if (!reader || !frame || !packet || frame.mapRevision !== revision ||
        pixel.some((v,i) => !Number.isInteger(v) || v < 0 || v >= (i ? frame.height : frame.width))) return;
    const hit = await reader.mapHit(pixel);
    if (frame !== this.submitted || display !== this.display || revision !== this.mapRevision) return;
    const owner = packet.owners.get(hit.featureId);
    if (owner && !this.editorCoversMap(pixel, frame.source, packet.mixedLayers ? hit.depth : undefined)) {
      return { uuid: owner, ...hit };
    }
  }

  // Exposed by the development viewport's verification hook.
  get diagnosticRuntime() { return this.readback; }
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
