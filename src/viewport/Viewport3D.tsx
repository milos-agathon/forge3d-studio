import { prepareStrokes, type MapStrokeLayer } from "./mapStrokes";
import { prepareFill, type MapFillLayer } from "./mapPolygons";
import type { RgbeImage } from "@forge3d/web";
import type { PolygonGeometry, VectorGeometry, GraticuleGeometry } from "../bridge/types";
import { isEditable } from "../state/shortcuts";
import { CommandFailure } from "../state/agentCommands";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as THREE from "three";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";

import { FREE_VIEW_FOCUS_DISTANCE, FreeCamera, type CameraDrag } from "./freeCamera";
import { compatibilityPrimitive, readCompatibilityImage, readCompatibilityModel } from "./compatibilityAssets";
import type { CompatibilityEditor } from "./compatibilityEditor";
import { ForgeTerrainViewport, viewportErrorReason, type TerrainPresentation, type ViewportEnvironment } from "./forge3dWebViewport";
import { worldXAxis, localMatrix, objectParentWorld, terrainGroundSpan, type RendererPreference } from "./forge3dWebMapping";
import { viewportCameraObject, boundedTerrainResolution, firstVisibleTerrain, neighbourTerrainGrids, nativeRenderView, sameCursorTerrain, sceneObjectVisibility, validateTerrainPreview, viewportDimensions, ViewportModel,
  type TerrainPreviewRequest, type ViewportDimensions, type ViewportFrame, type ViewportTerrain } from "./viewportState";
import { assetKey, assetRevision, assetSource, sameProject, type AssetSource, type ProjectScope } from "./assetIdentity";
import { canvasPixel, type StudioHit } from "./viewportPicking";
import { commandTiming, timingEnabled } from "../state/commandTiming";
import { viewportHealth } from "../state/viewportHealth";
import { bridge } from "../bridge/env";
import type {
  CameraObject,
  SessionState,
  Transform,
  ViewportMode,
} from "../bridge/types";
import { ViewportToolbar } from "../components/ViewportToolbar";
import { useSession } from "../state/session-context";
import { AxisGizmo } from "./AxisGizmo";
import { cameraOffset } from "./cameraNavigation";
import { displayMapping, displayTrace, mappingCurrent, motionQuality, presentedPick, sameHoverProjection, wheelHoverPosition } from "./presentation";
import { ViewportTransform } from "./viewportTransform";
import { NorthArrow } from "./NorthArrow";
import { formatDistance, type MapGridRulers } from "./mapGrid";
import { MapGridLabels } from "./mapGridLabels";
import type { Asset, TerrainPreview } from "../bridge/types";
import {
  base64ToArrayBuffer,
  clearAssetCaches,
  retainAssetCaches,
} from "./assets";
import { viewStore } from "./viewStore";
import { isRemoteDemPath, previewResolutionForDistance, TERRAIN_RUNGS } from "../state/terrainLadder";
import {
  plateLayer,
  DEFAULT_POLYGON_COLOUR,
} from "../state/cartography";
import { sceneSun } from "./lighting";
import { TERRAIN_VIEW_SIZE } from "./viewMath";
import {
  anchorWorld,
  drapeLift,
} from "./cartography";
import { placePolygons } from "./polygonMesh";
import { groundSpanMetres } from "../state/groundScale";
import { publishGroundScale, useGroundScale } from "../state/groundScaleStore";

const DEG = Math.PI / 180;
/** Fly-camera keys: WASD in the view plane, Q/E down and up, Shift to sprint. */
const FLY_KEYS = new Set(["w", "a", "s", "d", "q", "e"]);
const CLAY_COLOUR = 0x8a949a;
const CLAY = new THREE.Color(CLAY_COLOUR);
const SOLID_BACKGROUND = 0x0e1113;
/** Material preview backdrop: the studio HDRI provides the light, this the
 *  neutral surround, so nothing hides the albedo. */
const MATERIAL_BACKGROUND = 0x14181b;
const SOLID_BG = new THREE.Color(SOLID_BACKGROUND);
const MATERIAL_BG = new THREE.Color(MATERIAL_BACKGROUND);
/** Built-in studio sky — the same gradient the render service writes as its
 *  studio HDR, so the preview and Rendered frames share one environment. */
const SKY_ZENITH = [0.25, 0.40, 0.75] as const;
const SKY_HORIZON = [0.85, 0.72, 0.55] as const;
const SKY_GROUND = [0.10, 0.09, 0.08] as const;
const SKY_GAIN = 1.6;

type Quaternion = [number, number, number, number];

/**
 * The engine's built-in sky as a linear equirect texture.
 *
 * `write_sky_hdr` (studio_render.py) bakes the same gradient into the studio
 * HDR the renderer uses when no project environment is set. Keeping one source
 * of truth in both places is what makes Material's orbit and the Rendered frame
 * share a light environment instead of a studio room vs. a sky.
 */
function studioSkyRadiance(width = 128, height = 64) {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const v = y / (height - 1);
    // 0 = zenith, 0.5 = horizon, 1 = nadir.
    const t = Math.min(1, Math.max(0, (0.5 - v) / 0.5));
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const sky = SKY_HORIZON[channel] * (1 - t) + SKY_ZENITH[channel] * t;
        const value = v < 0.5 ? sky : SKY_GROUND[channel];
        data[offset + channel] = value * SKY_GAIN;
      }
      data[offset + 3] = 1;
    }
  }
  return { width, height, data };
}

interface CartographyAnchor {
  id: string;
  text: string;
  className: string;
  /** Layer colour, pre-composed to CSS. */
  colourCss: string;
  /** Text-shadow halo: readable on any ground. */
  haloCss: string;
  fontSizePx: number;
  /** Position on the terrain before the terrain object's transform. */
  local: THREE.Vector3;
}

/** Compose a layer RGBA into a readable label colour and its halo. */
function labelInk(rgba: [number, number, number, number] | undefined): {
  colourCss: string;
  haloCss: string;
} {
  const colour = rgba ?? [1, 1, 1, 0.95];
  const [r, g, b] = colour;
  const luminance = r * 0.2126 + g * 0.7152 + b * 0.0722;
  return {
    colourCss: `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`,
    haloCss:
      luminance < 0.5
        ? "0 0 2px rgba(255, 255, 255, 0.9), 0 0 1px rgba(255, 255, 255, 0.9)"
        : "0 0 2px rgba(0, 0, 0, 0.85), 0 0 1px rgba(0, 0, 0, 0.9)",
  };
}

function projectLabels(anchors: CartographyAnchor[], divs: Map<string, HTMLDivElement>, view: NonNullable<ReturnType<ForgeTerrainViewport["labelView"]>>, layout: DOMRectReadOnly) {
  const { rect } = view;
  const world = new THREE.Vector3();
  const screen = new THREE.Vector3();
  for (const anchor of anchors) {
    const div = divs.get(anchor.id);
    if (!div) continue;
    world.copy(anchor.local).applyMatrix4(view.localToWorld);
    screen.copy(world).applyMatrix4(view.viewMatrix);
    if (screen.z * view.studioUnitsPerUnit >= -0.05) {
      div.style.display = "none";
      continue;
    }
    screen.applyMatrix4(view.projectionMatrix);
    const x = rect.left - layout.left + (screen.x * 0.5 + 0.5) * rect.width;
    const y = rect.top - layout.top + (-screen.y * 0.5 + 0.5) * rect.height;
    if (x < -80 || y < -40 || x > layout.width + 80 || y > layout.height + 40 || view.occludes(world, 0.05)) {
      div.style.display = "none";
      continue;
    }
    div.style.display = "";
    div.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -115%)`;
  }
}

function rebuildCartographyLabels(
  layer: HTMLDivElement,
  anchors: CartographyAnchor[],
): Map<string, HTMLDivElement> {
  layer.replaceChildren();
  const divs = new Map<string, HTMLDivElement>();
  for (const anchor of anchors) {
    const div = document.createElement("div");
    div.className = `cartography-label ${anchor.className}`;
    div.textContent = anchor.text;
    div.style.color = anchor.colourCss;
    div.style.textShadow = anchor.haloCss;
    div.style.fontSize = `${anchor.fontSizePx}px`;
    div.style.display = "none";
    layer.appendChild(div);
    divs.set(anchor.id, div);
  }
  return divs;
}

function requestedTerrainResolution(asset: Asset | undefined, span: [number, number] | null, localResolution: number, remoteRung: number, minimum: number) {
  if (!isRemoteDemPath(asset?.path)) return localResolution;
  const maxSpan = span ? Math.max(...span) : 0;
  return Number.isFinite(maxSpan) && maxSpan > 0 ? remoteRung : minimum;
}

/**
 * A camera as the scene transform the renderer expects.
 *
 * The camera's own orientation: the studio transform's forward is -Z, the same
 * axis a three.js camera looks down, and `applyTransform` writes the Euler back
 * in the same ZYX order — so the round-trip is exact. Aiming at a fixed point
 * instead would silently pitch the captured camera towards it.
 */
function cameraTransform(camera: THREE.PerspectiveCamera): Transform {
  const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, "ZYX");
  return {
    translation: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
    rotationDeg: { x: euler.x / DEG, y: euler.y / DEG, z: euler.z / DEG },
    scale: { x: 1, y: 1, z: 1 },
  };
}

/** Neighbouring grids are sampled after the first interactions settle. */
const TERRAIN_PREFETCH_DELAY_MS = 2500;

function terrainSampleKey(frame: ProjectScope, objectId: string, revision: string) {
  return JSON.stringify([frame.projectId, frame.projectGeneration, objectId, revision]);
}

interface TerrainSample {
  pending: Promise<TerrainPreview>;
  isCurrent?(): boolean;
}

function mapGeometry<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>) {
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = read();
  cache.set(key, pending);
  void pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
  return pending;
}

function cursorStore() {
  let value: number | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    set(next: number | null) {
      if (value === next) return;
      value = next;
      listeners.forEach(fn=>fn());
    },
  };
}

function CursorElevation({ store }: {store: ReturnType<typeof cursorStore>}) {
  const value = useSyncExternalStore(store.subscribe, store.get);
  return <dd>{value === null ? "—" : Math.round(value).toLocaleString("en-US")+" m"}</dd>;
}

export function Viewport3D({ preference, webGpuRetry, onBackend }: {
  preference: RendererPreference;
  webGpuRetry: number;
  onBackend(value: string): void;
}) {
  const preferenceRef = useRef(preference);
  preferenceRef.current = preference;
  const {
    state,
    projectGeneration,
    assetGenerations,
    actions,
    tool,
    space,
    cameraView,
    render,
    terrainResolution,
    flyMode,
    recordingCameraId,
    setCameraView,
  } = useSession();
  const { budget } = useSession();
  const budgetRef = useRef(budget);
  const recordingRef = useRef(recordingCameraId);
  useLayoutEffect(() => {
    budgetRef.current = budget;
    recordingRef.current = recordingCameraId;
  }, [budget, recordingCameraId]);
  const stateRef = useRef(state);
  // Keep the session revision used by drawing and input in step with the
  // committed viewport state, including during a concurrent React render.
  useLayoutEffect(() => { stateRef.current = state; }, [state]);
  const project = state?.project;
  const terrainCompatibility = state?.terrainCompatibility?.reason;
  const selection = useRef(project?.selection ?? []);
  selection.current = project?.selection ?? [];
  const scene = project?.scene;
  const visibility = useMemo(() => sceneObjectVisibility(scene?.objects), [scene?.objects]);
  const visibleTerrain = scene?.objects.find(object => object.kind.type === "terrain" && visibility.get(object.id));
  // These references survive selection acknowledgements, including when
  // React batches them with an edit. Selection decorations use live state.
  const sceneProject = useMemo(() => project, [project?.id, project?.scene, project?.assets,
    project?.viewport, project?.render, project?.cartography, projectGeneration]);
  const [ladderRung, setLadderRung] = useState<number>(() => previewResolutionForDistance(FREE_VIEW_FOCUS_DISTANCE, TERRAIN_VIEW_SIZE));
  const hasRemoteTerrain = state?.project.scene.objects.some(object => {
    if (object.kind.type !== "terrain") return false;
    const assetId = object.kind.asset;
    return isRemoteDemPath(state.project.assets.find(asset => asset.id === assetId)?.path);
  });
  const remoteRung = budget.rungs[hasRemoteTerrain ? Math.max(0, TERRAIN_RUNGS.findIndex(r => r === ladderRung)) : 0];
  const containerRef = useRef<HTMLDivElement>(null);
  const xGripRef = useRef<HTMLButtonElement>(null);
  const transformHandlesRef = useRef<ViewportTransform | null>(null);
  const single = project?.selection.length === 1 && scene?.objects.find(object => object.id === project.selection[0]);
  const transformTarget = useMemo(() => !flyMode && !cameraView && tool !== "select" && project?.viewport.mode !== "rendered" &&
    single && visibility.get(single.id) && !single.locked && single.kind.type !== "terrain" ? { object: single, tool, space } as const : undefined,
    [flyMode, cameraView, tool, space, project?.viewport.mode, single, visibility]);
  const transformTargetRef = useRef(transformTarget);
  transformTargetRef.current = transformTarget;
  const [orbitTarget] = useState(() => new THREE.Vector3());
  const navigationRef = useRef<{
    syncMode(recordCameraId: string | null): void;
    fit(): void;
  } | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const pressRef = useRef<{ id: number; x: number; y: number; generation: number } | null>(null);
  const compatibilityRef = useRef<CompatibilityEditor | null>(null);
  const compatibilityReadyRef = useRef(false);
  const hostSyncRef = useRef<() => void>(null);
  const scheduleFrameRef = useRef<() => void>(null);
  const retryWebGpuRef = useRef<() => void>(null);
  const [viewport] = useState(() => new ViewportModel());
  const [previewVersion, previewsChanged] = useState(0);
  const previewResolutionRef = useRef({ terrainResolution, remoteRung });
  previewResolutionRef.current = { terrainResolution, remoteRung };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  /** Current viewport mode: Solid is clay, Material is the lit preview, and
   *  only Rendered composes an engine frame. */
  const mode = state?.project.viewport.mode ?? "solid";
  const viewportModeRef = useRef<ViewportMode>(mode);
  viewportModeRef.current = mode;

  const [quaternion, setQuaternion] = useState<Quaternion>([0, 0, 0, 1]);
  /** Elevation (metres) of the terrain under the pointer, when over it. */
  const [cursor] = useState(cursorStore);
  const setCursorElevation = cursor.set;
  const [size, setSize] = useState({ width: 960, height: 600 });
  const [problem, setProblem] = useState<string | null>(null);
  const [mapProblem, setMapProblem] = useState<string | null>(null);
  const [backendProblem, setBackendProblem] = useState<string>();
  const [compatibilityAvailable, setCompatibilityAvailable] = useState(false);
  const cameraViewRef = useRef(cameraView);
  cameraViewRef.current = cameraView;
  const flyModeRef = useRef(flyMode);
  flyModeRef.current = flyMode;

  /** Draped cartography (vector lines, graticule): geometry loaded per stack
   *  change; the group is rebuilt, cameras never refetch. */
  const labelLayerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<{ terrain: ViewportTerrain; layers: MapStrokeLayer[]; fills: MapFillLayer[] } | undefined>(undefined);
  const anchorsRef = useRef<CartographyAnchor[]>([]);
  const labelDivsRef = useRef(new Map<string, HTMLDivElement>());
  const [mapGridOn, setMapGridOn] = useState(() => {
    try {
      return window.localStorage.getItem("studio.viewport.mapGrid") !== "0";
    } catch {
      return true;
    }
  });
  const mapGridOnRef = useRef(mapGridOn);
  mapGridOnRef.current = mapGridOn;
  const [mapGridInterval, setMapGridInterval] = useState<number | null>(null);
  /** The engine's colormap stops per name (fetched once; the shell has no
   *  palette of its own). */
  const colormapStopsCache = useRef(new Map<string, Promise<[number, number, number][]>>());
  const loadColormapStops = useCallback((name: string) => {
    const cache = colormapStopsCache.current;
    let pending = cache.get(name);
    if (!pending) {
      pending = bridge.colormapStops(name).then((stops) => {
        if (!Array.isArray(stops) || stops.length < 2) {
          throw new Error(`the engine returned no stops for ${name}`);
        }
        return stops.map(
          (stop) => [stop[0], stop[1], stop[2]] as [number, number, number],
        );
      });
      cache.set(name, pending);
      pending.catch(() => cache.delete(name));
    }
    return pending;
  }, [bridge]);

  const terrainCache = useRef(new Map<string, Map<number, TerrainSample>>());
  const hdrRead = useRef<{ source: AssetSource; pending: Promise<RgbeImage | undefined> } | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = viewport.current;
    viewport.setProject(sceneProject ?? null, projectGeneration, cameraView, assetGenerations, visibility, terrainCompatibility);
    const frame = viewport.current;
    const replaced = !sameProject(frame, previous);
    if (replaced) {
      setProblem(null);
      setBackendProblem(undefined);
      if (compatibilityRef.current) {
        compatibilityRef.current.canvas.hidden = true;
        compatibilityReadyRef.current = false;
      }
    }
    if (replaced || firstVisibleTerrain(previous)?.terrainAssetRevision !== firstVisibleTerrain(frame)?.terrainAssetRevision) {
      publishGroundScale(null);
    }
    if (replaced || hdrRead.current?.source.assetRevision !== frame.settings.environmentRevision) {
      hdrRead.current = undefined;
    }
    if (replaced || previous.settings.environmentRevision !== frame.settings.environmentRevision) {
      environmentRef.current = undefined;
    }
    const meshAssets = new Set(frame.objects.flatMap(({ kind }) =>
      kind.type === "mesh" && kind.source.type === "gltf" ? [kind.source.asset] : []));
    retainAssetCaches(new Set(frame.assets.filter(asset => meshAssets.has(asset.id))
      .map(asset => assetKey(assetSource(frame, asset, frame.assetRevisions.get(asset.id)!)))));
    const sampleRevisions = new Set(frame.objects.flatMap(object => object.visible && object.terrainRevision
      ? [terrainSampleKey(frame, object.id, object.terrainRevision)] : []));
    for (const key of terrainCache.current.keys()) {
      if (replaced || !sampleRevisions.has(key)) terrainCache.current.delete(key);
    }
    hostSyncRef.current?.();
    if (frame.terrains.size !== previous.terrains.size) previewsChanged(version => version + 1);
  }, [viewport, sceneProject, projectGeneration, cameraView, assetGenerations, visibility, terrainCompatibility]);

  useLayoutEffect(() => { hostSyncRef.current?.(); }, [preference, terrainResolution, remoteRung, mapGridOn, budget]);
  useLayoutEffect(() => { retryWebGpuRef.current?.(); }, [webGpuRetry]);
  useLayoutEffect(() => { scheduleFrameRef.current?.(); }, [project?.selection]);
  useLayoutEffect(() => { transformHandlesRef.current?.refresh(true); }, [transformTarget, projectGeneration, state?.snapshotSequence, preference]);

  const readTerrain = useCallback(
    (key: string, asset: Asset, source: { worldSpanXz: [number, number] | null; worldOriginXz: [number, number] | null },
      resolution: number, isCurrent: () => boolean, limit = 256): Promise<TerrainPreview> => {
      const { path } = asset;
      let cache = terrainCache.current.get(key);
      if (!cache) {
        cache = new Map();
        terrainCache.current.set(key, cache);
      }
      const cached = cache.get(resolution);
      if (cached && (cached.isCurrent?.() ?? true)) return cached.pending;
      const sampled = isRemoteDemPath(path)
        ? bridge.remoteCogPreview(path, resolution).then((preview) => ({
            ...preview,
            spanXz: source.worldSpanXz ?? preview.spanXz,
            originXz: source.worldOriginXz ?? preview.originXz,
          }))
        : bridge.terrainPreview(path, resolution);
      // Only a live, validated result can be reused at another sampling rung.
      const pending = sampled.then(preview => {
        if (!isCurrent()) throw new DOMException("The terrain request was retired", "AbortError");
        validateTerrainPreview(preview, limit, resolution);
        entry.isCurrent = undefined;
        return preview;
      });
      const entry: TerrainSample = { pending, isCurrent };
      cache.set(resolution, entry);
      void pending.catch(() => { if (cache.get(resolution) === entry) cache.delete(resolution); });
      return pending;
    },
    [],
  );

  const readMesh = useCallback(
    async (path: string, signal: AbortSignal): Promise<ArrayBuffer> => {
      const payload = await bridge.readMeshFile(path);
      signal.throwIfAborted();
      return base64ToArrayBuffer(payload.base64);
    },
    [],
  );

  const environmentRef = useRef<ViewportEnvironment | undefined>(undefined);
  const lastRenderRequest = useRef(0);
  const finishCameraMove = () => {
    if (!modeRef.current) return;
    const size = requestSizeRef.current();
    void actionsRef.current.renderViewport(size.width, size.height, "preview");
  };
  const cameraMoved = (radius: number) => {
    setLadderRung(previewResolutionForDistance(radius, TERRAIN_VIEW_SIZE));
    const now = performance.now();
    if (modeRef.current && now - lastRenderRequest.current >= 120) {
      lastRenderRequest.current = now;
      finishCameraMove();
    }
  };

  useEffect(() => {
    const container = containerRef.current;
    const grip = xGripRef.current;
    if (!container || !grip) return;

    const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 2000);
    const target = orbitTarget.set(0, 0.8, 0);
    camera.position.set(9.5, 7, 11);
    camera.lookAt(target);
    camera.getWorldDirection(target).multiplyScalar(FREE_VIEW_FOCUS_DISTANCE).add(camera.position);
    cameraRef.current = camera;

    // Each mount owns its canvas, including while runtime creation is pending.
    const terrainCanvas = document.createElement("canvas");
    terrainCanvas.className = "viewport-canvas viewport-canvas--terrain";
    terrainCanvas.setAttribute("aria-hidden", "true");
    terrainCanvas.hidden = true;
    const terrainSurface = document.createElement("div");
    terrainSurface.className = "viewport-terrain-surface";
    terrainSurface.append(terrainCanvas);
    container.prepend(terrainSurface);
    let dirty = true;
    let mounted = true;
    let animation: number | undefined;
    // Qualification enables these marks before this viewport mounts. Each frame
    // mark follows a successful renderer presentation on the visible surface.
    const traceFrames = (window as Window & { forge3dTraceViewportFrames?: boolean }).forge3dTraceViewportFrames === true;
    const health = viewportHealth(event => bridge.health?.(event));
    const trace = displayTrace();
    const scheduleFrame = () => {
      if (mounted && !document.hidden && animation === undefined) animation = requestAnimationFrame(tick);
    };
    const invalidate = () => {
      dirty = true;
      scheduleFrame();
    };
    scheduleFrameRef.current = scheduleFrame;
    type CameraOwner = "orbit" | "fly" | "camera";
    let owner: CameraOwner = "orbit";
    const cameraAxis = new THREE.Vector3();
    const readCamera = () => {
      const aim = owner !== "orbit"
        ? { forward: cameraAxis.set(0, 0, -1).applyQuaternion(camera.quaternion).toArray() }
        : { orbitTarget: target.toArray() };
      return { eye: camera.position.toArray(), aim,
        up: cameraAxis.set(0, 1, 0).applyQuaternion(camera.quaternion).toArray(),
        fovYDegrees: camera.fov, near: camera.near, far: camera.far };
    };
    const sampleResolution = (asset: Asset, span: TerrainPreview["spanXz"] | null, limit?: number) => {
      const { terrainResolution, remoteRung } = previewResolutionRef.current;
      return boundedTerrainResolution(requestedTerrainResolution(asset, span, terrainResolution, remoteRung, budgetRef.current.rungs[0]), limit);
    };
    const resolveView = async () => {
      const frame = viewport.current;
      const camera = readCamera();
      const object = firstVisibleTerrain(frame);
      if (object?.kind.type !== "terrain") return;
      const source = object.kind;
      const asset = frame.assets.find(item => item.id === source.asset);
      if (!asset || !object.terrainRevision) throw new Error("Missing DEM asset · relink it in the Assets panel");
      const current = () => {
        const live = viewport.current;
        const selected = firstVisibleTerrain(live);
        return mounted && viewStore.resolve === resolveView && sameProject(live, frame) &&
          selected?.id === object.id && selected.terrainRevision === object.terrainRevision &&
          selected.kind.type === "terrain" && selected.kind.zScale === source.zScale;
      };
      let preview: TerrainPreview | undefined = frame.terrains.get(object.id)?.preview;
      const retired = () => new DOMException("The render terrain changed while preparing the view", "AbortError");
      try {
        if (!preview) {
          const resolution = sampleResolution(asset, source.worldSpanXz) ?? 96;
          preview = await readTerrain(terrainSampleKey(frame, object.id, object.terrainRevision), asset, source, resolution, current);
        }
      } catch (error) {
        throw current() ? error : retired();
      }
      if (!current()) throw retired();
      return nativeRenderView({ ...frame, camera }, preview) ?? undefined;
    };
    viewStore.resolve = resolveView;
    const terrainViewport = new ForgeTerrainViewport(terrainCanvas, studioSkyRadiance(), invalidate, (status, error) => {
      if (mounted) {
        onBackend(status);
        setBackendProblem(error);
      }
    }, () => {
      interruptPresentation();
    }, (source, resolution, heights, owner) => {
      if (mounted && terrainViewport.owns(owner) && viewport.admitTerrain(source, resolution, heights, owner)) previewsChanged(version => version + 1);
    }, loadColormapStops, scheduleFrame, budgetRef.current,
    trace && ((owner,data) => trace("dispose",owner,data)), health.lost);
    retryWebGpuRef.current = () => {
      interruptPresentation();
      compatibilityError = undefined;
      compatibilityRef.current?.retry();
      terrainViewport.retryWebGpu();
    };
    const transformSurface = () => displayed && !displayed.surface.hidden && displayed.preference === preferenceRef.current &&
      (displayed.surface === terrainCanvas || displayed.surface === compatibilityRef.current?.canvas) ? displayed.surface : undefined;
    const transformHandles = new ViewportTransform(grip, transformSurface, () => {
      const selected = transformTargetRef.current;
      const snapshot = stateRef.current;
      if (selected && snapshot) {
        return { id: selected.object.id, transform: selected.object.transform, tool: selected.tool, space: selected.space, generation: viewport.current.projectGeneration,
          sequence: snapshot.projectSequence };
      }
    }, (id, allowPrevious) => {
      const surface = transformSurface();
      if (surface === terrainCanvas) return terrainViewport.displayedObject(viewport.current, id, allowPrevious);
      const compatibility = compatibilityRef.current;
      if (!compatibility || surface !== compatibility.canvas) return;
      const pose = compatibility.displayedObject(viewport.current, id, allowPrevious);
      if (!pose) return;
      const { object, hierarchy, camera, width, height } = pose;
      const ancestor = object.parent ? objectParentWorld(object.parent, hierarchy) : undefined;
      const parent = ancestor?.matrix ?? new THREE.Matrix4();
      const center = new THREE.Vector3().fromArray(object.translation).applyMatrix4(parent).toArray();
      return { object, camera, width, height, center, parent, scale: 1,
        axis: ancestor?.singular ? undefined : worldXAxis(parent) };
    }, invalidate,
    async (id, transform, sequence) => {
      trace?.("transform",displayed?.mapping?.owner,{id,sequence,revision:displayed?.revision,camera:displayed?.frame.camera});
      const result = await actionsRef.current.apply({ type: "setTransform", id, transform }, sequence);
      return result?.projectSequence ?? null;
    });
    transformHandlesRef.current = transformHandles;
    viewStore.cancelTransformPreview = () => transformHandles.interrupt();
    let activeProject: ProjectScope = viewport.current;
    let activeBudget = budgetRef.current;
    hostSyncRef.current = () => {
      if (activeBudget !== budgetRef.current) {
        activeBudget = budgetRef.current;
        interruptPresentation();
        retireCompatibility();
        terrainViewport.setBudget(activeBudget);
        resizePending = true;
      }
      if (!sameProject(activeProject, viewport.current)) {
        interruptPresentation();
        activeProject = viewport.current;
      }
      terrainViewport.sync(view());
      // Keep screen coordinates while an asset or pose changes. The next
      // presentation will sample the same stationary pointer again.
      if (pointer && !hoverFrameCurrent()) {
        // Hiding the last DEM retires its trailing sample. Keep the pointer
        // through a pose or asset change when another terrain frame is due.
        if (firstVisibleTerrain(viewport.current)) invalidateHover();
        else clearHover();
      }
      invalidate();
    };
    type TerrainBackend = ReturnType<ForgeTerrainViewport["prepare"]>;
    type PendingPreview = { request: TerrainPreviewRequest; current(): boolean; samplingCurrent(): boolean; error?: string };
    const previews = new Map<string, PendingPreview>();
    let compatibilityError: string | undefined;
    let compatibilityLoad: Promise<void> | undefined;
    const view = () => {
      const frame = viewport.current;
      const map = mapRef.current;
      const mappedTerrain = map && frame.terrains.get(map.terrain.request.objectId) === map.terrain ? map : undefined;
      const failedTerrains = new Map<string, string>();
      for (const object of frame.objects) {
        if (object.visible && object.kind.type === "terrain" && object.terrainRevision === null) {
          failedTerrains.set(object.id, "Missing DEM asset · relink it in the Assets panel");
        }
      }
      for (const [id, entry] of previews) {
        if (entry.error && viewport.isCurrent(entry.request) && entry.samplingCurrent()) failedTerrains.set(id, entry.error);
      }
      const loaded = environmentRef.current;
      const environment = loaded && sameProject(loaded, frame) && loaded.assetId === frame.settings.environmentAssetId &&
        loaded.assetRevision === frame.settings.environmentRevision ? loaded : undefined;
      return { frame, failedTerrains, environment,
        mapStrokes: mappedTerrain?.layers, mapFills: mappedTerrain?.fills, mapTerrain: mappedTerrain?.terrain,
        mapGridOn: mapGridOnRef.current,
        projectionCamera: camera, preference: preferenceRef.current, sampling: previewResolutionRef.current, clay: CLAY, readMesh,
        objectPreview: transformHandles.preview, selection: selection.current,
        background: frame.settings.mode === "solid" ? SOLID_BG : MATERIAL_BG,
        compatibilityReady: compatibilityReadyRef.current, compatibilityError };
    };

    const retireCompatibility = () => {
      compatibilityLoad = undefined;
      compatibilityError = undefined;
      compatibilityReadyRef.current = false;
      const compatibility = compatibilityRef.current;
      if (!compatibility) return;
      compatibilityRef.current = null;
      compatibility.dispose();
      trace?.("dispose",compatibility,{backend:"compatibility",...compatibility.memory()});
      if (mounted) setCompatibilityAvailable(false);
    };

    const startCompatibility = () => {
      if (compatibilityRef.current || compatibilityLoad || compatibilityError) return;
      stopOrbit();
      const request = import("./compatibilityEditor").then(({ mountCompatibilityEditor, browserLanes }) => {
        if (!mounted || compatibilityLoad !== request || terrainViewport.backend(view()).backend !== "compatibility") return;
        compatibilityRef.current = mountCompatibilityEditor({
          container, model: viewport, sky: studioSkyRadiance(), budget: activeBudget,
          lanes: activeBudget.eco ? undefined : browserLanes(),
          readPrimitive: compatibilityPrimitive,
          readModel: (source, node, signal) => readCompatibilityModel(source, readMesh, node, signal),
          readImage: (source, drape, signal) => readCompatibilityImage(source, drape, signal, activeBudget.drape),
          readRamp: loadColormapStops,
          previewSun: sceneSun,
          worldMatrix(object, hierarchy) {
            const world = localMatrix(object);
            if (object.parent) world.premultiply(objectParentWorld(object.parent, hierarchy).matrix);
            return world.elements;
          },
          invalidate,
        });
        setCompatibilityAvailable(true);
      }).catch(cause => {
        if (compatibilityLoad === request) compatibilityError = viewportErrorReason(cause);
      }).finally(() => {
        if (compatibilityLoad !== request) return;
        compatibilityLoad = undefined;
        invalidate();
      });
      compatibilityLoad = request;
    };

    // A local DEM is sampled by a Python run on each new grid: 0.6 s for Bryce and 2.4 s for
    // Swiss on the reference host. Once a grid is shown, sample the slider's neighbouring steps
    // while the app is idle, one at a time, so the next resolution edit reuses a held sample.
    const reducedTerrain = (id: string) => {
      const shown = viewport.current.terrains.get(id);
      return !!shown?.admission && shown.preview.resolution < shown.admission.requestedResolution;
    };
    // One schedule per terrain. A new start for that terrain replaces its old one.
    const prefetching = new Map<string, number>();
    let prefetchTickets = 0;
    const prefetchNeighbours = (request: { objectId: string; terrainRevision: string } & ProjectScope, asset: Asset,
      source: { worldSpanXz: [number, number] | null; worldOriginXz: [number, number] | null }, resolution: number,
      limit = 256, desired: () => number | undefined = () => resolution) => {
      const ticket = ++prefetchTickets;
      prefetching.set(request.objectId, ticket);
      const eco = budgetRef.current.eco;
      const grids = isRemoteDemPath(asset.path) ? [] : neighbourTerrainGrids(resolution, limit, eco);
      if (!grids.length) return;
      const key = terrainSampleKey(request, request.objectId, request.terrainRevision);
      // A held sample stays valid while the terrain is unchanged: an edit may already be waiting on it.
      const same = () => mounted && sameProject(viewport.current, request) &&
        viewport.current.objects.some(object => object.id === request.objectId && object.terrainRevision === request.terrainRevision);
      // Start the next grid only while the terrain is shown at the same resolution and
      // tier, and no foreground request for it runs: speculation never competes with it.
      const wanted = () => prefetching.get(request.objectId) === ticket && same() &&
        viewport.current.objects.some(object => object.id === request.objectId && object.visible) &&
        budgetRef.current.eco === eco && desired() === resolution && !previews.has(request.objectId) &&
        // No speculation above a grid the GPU had to reduce under memory pressure.
        !reducedTerrain(request.objectId);
      const next = () => {
        const grid = grids.shift();
        if (grid === undefined || !wanted()) return;
        const idle = window.requestIdleCallback ?? ((run: () => void) => window.setTimeout(run, 0));
        idle(() => {
          if (!wanted()) return;
          readTerrain(key, asset, source, grid, same, limit).then(next, () => undefined);
        }, { timeout: 4000 });
      };
      window.setTimeout(next, TERRAIN_PREFETCH_DELAY_MS);
    };

    const preparePreviews = (choice: TerrainBackend) => {
      const { runtime: owner } = choice;
      const limit = choice.backend === "compatibility" ? 256 : choice.maxTextureDimension2D;
      const compatibility = compatibilityRef.current;
      for (const [id, entry] of previews) {
        if (!viewport.isCurrent(entry.request) || (!entry.error && !entry.current())) previews.delete(id);
      }
      const frame = viewport.current;
      const objects = choice.backend === "native" || (choice.backend === "forge3d-web" && owner)
        ? choice.object ? [choice.object] : []
        : choice.backend === "compatibility" && compatibility ? frame.objects : [];
      let error: string | undefined;
      for (const object of objects) {
        if (!object.visible || object.kind.type !== "terrain") continue;
        const source = object.kind;
        const asset = frame.assets.find(item => item.id === source.asset);
        if (!asset) {
          error ??= "Missing DEM asset · relink it in the Assets panel";
          continue;
        }
        const desiredResolution = () => sampleResolution(asset, source.worldSpanXz, limit);
        const resolution = desiredResolution();
        if (resolution === undefined) {
          error ??= `No terrain preview fits the GPU texture limit of ${limit} (minimum 8 × 8)`;
          if (viewport.discardTerrain(object.id)) previewsChanged(version => version + 1);
          continue;
        }
        const accepted = frame.terrains.get(object.id);
        const admission = accepted?.admission;
        if (admission ? admission.owner === owner && admission.requestedResolution === resolution
          : accepted?.request.resolution === resolution) continue;
        const previous = previews.get(object.id);
        // Retiring a failed surface can create another runtime for the same request.
        // Keep the diagnostic until the user changes the terrain or sampling request.
        if (previous?.request.resolution === resolution &&
            (previous.error ? previous.samplingCurrent() : previous.current())) {
          error ??= previous.error;
          continue;
        }
        const request = viewport.beginTerrain(object.id, resolution);
        if (!request) continue;
        if (accepted) previewsChanged(version => version + 1);
        const requested = sampleResolution(asset, source.worldSpanXz);
        const current = () => mounted && viewport.isCurrent(request) && desiredResolution() === resolution &&
          choice.backend === terrainViewport.backend(view()).backend &&
          (!owner || terrainViewport.owns(owner)) &&
          (choice.backend !== "compatibility" || compatibility === compatibilityRef.current);
        const entry: PendingPreview = { request, current, samplingCurrent: () => requested === sampleResolution(asset, source.worldSpanXz) };
        previews.set(object.id, entry);
        void readTerrain(terrainSampleKey(request, request.objectId, request.terrainRevision),
          asset, source, request.resolution, current, limit).then(preview => {
          if (!current()) return;
          validateTerrainPreview(preview, limit, request.resolution);
          if (!viewport.acceptTerrain(request, preview)) return;
          previews.delete(object.id);
          prefetchNeighbours(request, asset, source, request.resolution, limit, desiredResolution);
          publishGroundScale({ path: asset.path, metresPerUnit: preview.spanMetresPerUnit ?? null });
          previewsChanged(version => version + 1);
          invalidate();
        }).catch(cause => {
          if (!current()) return;
          entry.error = `Could not sample ${asset.name} · ${viewportErrorReason(cause)}`;
          invalidate();
        });
      }
      return error;
    };

    let resizePending = true;
    let observedDpr: number | undefined;
    let lastDimensions: ViewportDimensions | undefined;
    let layoutBounds: DOMRectReadOnly | undefined;
    const layoutChanged = () => {
      resizePending = true;
      scheduleFrame();
    };
    const observer = new ResizeObserver(layoutChanged);
    observer.observe(container);
    window.addEventListener("resize", layoutChanged);
    let resolution: MediaQueryList | undefined;
    // WebView2 can change DPR without dispatching a resolution or resize event.
    const dprMonitor = window.setInterval(() => {
      if (!document.hidden && window.devicePixelRatio !== observedDpr) scheduleFrame();
    }, 250);
    const resize = (dpr: number) => {
      resizePending = false;
      const dprChanged = observedDpr !== dpr;
      if (dprChanged) {
        observedDpr = dpr;
        resolution?.removeEventListener("change", scheduleFrame);
        resolution = window.matchMedia(`(resolution: ${dpr || 1}dppx)`);
        resolution.addEventListener("change", scheduleFrame);
      }
      const bounds = terrainSurface.getBoundingClientRect();
      const layoutChanged = dprChanged || bounds.width !== layoutBounds?.width || bounds.height !== layoutBounds?.height ||
        bounds.left !== layoutBounds?.left || bounds.top !== layoutBounds?.top;
      layoutBounds = bounds;
      const width = document.hidden ? 0 : container.clientWidth;
      const height = document.hidden ? 0 : container.clientHeight;
      const dimensions = viewportDimensions(width, height, dpr, activeBudget.maxDpr);
      const cssChanged = lastDimensions?.cssWidth !== width || lastDimensions.cssHeight !== height;
      // Eco can retain the same raster across different display scales.
      // Refresh the overlays and mapping without reallocating its pixels.
      if (!cssChanged && lastDimensions?.pixelRatio === dimensions.pixelRatio) return layoutChanged || dprChanged;
      lastDimensions = dimensions;
      viewport.setDimensions(dimensions);
      if (!dimensions.width || !dimensions.height) {
        interruptPresentation();
        retireCompatibility();
        terrainViewport.suspend();
        return layoutChanged;
      }
      if (cssChanged) {
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        setSize({ width, height });
      }
      dirty = true;
      return layoutChanged;
    };

    // Orbit damping can move the live camera below its redraw threshold.
    // Picks and transform guides use the pose that produced the displayed pixels.
    let displayed: { frame: ViewportFrame; orientation: THREE.QuaternionTuple; owner: CameraOwner;
      surface: HTMLCanvasElement; preference: RendererPreference; revision: number;
      size: { width: number; height: number }; session: SessionState;
      mapping: ReturnType<typeof displayMapping> } | undefined;
    let lastPick: (ProjectScope & { pixel: [number, number]; hit: StudioHit | null }) | undefined;
    let revision = 0;
    let lastTerrain: TerrainPresentation | undefined;
    let rulerSource: MapGridRulers | undefined;
    let gridLabels: MapGridLabels | undefined;
    let rejectedSelection: readonly string[] | undefined;
    let compatibilitySelection: readonly string[] | undefined;
    const freeCamera = new FreeCamera(camera, target);
    const hostNavigates = () => owner === "orbit" && !transformHandles.active;
    const flyKeys = new Set<string>();
    const flyAngles = new THREE.Euler(0, 0, 0, "YXZ");
    let lookPending = false;
    let drag: { id: number; kind: CameraDrag | "look"; x: number; y: number } | undefined;
    const endDrag = () => {
      if (!drag) return;
      const { id } = drag;
      drag = undefined;
      if (container.hasPointerCapture(id)) container.releasePointerCapture(id);
    };
    let navigationChanged: false | "gesture" | "requested" = false;
    const alignOrbitToDisplay = () => {
      const pose = displayed?.frame.camera;
      if (displayed && pose && "orbitTarget" in pose.aim) {
        freeCamera.setPose(pose.eye, pose.aim.orbitTarget, displayed.orientation);
      }
    };
    const quality = motionQuality(() => {
      // Damping integrates sub-threshold motion even when no new frame is
      // signalled. Improving sample density must not move the camera or
      // restart inertia after the settled frame. Preserve any newer input.
      if (!navigationChanged && !drag && hostNavigates() && displayed?.owner === owner &&
          displayed.frame === viewport.current && displayed.surface === compatibilityRef.current?.canvas &&
          displayed.session.sessionId === stateRef.current?.sessionId) alignOrbitToDisplay();
      trace?.("settle", displayed?.mapping?.owner, { revision: displayed?.revision });
      invalidate();
    });
    const inputSurface = (event: Event) =>
      event.target === container || event.target === terrainCanvas ||
      event.target === compatibilityRef.current?.canvas ||
      grip.parentElement!.contains(event.target as Node);
    let lastSample = -Infinity;
    let hoverTimer: number | undefined;
    let pointer: [number, number] | undefined;
    let terrainSampleCurrent = false;
    const invalidateHover = () => {
      terrainSampleCurrent = false;
      setCursorElevation(null);
    };
    const clearHover = () => {
      window.clearTimeout(hoverTimer);
      hoverTimer = undefined;
      pointer = undefined;
      invalidateHover();
    };
    const hoverSuspended = () => drag || transformHandles.active || viewportModeRef.current === "rendered";
    const hoverFrameCurrent = () => displayed && !displayed.surface.hidden && displayed.preference === preferenceRef.current &&
      (displayed.surface === compatibilityRef.current?.canvas ? displayed.frame === viewport.current
        : sameCursorTerrain(displayed.frame, viewport.current));
    const sampleHover = () => {
      hoverTimer = undefined;
      if (!pointer || hoverSuspended()) {
        clearHover();
        return;
      }
      if (!displayed || !hoverFrameCurrent()) {
        invalidateHover();
        return;
      }
      const remaining = 60 - (performance.now() - lastSample);
      if (remaining > 0) {
        hoverTimer = window.setTimeout(sampleHover, Math.ceil(remaining));
        return;
      }
      lastSample = performance.now();
      const [x, y] = pointer;
      const { frame, surface, size, revision } = displayed;
      const compatibility = compatibilityRef.current;
      let metres: number | null | undefined;
      if (surface === terrainCanvas) metres = terrainViewport.cursorElevation(frame, x, y);
      else if (compatibility && surface === compatibility.canvas) {
        const pixel = canvasPixel(x, y, surface.getBoundingClientRect(), size);
        if (pixel) metres = compatibility.pick(frame, pixel, revision)?.elevation;
      }
      terrainSampleCurrent = surface === terrainCanvas;
      trace?.("hover",displayed.mapping?.owner,{revision,x,y,metres:metres ?? null});
      setCursorElevation(metres ?? null);
    };
    let controlHeld = false;
    let shiftHeld = false;
    const navigationKey = (event: KeyboardEvent) => {
      if (event.key === "Control") controlHeld = event.type === "keydown";
      if (event.key === "Shift") shiftHeld = event.type === "keydown";
      else if (event.shiftKey) shiftHeld = true;
      const key = event.key.toLowerCase();
      if (event.type === "keyup") {
        if (flyKeys.delete(key)) {
          if (quality.moving()) quality.activity("fly",!!flyKeys.size || !!drag);
          finishCameraMove();
        }
      } else if (flyModeRef.current && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey &&
          !isEditable(event.target) && FLY_KEYS.has(key) &&
          !document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) {
        if (!flyKeys.size) lastTick = performance.now();
        flyKeys.add(key);
        scheduleFrame();
        event.preventDefault();
      }
    };
    const focusChanged = (event: FocusEvent) => {
      if (isEditable(event.target) && flyKeys.size) {
        flyKeys.clear();
        if (quality.moving()) quality.activity("fly",false);
        finishCameraMove();
      }
    };
    const blur = () => {
      clearHover();
      shiftHeld = false;
      controlHeld = false;
      if (owner === "fly" && (drag || flyKeys.size)) finishCameraMove();
      lookPending = false;
      flyAngles.setFromQuaternion(camera.quaternion, "YXZ");
      flyKeys.clear();
      endDrag();
      freeCamera.clear();
      if (quality.moving()) quality.activity("blur",false);
      pressRef.current = null;
      transformHandles.cancel();
    };
    const visibilityChanged = () => {
      if (document.hidden) {
        health.dispose();
        blur();
        quality.reset();
        if (animation !== undefined) cancelAnimationFrame(animation);
        animation = undefined;
        resize(window.devicePixelRatio);
      } else {
        resizePending = true;
        invalidate();
      }
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("focus", layoutChanged);
    const wheel = (event: WheelEvent) => {
      if (!hostNavigates() || drag || !inputSurface(event)) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1;
      const pinch = event.ctrlKey && !controlHeld ? 10 : 1;
      if (freeCamera.dolly(event.deltaY * unit * pinch)) {
        // Use the last subpixel position when WebView rounds a stationary
        // wheel. A wheel without a previous move supplies its own position.
        if (!event.buttons) {
          pointer = wheelHoverPosition(pointer, event.clientX, event.clientY);
          terrainSampleCurrent = false;
        }
        quality.activity("wheel",false);
        navigationChanged = "gesture";
        scheduleFrame();
        finishCameraMove();
      }
    };
    const contextMenu = (event: MouseEvent) => {
      if (hostNavigates() && inputSurface(event)) event.preventDefault();
    };
    const pointerDown = (event: PointerEvent) => {
      clearHover();
      if (transformHandles.active || (inputSurface(event) && transformHandles.begin(event))) {
        endDrag();
        // The drag plane belongs to this submission. Discard any wheel or
        // damping motion that has reached the live camera since it was drawn.
        alignOrbitToDisplay();
        navigationChanged = false;
        pressRef.current = null;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (flyModeRef.current && inputSurface(event)) {
        if (!drag && event.isPrimary && event.button === 0) {
          drag = { id: event.pointerId, kind: "look", x: event.clientX, y: event.clientY };
          container.setPointerCapture(event.pointerId);
        }
        pressRef.current = null;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (hostNavigates() && !drag && event.isPrimary && inputSurface(event) && event.button >= 0 && event.button <= 2) {
        const modified = event.shiftKey || event.ctrlKey || event.metaKey;
        const pan = (event.button === 2) !== modified;
        const kind = event.button === 1 ? "dolly" : pan ? "pan" : "orbit";
        drag = { id: event.pointerId, kind, x: event.clientX, y: event.clientY };
        container.setPointerCapture(event.pointerId);
      }
      // A second contact starts a navigation gesture even if the first finger stays still.
      const canPick = event.isPrimary && event.button === 0 && inputSurface(event) && viewportModeRef.current !== "rendered";
      pressRef.current = canPick
        ? { id: event.pointerId, x: event.clientX, y: event.clientY, generation: viewport.current.projectGeneration } : null;
    };
    const pointerCancel = (event: PointerEvent) => {
      clearHover();
      if (drag?.id === event.pointerId) endDrag();
      freeCamera.clear();
      if (quality.moving()) quality.activity(event.type === "lostpointercapture" ? "lostpointercapture" : "pointercancel",!!flyKeys.size);
      pressRef.current = null;
      transformHandles.cancel(event);
    };
    const navigationCaptureLost = (event: PointerEvent) => {
      if (event.target === container && drag?.id === event.pointerId) pointerCancel(event);
    };
    const captureLost = (event: PointerEvent) => transformHandles.cancel(event);
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (transformHandles.active && event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        transformHandles.cancel();
      }
    };
    const exceedsClickRadius = (press: { x: number; y: number }, point: PointerEvent) =>
      Math.hypot(point.clientX - press.x, point.clientY - press.y) > 4;
    const updateHover = (event: PointerEvent, overViewport: boolean) => {
      if (event.buttons || hoverSuspended() || !overViewport) {
        if (pointer) clearHover();
      } else {
        pointer = [event.clientX, event.clientY];
        if (hoverTimer === undefined) sampleHover();
      }
    };
    const pointerEnter = (event: PointerEvent) => {
      // Layout changes can expose a stationary pointer. Skip the enter events
      // delivered to ancestors of the actual hit (for example, above a toolbar).
      if (event.pointerType !== "touch" && event.target === container.ownerDocument.elementFromPoint(event.clientX, event.clientY)) {
        updateHover(event, inputSurface(event));
      }
    };
    const pointerMove = (event: PointerEvent) => {
      const overViewport = inputSurface(event);
      updateHover(event, overViewport);
      if (transformHandles.active) { transformHandles.move(event); return; }
      if (!drag && !event.buttons) transformHandles.hover(overViewport ? event : undefined);
      const press = pressRef.current;
      if (press?.id === event.pointerId &&
          (exceedsClickRadius(press, event) || event.getCoalescedEvents?.().some(point => exceedsClickRadius(press, point)))) {
        pressRef.current = null;
      }
      if (drag?.id === event.pointerId) {
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        if (drag.kind === "look" && flyModeRef.current) {
          flyAngles.y -= dx * 0.0032;
          flyAngles.x = THREE.MathUtils.clamp(flyAngles.x - dy * 0.0032, -1.55, 1.55);
          lookPending = true;
          scheduleFrame();
        } else if (drag.kind !== "look" && hostNavigates()) {
          if (freeCamera.drag(drag.kind, dx, dy, container.clientHeight)) navigationChanged = "gesture";
          if (navigationChanged || freeCamera.damping) scheduleFrame();
        }
        drag.x = event.clientX;
        drag.y = event.clientY;
      }
    };
    const pointerUp = (event: PointerEvent) => {
      if (drag?.id === event.pointerId) {
        const looking = drag.kind === "look";
        endDrag();
        if (quality.moving()) quality.activity("drag",!!flyKeys.size);
        if (hostNavigates() || (looking && !lookPending)) finishCameraMove();
      }
      if (transformHandles.active) {
        if (!terrainViewport.lost()) transformHandles.finish(event);
        return;
      }
      if (event.pointerType !== "touch") updateHover(event, inputSurface(event));
      const press = pressRef.current;
      if (!press || press.id !== event.pointerId || event.button !== 0) return;
      pressRef.current = null;
      if (!inputSurface(event) || viewportModeRef.current === "rendered" ||
          press.generation !== viewport.current.projectGeneration ||
          exceedsClickRadius(press, event)) return;

      if (dirty || navigationChanged || resizePending || window.devicePixelRatio !== observedDpr) drawFrame();
      const presentation = displayed;
      const frame = presentation?.frame, dimensions = frame?.dimensions;
      if (!presentation || !frame || !dimensions) return;
      const compatibility = compatibilityRef.current;
      const { surface } = presentation;
      const gpu = surface === terrainCanvas;
      const rect = surface.getBoundingClientRect();
      const pixel = canvasPixel(event.clientX, event.clientY, rect, presentation.size);
      const gpuOwner = gpu && lastTerrain?.submitted ? lastTerrain.owner : undefined;
      const current = () => {
        const bounds = surface.getBoundingClientRect();
        return mounted && !document.hidden && displayed === presentation && !surface.hidden && frame === viewport.current &&
          mappingCurrent(presentation.mapping,bounds,surface,window.devicePixelRatio,gpuOwner || compatibility || surface,presentation.revision) &&
          presentation.preference === preferenceRef.current &&
          compatibilityRef.current === compatibility && (!gpu || (!!gpuOwner && terrainViewport.owns(gpuOwner))) &&
          !dirty && !navigationChanged && viewportModeRef.current !== "rendered" &&
          dimensions.cssWidth === container.clientWidth && dimensions.cssHeight === container.clientHeight &&
          dimensions.pixelRatio === viewportDimensions(dimensions.cssWidth, dimensions.cssHeight, window.devicePixelRatio, activeBudget.maxDpr).pixelRatio &&
          bounds.width === rect.width && bounds.height === rect.height && bounds.left === rect.left && bounds.top === rect.top;
      };
      if (!pixel || !current()) return;

      const additive = event.shiftKey || event.ctrlKey || event.metaKey;
      const readback = gpu ? terrainViewport.pick(frame, pixel) : undefined;
      const selectedIds = presentedPick(readback,
        () => gpu ? undefined : compatibility?.pick(frame, pixel, presentation.revision),
        current, hit => {
          trace?.("pick", presentation.mapping?.owner, {
            revision: presentation.revision, pixel, hit, camera: frame.camera,
            projectGeneration: frame.projectGeneration, object: hit?.id, elevation: hit?.elevation, distance: hit?.distance,
          });
          if (import.meta.env.DEV) lastPick = { pixel, hit, projectId: frame.projectId, projectGeneration: frame.projectGeneration };
          return hit ? [hit.id] : additive ? undefined : [];
        });
      void actionsRef.current.select({ displayed: presentation.session, pick: selectedIds, isCurrent: current }, additive);
    };
    container.addEventListener("pointerenter", pointerEnter, true);
    container.addEventListener("pointerleave", clearHover);
    container.addEventListener("pointerdown", pointerDown, true);
    container.addEventListener("lostpointercapture", navigationCaptureLost);
    container.addEventListener("contextmenu", contextMenu);
    container.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("keydown", navigationKey, true);
    window.addEventListener("keyup", navigationKey, true);
    window.addEventListener("focusin", focusChanged);
    window.addEventListener("blur", blur);
    container.ownerDocument.addEventListener("pointermove", pointerMove, true);
    container.addEventListener("pointerup", pointerUp);
    container.addEventListener("pointercancel", pointerCancel);
    grip.addEventListener("lostpointercapture", captureLost);
    window.addEventListener("keydown", cancelOnEscape, true);

    const updateAnchors = (presented?: TerrainPresentation) => {
      transformHandles.refresh();
      const mapGrid = presented?.submitted ? terrainViewport.mapGridView(terrainSurface.getBoundingClientRect()) : undefined;
      if (mapGrid?.rulers !== rulerSource) {
        gridLabels?.dispose();
        rulerSource = mapGrid?.rulers;
        gridLabels = rulerSource && new MapGridLabels(container, rulerSource);
      }
      if (mapGrid?.edges) gridLabels?.update(mapGrid.edges, mapGrid.cssWidth, mapGrid.cssHeight, mapGrid.project);
      else gridLabels?.hide();
      setMapGridInterval(mapGrid?.interval ?? null);
      const labelLayer = labelLayerRef.current;
      if (!labelLayer) return;
      const terrain = mapRef.current?.terrain;
      const anchors = anchorsRef.current;
      const labelView = presented?.submitted && anchors.length && terrain &&
        viewport.current.terrains.get(terrain.request.objectId) === terrain ? terrainViewport.labelView(terrain) : undefined;
      labelLayer.style.display = labelView ? "" : "none";
      if (labelView) projectLabels(anchors, labelDivsRef.current, labelView, labelLayer.getBoundingClientRect());
    };

    const traceDisplay = (kind: "present" | "remap") => {
      if (!trace || !displayed?.mapping || displayed.surface.hidden) return;
      const { mapping, frame, surface, size, session } = displayed;
      const { owner: backendOwner, ...bounds } = mapping;
      const gpu = surface === terrainCanvas;
      const backend = gpu ? "webgpu" : "compatibility";
      const terrainGrids = [...frame.terrains.values()].map(({ request, preview, admission }) => ({
        id: request.objectId, resolution: preview.resolution,
        requested: admission?.requestedResolution ?? request.resolution,
      }));
      trace(kind, backendOwner, { ...bounds, owner: displayed.owner, backend, renderer: backend,
        css: { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height },
        size, dimensions: frame.dimensions, camera: frame.camera, modelRevision: session.revision,
        sequence: session.projectSequence, session: session.sessionId, projectGeneration: frame.projectGeneration,
        moving: quality.moving(), eco: activeBudget.eco, grids: terrainGrids.map(grid => grid.resolution), terrainGrids,
        drape: gpu ? terrainViewport.diagnosticAppearance?.drape : compatibilityRef.current?.drape,
        memory: gpu ? terrainViewport.frameMemory : compatibilityRef.current?.memory(),
      });
    };

    const recordDisplay = (surface: HTMLCanvasElement | undefined, size: { width: number; height: number } | undefined,
      presented?: TerrainPresentation) => {
      const previous = displayed;
      lastTerrain = presented;
      const session = stateRef.current;
      const backendOwner = presented?.submitted ? presented.owner : compatibilityRef.current;
      const mapping = surface && size && backendOwner ? displayMapping(surface.getBoundingClientRect(), size,
        window.devicePixelRatio, backendOwner, revision + 1) : undefined;
      displayed = surface && size && session && mapping ? { frame: viewport.current, orientation: camera.quaternion.toArray(), owner, surface,
        preference: preferenceRef.current, revision: ++revision, size, session, mapping } : undefined;
      if (displayed && !displayed.surface.hidden) {
        health.frame(displayed.surface === terrainCanvas ? "webgpu" : "compatibility");
      }
      if (displayed && !displayed.surface.hidden && timingEnabled()) {
        commandTiming("present", { sessionId: displayed.session.sessionId, sequence: displayed.session.projectSequence, revision });
      }
      traceDisplay("present");
      updateAnchors(presented);
      terrainSampleCurrent = terrainSampleCurrent && !!previous && !!displayed &&
        surface === terrainCanvas && sameHoverProjection(previous, displayed);
      if (pointer && !terrainSampleCurrent && hoverTimer === undefined) sampleHover();
    };

    const drawFrame = () => {
      if (document.hidden) return;
      // A display scale change can leave the CSS box unchanged.
      const dpr = window.devicePixelRatio;
      const layoutChanged = (resizePending || dpr !== observedDpr) && resize(dpr);
      if (!lastDimensions?.width || !lastDimensions.height) return;
      if (layoutChanged && displayed?.mapping) {
        displayed.mapping = displayMapping(displayed.surface.getBoundingClientRect(),displayed.size,
          dpr,displayed.mapping.owner,displayed.revision);
        traceDisplay("remap");
      }
      if (layoutChanged && pointer && layoutBounds) {
        terrainSampleCurrent = false;
        const [x, y] = pointer;
        if (x < layoutBounds.left || x >= layoutBounds.right || y < layoutBounds.top || y >= layoutBounds.bottom) clearHover();
      }
      const lost = terrainViewport.lost();
      const compatibility = compatibilityRef.current;
      const redrawCompatibility = compatibility && compatibilitySelection !== selection.current;
      if (!dirty && !navigationChanged && !lost && !redrawCompatibility) {
        if (rejectedSelection !== selection.current) {
          rejectedSelection = terrainViewport.refreshSelection(selection.current) === false ? selection.current : undefined;
        }
        // CSS can remap the existing pixels without resizing or submitting a new buffer.
        if (layoutChanged && displayed) {
          updateAnchors(lastTerrain);
          if (pointer && hoverTimer === undefined) sampleHover();
        }
        return;
      }
      dirty = false;
      rejectedSelection = undefined;
      const next = view();
      terrainViewport.sync(next);
      const backend = terrainViewport.backend(next).backend;
      if (backend !== "compatibility") {
        if (compatibility) interruptPresentation();
        retireCompatibility();
      }
      if (displayed?.surface === terrainCanvas && backend !== "forge3d-web") interruptPresentation();
      viewport.setCamera(readCamera());
      quality.configure(backend,activeBudget.eco);
      if (navigationChanged) quality.activity(drag ? "drag" : flyKeys.size ? "fly" : "inertia",!!drag || !!flyKeys.size);
      if (navigationChanged) {
        health.moving();
        if (traceFrames) performance.mark("forge3d:viewport:navigation");
        navigationChanged = false;
        cameraMoved(flyModeRef.current ? FREE_VIEW_FOCUS_DISTANCE : camera.position.distanceTo(target));
      }
      // Rendered frames, still export and timeline recording share this camera.
      viewStore.cameraTransform = cameraTransform(camera);
      const quaternion = camera.quaternion.toArray();
      setQuaternion(previous => previous.some((value, index) => Math.abs(value - quaternion[index]) > 1e-4) ? quaternion : previous);
      const current = view();
      const choice = terrainViewport.prepare(current);
      if (choice.backend === "compatibility" && !choice.runtimePending) startCompatibility();
      const previewError = preparePreviews(choice);
      if (choice.backend === "compatibility") {
        let problem = previewError;
        let size: { width: number; height: number } | undefined;
        if (compatibility) {
          const inputs = view();
          try {
            const presented = compatibility.present({ ...inputs, environment: inputs.environment?.pixels },
              quality.moving() ? activeBudget.motionPixels : activeBudget.idlePixels);
            size = presented.size;
            compatibilityReadyRef.current = presented.ready;
            compatibilitySelection = inputs.selection;
            compatibilityError = undefined;
            problem ??= presented.problem;
          } catch (cause) {
            compatibility.canvas.hidden = true;
            compatibilityReadyRef.current = false;
            compatibilityError = viewportErrorReason(cause);
          }
          camera.updateMatrix();
        }
        terrainViewport.draw(view(), problem);
        if (traceFrames && size && !compatibility?.canvas.hidden) performance.mark("forge3d:viewport:frame:compatibility");
        recordDisplay(compatibility?.canvas, size);
        return;
      }
      const inputs = view();
      const presented = terrainViewport.draw(inputs, previewError);
      if (presented?.submitted === false && displayed?.surface === terrainCanvas && lastTerrain?.submitted &&
          !terrainCanvas.hidden && terrainViewport.owns(lastTerrain.owner) && sameProject(displayed.frame, inputs.frame)) {
        if (layoutChanged) {
          updateAnchors(lastTerrain);
          if (pointer && hoverTimer === undefined) sampleHover();
        }
        return;
      }
      // Keep the camera matrix in step with the submitted pose for input.
      if (presented?.submitted) camera.updateMatrix();
      const size = presented?.submitted ? { width: presented.width, height: presented.height } : undefined;
      if (traceFrames && size && !terrainCanvas.hidden) performance.mark("forge3d:viewport:frame:webgpu");
      recordDisplay(presented?.submitted ? terrainCanvas : undefined, size, presented);
    };
    const stopOrbit = () => {
      endDrag();
      freeCamera.clear();
      pressRef.current = null;
    };
    const interruptPresentation = () => {
      quality.reset();
      const previous = displayed;
      trace?.("retired",previous?.mapping?.owner,{revision:previous?.revision});
      const pose = previous?.frame.camera;
      transformHandles.interrupt();
      stopOrbit();
      lookPending = false;
      flyKeys.clear();
      // A discrete Fit, Snap, Orbit or Zoom is already accepted. A tier or
      // backend change before the next animation frame must not undo it.
      if (navigationChanged !== "requested" && previous && pose && previous.owner === owner && sameProject(previous.frame, viewport.current) &&
          (owner !== "camera" || previous.frame.objects === viewport.current.objects)) {
        freeCamera.setPose(pose.eye, "orbitTarget" in pose.aim ? pose.aim.orbitTarget : target.toArray(), previous.orientation);
        Object.assign(camera, { fov: pose.fovYDegrees, near: pose.near, far: pose.far });
        camera.updateProjectionMatrix();
        if (owner === "fly") flyAngles.setFromQuaternion(camera.quaternion, "YXZ");
      }
      if (navigationChanged !== "requested") navigationChanged = false;
      clearHover();
      lastPick = displayed = lastTerrain = undefined;
      updateAnchors();
    };
    let freeProjection: Pick<THREE.PerspectiveCamera, "fov" | "near" | "far"> | undefined;
    let saved: { eye: THREE.Vector3; orientation: THREE.Quaternion; target: THREE.Vector3 } | undefined;
    let takeLens: CameraObject | undefined;
    const applyLens = (lens: CameraObject) => {
      const distance = camera.position.length();
      const near = Math.max(0.01, Math.min(lens.near, distance * 0.1));
      const far = Math.max(lens.far, distance * 8);
      if (camera.fov === lens.fovDeg && camera.near === near && camera.far === far) return;
      camera.fov = lens.fovDeg;
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
      invalidate();
    };
    navigationRef.current = {
      syncMode(recordCameraId) {
        const next = flyModeRef.current ? "fly" : cameraViewRef.current ? "camera" : "orbit";
        if (next !== owner) {
          clearHover();
          stopOrbit();
          lookPending = false;
          flyKeys.clear();
          if (owner === "orbit") freeProjection = { fov: camera.fov, near: camera.near, far: camera.far };
          if (owner === "fly") camera.getWorldDirection(target).multiplyScalar(FREE_VIEW_FOCUS_DISTANCE).add(camera.position);
          if (next === "orbit") {
            if (saved) {
              camera.position.copy(saved.eye);
              camera.quaternion.copy(saved.orientation);
              target.copy(saved.target);
            }
            if (freeProjection) {
              Object.assign(camera, freeProjection);
              camera.updateProjectionMatrix();
              freeProjection = undefined;
            }
          }
          saved = next === "camera"
            ? { eye: camera.position.clone(), orientation: camera.quaternion.clone(), target: target.clone() }
            : undefined;
          setProblem(current => current?.startsWith("Camera view") ? null : current);
          if (next === "fly") {
            flyAngles.setFromQuaternion(camera.quaternion, "YXZ");
          }
          owner = next;
          invalidate();
        }
        const scene = stateRef.current?.project.scene;
        const recordingTarget = recordCameraId && scene?.objects.find(o => o.id === recordCameraId);
        takeLens = owner === "fly" && recordingTarget && recordingTarget.kind.type === "camera" ? recordingTarget.kind : undefined;
        if (takeLens) applyLens(takeLens);
        if (owner !== "camera") return;
        const active = viewportCameraObject(scene);
        if (active?.kind.type !== "camera") {
          setProblem("Camera view needs a camera object in the scene.");
          return;
        }
        const hierarchy = new Map(viewport.current.objects.map(o => [o.id,o]));
        const object = hierarchy.get(active.id);
        if (!object) return;
        const world = localMatrix(object);
        if (object.parent) world.premultiply(objectParentWorld(object.parent, hierarchy).matrix);
        camera.position.setFromMatrixPosition(world);
        const forward = new THREE.Vector3(0,0,-1).transformDirection(world);
        const up = new THREE.Vector3(0,1,0).transformDirection(world);
        camera.quaternion.setFromRotationMatrix(new THREE.Matrix4().lookAt(new THREE.Vector3(),forward,up));
        applyLens(active.kind);
        setProblem(current => current?.startsWith("Camera view") ? null : current);
        invalidate();
      },
      fit() {
        if (owner !== "orbit" || transformHandles.active) return;
        const fit = compatibilityRef.current?.fit();
        if (!fit) return;
        stopOrbit();
        freeCamera.setPose(fit.eye, fit.target);
        if (fit.far > camera.far) {
          camera.far = fit.far * 1.05;
          camera.updateProjectionMatrix();
        }
        navigationChanged = "requested";
        invalidate();
      },
    };
    viewStore.loadingCamera = () => {
      if (!mounted || document.hidden || !container.clientWidth || !container.clientHeight ||
          transformHandles.active || drag || recordingRef.current || compatibilityError) return false;
      // An edit between two camera commands can leave the old image on
      // screen while the GPU finishes its reads and submits the new frame.
      // This is the same bounded loading wait as a project or tier change.
      if (!displayed || compatibilityLoad || displayed.frame !== viewport.current ||
          displayed.session.sessionId !== stateRef.current?.sessionId ||
          displayed.session.projectSequence !== stateRef.current?.projectSequence) return true;
      const terrain = firstVisibleTerrain(viewport.current);
      return !!terrain && !viewport.current.terrains.has(terrain.id) && !previews.get(terrain.id)?.error;
    };
    let waitingFor: string | undefined;
    const navigationPending = (reason: string) => {
      if (trace && reason !== waitingFor) {
        trace("navigation",displayed?.mapping?.owner ?? viewport,{
          reason,revision:displayed?.revision,owner,dirty,loading:viewStore.loadingCamera?.(),
          sequence:stateRef.current?.projectSequence,shown:displayed?.session.projectSequence,
          terrainCount:viewport.current.terrains.size,hidden:document.hidden,
        });
        waitingFor = reason;
      }
      return false;
    };
    viewStore.navigate = move => {
      if (!hostNavigates() || recordingRef.current || drag || !displayed || displayed.surface.hidden ||
          displayed.owner !== owner || displayed.preference !== preferenceRef.current ||
          displayed.session.sessionId !== stateRef.current?.sessionId || activeBudget !== budgetRef.current ||
          displayed.frame !== viewport.current || document.hidden) return navigationPending("owner");
      // Camera and light markers alone are not usable scene bounds. Never
      // take a transform from an outgoing owner or a pending terrain.
      const terrain = firstVisibleTerrain(viewport.current);
      if (terrain && !viewport.current.terrains.has(terrain.id)) return navigationPending("terrain");
      const gpu = displayed.surface === terrainCanvas;
      const box = gpu && lastTerrain?.submitted && terrainViewport.owns(lastTerrain.owner)
        ? terrainViewport.fitBounds(move.kind === "fit") : undefined;
      const editor = compatibilityRef.current;
      if (gpu ? !box : !editor || editor.canvas !== displayed.surface || !editor.fit())
        return navigationPending(gpu ? "webgpu-bounds" : "compatibility-bounds");
      waitingFor = undefined;
      if (move.kind === "fit") {
        if (!box) {
          navigationRef.current!.fit();
          finishCameraMove();
          return true;
        }
        const center = box.getCenter(new THREE.Vector3());
        const radius = Math.max(.25, box.getSize(new THREE.Vector3()).length()/2);
        const half = camera.fov*Math.PI/360;
        const distance = Math.max(.8,camera.near + radius * 1.08 / Math.sin(Math.min(half, Math.atan(Math.tan(half)*camera.aspect))));
        const eye = center.clone().addScaledVector(camera.getWorldDirection(new THREE.Vector3()), -distance);
        stopOrbit();
        freeCamera.setPose(eye.toArray(),center.toArray());
        camera.far = Math.max(camera.far,(distance+radius)*1.05);
        camera.updateProjectionMatrix();
      } else {
        const offset = camera.position.clone().sub(target);
        const nextOffset = cameraOffset(move, offset, camera.near, camera.far);
        stopOrbit();
        freeCamera.setPose(nextOffset.add(target).toArray(),target.toArray());
      }
      navigationChanged = "requested";
      invalidate();
      finishCameraMove();
      return true;
    };
    viewStore.capture = (sessionId, projectSequence) => {
      const state = stateRef.current;
      if (state?.sessionId !== sessionId || state.projectSequence !== projectSequence)
        throw new CommandFailure("stale", "Project changed before the camera could be captured.");
      const scene = state.project.scene;
      const active = viewportCameraObject(scene);
      if (!active) throw new CommandFailure("unavailable", "Add a camera to receive this view.");
      if (active.locked) throw new CommandFailure("unavailable", "Unlock the scene camera before capturing this view.");
      if (transformHandles.active || drag || recordingRef.current)
        throw new CommandFailure("busy", "Finish the active gesture or recording before capturing the camera.");
      if (viewportModeRef.current === "rendered")
        throw new CommandFailure("unavailable", "Switch to Solid or Material to capture the live viewport camera.");
      if (dirty || navigationChanged) drawFrame();
      const visible = displayed;
      const frame = viewport.current;
      if (!visible || visible.surface.hidden || visible.frame !== frame || visible.owner !== owner ||
          visible.preference !== preferenceRef.current || visible.session.sessionId !== sessionId ||
          visible.session.projectSequence !== projectSequence || !frame.camera) return null;
      const terrain = firstVisibleTerrain(frame);
      if (terrain && !frame.terrains.has(terrain.id)) return null;
      const compatibility = compatibilityRef.current;
      const hasBounds = visible.surface === terrainCanvas
        ? lastTerrain?.submitted && terrainViewport.owns(lastTerrain.owner) && terrainViewport.fitBounds(false)
        : compatibility && visible.surface === compatibility.canvas && compatibility.fit();
      if (!hasBounds) return null;

      const hierarchy = new Map(frame.objects.map(object => [object.id, object]));
      const parent = active.parent ? objectParentWorld(active.parent, hierarchy) : undefined;
      const scale = active.transform.scale;
      if (parent?.singular || (parent && !worldXAxis(parent.matrix)) || !scale.y || !scale.z)
        throw new CommandFailure("unavailable", "Camera capture needs a parent transform and camera axes with nonzero scale.");
      const inverse = parent?.matrix.invert() ?? new THREE.Matrix4();
      const position = new THREE.Vector3().fromArray(frame.camera.eye).applyMatrix4(inverse);
      const orientation = new THREE.Quaternion().fromArray(visible.orientation);
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(orientation).transformDirection(inverse).multiplyScalar(Math.sign(scale.z));
      const up = new THREE.Vector3().fromArray(frame.camera.up).transformDirection(inverse).multiplyScalar(Math.sign(scale.y));
      const angles = new THREE.Euler().setFromRotationMatrix(new THREE.Matrix4().lookAt(new THREE.Vector3(), forward, up), "ZYX");
      const transform = {
        translation: { x: position.x, y: position.y, z: position.z },
        rotationDeg: { x: angles.x / DEG, y: angles.y / DEG, z: angles.z / DEG },
        scale,
      };
      return actionsRef.current.commandEdit({ type: "batch", commands: [
        { type: "setTransform", id: active.id, transform },
        ...(scene.activeCamera === active.id ? [] : [{ type: "setActiveCamera" as const, id: active.id }]),
      ] }, projectSequence).then(reply => {
        if (!reply) throw new CommandFailure("stale", "Project changed before the camera capture committed.");
        if (mounted && stateRef.current?.sessionId === sessionId) {
          if (!flyModeRef.current) setCameraView(true);
          setProblem(null);
          actionsRef.current.notify(`Camera "${active.name}" set from this view`);
        }
        return reply.snapshot;
      });
    };
    let lastTick = performance.now();
    const tick = (now: number) => {
      animation = undefined;
      if (traceFrames) performance.mark("forge3d:viewport:wake");
      const dt = THREE.MathUtils.clamp((now - lastTick) / 1000, 0, 0.1);
      lastTick = now;
      if (hostNavigates() && freeCamera.update()) navigationChanged = "gesture";
      const finishLook = lookPending && !drag;
      if (lookPending) {
        camera.quaternion.setFromEuler(flyAngles);
        navigationChanged = "gesture";
        lookPending = false;
      }
      if (owner === "fly" && flyKeys.size) {
        const speed = dt * (shiftHeld ? 14 : 5);
        const x = Number(flyKeys.has("d")) - Number(flyKeys.has("a"));
        const y = Number(flyKeys.has("e")) - Number(flyKeys.has("q"));
        const z = Number(flyKeys.has("s")) - Number(flyKeys.has("w"));
        if (x || y || z) {
          camera.position.addScaledVector(cameraAxis.set(x, 0, z).applyQuaternion(camera.quaternion), speed);
          camera.position.y += y * speed;
          navigationChanged = "gesture";
        }
      }
      if (takeLens && navigationChanged) applyLens(takeLens);
      drawFrame();
      if (finishLook) finishCameraMove();
      if ((hostNavigates() && freeCamera.damping) || (owner === "fly" && flyKeys.size)) scheduleFrame();
    };
    if (import.meta.env.DEV) {
      Object.assign(window, { forge3dViewportDiagnostics: () => ({ terrainViewport, transformRig: transformHandles.diagnosticRig,
        frame: viewport.current, nativeView: nativeRenderView(viewport.current), readCamera,
        lastPick: lastPick && sameProject(lastPick, viewport.current) ? lastPick : undefined,
        setOrbitPose: (eye: [number, number, number], aim: [number, number, number]) => {
          freeCamera.setPose(eye, aim);
          invalidate();
        },
        queryTerrain: (x: number, z: number) => terrainViewport.queryTerrain(viewport.current, x, z) }) });
    }
    scheduleFrame();
    return () => {
      health.dispose();
      mounted = false;
      endDrag();
      transformHandles.dispose();
      transformHandlesRef.current = null;
      viewStore.cancelTransformPreview = null;
      grip.removeEventListener("lostpointercapture", captureLost);
      window.removeEventListener("keydown", cancelOnEscape, true);
      clearHover();
      container.removeEventListener("pointerenter", pointerEnter, true);
      container.removeEventListener("pointerleave", clearHover);
      container.removeEventListener("pointerdown", pointerDown, true);
      container.removeEventListener("lostpointercapture", navigationCaptureLost);
      container.removeEventListener("contextmenu", contextMenu);
      container.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", navigationKey, true);
      window.removeEventListener("keyup", navigationKey, true);
      window.removeEventListener("focusin", focusChanged);
      window.removeEventListener("blur", blur);
      container.ownerDocument.removeEventListener("pointermove", pointerMove, true);
      container.removeEventListener("pointerup", pointerUp);
      container.removeEventListener("pointercancel", pointerCancel);
      if (animation !== undefined) cancelAnimationFrame(animation);
      observer.disconnect();
      window.removeEventListener("resize", layoutChanged);
      window.removeEventListener("focus", layoutChanged);
      document.removeEventListener("visibilitychange", visibilityChanged);
      resolution?.removeEventListener("change", scheduleFrame);
      window.clearInterval(dprMonitor);
      navigationRef.current = null;
      hostSyncRef.current = null;
      scheduleFrameRef.current = null;
      retryWebGpuRef.current = null;
      cameraRef.current = null;
      viewStore.loadingCamera = null;
      viewStore.navigate = null;
      viewStore.capture = null;
      quality.reset();
      viewStore.resolve = null;
      viewStore.cameraTransform = null;
      gridLabels?.dispose();
      retireCompatibility();
      terrainViewport.dispose();
      previews.clear();
      terrainCache.current.clear();
      hdrRead.current = environmentRef.current = undefined;
      clearAssetCaches();
      publishGroundScale(null);
      terrainSurface.remove();
      if (import.meta.env.DEV) Reflect.deleteProperty(window, "forge3dViewportDiagnostics");
    };
  }, []);

  // The map overlay: vector lines, their labels and the graticule, draped
  // on the terrain in the same 0..1 lattice the still uses. Rebuilt only
  // when the relevant layers (or the terrain) change; a camera move never
  // refetches.
  const cartographyLayers = state?.project.cartography;
  const cartographySignature = cartographyLayers
    ? JSON.stringify(
        cartographyLayers
          .filter(
            (layer) =>
              layer.visible &&
              (layer.type === "vector" ||
                layer.type === "polygon" ||
                layer.type === "labels" ||
                layer.type === "graticule"),
          )
          .map((layer) => [
            layer.id,
            layer.type,
            layer.name,
            layer.asset ?? "",
            layer.colour?.join(",") ?? "",
            layer.widthPx ?? 0,
            layer.intervalDeg ?? 0,
            layer.labels === false ? "0" : "1",
            layer.source ?? "",
            layer.field ?? "",
            layer.legendField ?? "",
            layer.sizePx ?? 0,
          ]),
      )
    : "";
  // The overlay uses the same accepted grid and exaggeration as the surface.
  const admittedTerrain = scene?.objects.find(object =>
    object.kind.type === "terrain" && visibility.get(object.id) && viewport.current.terrains.has(object.id));
  const overlayTerrainId = admittedTerrain?.id;
  const mapAssetIds = new Set((cartographyLayers ?? []).filter(layer =>
    layer.type === "vector" || layer.type === "polygon").map(layer => layer.asset));
  for (const object of scene?.objects ?? []) if (object.kind.type === "terrain" && visibility.get(object.id)) {
    mapAssetIds.add(object.kind.asset);
  }
  const overlayAssets = project?.assets.filter(asset => mapAssetIds.has(asset.id))
    .map(asset => assetRevision(asset, assetGenerations.get(asset.id))).join("|");
  const polygonCache = useMemo(() => new Map<string, Promise<PolygonGeometry>>(), [project?.id, projectGeneration, overlayAssets]);
  const strokeCache = useMemo(() => new Map<string, Promise<VectorGeometry | GraticuleGeometry>>(), [project?.id, projectGeneration, overlayAssets]);
  useLayoutEffect(() => {
    const host = hostSyncRef.current;
    const container = containerRef.current;
    if (!container) return;
    let cancelled = false;
    setMapProblem(null);
    mapRef.current = undefined;
    hostSyncRef.current?.();
    labelLayerRef.current?.replaceChildren();
    labelDivsRef.current = new Map();
    anchorsRef.current = [];

    const project = stateRef.current?.project;
    const frame = viewport.current;
    const terrain = overlayTerrainId && frame.terrains.get(overlayTerrainId);
    const source = project?.scene.objects.find(object => object.id === overlayTerrainId)?.kind;
    const terrainAsset = source?.type === "terrain" ? project?.assets.find(asset => asset.id === source.asset) : undefined;
    if (!project || !terrain || !terrainAsset) return;
    const { zScale, preview } = terrain;
    const current = () => !cancelled && host === hostSyncRef.current &&
      viewport.isCurrent(terrain.request) && viewport.current.terrains.get(terrain.request.objectId) === terrain;
    const layersToDraw = (project.cartography ?? []).flatMap(layer => {
      if (!layer.visible || !["vector", "graticule", "polygon", "labels"].includes(layer.type)) return [];
      const sourceLayer = layer.type === "labels" ? project.cartography.find(source => source.id === layer.source) : layer;
      const file = frame.assets.find(asset => asset.id === sourceLayer?.asset);
      if (!file && layer.type !== "graticule") return [];
      const interval = layer.intervalDeg ?? 1, labels = layer.labels ?? true;
      const legend = layer.legendField?.trim() ?? "", field = layer.field ?? "";
      const key = JSON.stringify([frame.projectId, frame.projectGeneration, terrain.request.objectId,
        terrain.request.assetRevision, layer.id, layer.type, sourceLayer?.id, file && frame.assetRevisions.get(file.id),
        interval, labels, legend, field]);
      return [{ layer, file, key, interval, labels, legend, field }];
    });
    const activeKeys = new Set(layersToDraw.map(({ key }) => key));
    for (const key of strokeCache.keys()) if (!activeKeys.has(key)) strokeCache.delete(key);
    for (const key of polygonCache.keys()) if (!activeKeys.has(key)) polygonCache.delete(key);

    (async () => {
      const spanXz = terrainGroundSpan(preview);
      const lift = drapeLift(spanXz, [preview.minElevation, preview.maxElevation], zScale);
      const anchors: CartographyAnchor[] = [];
      const layers: MapStrokeLayer[] = [];
      for (const { layer, file, key, legend, interval, labels } of layersToDraw) {
        if (layer.type !== "vector" && layer.type !== "graticule") continue;
        try {
          const geometry = await mapGeometry(strokeCache, key, () => layer.type === "vector"
            ? bridge.vectorGeometry(terrainAsset.path, file!.path, "", legend)
            : bridge.graticuleGeometry(terrainAsset.path, interval, labels));
          if (!current()) return;
          const strokes = prepareStrokes(layer, geometry, preview, zScale);
          if (strokes.lines.some(line => line.colour[3] > 0)) {
            layers.push(strokes);
          }
          if ("labels" in geometry) {
            const ink = labelInk(layer.colour);
            for (const [index, annotation] of geometry.labels.entries()) {
              anchors.push({ id: `${layer.id}:g${index}`, text: annotation.text,
                className: `cartography-label--graticule cartography-label--${annotation.kind}`, ...ink,
                fontSizePx: 12, local: new THREE.Vector3(...anchorWorld(preview, spanXz, zScale, annotation.u, annotation.v)) });
            }
          }
        } catch (cause) {
          if (!current()) return;
          setMapProblem(`"${layer.name}" could not be drawn: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      const fills: MapFillLayer[] = [];
      for (const { layer, file, key } of layersToDraw) {
        if (layer.type !== "polygon" || !file) continue;
        try {
          const raw = await mapGeometry(polygonCache, key, () => bridge.polygonGeometry(terrainAsset.path, file.path));
          if (!current()) return;
          const parts = placePolygons(raw.exteriors, raw.holes, preview, spanXz, zScale, lift);
          const colour = layer.colour ?? DEFAULT_POLYGON_COLOUR;
          if (!parts.length || !colour[3]) continue;
          const fill = prepareFill(layer.id, colour, parts, preview);
          if (fill) fills.push(fill);
        } catch (cause) {
          if (!current()) return;
          setMapProblem(`"${layer.name}" could not be drawn: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      if (!current()) return;
      mapRef.current = { terrain, layers, fills };
      host?.();
      for (const { layer, file, key, field } of layersToDraw) {
        if (layer.type !== "labels" || !file) continue;
        try {
          const result = await mapGeometry(strokeCache, key, () => bridge.vectorGeometry(terrainAsset.path, file.path, field));
          if (!current()) return;
          if (!("points" in result)) continue;
          const ink = labelInk(layer.colour);
          for (const [index, point] of result.points.entries()) {
            anchors.push({
              id: `${layer.id}:${index}`,
              text: point.text,
              className: "cartography-label--feature",
              ...ink,
              fontSizePx: layer.sizePx ?? 13,
              local: new THREE.Vector3(
                ...anchorWorld(preview, spanXz, zScale, point.u, point.v),
              ),
            });
          }
        } catch (cause) {
          if (!current()) return;
          setMapProblem(`"${layer.name}" could not be drawn: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      if (!current()) return;
      anchorsRef.current = anchors;
      if (labelLayerRef.current) {
        labelDivsRef.current = rebuildCartographyLabels(labelLayerRef.current, anchors);
      }
      host?.();
    })().catch((cause) => {
      if (current()) {
        setMapProblem(
          `the map overlay could not be built: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cartographySignature, overlayAssets, overlayTerrainId, previewVersion,
    projectGeneration, strokeCache, polygonCache, viewport]);

  const environmentProjectId = sceneProject?.id;
  const environmentAsset = sceneProject?.assets.find(asset => asset.id === sceneProject.render.environment);
  const environmentPath = environmentAsset?.path;
  const environmentRevision = environmentAsset && assetRevision(environmentAsset, assetGenerations.get(environmentAsset.id));
  useEffect(() => {
    const host = hostSyncRef.current;
    let cancelled = false;
    let loaded: ViewportEnvironment | undefined;
    setProblem(current => current?.startsWith("Could not load HDRI") ? null : current);
    if (!environmentAsset || !environmentPath || !environmentRevision || !environmentProjectId) return;

    const source = assetSource({ projectId: environmentProjectId, projectGeneration }, environmentAsset, environmentRevision);
    const current = () => {
      const frame = viewport.current;
      return !cancelled && host === hostSyncRef.current && sameProject(frame, source) &&
        frame.settings.environmentAssetId === source.assetId && frame.settings.environmentRevision === source.assetRevision;
    };
    const activeRead = hdrRead.current;
    let pending = activeRead && assetKey(activeRead.source) === assetKey(source) ? activeRead.pending : undefined;
    if (!pending) {
      const request = bridge.readHdr(environmentPath).then(payload => {
        if (hdrRead.current?.pending !== request) return;
        const { data, width, height } = new HDRLoader().parse(base64ToArrayBuffer(payload.base64));
        if (!data || !width || !height) throw new Error("the HDRI has no image data");
        return { width, height, data: Float32Array.from(data as Uint16Array, THREE.DataUtils.fromHalfFloat) };
      });
      hdrRead.current = { source, pending: request };
      pending = request;
      void request.catch(() => { if (hdrRead.current?.pending === request) hdrRead.current = undefined; });
    }
    void pending.then(pixels => {
      if (!pixels || !current()) return;
      loaded = { ...source, pixels };
      environmentRef.current = loaded;
      host?.();
    }).catch(cause => {
      if (current()) setProblem(`Could not load HDRI ${environmentPath}: ${cause instanceof Error ? cause.message : cause}`);
    });
    return () => {
      cancelled = true;
      if (environmentRef.current === loaded) environmentRef.current = undefined;
    };
  }, [environmentPath, environmentRevision, environmentProjectId, projectGeneration, viewport]);

  // Update the host in the same commit as the evaluated scene. On the first
  // mount the host is constructed by a passive effect.
  useLayoutEffect(() => { navigationRef.current?.syncMode(recordingCameraId); }, [cameraView, flyMode, recordingCameraId, scene]);
  useEffect(() => { navigationRef.current?.syncMode(recordingCameraId); }, []);

  /** Viewport render resolution for Rendered mode. Options: 1×/2×/4× the
   *  viewport, the DEM's own pixel size, or the project's output size. */
  type RenderScale = "1" | "2" | "4" | "project" | "dem";
  const [renderScale, setRenderScale] = useState<RenderScale>("1");

  const projectTerrain = scene?.objects.find(object => object.kind.type === "terrain");
  const sourceTerrain = mode === "rendered" ? visibleTerrain : admittedTerrain ?? visibleTerrain ?? projectTerrain;
  const terrainKind = sourceTerrain?.kind.type === "terrain" ? sourceTerrain.kind : null;
  const demDims = terrainKind?.dimensions ?? null;
  const terrainSource = terrainKind
    ? (state?.project.assets.find((asset) => asset.id === terrainKind.asset)?.name ?? null)
    : null;
  const elevationReadout = terrainKind?.elevationRange
    ? `${Math.round(terrainKind.elevationRange[0]).toLocaleString("en-US")}–${Math.round(
        terrainKind.elevationRange[1],
      ).toLocaleString("en-US")} m`
    : null;
  // AREA in ground kilometres when the scale is known; the raster's pixel
  // size when it is not (a CRS-less or unnamed-CRS DEM), never a guess.
  const terrainPath = terrainKind
    ? (state?.project.assets.find((asset) => asset.id === terrainKind.asset)?.path ?? null)
    : null;
  const groundScale = useGroundScale(terrainPath);
  const groundMetres = groundSpanMetres(terrainKind?.worldSpanXz ?? null, groundScale);
  const footprintReadout = groundMetres
    ? groundMetres
        .map((metres) => (metres >= 10_000 ? (metres / 1000).toFixed(0) : (metres / 1000).toFixed(1)))
        .join(" × ") + " km"
    : groundScale && groundScale.metresPerUnit === null && demDims
      ? `${demDims[0]} × ${demDims[1]} px`
      : null;

  const renderScaleOptions: Array<{ value: RenderScale; label: string }> = [
    { value: "1", label: "1× viewport" },
    { value: "2", label: "2× viewport" },
    { value: "4", label: "4× viewport" },
    ...(demDims
      ? [{ value: "dem" as RenderScale, label: `DEM (${demDims[0]} × ${demDims[1]})` }]
      : []),
    {
      value: "project",
      label: `Project (${state?.project.render.width ?? 1920} × ${state?.project.render.height ?? 1080})`,
    },
  ];
  const activeScaleLabel =
    renderScaleOptions.find((option) => option.value === renderScale)?.label ?? "1× viewport";

  // An in-app menu — never the native `<select>` popup, which Gdk maps as a
  // separate window (the "popup with a non-topmost parent" warning, and it
  // lands behind the shell window on some WMs).
  const [sizeMenuOpen, setSizeMenuOpen] = useState(false);
  const sizeMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!sizeMenuOpen) return;
    const close = (event: MouseEvent) => {
      if (!sizeMenuRef.current?.contains(event.target as Node)) setSizeMenuOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSizeMenuOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [sizeMenuOpen]);

  /** Frame size for a Rendered viewport frame. No hidden multipliers — what
   *  the selector shows is the size the engine renders. The cap scales the
   *  whole frame down uniformly so the aspect never changes.
   *
   *  The cap is 2048, not 4096: the engine renders frames natively at the
   *  requested size and the transfer rides IPC as base64, so a frame bigger
   *  than 2048 costs the webview megabytes of decode for no visible gain on
   *  a preview surface. A still render skips both the cap and the base64
   *  (`render_still`); use that for the output file. */
  const requestSize = useCallback(() => {
    const base =
      renderScale === "project"
        ? { width: state?.project.render.width ?? 1920, height: state?.project.render.height ?? 1080 }
        : renderScale === "dem" && demDims
          ? { width: demDims[0], height: demDims[1] }
          : { width: Math.max(320, size.width), height: Math.max(240, size.height) };
    const factor = renderScale === "project" || renderScale === "dem" ? 1 : Number(renderScale);
    const cap = 2048;
    const shrink = Math.min(1, cap / (base.width * factor), cap / (base.height * factor));
    return {
      width: Math.max(64, Math.round(base.width * factor * shrink)),
      height: Math.max(64, Math.round(base.height * factor * shrink)),
    };
  }, [demDims, renderScale, size.height, size.width, state?.project.render.height, state?.project.render.width]);
  // Only Rendered composes an engine frame. Solid and Material are the live
  // viewport, with an independent renderer for Rendered and export.
  // The plate's crop frame: the still composes at the project's render
  // settings, so the viewport shows that aspect as a dashed letterbox while
  // the Plate layer is visible — the plate's crop shape, at the still's
  // aspect, centred on the canvas.
  const plateVisible = plateLayer(state?.project ?? null) !== null;
  const plateSettings = state?.project.render;
  const plateAspect =
    plateSettings && plateSettings.width > 0 && plateSettings.height > 0
      ? plateSettings.width / plateSettings.height
      : null;
  const containerAspect = size.width > 0 && size.height > 0 ? size.width / size.height : null;
  let plateFrame: { width: number; height: number; renderW: number; renderH: number } | null =
    null;
  if (plateVisible && plateAspect && containerAspect && plateSettings) {
    if (containerAspect >= plateAspect) {
      plateFrame = {
        width: size.height * plateAspect,
        height: size.height,
        renderW: plateSettings.width,
        renderH: plateSettings.height,
      };
    } else {
      plateFrame = {
        width: size.width,
        height: size.width / plateAspect,
        renderW: plateSettings.width,
        renderH: plateSettings.height,
      };
    }
  }
  const renderedMode = mode === "rendered";
  const modeRef = useRef(renderedMode);
  modeRef.current = renderedMode;
  const requestSizeRef = useRef(requestSize);
  requestSizeRef.current = requestSize;
  const sizeRef = useRef(size);
  sizeRef.current = size;

  /**
   * Store the current viewport view as the scene's active camera, so the
   * renderer uses exactly what the user is looking at. Blender uses
   * Ctrl+Alt+Numpad0; this is bound to End / Numpad 1 as requested.
   */
  const captureCamera = useCallback(async () => {
    const state = stateRef.current;
    if (!state) return;
    try {
      const capture = viewStore.capture?.(state.sessionId, state.projectSequence);
      if (!capture) {
        setProblem("The viewport is still waiting for a visible scene to capture.");
        return;
      }
      await capture;
    } catch (error) {
      const message = error && typeof error === "object" && "message" in error ? error.message : error;
      setProblem(String(message));
    }
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && !event.isComposing && !document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]') &&
          !event.repeat && !isEditable(event.target) && (event.key === "End" || event.code === "Numpad1")) {
        event.preventDefault();
        void captureCamera();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [captureCamera]);

  // A frame belongs to the camera and scene that produced it. Entering Rendered
  // drops the previous image so a stale view cannot cover the live scene while
  // the first engine frame is produced.
  const renderedProject = useRef<number | null>(null);
  useEffect(() => {
    if (renderedMode && renderedProject.current !== projectGeneration) {
      actionsRef.current.clearRenderFrame();
    }
    renderedProject.current = renderedMode ? projectGeneration : null;
  }, [projectGeneration, renderedMode]);

  // Entering Rendered mode renders once at the current viewport size, and a
  // change of that size renders again: a window resize otherwise leaves a frame
  // at the old size covering the new viewport. Orbiting re-renders through the
  // orbit handler, which the session coalesces ("newest wins").
  const renderedOnce = useRef(false);
  const cameraFrame = cameraView ? state?.project.timeline.currentFrame ?? 0 : null;
  const lastPreview = useRef<{
    width: number; height: number; projectGeneration: number; cameraFrame: number | null; flyMode: boolean;
  } | null>(null);
  useEffect(() => {
    if (!renderedMode) {
      renderedOnce.current = false;
      lastPreview.current = null;
      return;
    }
    if (render.error) {
      // A failed frame must not latch: let the next switch/render try again.
      renderedOnce.current = false;
      return;
    }
    const target = requestSizeRef.current();
    const needsPreview =
      lastPreview.current === null ||
      lastPreview.current.projectGeneration !== projectGeneration ||
      lastPreview.current.cameraFrame !== cameraFrame || lastPreview.current.flyMode !== flyMode ||
      lastPreview.current.width !== target.width ||
      lastPreview.current.height !== target.height;
    if (render.busy || (renderedOnce.current && !needsPreview)) return;
    renderedOnce.current = true;
    lastPreview.current = { ...target, projectGeneration, cameraFrame, flyMode };
    void actions.renderViewport(target.width, target.height, "preview");
  }, [actions, cameraFrame, flyMode, projectGeneration, render.busy, renderedMode, render.error, size.height, size.width]);

  // Scene edits (sun, exposure, overlay, z-scale, transforms…) re-render the
  // frame after a short pause, so the Rendered view reflects the project
  // instead of a stale PNG until someone presses Re-render. Debounced and
  // serialised in the session, so dragging a slider still costs one frame.
  const revision = state?.revision ?? -1;
  const revisionRef = useRef(revision);
  useEffect(() => {
    const previous = revisionRef.current;
    revisionRef.current = revision;
    if (!renderedMode || revision === previous || previous === -1) return;
    const timer = window.setTimeout(() => {
      const target = requestSizeRef.current();
      void actionsRef.current.renderViewport(target.width, target.height, "preview");
    }, 350);
    return () => window.clearTimeout(timer);
  }, [revision, renderedMode]);

  // Changing the render scale asks for a frame at the new size right away.
  useEffect(() => {
    if (!renderedMode) return;
    const timer = window.setTimeout(() => {
      const target = requestSizeRef.current();
      void actionsRef.current.renderViewport(target.width, target.height, "preview");
    }, 50);
    return () => window.clearTimeout(timer);
    // Only the scale itself; size/mode changes already flow through the
    // effects above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderScale]);

  const camera = cameraView ? viewportCameraObject(scene) : scene?.objects.find(object => object.id === scene.activeCamera);
  // The renderer is a terrain pipeline: say which objects it cannot draw.
  const renderedFrame = visibleTerrain && render.frame?.source?.sessionId === state?.sessionId &&
    render.frame?.source?.terrainId === visibleTerrain.id ? render.frame : null;
  const unrendered = !visibleTerrain
    ? ["everything"]
    : (scene?.objects ?? [])
        .filter((object) => object.kind.type === "mesh" && visibility.get(object.id))
        .map((object) => object.name);

  return (
    <div className="viewport" ref={containerRef}
      data-terrain-ready={firstVisibleTerrain(viewport.current) ? "true" : undefined}>
      <div ref={labelLayerRef} className="viewport-cartography" hidden={mode === "rendered"} aria-hidden="true" />
      <div className="world-x-handle" hidden>
        <button data-agent-id="gizmo.world-x" className="world-x-grip" type="button" ref={xGripRef} aria-label="Move along world X"
          aria-keyshortcuts="ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight"
          title="Move along world X · Left/Right 0.1 units · Shift 1 unit"
          onClick={event => { if (event.detail === 0) transformHandlesRef.current?.nudge(0.1); }}
          onKeyDown={event => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            event.stopPropagation();
            transformHandlesRef.current?.nudge((event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 1 : 0.1));
          }}>X</button>
      </div>
      {renderedMode && (
        <div className={`viewport-rendered ${renderedFrame ? "has-frame" : ""}`}>
          {renderedFrame && (
            <img
              src={`data:image/png;base64,${renderedFrame.png}`}
              alt="Forge3D render of the current scene"
              className={render.busy ? "is-updating" : undefined}
            />
          )}
          {render.busy && renderedFrame && (
            <div className="viewport-rendered__updating">Updating…</div>
          )}
          {unrendered.length > 0 && (
            <div className="viewport-rendered__notice">
              Rendered mode draws the terrain only — {unrendered.join(", ")}{" "}
              {unrendered.length === 1 ? "is" : "are"} not in this frame yet
              (geometry export is pending).
            </div>
          )}
          {renderedFrame?.meshReport &&
            renderedFrame.meshReport.dispositions.some((d) => d.disposition !== "rendered") && (
              <div
                className="viewport-rendered__warning"
                role="status"
                aria-live="polite"
                data-mesh-warning="true"
              >
                <strong>Preview omitted required meshes: </strong>
                {renderedFrame.meshReport.dispositions
                  .filter((d) => d.disposition !== "rendered")
                  .map(
                    (d) =>
                      `${d.name || d.objectId} (${d.disposition}${d.reason ? `: ${d.reason}` : ""})`,
                  )
                  .join("; ")}
              </div>
            )}
          <div className="viewport-rendered__bar">
            <span>
              {render.busy
                ? renderedFrame
                  ? `Updating… (showing ${renderedFrame.width} × ${renderedFrame.height})`
                  : "Rendering with the Forge3D terrain pipeline…"
                : renderedFrame
                  ? `${renderedFrame.width} × ${renderedFrame.height} · ${(renderedFrame.ms / 1000).toFixed(2)} s`
                  : "No frame rendered yet"}
            </span>
            <div className="viewport-rendered__scale" ref={sizeMenuRef}>
              <span>Size</span>
              <button
                data-agent-id="render.size"
                type="button"
                className="viewport-rendered__scale-button"
                aria-haspopup="menu"
                aria-expanded={sizeMenuOpen}
                title="Viewport frames render at this size; DEM renders at the DEM's own pixels"
                onClick={() => setSizeMenuOpen((open) => !open)}
              >
                {activeScaleLabel}
              </button>
              {sizeMenuOpen && (
                <div className="add-menu__dropdown viewport-rendered__menu" role="menu">
                  {renderScaleOptions.map((option) => (
                    <button
                      data-agent-id={`render.size.${option.value}`}
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={renderScale === option.value}
                      onClick={() => {
                        setSizeMenuOpen(false);
                        setRenderScale(option.value);
                      }}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              data-agent-id="render.again"
              type="button"
              className="button button--small"
              disabled={render.busy}
              onClick={() => {
                const target = requestSizeRef.current();
                void actions.renderViewport(target.width, target.height, "preview");
              }}
            >
              {render.busy ? "Rendering…" : "Re-render"}
            </button>
          </div>
        </div>
      )}
      {plateFrame && !renderedMode && (
        <div
          className="viewport-plate-frame"
          style={{ width: plateFrame.width, height: plateFrame.height }}
          aria-hidden="true"
        >
          <span className="viewport-plate-frame__caption">
            plate · {plateFrame.renderW} × {plateFrame.renderH}
          </span>
        </div>
      )}
      <ViewportToolbar
        onFitScene={compatibilityAvailable ? () => { viewStore.navigate?.({kind:"fit"}); } : undefined}
        onRender={() => {
          const target = requestSizeRef.current();
          void actions.renderViewport(target.width, target.height, "preview");
        }}
      >
        <div className="camera-strip" role="group" aria-label="Free camera">
          {([
            ["iso", "Iso", "Isometric", { kind: "snap", direction: "iso" }],
            ["top", "Top", "Top", { kind: "snap", direction: "top" }],
            ["north", "N", "North", { kind: "snap", direction: "north" }],
            ["fit", "Fit", "Fit scene", { kind: "fit" }],
            ["out", "−", "Zoom out", { kind: "zoom", factor: .8 }],
            ["in", "+", "Zoom in", { kind: "zoom", factor: 1.25 }],
          ] as const).map(([id, label, name, request]) => {
            const locked = !!(cameraView || flyMode || recordingCameraId);
            return <button type="button" key={id} disabled={locked} aria-label={name}
              data-agent-id={"camera-" + id}
              title={locked ? "Leave camera, recording or fly mode first" : name}
              onClick={()=>{
                if (!viewStore.navigate?.(request))
                  actions.notify("Wait for the scene and finish any active transform.");
              }}>{label}</button>;
          })}
        </div>
      </ViewportToolbar>
      {terrainKind ? (
        <div className="viewport-instruments">
          <NorthArrow
            quaternion={quaternion}
            onNorth={() => { viewStore.navigate?.({kind:"snap",direction:"north"}); }}
            disabled={cameraView || flyMode}
          />
          <dl className="viewport-readout">
            {elevationReadout && (
              <div>
                <dt>ELEV</dt>
                <dd>{elevationReadout}</dd>
              </div>
            )}
            {footprintReadout && (
              <div>
                <dt>AREA</dt>
                <dd>{footprintReadout}</dd>
              </div>
            )}
            {!renderedMode && (
              <div className="viewport-readout__cursor">
                <dt>CURSOR</dt>
                <CursorElevation store={cursor} />
              </div>
            )}
          </dl>
          {!renderedMode && mapGridInterval !== null && (
            <button
              data-agent-id="map.grid"
              type="button"
              className="map-grid-toggle"
              aria-pressed={mapGridOn}
              title={
                mapGridOn
                  ? "Hide the map grid and edge rulers"
                  : "Show the map grid: lines at round eastings and northings, labelled on the near edges"
              }
              onClick={() => {
                const next = !mapGridOn;
                setMapGridOn(next);
                try {
                  window.localStorage.setItem("studio.viewport.mapGrid", next ? "1" : "0");
                } catch {
                  // Storage disabled: the toggle still works for this session.
                }
              }}
            >
              <span className="map-grid-toggle__label">GRID</span>
              <span className="map-grid-toggle__value">
                {mapGridOn ? formatDistance(mapGridInterval, mapGridInterval) : "Off"}
              </span>
            </button>
          )}
        </div>
      ) : (
        <AxisGizmo quaternion={quaternion} onPick={direction => { viewStore.navigate?.({kind:"snap",direction}); }} />
      )}
      {/* Credits the engine only for a frame it actually produced: no stamp
          over "No frame rendered yet" or a failed render. */}
      {renderedMode && renderedFrame && (
        <span className="viewport-stamp">Rendered by Forge3D</span>
      )}
      {terrainSource && (
        <span className="viewport-attribution">Elevation source · {terrainSource}</span>
      )}
      <div className="viewport-overlay viewport-overlay--bottom">
        {(compatibilityAvailable || tool === "select") && <span className="viewport-hint">
          {cameraView
            ? "Camera view · press 0 or the camera button to return to the free view"
            : compatibilityAvailable
              ? "Drag to orbit · right-drag to pan · scroll to zoom"
            : tool === "select"
              ? "Click to select · drag to orbit · right-drag to pan · scroll to zoom"
              : `${tool[0].toUpperCase()}${tool.slice(1)} tool · drag the gizmo · G/R/S to switch`}
        </span>}
        <span className="viewport-camera">
          {camera ? `Active camera: ${camera.name}` : "No active camera"}
          {mode === "rendered" ? " · Forge3D engine" : ""}
        </span>
      </div>
      {(backendProblem || problem || mapProblem) && !renderedMode && <div className="viewport-problem">{backendProblem ?? problem ?? mapProblem}</div>}
      {renderedMode && render.error && (
        <div className="viewport-problem">{render.error}</div>
      )}
    </div>
  );
}
