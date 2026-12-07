import { prepareStrokes, type MapStrokeLayer } from "./mapStrokes";
import { prepareFill, type MapFillLayer } from "./mapPolygons";
import type { RgbeImage } from "@forge3d/web";
import type { PolygonGeometry, VectorGeometry, GraticuleGeometry } from "../bridge/types";
import { buildCameraGizmo, buildLightGizmo } from "./viewportGeometry";
import { isEditable } from "../state/shortcuts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";

import { FREE_VIEW_FOCUS_DISTANCE, FreeCamera, type CameraDrag } from "./freeCamera";
import { compatibilityPrimitive, readCompatibilityImage, readCompatibilityModel, readViewportImage } from "./compatibilityAssets";
import type { CompatibilityEditor } from "./compatibilityEditor";
import { ForgeTerrainViewport, viewportErrorReason, type TerrainPresentation, type ViewportEnvironment } from "./forge3dWebViewport";
import { worldXAxis, localMatrix, objectParentWorld, terrainGroundSpan, type RendererPreference } from "./forge3dWebMapping";
import { viewportCameraObject, boundedTerrainResolution, firstVisibleTerrain, nativeRenderView, sameCursorTerrain, sceneObjectVisibility, validateTerrainPreview, viewportDimensions, ViewportModel,
  type TerrainPreviewRequest, type ViewportDimensions, type ViewportFrame, type ViewportTerrain } from "./viewportState";
import { assetKey, assetRevision, assetSource, sameProject, type AssetSource, type ProjectScope } from "./assetIdentity";
import { canvasPixel, type StudioHit } from "./viewportPicking";
import { bridge } from "../bridge/env";
import type {
  CameraObject,
  SceneObject,
  SessionState,
  Transform,
  ViewportMode,
} from "../bridge/types";
import { ViewportToolbar } from "../components/ViewportToolbar";
import { useSession } from "../state/session-context";
import { AxisGizmo, type Axis } from "./AxisGizmo";
import { ViewportTransform } from "./viewportTransform";
import { NorthArrow } from "./NorthArrow";
import { formatDistance, terrainMapFrame, type MapGridRulers } from "./mapGrid";
import { MapGridLabels } from "./mapGridLabels";
import type { MapGridHandle } from "./mapGridLayer";
import type { EditorEnvironment, EditorViewport, LabelView, Runtime } from "./threeEditor";
import type { Asset, Project, TerrainPreview } from "../bridge/types";
import {
  base64ToArrayBuffer,
  clearAssetCaches,
  loadAssetScene,
  retainAssetCaches,
} from "./assets";
import { viewStore } from "./viewStore";
import { isRemoteDemPath, previewResolutionForDistance, TERRAIN_RUNGS } from "../state/terrainLadder";
import {
  plateLayer,
  DEFAULT_POLYGON_COLOUR,
} from "../state/cartography";
import { lightingRig, sceneSun } from "./lighting";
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
const ACCENT = 0xefa026;
/**
 * Solid is a Blender-style clay view: no albedo, no textures, no material
 * colour. Shape comes from the scene light only.
 */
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

/** Remove every overlay child (draped lines and filled polygon meshes) and its GPU buffers. */
function projectLabels(anchors: CartographyAnchor[], divs: Map<string, HTMLDivElement>, view: LabelView, layout: DOMRectReadOnly) {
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

/** The sun-visibility bake is per-mesh and expensive; key the mesh identity by
 * the settings + the sun's own direction so it rebuilds when they change. */
function sunVisionKey(project: Project | null | undefined): string | null {
  if (!project?.render.sunVisibility) return null;
  const sun = lightingRig(project).sun;
  if (!sun) return null;
  const [x, y, z] = sun.direction;
  const q = (v: number) => Math.round(v * 20) / 20;
  return `${q(x)}:${q(y)}:${q(z)}:${project.render.sunVisibilitySteps}`;
}

function sunVisionConfig(project: Project | null | undefined): { toward: [number, number, number]; steps: number } | null {
  if (!project?.render.sunVisibility) return null;
  const sun = lightingRig(project).sun;
  if (!sun) return null;
  const [dx, dy, dz] = sun.direction;
  return { toward: [-dx, -dy, -dz], steps: project.render.sunVisibilitySteps };
}

function contentSignature(
  object: SceneObject,
  terrainResolution: number,
  ramp: string,
  imagery: ViewportFrame["settings"]["imagery"],
  sunVision: string | null,
  demRevision: string | null,
): string {
  switch (object.kind.type) {
    case "mesh":
      return `mesh:${JSON.stringify(object.kind.source)}:${JSON.stringify(object.kind.material)}`;
    case "terrain":
      // Preview resolution AND the draped albedo are part of the identity:
      // changing either must rebuild (and re-drape) the mesh, which is exactly
      // what used to be ignored.
      // The elevation ramp is baked into the mesh's vertex colours, so a
      // colormap change is a rebuild — not just a shading swap.
      // The resolved DEM path too: a relink keeps the asset id but can point
      // at another file, and the ground scale is published per path.
      return JSON.stringify(["terrain", demRevision, object.kind.zScale, terrainResolution,
        imagery?.layerId, imagery?.revision, ramp, sunVision]);
    case "camera":
      return `camera:${object.kind.fovDeg}`;
    case "light":
      return `light:${object.kind.kind}:${object.kind.color.join(",")}`;
  }
}

function requestedTerrainResolution(asset: Asset | undefined, span: [number, number] | null, localResolution: number, remoteRung: number) {
  if (!isRemoteDemPath(asset?.path)) return localResolution;
  const maxSpan = span ? Math.max(...span) : 0;
  return Number.isFinite(maxSpan) && maxSpan > 0 ? remoteRung : TERRAIN_RUNGS[0];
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

interface EditorTexture {
  source: AssetSource;
  drape: boolean;
  abort: AbortController;
  pending: Promise<THREE.Texture>;
  texture?: THREE.Texture;
}

function retireTexture(entry: EditorTexture) {
  entry.abort.abort();
  entry.texture?.dispose();
}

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

export function Viewport3D({ preference, compatibilityFallback, webGpuRetry, onBackend }: {
  preference: RendererPreference;
  compatibilityFallback: boolean;
  webGpuRetry: number;
  onBackend(value: string): void;
}) {
  const preferenceRef = useRef(preference);
  preferenceRef.current = preference;
  const compatibilityFallbackRef = useRef(compatibilityFallback);
  compatibilityFallbackRef.current = compatibilityFallback;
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
  const remoteRung = hasRemoteTerrain ? ladderRung : TERRAIN_RUNGS[0];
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
    snap(axis: Axis | "north"): void;
    fit(): void;
  } | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const runtimeRef = useRef<Runtime | null>(null);
  const pressRef = useRef<{ id: number; x: number; y: number; generation: number } | null>(null);
  const editorRef = useRef<(EditorViewport & { module: typeof import("./threeEditor") }) | null>(null);
  const editorWantedRef = useRef(false);
  const editorErrorRef = useRef<string>(undefined);
  const compatibilityRef = useRef<CompatibilityEditor | null>(null);
  const compatibilityWantedRef = useRef(false);
  const compatibilityReadyRef = useRef(false);
  const compatibilityErrorRef = useRef<string>(undefined);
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
  const [cursorElevation, setCursorElevation] = useState<number | null>(null);
  const [size, setSize] = useState({ width: 960, height: 600 });
  const [problem, setProblem] = useState<string | null>(null);
  const [mapProblem, setMapProblem] = useState<string | null>(null);
  const [backendProblem, setBackendProblem] = useState<string>();
  const [editorRequested, setEditorRequested] = useState(false);
  const [editorAvailable, setEditorAvailable] = useState(false);
  const [compatibilityRequested, setCompatibilityRequested] = useState(false);
  const [compatibilityAvailable, setCompatibilityAvailable] = useState(false);
  /** Shown when the GPU probe had to downgrade a feature (see Runtime.glStep). */
  const [gpuNote, setGpuNote] = useState<string | null>(null);
  const cameraViewRef = useRef(cameraView);
  cameraViewRef.current = cameraView;
  const orbitAwaitingGesture = useRef(false);
  const flyModeRef = useRef(flyMode);
  flyModeRef.current = flyMode;

  /** Draped cartography (vector lines, graticule): geometry loaded per stack
   *  change; the group is rebuilt, cameras never refetch. */
  const labelLayerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<{ terrain: ViewportTerrain; layers: MapStrokeLayer[]; fills: MapFillLayer[] } | undefined>(undefined);
  const anchorsRef = useRef<CartographyAnchor[]>([]);
  const labelDivsRef = useRef(new Map<string, HTMLDivElement>());
  /** The map grid draped on the terrain (eastings/northings + edge rulers). */
  const mapGridRef = useRef<MapGridHandle | null>(null);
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
  const textureCache = useRef(new Map<string, EditorTexture>());
  const loadTexture = useCallback((source: AssetSource, drape: boolean): Promise<THREE.Texture> => {
    const cache = textureCache.current;
    const key = JSON.stringify([assetKey(source), drape]);
    const cached = cache.get(key);
    if (cached) return cached.pending;
    const abort = new AbortController();
    const { signal } = abort;
    const pending = readViewportImage(source.path, drape, signal).then(image => {
      signal.throwIfAborted();
      const texture = new THREE.Texture(image);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.wrapS = texture.wrapT = drape ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
      texture.needsUpdate = true;
      entry.texture = texture;
      return texture;
    });
    const entry: EditorTexture = { source, drape, abort, pending };
    cache.set(key, entry);
    void pending.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
    return pending;
  }, []);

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
      const runtime = runtimeRef.current;
      if (runtime) {
        runtime.environment = runtime.studioEnvironment;
        runtime.environmentBackground = null;
      }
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
    const meshTextures = new Set(frame.objects.map(object => object.textureRevision));
    for (const [key, entry] of textureCache.current) {
      const active = entry.drape ? frame.settings.imagery?.revision === entry.source.assetRevision
        : meshTextures.has(entry.source.assetRevision);
      if (replaced || !active) {
        textureCache.current.delete(key);
        retireTexture(entry);
      }
    }
    hostSyncRef.current?.();
    if (frame.terrains.size !== previous.terrains.size) previewsChanged(version => version + 1);
  }, [viewport, sceneProject, projectGeneration, cameraView, assetGenerations, visibility, terrainCompatibility]);

  useLayoutEffect(() => { hostSyncRef.current?.(); }, [preference, compatibilityFallback, terrainResolution, remoteRung, mapGridOn]);
  useLayoutEffect(() => { retryWebGpuRef.current?.(); }, [webGpuRetry]);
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
    const scheduleFrame = () => {
      if (mounted && animation === undefined) animation = requestAnimationFrame(tick);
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
      return boundedTerrainResolution(requestedTerrainResolution(asset, span, terrainResolution, remoteRung), limit);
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
    }, loadColormapStops, scheduleFrame);
    retryWebGpuRef.current = () => {
      interruptPresentation();
      terrainViewport.retryWebGpu();
    };
    const transformSurface = () => displayed && !displayed.surface.hidden && displayed.preference === preferenceRef.current &&
      (displayed.surface === terrainCanvas || displayed.surface === compatibilityRef.current?.canvas) ? displayed.surface : undefined;
    const transformHandles = new ViewportTransform(grip, transformSurface, () => {
      const selected = transformTargetRef.current;
      const snapshot = stateRef.current;
      if (selected && snapshot && !runtimeRef.current) {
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
      const result = await actionsRef.current.apply({ type: "setTransform", id, transform }, sequence);
      return result?.projectSequence ?? null;
    });
    transformHandlesRef.current = transformHandles;
    viewStore.cancelTransformPreview = () => transformHandles.interrupt();
    let activeProject: ProjectScope = viewport.current;
    hostSyncRef.current = () => {
      if (!sameProject(activeProject, viewport.current)) {
        interruptPresentation();
        activeProject = viewport.current;
      }
      terrainViewport.sync(view());
      if (pointer && !hoverFrameCurrent()) clearHover();
      invalidate();
    };
    type TerrainBackend = ReturnType<ForgeTerrainViewport["prepare"]>;
    type PendingPreview = { request: TerrainPreviewRequest; current(): boolean; samplingCurrent(): boolean; error?: string };
    const previews = new Map<string, PendingPreview>();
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
        editorReady: !!editorRef.current,
        editorError: editorErrorRef.current,
        compatibilityFallback: compatibilityFallbackRef.current,
        compatibilityReady: compatibilityReadyRef.current,
        compatibilityError: compatibilityErrorRef.current };
    };

    const preparePreviews = (choice: TerrainBackend) => {
      const { runtime: owner } = choice;
      const limit = choice.backend === "compatibility" ? 256 : choice.maxTextureDimension2D;
      const editor = runtimeRef.current;
      const compatibility = compatibilityRef.current;
      for (const [id, entry] of previews) {
        if (!viewport.isCurrent(entry.request) || (!entry.error && !entry.current())) previews.delete(id);
      }
      const frame = viewport.current;
      const objects = choice.backend === "native" || (choice.backend === "forge3d-web" && owner)
        ? choice.object ? [choice.object] : []
        : (choice.backend === "compatibility" && compatibility) ||
          (choice.backend === "three" && (editor || choice.reason === "Multiple visible terrains")) ? frame.objects : [];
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
          (owner ? terrainViewport.owns(owner) : choice.backend === "compatibility"
            ? compatibility === compatibilityRef.current : editor === runtimeRef.current);
        const entry: PendingPreview = { request, current, samplingCurrent: () => requested === sampleResolution(asset, source.worldSpanXz) };
        previews.set(object.id, entry);
        void readTerrain(terrainSampleKey(request, request.objectId, request.terrainRevision),
          asset, source, request.resolution, current, limit).then(preview => {
          if (!current()) return;
          validateTerrainPreview(preview, limit, request.resolution);
          if (!viewport.acceptTerrain(request, preview)) return;
          previews.delete(object.id);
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
      if (window.devicePixelRatio !== observedDpr) scheduleFrame();
    }, 250);
    const resize = (dpr: number) => {
      resizePending = false;
      if (observedDpr !== dpr) {
        observedDpr = dpr;
        resolution?.removeEventListener("change", scheduleFrame);
        resolution = window.matchMedia(`(resolution: ${dpr || 1}dppx)`);
        resolution.addEventListener("change", scheduleFrame);
      }
      const bounds = terrainSurface.getBoundingClientRect();
      const layoutChanged = bounds.width !== layoutBounds?.width || bounds.height !== layoutBounds?.height ||
        bounds.left !== layoutBounds?.left || bounds.top !== layoutBounds?.top;
      layoutBounds = bounds;
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (!width || !height) return layoutChanged;
      const dimensions = viewportDimensions(width, height, dpr);
      const cssChanged = lastDimensions?.cssWidth !== width || lastDimensions.cssHeight !== height;
      if (!cssChanged && lastDimensions?.pixelRatio === dimensions.pixelRatio) return layoutChanged;
      lastDimensions = dimensions;
      viewport.setDimensions(dimensions);
      if (cssChanged) {
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        setSize({ width, height });
      }
      editorRef.current?.resize(dimensions);
      dirty = true;
      return layoutChanged;
    };

    // Orbit damping can move the live camera below its redraw threshold.
    // Picks and transform guides use the pose that produced the displayed pixels.
    const displayedCamera = new THREE.PerspectiveCamera();
    let displayed: { frame: ViewportFrame; orientation: THREE.QuaternionTuple; owner: CameraOwner;
      surface: HTMLCanvasElement; preference: RendererPreference; revision: number;
      size: { width: number; height: number }; session: SessionState } | undefined;
    let lastPick: (ProjectScope & { pixel: [number, number]; hit: StudioHit | null }) | undefined;
    let revision = 0;
    let lastTerrain: TerrainPresentation | undefined;
    let rulerSource: MapGridRulers | undefined;
    let gridLabels: MapGridLabels | undefined;
    let lastPreviewError: string | undefined;
    let rejectedSelection: readonly string[] | undefined;
    let compatibilitySelection: readonly string[] | undefined;
    const freeCamera = new FreeCamera(camera, target);
    const hostNavigates = () => !runtimeRef.current && owner === "orbit" && !transformHandles.active;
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
    let navigationChanged = false;
    const inputSurface = (event: Event) =>
      event.target === editorRef.current?.canvas || event.target === container || event.target === terrainCanvas ||
      event.target === compatibilityRef.current?.canvas ||
      grip.parentElement!.contains(event.target as Node);
    let lastSample = -Infinity;
    let hoverTimer: number | undefined;
    let pointer: [number, number] | undefined;
    const clearHover = () => {
      window.clearTimeout(hoverTimer);
      hoverTimer = undefined;
      pointer = undefined;
      setCursorElevation(null);
    };
    const orbitPointers = new Set<number>();
    const hoverSuspended = () => drag || orbitPointers.size || transformHandles.active ||
      runtimeRef.current?.gizmo.dragging || viewportModeRef.current === "rendered";
    const hoverFrameCurrent = () => displayed && !displayed.surface.hidden && displayed.preference === preferenceRef.current &&
      (displayed.surface === compatibilityRef.current?.canvas ? displayed.frame === viewport.current
        : sameCursorTerrain(displayed.frame, viewport.current));
    const sampleHover = () => {
      hoverTimer = undefined;
      if (!pointer || !displayed || !hoverFrameCurrent() || hoverSuspended()) {
        clearHover();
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
      } else metres = editorRef.current?.cursorElevation(x, y, displayedCamera);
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
        if (flyKeys.delete(key)) finishCameraMove();
      } else if (flyModeRef.current && !isEditable(event.target) && FLY_KEYS.has(key)) {
        if (!flyKeys.size) lastTick = performance.now();
        flyKeys.add(key);
        scheduleFrame();
        event.preventDefault();
      }
    };
    const focusChanged = (event: FocusEvent) => {
      if (isEditable(event.target) && flyKeys.size) {
        flyKeys.clear();
        finishCameraMove();
      }
    };
    const blur = () => {
      clearHover();
      orbitPointers.clear();
      shiftHeld = false;
      controlHeld = false;
      if (owner === "fly" && (drag || flyKeys.size)) finishCameraMove();
      lookPending = false;
      flyAngles.setFromQuaternion(camera.quaternion, "YXZ");
      flyKeys.clear();
      endDrag();
      pressRef.current = null;
      transformHandles.cancel();
    };
    const wheel = (event: WheelEvent) => {
      if (!hostNavigates() || drag || !inputSurface(event)) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1;
      const pinch = event.ctrlKey && !controlHeld ? 10 : 1;
      if (freeCamera.dolly(event.deltaY * unit * pinch)) {
        navigationChanged = true;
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
        const pose = displayed?.frame.camera;
        if (displayed && pose && "orbitTarget" in pose.aim) {
          freeCamera.setPose(pose.eye, pose.aim.orbitTarget, displayed.orientation);
        }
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
      if (event.target === editorRef.current?.canvas) orbitPointers.add(event.pointerId);
      // A second contact starts a navigation gesture even if the first finger stays still.
      const canPick = event.isPrimary && event.button === 0 && inputSurface(event) && viewportModeRef.current !== "rendered";
      pressRef.current = canPick
        ? { id: event.pointerId, x: event.clientX, y: event.clientY, generation: viewport.current.projectGeneration } : null;
    };
    // OrbitControls captures the first contact. Later contacts can finish outside the viewport.
    const releaseOrbitPointer = (event: PointerEvent) => { orbitPointers.delete(event.pointerId); };
    const pointerCancel = (event: PointerEvent) => {
      clearHover();
      if (drag?.id === event.pointerId) endDrag();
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
      if (orbitPointers.has(event.pointerId)) scheduleFrame();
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
          if (freeCamera.drag(drag.kind, dx, dy, container.clientHeight)) navigationChanged = true;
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
        if (hostNavigates() || (looking && !lookPending)) finishCameraMove();
      }
      if (transformHandles.active) {
        if (!terrainViewport.lost()) transformHandles.finish(event);
        return;
      }
      const press = pressRef.current;
      if (!press || press.id !== event.pointerId || event.button !== 0) return;
      pressRef.current = null;
      if (!inputSurface(event) || viewportModeRef.current === "rendered" ||
          press.generation !== viewport.current.projectGeneration ||
          exceedsClickRadius(press, event)) return;

      // OrbitControls can dirty the release pose between animation frames,
      // even for a one-pixel gesture. Submit it before binding the pick.
      if (dirty || navigationChanged || runtimeRef.current?.needsRender) drawFrame();
      const presentation = displayed;
      const frame = presentation?.frame, dimensions = frame?.dimensions;
      if (!presentation || !frame || !dimensions) return;
      const editor = editorRef.current;
      const compatibility = compatibilityRef.current;
      const { surface } = presentation;
      const gpu = surface === terrainCanvas;
      const rect = surface.getBoundingClientRect();
      const pixel = canvasPixel(event.clientX, event.clientY, rect, presentation.size);
      const runtime = runtimeRef.current;
      const gpuOwner = gpu && lastTerrain?.submitted ? lastTerrain.owner : undefined;
      const current = () => {
        const bounds = surface.getBoundingClientRect();
        return mounted && displayed === presentation && !surface.hidden && frame === viewport.current &&
          presentation.preference === preferenceRef.current && runtimeRef.current === runtime &&
          compatibilityRef.current === compatibility && (!gpu || (!!gpuOwner && terrainViewport.owns(gpuOwner))) &&
          !dirty && !navigationChanged && !runtime?.needsRender && viewportModeRef.current !== "rendered" &&
          dimensions.cssWidth === container.clientWidth && dimensions.cssHeight === container.clientHeight &&
          dimensions.pixelRatio === Math.min(2, window.devicePixelRatio || 1) &&
          bounds.width === rect.width && bounds.height === rect.height && bounds.left === rect.left && bounds.top === rect.top;
      };
      if (!pixel || !current()) return;

      const pick = gpu ? terrainViewport.pick(frame, pixel) : undefined;
      const additive = event.shiftKey || event.ctrlKey || event.metaKey;
      const selectedIds = async () => {
        const web = await pick;
        if (!current()) return;
        const hit = gpu ? web?.hit : surface === compatibility?.canvas
          ? compatibility.pick(frame, pixel, presentation.revision)
          : editor?.pick(displayedCamera, { ...dimensions, ...presentation.size }, pixel, frame, presentation.revision);
        if (hit === undefined) return;
        if (import.meta.env.DEV) lastPick = { pixel, hit, projectId: frame.projectId, projectGeneration: frame.projectGeneration };
        return hit ? [hit.id] : additive ? undefined : [];
      };
      void actionsRef.current.select({ displayed: presentation.session, pick: selectedIds(), isCurrent: current }, additive);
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
    container.ownerDocument.addEventListener("pointerup", releaseOrbitPointer, true);
    container.ownerDocument.addEventListener("pointercancel", releaseOrbitPointer, true);
    container.ownerDocument.addEventListener("pointermove", pointerMove, true);
    container.addEventListener("pointerup", pointerUp);
    container.addEventListener("pointercancel", pointerCancel);
    grip.addEventListener("lostpointercapture", captureLost);
    window.addEventListener("keydown", cancelOnEscape, true);

    const updateAnchors = (presented: TerrainPresentation | undefined, drawCamera: THREE.PerspectiveCamera) => {
      transformHandles.refresh();
      const mapGrid = presented?.submitted ? terrainViewport.mapGridView(terrainSurface.getBoundingClientRect()) : undefined;
      if (mapGrid?.rulers !== rulerSource) {
        gridLabels?.dispose();
        rulerSource = mapGrid?.rulers;
        gridLabels = rulerSource && new MapGridLabels(container, rulerSource);
      }
      if (mapGrid?.edges) gridLabels?.update(mapGrid.edges, mapGrid.cssWidth, mapGrid.cssHeight, mapGrid.project);
      else gridLabels?.hide();
      setMapGridInterval(presented ? mapGrid?.interval ?? null : mapGridRef.current?.interval ?? null);
      const labelLayer = labelLayerRef.current;
      if (!labelLayer) return;
      const terrain = mapRef.current?.terrain;
      const anchors = anchorsRef.current;
      let labelView: LabelView | undefined;
      if (viewport.current.settings.mode !== "rendered" && anchors.length && terrain &&
          viewport.current.terrains.get(terrain.request.objectId) === terrain) {
        labelView = presented?.submitted ? terrainViewport.labelView(terrain) : editorRef.current?.labelView(terrain, drawCamera);
      }
      labelLayer.style.display = labelView ? "" : "none";
      if (labelView) projectLabels(anchors, labelDivsRef.current, labelView, labelLayer.getBoundingClientRect());
    };

    const recordDisplay = (surface: HTMLCanvasElement | undefined, size: { width: number; height: number } | undefined,
      presented?: TerrainPresentation) => {
      lastTerrain = presented;
      const session = stateRef.current;
      displayed = surface && size && session ? { frame: viewport.current, orientation: camera.quaternion.toArray(), owner, surface,
        preference: preferenceRef.current, revision: ++revision, size, session } : undefined;
      if (displayed) displayedCamera.copy(camera, false);
      updateAnchors(presented, camera);
      if (pointer && hoverTimer === undefined) sampleHover();
    };

    const drawFrame = () => {
      // A display scale change can leave the CSS box unchanged.
      const dpr = window.devicePixelRatio;
      const layoutChanged = (resizePending || dpr !== observedDpr) && resize(dpr);
      if (layoutChanged && pointer && layoutBounds) {
        const [x, y] = pointer;
        if (x < layoutBounds.left || x >= layoutBounds.right || y < layoutBounds.top || y >= layoutBounds.bottom) clearHover();
      }
      const editor = editorRef.current;
      const runtime = runtimeRef.current;
      // The layout effect publishes the authored frame before the scene
      // effect applies its transforms. Never submit that new revision using
      // the previous editor matrices, including on Undo of a parent drag.
      if (runtime && runtime.syncedObjects !== viewport.current.objects) return;
      const lost = terrainViewport.lost();
      const moved = !transformHandles.active && editor?.update();
      const redrawSelection = runtime?.selectionNeedsRender;
      const compatibility = compatibilityRef.current;
      const redrawCompatibility = compatibility && compatibilitySelection !== selection.current;
      if (runtime) runtime.selectionNeedsRender = false;
      if (!dirty && !navigationChanged && !moved && !runtime?.needsRender && !lost && !redrawCompatibility) {
        if (!runtime && rejectedSelection !== selection.current) {
          rejectedSelection = terrainViewport.refreshSelection(selection.current) === false ? selection.current : undefined;
        }
        if (redrawSelection && displayed) editor?.present(lastPreviewError, displayedCamera);
        // CSS can remap the existing pixels without resizing or submitting a new buffer.
        if (layoutChanged && displayed) {
          updateAnchors(lastTerrain, displayedCamera);
          if (pointer && hoverTimer === undefined) sampleHover();
        }
        return;
      }
      dirty = false;
      rejectedSelection = undefined;
      if (runtime) runtime.needsRender = false;
      const next = view();
      terrainViewport.sync(next);
      const backend = terrainViewport.backend(next).backend;
      const needsEditor = backend === "three";
      // Retire the mounted editor before the next renderer acquires its surface.
      if (editor && !needsEditor) {
        interruptPresentation();
        editor.canvas.hidden = true;
        editorWantedRef.current = false;
        setEditorRequested(false);
        return;
      }
      if (compatibility && backend !== "compatibility") {
        interruptPresentation();
        compatibility.canvas.hidden = true;
        compatibilityWantedRef.current = false;
        setCompatibilityRequested(false);
        return;
      }
      if (displayed?.surface === terrainCanvas && backend !== "forge3d-web") interruptPresentation();
      viewport.setCamera(readCamera());
      if (navigationChanged) {
        navigationChanged = false;
        cameraMoved(flyModeRef.current ? FREE_VIEW_FOCUS_DISTANCE : camera.position.distanceTo(target));
      }
      // Rendered frames, still export and timeline recording share this camera.
      viewStore.cameraTransform = cameraTransform(camera);
      const quaternion = camera.quaternion.toArray();
      setQuaternion(previous => previous.some((value, index) => Math.abs(value - quaternion[index]) > 1e-4) ? quaternion : previous);
      const current = view();
      const choice = terrainViewport.prepare(current);
      const requestEditor = needsEditor && !choice.runtimePending;
      if (requestEditor !== editorWantedRef.current) {
        editorWantedRef.current = requestEditor;
        setEditorRequested(requestEditor);
      }
      const requestCompatibility = backend === "compatibility" && !choice.runtimePending;
      if (requestCompatibility !== compatibilityWantedRef.current) {
        if (requestCompatibility) stopOrbit();
        compatibilityWantedRef.current = requestCompatibility;
        setCompatibilityRequested(requestCompatibility);
      }
      if (needsEditor && !editor && !editorErrorRef.current) {
        terrainViewport.draw(current);
        return;
      }
      const previewError = preparePreviews(choice);
      if (backend === "compatibility") {
        let problem = previewError;
        let size: { width: number; height: number } | undefined;
        if (compatibility) {
          const inputs = view();
          try {
            const presented = compatibility.present({ ...inputs, environment: inputs.environment?.pixels });
            size = presented.size;
            compatibilityReadyRef.current = presented.ready;
            compatibilitySelection = inputs.selection;
            compatibilityErrorRef.current = undefined;
            problem ??= presented.problem;
          } catch (cause) {
            compatibility.canvas.hidden = true;
            compatibilityReadyRef.current = false;
            compatibilityErrorRef.current = viewportErrorReason(cause);
          }
          camera.updateMatrix();
        }
        terrainViewport.draw(view(), problem);
        recordDisplay(compatibility?.canvas, size);
        return;
      }
      const inputs = view();
      const presented = terrainViewport.draw(inputs, previewError);
      if (presented?.submitted === false && displayed?.surface === terrainCanvas && lastTerrain?.submitted &&
          !terrainCanvas.hidden && terrainViewport.owns(lastTerrain.owner) && sameProject(displayed.frame, inputs.frame)) {
        if (layoutChanged) updateAnchors(lastTerrain, displayedCamera);
        return;
      }
      // The standalone renderer consumes pose arrays. Refresh the pan basis
      // on submission, as three.js does when it renders the Field camera.
      if (!editor && presented?.submitted) camera.updateMatrix();
      editor?.present(previewError);
      lastPreviewError = previewError;
      const gl = runtime?.renderer.getContext();
      const size = presented?.submitted ? { width: presented.width, height: presented.height }
        : !presented && gl ? { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight } : undefined;
      recordDisplay(presented?.submitted ? terrainCanvas : editor?.canvas, size, presented);
    };
    // OrbitControls integrates its remaining damping on update, even while
    // disabled. Consume it before handing the current pose to another owner.
    const stopOrbit = () => {
      endDrag();
      freeCamera.clear();
      pressRef.current = null;
      const editor = editorRef.current;
      const orbit = editor?.runtime.orbit;
      if (!editor || !orbit) return;
      const { canvas } = editor;
      const eye = camera.position.clone(), pivot = target.clone(), rotation = camera.quaternion.clone();
      // Release OrbitControls' document listeners and pointer anchors as well
      // as its damping. Re-enabling input requires a new pointerdown.
      for (const id of orbitPointers) {
        if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      }
      orbitPointers.clear();
      if (!orbit.enabled) return;
      orbit.disconnect();
      orbit.connect(canvas);
      orbit.enabled = false;
      orbit.enableDamping = false;
      orbit.update();
      orbit.enableDamping = true;
      camera.position.copy(eye);
      target.copy(pivot);
      camera.quaternion.copy(rotation);
    };
    const interruptPresentation = () => {
      const previous = displayed;
      const pose = previous?.frame.camera;
      transformHandles.interrupt();
      editorRef.current?.interruptTransform();
      stopOrbit();
      lookPending = false;
      flyKeys.clear();
      if (previous && pose && previous.owner === owner && sameProject(previous.frame, viewport.current) &&
          (owner !== "camera" || previous.frame.objects === viewport.current.objects)) {
        freeCamera.setPose(pose.eye, "orbitTarget" in pose.aim ? pose.aim.orbitTarget : target.toArray(), previous.orientation);
        Object.assign(camera, { fov: pose.fovYDegrees, near: pose.near, far: pose.far });
        camera.updateProjectionMatrix();
        if (owner === "fly") flyAngles.setFromQuaternion(camera.quaternion, "YXZ");
      }
      navigationChanged = false;
      const orbit = runtimeRef.current?.orbit;
      if (orbit && owner === "orbit") {
        orbit.enabled = true;
        orbitAwaitingGesture.current = true;
      }
      clearHover();
      lastPick = displayed = lastTerrain = undefined;
      updateAnchors(undefined, camera);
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
            // OrbitControls.lookAt would level a rolled fly pose on an idle RAF.
            // Its next input event updates the camera and resumes normal damping.
            orbitAwaitingGesture.current = true;
          }
          saved = next === "camera"
            ? { eye: camera.position.clone(), orientation: camera.quaternion.clone(), target: target.clone() }
            : undefined;
          setProblem(current => current?.startsWith("Camera view") ? null : current);
          if (next === "fly") {
            flyAngles.setFromQuaternion(camera.quaternion, "YXZ");
          }
          const runtime = runtimeRef.current;
          if (runtime) runtime.orbit.enabled = next === "orbit" && !runtime.gizmo.dragging;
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
      snap(axis) {
        if (owner !== "orbit" || transformHandles.active || runtimeRef.current?.gizmo.dragging) return;
        stopOrbit();
        const offset = camera.position.clone().sub(target);
        const radius = offset.length();
        if (axis === "north") offset.set(0, offset.y, Math.hypot(offset.x, offset.z));
        else offset.set(axis === "x" ? radius : 0, axis === "y" ? radius : 0, axis === "z" ? radius : 0);
        camera.position.copy(target).add(offset);
        // At the pole choose map north as screen up, then resume Y-up orbit.
        camera.up.set(0, axis === "y" ? 0 : 1, axis === "y" ? -1 : 0);
        camera.lookAt(target);
        camera.up.set(0, 1, 0);
        if (runtimeRef.current) runtimeRef.current.orbit.enabled = true;
        navigationChanged = true;
        scheduleFrame();
        finishCameraMove();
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
        navigationChanged = true;
        invalidate();
      },
    };
    let lastTick = performance.now();
    const tick = (now: number) => {
      animation = undefined;
      const dt = THREE.MathUtils.clamp((now - lastTick) / 1000, 0, 0.1);
      lastTick = now;
      if (hostNavigates() && freeCamera.update()) navigationChanged = true;
      const finishLook = lookPending && !drag;
      if (lookPending) {
        camera.quaternion.setFromEuler(flyAngles);
        navigationChanged = true;
        lookPending = false;
      }
      if (owner === "fly" && flyKeys.size && !runtimeRef.current?.gizmo.dragging) {
        const speed = dt * (shiftHeld ? 14 : 5);
        const x = Number(flyKeys.has("d")) - Number(flyKeys.has("a"));
        const y = Number(flyKeys.has("e")) - Number(flyKeys.has("q"));
        const z = Number(flyKeys.has("s")) - Number(flyKeys.has("w"));
        if (x || y || z) {
          camera.position.addScaledVector(cameraAxis.set(x, 0, z).applyQuaternion(camera.quaternion), speed);
          camera.position.y += y * speed;
          navigationChanged = true;
        }
      }
      if (takeLens && navigationChanged) applyLens(takeLens);
      drawFrame();
      if (finishLook) finishCameraMove();
      if ((hostNavigates() && freeCamera.damping) || (owner === "fly" && flyKeys.size)) scheduleFrame();
    };
    if (import.meta.env.DEV) {
      Object.assign(window, { forge3dViewportDiagnostics: () => ({ terrainViewport, transformRig: transformHandles.diagnosticRig, runtime: runtimeRef.current,
        frame: viewport.current, nativeView: nativeRenderView(viewport.current), readCamera,
        lastPick: lastPick && sameProject(lastPick, viewport.current) ? lastPick : undefined,
        setOrbitPose: (eye: [number, number, number], aim: [number, number, number]) => {
          freeCamera.setPose(eye, aim);
          const orbit = runtimeRef.current?.orbit;
          if (orbit) {
            orbit.target.fromArray(aim);
            orbit.update();
          }
          invalidate();
        },
        queryTerrain: (x: number, z: number) => terrainViewport.queryTerrain(viewport.current, x, z) }) });
    }
    scheduleFrame();
    return () => {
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
      container.ownerDocument.removeEventListener("pointerup", releaseOrbitPointer, true);
      container.ownerDocument.removeEventListener("pointercancel", releaseOrbitPointer, true);
      container.ownerDocument.removeEventListener("pointermove", pointerMove, true);
      container.removeEventListener("pointerup", pointerUp);
      container.removeEventListener("pointercancel", pointerCancel);
      if (animation !== undefined) cancelAnimationFrame(animation);
      observer.disconnect();
      window.removeEventListener("resize", layoutChanged);
      resolution?.removeEventListener("change", scheduleFrame);
      window.clearInterval(dprMonitor);
      navigationRef.current = null;
      hostSyncRef.current = null;
      scheduleFrameRef.current = null;
      retryWebGpuRef.current = null;
      cameraRef.current = null;
      viewStore.resolve = null;
      viewStore.cameraTransform = null;
      gridLabels?.dispose();
      terrainViewport.dispose();
      previews.clear();
      terrainCache.current.clear();
      hdrRead.current = environmentRef.current = undefined;
      clearAssetCaches();
      for (const entry of textureCache.current.values()) retireTexture(entry);
      textureCache.current.clear();
      publishGroundScale(null);
      terrainSurface.remove();
      if (import.meta.env.DEV) Reflect.deleteProperty(window, "forge3dViewportDiagnostics");
    };
  }, []);

  useEffect(() => {
    if (!editorRequested) return;
    const container = containerRef.current;
    const camera = cameraRef.current;
    if (!container || !camera) return;
    let cancelled = false;
    void import("./threeEditor").then(module => {
      if (cancelled || !editorWantedRef.current) return;
      const editor = module.mountThreeEditor({
        container, camera, orbitTarget, viewport, mapGridRef, orbitAwaitingGesture,
        skyPixels: studioSkyRadiance(),
        orbitEnabled: () => !flyModeRef.current && !cameraViewRef.current,
        showMapGrid: () => mapGridOnRef.current,
        mapTerrainId: () => mapRef.current?.terrain.request.objectId,
        committedTransform: id => stateRef.current?.project.scene.objects.find(object => object.id === id)?.transform,
        interruptSelection: () => { pressRef.current = null; },
        commit: (id, transform) => { void actionsRef.current.apply({ type: "setTransform", id, transform }); },
        cameraMoved,
        cameraStopped: finishCameraMove,
        scheduleFrame: () => scheduleFrameRef.current?.(),
        onGpuNote: setGpuNote,
      });
      editorRef.current = { ...editor, module };
      runtimeRef.current = editor.runtime;
      if (viewport.current.dimensions) editor.resize(viewport.current.dimensions);
      editorErrorRef.current = undefined;
      setEditorAvailable(true);
      hostSyncRef.current?.();
    }).catch(cause => {
      if (cancelled) return;
      editorErrorRef.current = "WebGL unavailable · " + viewportErrorReason(cause);
      hostSyncRef.current?.();
    });
    return () => {
      cancelled = true;
      const editor = editorRef.current;
      editorRef.current = runtimeRef.current = null;
      editorErrorRef.current = undefined;
      editor?.dispose();
      if (hostSyncRef.current) {
        setEditorAvailable(false);
        setGpuNote(null);
        hostSyncRef.current();
      }
    };
  }, [editorRequested]);

  useEffect(() => {
    if (!compatibilityRequested) return;
    const container = containerRef.current;
    if (!container) return;
    let cancelled = false;
    void import("./compatibilityEditor").then(({ mountCompatibilityEditor }) => {
      if (cancelled || !compatibilityWantedRef.current) return;
      compatibilityRef.current = mountCompatibilityEditor({
        container, model: viewport, sky: studioSkyRadiance(),
        readPrimitive: compatibilityPrimitive,
        readModel: (source, node, signal) => readCompatibilityModel(source, readMesh, node, signal),
        readImage: readCompatibilityImage,
        readRamp: loadColormapStops,
        previewSun: sceneSun,
        worldMatrix(object, hierarchy) {
          const world = localMatrix(object);
          if (object.parent) world.premultiply(objectParentWorld(object.parent, hierarchy).matrix);
          return world.elements;
        },
        invalidate: () => hostSyncRef.current?.(),
      });
      compatibilityErrorRef.current = undefined;
      setCompatibilityAvailable(true);
      hostSyncRef.current?.();
    }).catch(cause => {
      if (cancelled || !compatibilityWantedRef.current) return;
      compatibilityErrorRef.current = viewportErrorReason(cause);
      hostSyncRef.current?.();
    });
    return () => {
      cancelled = true;
      compatibilityRef.current?.dispose();
      compatibilityRef.current = null;
      compatibilityReadyRef.current = false;
      compatibilityErrorRef.current = undefined;
      if (hostSyncRef.current) {
        setCompatibilityAvailable(false);
        hostSyncRef.current();
      }
    };
  }, [compatibilityRequested, loadColormapStops, readMesh, viewport]);

  // Project state → three.js scene. Runs on every edit; the map diff keeps it
  // to what actually changed.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const { runtime, module } = editor;
    const project = sceneProject;
    const frame = viewport.current;
    const { objects } = frame;
    // The viewport hillshade flag (shared for both call sites in this effect).
    const hillshade = project?.viewport.hillshade ?? true;
    if (!project) {
      for (const group of runtime.objects.values()) {
        module.disposeChildren(group);
        module.removeObjectGroup(runtime.scene, group);
      }
      runtime.objects.clear();
      runtime.gizmo.detach();
      for (const helper of runtime.helpers) {
        runtime.scene.remove(helper);
        helper.geometry.dispose();
        (helper.material as THREE.Material).dispose();
      }
      runtime.helpers = [];
      runtime.helperKey = "";
      runtime.syncedObjects = objects;
      runtime.needsRender = true;
      return;
    }

    const frameObjects = new Map(objects.map(object => [object.id, object]));
    const live = new Map(project.scene.objects.map((object) => [object.id, object]));
    for (const [id, group] of runtime.objects) {
      if (live.has(id)) continue;
      // Invalidates any build still in flight for this group.
      group.userData.signature = null;
      module.disposeChildren(group);
      module.removeObjectGroup(runtime.scene, group);
      runtime.objects.delete(id);
    }

    for (const object of project.scene.objects) {
      let group = runtime.objects.get(object.id);
      if (!group) {
        group = new THREE.Group();
        group.userData.studioId = object.id;
        runtime.scene.add(group);
        runtime.objects.set(object.id, group);
      }
      const frameObject = frameObjects.get(object.id);
      group.visible = !!frameObject?.visible;
      const parented = object.kind.type === "camera" || object.kind.type === "light" ||
        (object.kind.type === "mesh" && object.kind.source.type === "primitive");
      const parentMatrix = frameObject?.visible && frameObject.parent && parented
        ? objectParentWorld(frameObject.parent, frameObjects).matrix : undefined;
      if (parentMatrix) {
        if (group.parent === runtime.scene) {
          const placement = new THREE.Group();
          placement.matrixAutoUpdate = false;
          runtime.scene.add(placement);
          placement.add(group);
        }
        group.parent!.matrix.copy(parentMatrix);
        group.parent!.matrixWorldNeedsUpdate = true;
      } else if (group.parent !== runtime.scene) {
        module.removeObjectGroup(runtime.scene, group);
        runtime.scene.add(group);
      }
      module.applyTransform(group, object.transform);

      // The preview's elevation ramp: the engine's own LUT, sampled by the
      // shell and applied to the mesh, so Material shows the map without a
      // Rendered frame.
      // The preview follows the map's stack: the topmost visible ramp is the
      // one the map shows.
      const ramp = object.kind.type === "terrain" ? frame.settings.elevationRamp : null;
      const rampName = ramp?.colormap ?? "";
      const rampStrength = ramp?.strength ?? 1;
      const rampKey = ramp ? JSON.stringify(ramp) : "";
      const sunVision = sunVisionKey(project);
      const terrainAssetId = object.kind.type === "terrain" ? object.kind.asset : null;
      const terrainAsset = terrainAssetId ? project.assets.find(entry => entry.id === terrainAssetId) : undefined;
      const terrain = viewport.current.terrains.get(object.id);
      const resolution = terrain?.request.resolution ?? 0;
      const imagery = terrainAssetId ? frame.settings.imagery : null;
      const signature = JSON.stringify([frame.projectId, frame.projectGeneration, object.id,
        contentSignature(object, resolution, rampKey, imagery, sunVision, frameObject?.terrainRevision ?? null),
        frameObject?.meshRevision, frameObject?.textureRevision]);
      if (group.userData.signature !== signature || group.userData.terrain !== terrain) {
        group.userData.signature = signature;
        group.userData.terrain = terrain;
        module.disposeChildren(group);
      } else {
        // Rebuilt content keeps its geometry; a mode switch (or a material
        // edit) only changes how it is shaded.
        module.applyShading(runtime, object, viewportModeRef.current, hillshade);
        continue;
      }

      const build = {};
      group.userData.build = build;
      const current = () => sameProject(frame, viewport.current) && runtimeRef.current === runtime &&
        runtime.objects.get(object.id) === group && group.userData.build === build;
      if (object.kind.type === "mesh") {
        const meshKind = object.kind;
        const source = meshKind.source;
        if (source.type === "primitive") {
          const built = module.buildPrimitive(source.primitive, meshKind.material);
          group.add(built);
          const textureAsset = meshKind.material.texture
            ? project.assets.find((entry) => entry.id === meshKind.material.texture)
            : undefined;
          if (textureAsset && frameObject?.textureRevision && built instanceof THREE.Mesh) {
            loadTexture(assetSource(frame, textureAsset, frameObject.textureRevision), false)
              .then((texture) => {
                if (!current()) return;
                const material = built.userData.studioMaterial as THREE.MeshStandardMaterial;
                material.map = texture;
                material.needsUpdate = true;
                runtime.needsRender = true;
              })
              .catch(() => undefined);
          }
        } else {
          const asset = project.assets.find((entry) => entry.id === source.asset);
          if (!asset || !frameObject?.meshRevision) {
            setProblem(
              `Object "${object.name}" references a missing asset — relink it in the Assets panel.`,
            );
            continue;
          }
          group.add(module.buildLoadingPlaceholder());
          loadAssetScene(assetSource(frame, asset, frameObject.meshRevision), readMesh, source.node)
            .then(({ root, release }) => {
              if (!current()) {
                release();
                return;
              }
              module.disposeChildren(group);
              group.userData.releaseAsset = release;
              group.add(root);
              // glTF materials are the Material preview's albedo; Solid draws
              // the same geometry as clay.
              module.setSolidShading(root, viewportModeRef.current === "solid");
              setProblem(null);
              runtime.needsRender = true;
            })
            .catch((cause) => {
              if (!current()) return;
              setProblem(
                `Could not load ${asset.name}: ${cause instanceof Error ? cause.message : cause}`,
              );
            });
        }
      } else if (object.kind.type === "terrain") {
        if (!terrain) {
          if (object.visible && terrainAsset) group.add(module.buildLoadingPlaceholder());
          continue;
        }
        const { preview } = terrain;
        const terrainCurrent = () => current() && viewport.current.terrains.get(object.id) === terrain && viewport.isCurrent(terrain.request);
        const rampData = rampName ? loadColormapStops(rampName).then(stops => ({ stops, strength: rampStrength }))
          : Promise.resolve(null);
        void rampData.then(ramp => {
            if (!terrainCurrent()) return;
            module.disposeChildren(group);
            const mesh = module.buildTerrainMesh(
              terrain,
              ramp,
              hillshade,
              sunVisionConfig(project),
            );
            group.add(mesh);
            setProblem(null);
            mapGridRef.current?.dispose();
            mapGridRef.current = null;
            const gridHost = containerRef.current;
            const mapFrame = terrainMapFrame(preview);
            if (gridHost && mapFrame) {
              const handle = module.buildMapGrid(mesh, mapFrame, gridHost, preview.spanMetresPerUnit ?? 1);
              handle.setVisible(
                mapGridOnRef.current && viewportModeRef.current !== "rendered",
              );
              mapGridRef.current = handle;
            }
            module.applyTerrainShading(mesh, viewportModeRef.current === "solid", stateRef.current?.project.viewport.hillshade ?? true);
            runtime.needsRender = true;
            // The drape is the terrain's albedo: Material shows it, Solid
            // stays clay. The shell decodes the raster; a scene without an
            // overlay stays clay in both.
            if (imagery) {
              loadTexture(assetSource(frame, imagery.asset, imagery.revision), true)
                .then((texture) => {
                  if (!terrainCurrent()) return;
                  mesh.userData.drape = texture;
                  module.applyTerrainShading(mesh, viewportModeRef.current === "solid", stateRef.current?.project.viewport.hillshade ?? true);
                  runtime.needsRender = true;
                })
                .catch((cause) => {
                  if (!terrainCurrent()) return;
                  setProblem(
                    `Could not drape ${imagery.asset.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
                  );
                });
            }
          })
          .catch((cause) => {
            if (!terrainCurrent()) return;
            setProblem(
              `Could not build terrain preview: ${viewportErrorReason(cause)}`,
            );
          });
      } else if (object.kind.type === "camera") {
        group.add(buildCameraGizmo(object.kind));
      } else {
        group.add(buildLightGizmo(object.kind));
      }
      module.applyShading(runtime, object, viewportModeRef.current, hillshade);
    }

    // The scene's directional light drives the actual lighting.
    const solidView = viewportModeRef.current === "solid";
    // One derived rig for the preview and (via the same project) the engine.
    // `lighting.ts` is the single place these numbers come from; the shared
    // fixture test keeps it honest against the renderer payload.
    const rig = lightingRig(project);
    if (rig.sun) {
      const [dx, dy, dz] = rig.sun.direction;
      // Far enough out that the shadow camera encloses the terrain.
      runtime.sun.position.set(-dx * 20, -dy * 20, -dz * 20);
      // The engine multiplies `sun_color * intensity` in linear radiance
      // (`u_shading.light_params`). Matching that means no sRGB conversion
      // here and no intensity fudge: the preview and the still then evaluate
      // the same `albedo/pi * sun * n.l` term.
      const [r, g, b] = rig.sun.color;
      runtime.sun.color.setRGB(r, g, b, THREE.LinearSRGBColorSpace);
      runtime.sun.intensity = rig.sun.intensity;
    } else {
      runtime.sun.position.set(6, 9, 4);
      runtime.sun.color.setRGB(1, 1, 1);
      runtime.sun.intensity = 3;
    }

    // One rig for every mode: the scene sun plus the project environment (or
    // the built-in sky). Solid renders the same light on clay; Material on the
    // albedo drape; Rendered is the engine frame, which uses this same sun,
    // environment and exposure.
    module.applyEnvironment(
      runtime,
      solidView ? "solid" : "material",
      project.render.iblIntensity,
      project.render.environmentBackgroundIntensity,
    );
    // One exposure for every mode — the project's, applied by the engine in
    // Rendered; the preview now agrees instead of running 0.95 against the
    // engine's 1.35.
    runtime.renderer.toneMappingExposure = rig.exposure;
    module.applyShadowRig(runtime, rig);

    runtime.syncedObjects = objects;
    runtime.needsRender = true;
  }, [assetGenerations, editorAvailable, loadColormapStops, loadTexture, projectGeneration,
    readMesh, previewVersion, sceneProject, viewport, cameraView, visibility, terrainCompatibility]);

  useEffect(() => {
    const runtime = runtimeRef.current;
    scheduleFrameRef.current?.();
    if (!runtime || !project) return;
    const activeCameraId = viewportCameraObject(project.scene)?.id;
    // Selection boxes follow their objects every tick (playback moves them at
    // the timeline's rate), so only rebuild them when the selection or the
    // camera view changes.
    const helperKey = `${project.selection.join(",")}|${cameraView ? activeCameraId ?? "" : ""}`;
    if (runtime.helperKey === helperKey) {
      for (const helper of runtime.helpers) {
        helper.visible = helper.object.visible;
        helper.update();
      }
    } else {
      runtime.helperKey = helperKey;
      for (const helper of runtime.helpers) {
        runtime.scene.remove(helper);
        helper.geometry.dispose();
        (helper.material as THREE.Material).dispose();
      }
      runtime.helpers = [];
      for (const id of project.selection) {
        const group = runtime.objects.get(id);
        if (!group) continue;
        // The box around the camera we are looking through is drawn from inside
        // itself and reads as stray lines across the view.
        if (cameraView && id === activeCameraId) continue;
        const helper = new THREE.BoxHelper(group, ACCENT);
        helper.visible = group.visible;
        runtime.scene.add(helper);
        runtime.helpers.push(helper);
      }
    }

    const single =
      project.selection.length === 1
        ? project.scene.objects.find((object) => object.id === project.selection[0])
        : undefined;
    // Terrain carries a measured georeferenced footprint: no gizmo (and the
    // SetTransform command rejects it anyway) — moving it would only desync
    // the Solid view from the renderer, which always draws the DEM centred.
    const editable =
      single && !single.locked && runtime.objects.get(single.id)?.visible && single.kind.type !== "terrain"
        ? runtime.objects.get(single.id)
        : undefined;
    if (tool === "select" || flyMode || !editable) {
      runtime.gizmo.detach();
    } else {
      runtime.gizmo.setMode(tool === "move" ? "translate" : tool === "rotate" ? "rotate" : "scale");
      runtime.gizmo.setSpace(space);
      if (runtime.gizmo.object !== editable) runtime.gizmo.attach(editable);
    }
    runtime.selectionNeedsRender = true;
  }, [cameraView, editorAvailable, flyMode, project, previewVersion, space, tool]);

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
    const runtime = runtimeRef.current;
    const module = editorRef.current?.module;
    const host = hostSyncRef.current;
    const container = containerRef.current;
    if (!container) return;
    let cancelled = false;
    setMapProblem(null);
    mapRef.current = undefined;
    hostSyncRef.current?.();
    if (runtime) {
      module?.disposeOverlayObjects(runtime.overlay);
      runtime.overlay.visible = viewportModeRef.current !== "rendered";
      runtime.lineMaterials = [];
      runtime.needsRender = true;
    }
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
    const current = () => !cancelled && host === hostSyncRef.current && runtime === runtimeRef.current &&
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
            if (runtime) module?.addEditorStrokes(runtime, container, strokes, layers.length);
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
          if (runtime) {
            const mesh = module?.buildPolygonMesh(parts, colour);
            if (mesh) runtime.overlay.add(mesh);
          }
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
      if (runtime) runtime.needsRender = true;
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
    projectGeneration, strokeCache, polygonCache, viewport, editorAvailable]);

  const environmentProjectId = sceneProject?.id;
  const environmentAsset = sceneProject?.assets.find(asset => asset.id === sceneProject.render.environment);
  const environmentPath = environmentAsset?.path;
  const environmentRevision = environmentAsset && assetRevision(environmentAsset, assetGenerations.get(environmentAsset.id));
  useEffect(() => {
    const editor = editorRef.current;
    const runtime = editor?.runtime ?? null;
    const host = hostSyncRef.current;
    let cancelled = false;
    let editorEnvironment: EditorEnvironment | undefined;
    let loaded: ViewportEnvironment | undefined;
    const apply = () => {
      if (runtime) {
        runtime.environment = editorEnvironment?.target.texture ?? runtime.studioEnvironment;
        runtime.environmentBackground = editorEnvironment?.background ?? null;
        const settings = stateRef.current?.project.render;
        editor?.module.applyEnvironment(runtime, viewportModeRef.current === "solid" ? "solid" : "material",
          settings?.iblIntensity ?? 1, settings?.environmentBackgroundIntensity ?? 1);
        runtime.needsRender = true;
      }
      host?.();
    };
    apply();
    setProblem(current => current?.startsWith("Could not load HDRI") ? null : current);
    if (!environmentAsset || !environmentPath || !environmentRevision || !environmentProjectId) return;

    const source = assetSource({ projectId: environmentProjectId, projectGeneration }, environmentAsset, environmentRevision);
    const current = () => {
      const frame = viewport.current;
      return !cancelled && host === hostSyncRef.current && runtime === runtimeRef.current && sameProject(frame, source) &&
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
      try {
        if (runtime?.pmrem) {
          editorEnvironment = editor?.module.makeEditorEnvironment(pixels, runtime.pmrem);
          runtime.glProbed = false;
        }
      } finally {
        apply();
      }
    }).catch(cause => {
      if (current()) setProblem(`Could not load HDRI ${environmentPath}: ${cause instanceof Error ? cause.message : cause}`);
    });
    return () => {
      cancelled = true;
      if (environmentRef.current === loaded) environmentRef.current = undefined;
      editorEnvironment?.background.dispose();
      editorEnvironment?.target.dispose();
    };
  }, [editorAvailable, environmentPath, environmentRevision, environmentProjectId, projectGeneration, viewport]);

  // Update the host in the same commit as the evaluated scene. On the first
  // mount the host and optional editor are constructed by passive effects.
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
    const camera = cameraRef.current;
    const project = stateRef.current?.project;
    if (!camera || !project) return;
    const active = viewportCameraObject(project.scene);
    if (active?.kind.type !== "camera") {
      setProblem("There is no camera object to receive this view — add one from Add.");
      return;
    }
    const hierarchy = new Map(viewport.current.objects.map(o => [o.id, o]));
    const parent = active.parent ? objectParentWorld(active.parent, hierarchy) : undefined;
    const scale = active.transform.scale;
    if (parent?.singular || (parent && !worldXAxis(parent.matrix)) || !scale.y || !scale.z) {
      setProblem("Camera capture needs a parent transform and camera axes with nonzero scale.");
      return;
    }
    const inverse = parent?.matrix.invert() ?? new THREE.Matrix4();
    const position = camera.position.clone().applyMatrix4(inverse);
    const forward = camera.getWorldDirection(new THREE.Vector3()).transformDirection(inverse).multiplyScalar(Math.sign(scale.z));
    const up = new THREE.Vector3(0,1,0).applyQuaternion(camera.quaternion).transformDirection(inverse).multiplyScalar(Math.sign(scale.y));
    const angles = new THREE.Euler().setFromRotationMatrix(new THREE.Matrix4().lookAt(new THREE.Vector3(), forward, up), "ZYX");
    const transform = { translation: {x:position.x,y:position.y,z:position.z}, scale,
      rotationDeg:{x:angles.x / DEG,y:angles.y / DEG,z:angles.z / DEG} };
    await actionsRef.current.apply({
      type: "setTransform",
      id: active.id,
      transform,
    });
    await actionsRef.current.apply({ type: "setActiveCamera", id: active.id });
    // Numpad 1 should also put the viewport into camera mode — unless fly mode
    // owns the camera.
    if (!flyModeRef.current) setCameraView(true);
    setProblem(null);
    actionsRef.current.notify(`Camera "${active.name}" set from this view`);
  }, [setCameraView]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.repeat && !isEditable(event.target) && (event.key === "End" || event.code === "Numpad1")) {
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
    <div className="viewport" ref={containerRef}>
      <div ref={labelLayerRef} className="viewport-cartography" hidden={mode === "rendered"} aria-hidden="true" />
      <div className="world-x-handle" hidden>
        <button className="world-x-grip" type="button" ref={xGripRef} aria-label="Move along world X"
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
        onFitScene={compatibilityAvailable ? () => navigationRef.current?.fit() : undefined}
        onRender={() => {
          const target = requestSizeRef.current();
          void actions.renderViewport(target.width, target.height, "preview");
        }}
      />
      {terrainKind ? (
        <div className="viewport-instruments">
          <NorthArrow
            quaternion={quaternion}
            onNorth={() => navigationRef.current?.snap("north")}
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
                <dd>
                  {cursorElevation === null
                    ? "—"
                    : `${Math.round(cursorElevation).toLocaleString("en-US")} m`}
                </dd>
              </div>
            )}
          </dl>
          {!renderedMode && mapGridInterval !== null && (
            <button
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
        <AxisGizmo quaternion={quaternion} onPick={axis => navigationRef.current?.snap(axis)} />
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
        {(compatibilityAvailable || editorAvailable || tool === "select") && <span className="viewport-hint">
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
        {gpuNote && <span className="viewport-gpu-note">{gpuNote}</span>}
      </div>
      {(backendProblem || problem || mapProblem) && !renderedMode && <div className="viewport-problem">{backendProblem ?? problem ?? mapProblem}</div>}
      {renderedMode && render.error && (
        <div className="viewport-problem">{render.error}</div>
      )}
    </div>
  );
}
