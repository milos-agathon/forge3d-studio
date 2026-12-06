import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import type { RgbeImage } from "@forge3d/web";
import type { Material, Primitive, SceneObject, Transform, ViewportMode } from "../bridge/types";
import { editorDepthWinner, editorPrimitiveVisible, editorRasterDepths } from "./editorDepthWinner";
import { pickEditor } from "./editorPicking";
import type { Pixel, StudioHit } from "./viewportPicking";
import { backdropPixels } from "./environmentBackdrop";
import { objectParentWorld, studioUnitsPerGroundUnit, terrainGroundSpan, terrainVertexRelief } from "./forge3dWebMapping";
import { sceneSun, type LightingRig } from "./lighting";
import { GRID_OPACITY, MODELLING_GRID_CENTRE, MODELLING_GRID_DIVISIONS, MODELLING_GRID_LINE, MODELLING_GRID_SIZE } from "./mapGrid";
import type { MapGridHandle } from "./mapGridLayer";
import type { MapStrokeLayer } from "./mapStrokes";
import { primitiveGeometry } from "./viewportGeometry";
import { modellingGridVisible, type ViewportDimensions, type ViewportFrame, type ViewportModel, type ViewportTerrain } from "./viewportState";
import { bakeSunVisibility, visibilityBytesToRgba } from "./sunVisibility";
import { hillshadePixels } from "./hillshade";
import { rampColor } from "./colormap";
import { TERRAIN_VIEW_SIZE } from "./viewMath";

export { buildMapGrid } from "./mapGridLayer";
export { buildPolygonMesh } from "./polygonMesh";

const DEG = Math.PI / 180;
const GPU_STEP_WITHOUT_SUN_SHADOWS = 3;
const CLAY_COLOUR = 0x8a949a;
const SOLID_BACKGROUND = 0x0e1113;
const MATERIAL_BACKGROUND = 0x14181b;
const SOLID_BG = new THREE.Color(SOLID_BACKGROUND);
const MATERIAL_BG = new THREE.Color(MATERIAL_BACKGROUND);

export interface EditorEnvironment {
  background: THREE.Texture;
  target: THREE.WebGLRenderTarget;
}

export interface Runtime {
  pointSizeRange: Float32Array;
  maxLineWidth: number;
  depthBits: number;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Cartography lines (vector, graticule) draped on the terrain; cleared and rebuilt per stack change. */
  overlay: THREE.Group;
  /** Line materials, whose resolution follows the canvas size in pixels. */
  lineMaterials: LineMaterial[];
  /** The shadow rig values the renderer is currently configured with. */
  shadowKey: string;
  orbit: OrbitControls;
  gizmo: TransformControls;
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  grid: THREE.GridHelper;
  objects: Map<string, THREE.Group>;
  syncedObjects?: ViewportFrame["objects"];
  helpers: THREE.BoxHelper[];
  /** Selection + camera-view identity the current helpers were built for. */
  helperKey: string;
  /** Built-in sky gradient, used until a project HDRI replaces it. */
  studioEnvironment: THREE.Texture | null;
  /** Environment lighting the scene right now (PMREM output). */
  environment: THREE.Texture | null;
  /** HDRI source texture for the Material background, when one is loaded. */
  environmentBackground: THREE.Texture | null;
  pmrem: THREE.PMREMGenerator | null;
  /** GPU capability probe: 0 = full quality, 1 = hard shadows, 2 = no IBL,
   *  3 = no shadows. Raised one step at a time when `gl.getError()` reports a
   *  rejected draw (WebKit/ANGLE rejects three's shadow depth textures or
   *  half-float filtering). */
  glStep: number;
  /** False until the probe has seen a clean frame after the last downgrade. */
  glProbed: boolean;
  /** Editor changes wake the host frame. The host clears this before drawing. */
  needsRender: boolean;
  selectionNeedsRender: boolean;
}

/** Per-mesh shading state: what the built content looks like, and its clay. */
interface ShadingRecord {
  studioMaterial?: THREE.Material | THREE.Material[];
  clayMaterial?: THREE.Material | THREE.Material[];
  /** Terrain only: decoded albedo drape. */
  drape?: THREE.Texture | null;
  /** Terrain only: the mesh carries per-vertex elevation-ramp colours. */
  ramp?: boolean;
  /** Terrain only: the baked hillshade texture (grey multiplier, below). */
  hillshade?: THREE.Texture | null;
  sunVisibility?: THREE.Texture | null;
}

export function makeEditorEnvironment(pixels: RgbeImage, pmrem: THREE.PMREMGenerator): EditorEnvironment {
  const { width, height } = pixels;
  const { data } = backdropPixels(pixels);
  const source = new THREE.DataTexture(
    Uint16Array.from(pixels.data, THREE.DataUtils.toHalfFloat),
    width, height, THREE.RGBAFormat, THREE.HalfFloatType,
  );
  source.mapping = THREE.EquirectangularReflectionMapping;
  source.colorSpace = THREE.LinearSRGBColorSpace;
  source.minFilter = THREE.LinearFilter;
  source.magFilter = THREE.LinearFilter;
  source.generateMipmaps = false;
  source.flipY = true;
  source.needsUpdate = true;
  let target: THREE.WebGLRenderTarget;
  try {
    target = pmrem.fromEquirectangular(source);
  } finally {
    source.dispose();
  }
  const background = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  background.mapping = THREE.EquirectangularReflectionMapping;
  background.colorSpace = THREE.LinearSRGBColorSpace;
  background.minFilter = THREE.LinearFilter;
  background.magFilter = THREE.LinearFilter;
  background.generateMipmaps = false;
  background.flipY = true;
  background.needsUpdate = true;
  return { background, target };
}

function clayMaterial(side: THREE.Side = THREE.FrontSide): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: CLAY_COLOUR,
    roughness: 0.62,
    metalness: 0.0,
    side,
  });
}

export function buildPrimitive(primitive: Primitive, material?: Material): THREE.Object3D {
  const geometry = primitiveGeometry(primitive);
  const side = primitive.type === "plane" ? THREE.DoubleSide : THREE.FrontSide;
  const standard = new THREE.MeshStandardMaterial({
    color: material
      ? new THREE.Color(material.baseColor[0], material.baseColor[1], material.baseColor[2])
      : CLAY_COLOUR,
    roughness: material?.roughness ?? 0.62,
    metalness: material?.metallic ?? 0.04,
    side,
  });
  const mesh = new THREE.Mesh(geometry, standard);
  // Both materials live on the mesh: Solid swaps in the clay, Material swaps
  // the authored material back. Neither is rebuilt when the mode changes.
  mesh.userData.owned = true;
  mesh.userData.studioMaterial = standard;
  mesh.userData.clayMaterial = clayMaterial(side);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/**
 * Swap a subtree between its authored materials and Solid's clay.
 *
 * Imported glTF scenes share materials with the asset cache, so the original
 * is only referenced (never disposed) and restored verbatim. Terrain has its
 * own drape-aware path ([`applyTerrainShading`]).
 */
export function setSolidShading(root: THREE.Object3D, solid: boolean): void {
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!(mesh as { isMesh?: boolean }).isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const record = node.userData as ShadingRecord;
    if (!record.studioMaterial || !record.clayMaterial) {
      record.studioMaterial = mesh.material;
      record.clayMaterial = clayMaterial(THREE.DoubleSide);
    }
    mesh.material = solid ? record.clayMaterial : record.studioMaterial;
  });
}

/** Solid is clay; Material shows the albedo drape (or clay without one).
 *
 * The drape is drawn opaque. It used to inherit the overlay's strength as
 * material opacity, which made the terrain 82% opaque and blended it with the
 * dark backdrop — the preview then read darker than the same frame from the
 * engine, which composites the overlay onto a lit material instead. Neither the
 * sun nor the exposure may change with a slider, so the preview keeps the
 * surface opaque; the still honours the opacity in its overlay pass.
 */
export function applyTerrainShading(mesh: THREE.Mesh, solid: boolean, hillshade: boolean): void {
  const material = mesh.material as THREE.MeshStandardMaterial;
  const { drape = null, ramp = false, hillshade: hillshadeMap = null } = mesh.userData as ShadingRecord;
  // Material shows the cartography: a draped raster when one is attached,
  // otherwise the elevation ramp when a colormap is chosen. Solid is clay.
  // Hillshade rides on top unless a raster drape is already there.
  const draped = !solid && drape !== null;
  const ramped = !solid && !draped && ramp;
  const map = draped ? drape : hillshade ? hillshadeMap : null;
  const colour = draped || ramped ? 0xffffff : CLAY_COLOUR;
  // Playback re-applies shading on every snapshot; only touch the material
  // when the mode (or the drape/ramp) actually changed, so `needsUpdate` does
  // not rebuild the program every frame.
  let changed = false;
  if (material.map !== map) {
    material.map = map;
    changed = true;
  }
  if (material.vertexColors !== ramped) {
    material.vertexColors = ramped;
    changed = true;
  }
  if (material.color.getHex() !== colour) {
    material.color.setHex(colour);
    changed = true;
  }
  if (material.transparent) {
    material.transparent = false;
    changed = true;
  }
  if (material.opacity !== 1) {
    material.opacity = 1;
    changed = true;
  }
  if (changed) material.needsUpdate = true;
}

/** Re-apply the mode's shading to one object's built content. */
export function applyShading(
  runtime: Runtime,
  object: SceneObject,
  mode: ViewportMode,
  hillshade: boolean,
): void {
  const group = runtime.objects.get(object.id);
  if (!group) return;
  const solid = mode === "solid";
  if (object.kind.type === "terrain") {
    for (const child of group.children) {
      if (child instanceof THREE.Mesh) applyTerrainShading(child, solid, hillshade);
    }
    return;
  }
  if (object.kind.type === "mesh") setSolidShading(group, solid);
}

/**
 * Environment lighting and backdrop for the current mode.
 *
 * Solid stays neutral: no IBL and no HDRI sky (the clay view is for shape).
 * Material uses the project HDRI — including as the background, like Blender's
 * Material preview — or the built-in studio sky. The project's IBL intensity
 * scales the light; the fallback is additionally dimmed so it reads as fill.
 */
function recompileMaterials(runtime: Runtime): void {
  for (const group of runtime.objects.values()) {
    group.traverse((node) => {
      const mesh = node as THREE.Mesh;
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(material)) material.forEach((entry) => (entry.needsUpdate = true));
      else if (material) material.needsUpdate = true;
    });
  }
}

/**
 * The GPU rejected a draw: three's shadow depth texture with a comparison
 * sampler, or half-float filtering (WebKit/ANGLE). Degrade one step at a time
 * and say so in the viewport instead of spamming INVALID_OPERATION forever.
 * Returns the note to show.
 */
function applyGpuStep(runtime: Runtime): string {
  runtime.glStep += 1;
  const step = runtime.glStep;
  if (step >= 1) {
    runtime.renderer.shadowMap.type = THREE.BasicShadowMap;
    recompileMaterials(runtime);
  }
  if (step >= 2) {
    // Keep the 8-bit backdrop; drop only the IBL, which needs the half-float
    // PMREM output the platform cannot sample. Every mode now needs the same
    // fallback fill the engine's environment would have provided.
    runtime.environment = null;
    runtime.scene.environment = null;
    runtime.hemi.intensity = 0.25;
  }
  if (step >= GPU_STEP_WITHOUT_SUN_SHADOWS) {
    runtime.sun.castShadow = false;
    for (const group of runtime.objects.values()) {
      group.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (mesh.isMesh) mesh.castShadow = false;
      });
    }
  }
  return step === 1
    ? "GPU limit: hard shadows"
    : step === 2
      ? "GPU limit: no image-based lighting"
      : "GPU limit: shadows off";
}

/**
 * Environment lighting and backdrop for the current mode.
 *
 * Lighting is identical in every mode: one sun, one environment. Solid and
 * Material differ only in the surface they show (clay vs. albedo) and in the
 * backdrop (neutral vs. the project HDRI). The project's IBL intensity scales
 * the environment exactly as it scales the engine's.
 */
export function applyEnvironment(
  runtime: Runtime,
  mode: "solid" | "material",
  iblIntensity: number,
  backgroundIntensity: number,
): void {
  const solid = mode === "solid";
  const noIbl = runtime.glStep >= 2;
  runtime.scene.environment = noIbl ? null : runtime.environment;
  runtime.scene.environmentIntensity = noIbl ? 0 : iblIntensity;
  // The engine applies no ambient beyond the environment image, so neither does
  // the preview. Only a device that cannot sample the environment (glStep 2)
  // gets the fallback fill, and then every mode gets it.
  runtime.hemi.intensity = noIbl ? 0.25 : 0;
  const backdrop = runtime.environmentBackground;
  if (solid || !backdrop || backgroundIntensity <= 0.001) {
    // Solid stays neutral; 0 on the slider hides the HDRI and leaves the
    // neutral studio backdrop rather than fading to black.
    runtime.scene.background = solid ? SOLID_BG : MATERIAL_BG;
    runtime.scene.backgroundIntensity = 1;
  } else {
    runtime.scene.background = backdrop;
    runtime.scene.backgroundIntensity = backgroundIntensity;
  }
}

/**
 * Apply the project's shadow settings to the directional light.
 *
 * The still renders with the project's shadow filter and map size
 * (`renderer_config.shadows`: `shadowTechnique`, `shadowResolution`,
 * `slope_scale_bias` 1e-04, `normal_bias` 1e-05). The preview honours the
 * filter and the map size: `pcf` keeps three's PCF, `pcss` maps to
 * PCFSoftShadowMap (three has no blocker search — this is the softer PCF
 * variant, not the engine's PCSS). The slope bias maps to a depth bias of
 * the same magnitude, with a world-space normal bias so the 12-unit viewer
 * does not acne at grazing light.
 *
 * The engine's ray-marched sun visibility has no equivalent in three.js:
 * a ridge cannot shadow the ground behind it here. That gap is documented,
 * not worked around.
 */
export function applyShadowRig(runtime: Runtime, rig: LightingRig): void {
  const enabled = rig.shadows.enabled && runtime.glStep < GPU_STEP_WITHOUT_SUN_SHADOWS;
  const key = `${enabled ? 1 : 0}|${rig.shadows.technique}|${rig.shadows.resolution}`;
  runtime.sun.castShadow = enabled;
  if (runtime.shadowKey === key) return;
  runtime.shadowKey = key;
  const size = Math.max(256, Math.min(8192, Math.round(rig.shadows.resolution)));
  if (runtime.sun.shadow.mapSize.x !== size) {
    runtime.sun.shadow.mapSize.set(size, size);
    // A map of a different size never reallocates on its own: free it and
    // the next frame builds one at the new size.
    if (runtime.sun.shadow.map) {
      runtime.sun.shadow.map.dispose();
      runtime.sun.shadow.map = null;
    }
  }
  // The still's slope_scale_bias is a slope-proportional depth offset; at
  // the viewer's scale the same magnitude is applied uniformly.
  runtime.sun.shadow.bias = -1.0e-4;
  runtime.sun.shadow.normalBias = 0.05;
  const type =
    rig.shadows.technique === "pcss" ? THREE.PCFSoftShadowMap : THREE.PCFShadowMap;
  if (runtime.renderer.shadowMap.type !== type) {
    runtime.renderer.shadowMap.type = type;
    // three bakes the PCF strides into the material programs; a type change
    // without a recompile keeps stale samplers.
    recompileMaterials(runtime);
  }
}

/**
 * A displaced grid from a sampled DEM.
 *
 * The Studio viewport is a preview: this is real elevation data at reduced
 * resolution, scaled so the scene fits the viewport. Forge3D still receives the
 * original GeoTIFF and renders the full-resolution surface.
 *
 * The surface is neutral clay here. Elevation shading used to double as a fake
 * albedo ramp; Solid must show no colour at all, and Material supplies the real
 * drape ([`applyTerrainShading`]).
 */
/**
 * Hillshade: a greyscale relief map baked from the DEM's slope/aspect against
 * a fixed sun azimuth/altitude (matches QGIS: 315° azimuth, 45° altitude, ½ past). Keyed to
 * the grid's metric resolution, not the preview's world scale. Tracks the
 * terrain data, not the camera, so it composes with any view direction.
 */
function bakeHillshade(preview: ViewportTerrain["preview"]): THREE.DataTexture {
  const { resolution } = preview;
  const data = hillshadePixels(preview);
  const texture = new THREE.DataTexture(
    data,
    resolution,
    resolution,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  texture.flipY = true;
  texture.colorSpace = THREE.NoColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

export function buildTerrainMesh(
  terrain: ViewportTerrain,
  ramp: { stops: [number, number, number][]; strength: number } | null,
  hillshade: boolean,
  sun: {
    /** Baked ray-march matches the still's `sun_visibility` (its direction
     *  toward the sun and the project's step count). */
    toward: [number, number, number];
    steps: number;
  } | null,
): THREE.Mesh {
  const { preview, zScale } = terrain;
  const resolution = preview.resolution;
  const geometry = new THREE.PlaneGeometry(1, 1, resolution - 1, resolution - 1);
  geometry.rotateX(-Math.PI / 2);

  const [spanX, spanZ] = terrainGroundSpan(preview);
  const horizontal = studioUnitsPerGroundUnit(preview);
  const minElevation = preview.minElevation;

  const position = geometry.attributes.position as THREE.BufferAttribute;
  const span = Math.max(1e-6, preview.maxElevation - preview.minElevation);
  const colours = ramp ? new Float32Array(position.count * 3) : null;
  for (let index = 0; index < position.count; index += 1) {
    const row = Math.floor(index / resolution);
    const column = index % resolution;
    const elevation = preview.heights[row * resolution + column] ?? minElevation;
    position.setY(index, terrainVertexRelief(preview, elevation) * zScale * horizontal);
    if (colours && ramp) {
      // The same elevation domain the renderer maps through the LUT, and the
      // engine's linear stops — which is the space vertex colours live in.
      const [r, g, b] = rampColor(
        ramp.stops,
        (elevation - minElevation) / span,
        ramp.strength,
      );
      colours[index * 3] = r;
      colours[index * 3 + 1] = g;
      colours[index * 3 + 2] = b;
    }
  }
  if (colours) {
    geometry.setAttribute("color", new THREE.BufferAttribute(colours, 3));
  }

  geometry.computeVertexNormals();
  let meshSunVisibilityTexture: THREE.DataTexture | null = null;
  // The still lights terrain with lambert_physical: a Lambertian BRDF with
  // direct-sun visibility — no specular lobe, not even a dielectric one.
  // MeshPhysicalMaterial with specularIntensity 0 is exactly that, so the
  // Material preview's slopes glint no more than the clay would.
  const material = new THREE.MeshPhysicalMaterial({
    color: CLAY_COLOUR,
    roughness: 0.95,
    metalness: 0.0,
    specularIntensity: 0.0,
    side: THREE.DoubleSide,
  });
  if (sun) {
    const bytes = bakeSunVisibility({
      heights: preview.heights,
      resolution: preview.resolution,
      minElevation: preview.minElevation,
      spanXz: [spanX, spanZ],
      zScale,
      toward: sun.toward,
      steps: sun.steps,
    });
    const rgba = visibilityBytesToRgba(bytes);
    const texture = new THREE.DataTexture(
      rgba,
      preview.resolution,
      preview.resolution,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    texture.flipY = true;
    texture.colorSpace = THREE.NoColorSpace;
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    // Multiply the direct-light irradiance term, like the still's
    // `direct_radiance * terrain_visibility`.
    material.onBeforeCompile = (shader) => {
      // Fail loudly if three's chunk ever stops matching this literal:
      // a silent no-op patch would render a lit frame with no shadow at all.
      const ORIGINAL_IRRADIANCE =
        "vec3 irradiance = dotNL * directLight.color;";
      // onBeforeCompile runs before three.js expands its shader includes.
      const physicalInclude = "#include <lights_physical_pars_fragment>";
      const physicalLighting = THREE.ShaderChunk.lights_physical_pars_fragment;
      if (!shader.fragmentShader.includes(physicalInclude) || !physicalLighting.includes(ORIGINAL_IRRADIANCE)) {
        throw new Error(
          "the heightfield sun-visibility patch expected an irradiance line in the physical shader that is not there",
        );
      }
      shader.uniforms.sunVisibility = { value: texture };
      shader.vertexShader = shader.vertexShader
        .replace(
          "void main() {",
          "varying vec2 sunVisibilityUv;\nvoid main() {",
        )
        .replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\n  sunVisibilityUv = uv;",
        );
      const terrainLighting = physicalLighting.replace(
        ORIGINAL_IRRADIANCE,
        "vec3 irradiance = dotNL * directLight.color * texture2D(sunVisibility, sunVisibilityUv).r;",
      );
      shader.fragmentShader = shader.fragmentShader.replace(physicalInclude, () =>
        `varying vec2 sunVisibilityUv;\nuniform sampler2D sunVisibility;\n${terrainLighting}`,
      );
    };
    material.customProgramCacheKey = () => "sunVisibilityTerrain";
    meshSunVisibilityTexture = texture;
  }
  // Hillshade stays in the mesh so the workspace can flip it live; its
  // texture is baked once against the DEM.
  const hillshadeTexel = bakeHillshade(preview);
  if (hillshade) {
    material.map = hillshadeTexel;
    material.vertexColors = colours !== null;
  }
  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  // The grid is built in unit space; the footprint is what gives it metres.
  mesh.scale.set(spanX * horizontal, 1, spanZ * horizontal);
  mesh.userData.owned = true;
  mesh.userData.studioMaterial = mesh.material;
  mesh.userData.drape = null;
  mesh.userData.hillshade = hillshadeTexel;
  mesh.userData.forgeTerrain = terrain;
  mesh.userData.sunVisibility = meshSunVisibilityTexture;
  // Whether this mesh carries an elevation ramp at all (the attribute is fixed
  // once built; the mode decides if it is shown).
  mesh.userData.ramp = colours !== null;
  // Used by the viewport diagnostics to convert local units to ground units.
  mesh.userData.elevation = { min: minElevation, scale: Math.max(1e-9, zScale * horizontal) };
  return mesh;
}

/** One label anchor: where its div goes, and what it says. */
export function disposeOverlayObjects(group: THREE.Group): void {
  for (const child of [...group.children]) {
    group.remove(child);
    const line = child as LineSegments2;
    line.geometry?.dispose();
    (line.material as LineMaterial | undefined)?.dispose();
  }
}

export function addEditorStrokes(runtime: Runtime, container: HTMLElement, layer: MapStrokeLayer, order: number) {
  const groups = new Map<string, { colour: number[]; positions: number[] }>();
  for (const { colour, endpoints } of layer.lines) {
    const key = colour.join(",");
    const group = groups.get(key) ?? { colour, positions: [] };
    for (const coordinate of endpoints) group.positions.push(coordinate);
    groups.set(key, group);
  }
  for (const { colour, positions } of groups.values()) {
    const geometry = new LineSegmentsGeometry().setPositions(positions);
    const material = new LineMaterial({ color: new THREE.Color(colour[0], colour[1], colour[2]),
      linewidth: layer.width, transparent: true, opacity: colour[3], depthTest: true, depthWrite: false });
    material.resolution.set(container.clientWidth, container.clientHeight);
    const line = new LineSegments2(geometry, material);
    line.frustumCulled = false;
    line.renderOrder = 4 + order;
    runtime.overlay.add(line);
    runtime.lineMaterials.push(material);
  }
}

export interface LabelView {
  rect: DOMRectReadOnly;
  localToWorld: THREE.Matrix4;
  viewMatrix: THREE.Matrix4;
  projectionMatrix: THREE.Matrix4;
  studioUnitsPerUnit: number;
  occludes(anchor: THREE.Vector3, endOffset: number): boolean;
}

function editorLabelView(runtime: Runtime, terrain: ViewportTerrain, camera: THREE.PerspectiveCamera,
  rect: DOMRectReadOnly): LabelView | undefined {
  const group = runtime.objects.get(terrain.request.objectId);
  const mesh = group?.children.find(child => child.userData.forgeTerrain === terrain);
  if (!group?.visible || !mesh) return;
  const ray = new THREE.Raycaster(), direction = new THREE.Vector3();
  return {
    rect, localToWorld: group.matrixWorld,
    viewMatrix: camera.matrixWorldInverse, projectionMatrix: camera.projectionMatrix,
    studioUnitsPerUnit: 1,
    occludes(anchor, endOffset) {
      direction.subVectors(anchor, camera.position);
      ray.far = direction.length() - endOffset;
      if (ray.far <= 0) return false;
      ray.set(camera.position, direction.normalize());
      return ray.intersectObject(mesh, false).length > 0;
    },
  };
}

// A placement group carries the ancestor matrix separately from editable
// local TRS and from the mesh children rebuilt by disposeChildren.
export function removeObjectGroup(scene: THREE.Scene, group: THREE.Group) {
  scene.remove(group.parent && group.parent !== scene ? group.parent : group);
}

export function applyTransform(group: THREE.Object3D, transform: Transform): void {
  group.position.set(
    transform.translation.x,
    transform.translation.y,
    transform.translation.z,
  );
  // Studio's model applies X, then Y, then Z (`Rz * Ry * Rx`), which is three's
  // "ZYX" order — see crates/studio-core/src/math.rs.
  group.rotation.set(
    transform.rotationDeg.x * DEG,
    transform.rotationDeg.y * DEG,
    transform.rotationDeg.z * DEG,
    "ZYX",
  );
  group.scale.set(transform.scale.x, transform.scale.y, transform.scale.z);
}

function readTransform(object: THREE.Object3D): Transform {
  const euler = new THREE.Euler().setFromQuaternion(object.quaternion, "ZYX");
  return {
    translation: { x: object.position.x, y: object.position.y, z: object.position.z },
    rotationDeg: {
      x: euler.x / DEG,
      y: euler.y / DEG,
      z: euler.z / DEG,
    },
    scale: { x: object.scale.x, y: object.scale.y, z: object.scale.z },
  };
}

/**
 * Remove a group's contents. Only geometry this crate created is disposed:
 * imported glTF scenes share geometry and materials with the asset cache, and
 * disposing them would break every other object using the same file. The one
 * material we always own is the Solid clay we put on that clone.
 */
export function disposeChildren(group: THREE.Group): void {
  const releaseAsset = group.userData.releaseAsset as (() => void) | undefined;
  for (const child of [...group.children]) {
    group.remove(child);
    const owned = !releaseAsset && Boolean(child.userData.owned);
    const seen = new Set<THREE.Material>();
    const disposeMaterial = (material: unknown) => {
      if (!material) return;
      const entries = Array.isArray(material) ? material : [material];
      for (const entry of entries as THREE.Material[]) {
        if (seen.has(entry)) continue;
        seen.add(entry);
        entry.dispose();
      }
    };
    child.traverse((node) => {
      const mesh = node as {
        geometry?: { dispose(): void };
        material?: THREE.Material | THREE.Material[];
        userData?: ShadingRecord;
      };
      if (owned) {
        mesh.geometry?.dispose();
        disposeMaterial(mesh.material);
        disposeMaterial(mesh.userData?.studioMaterial);
        mesh.userData?.hillshade?.dispose();
        mesh.userData?.sunVisibility?.dispose();
      }
      disposeMaterial(mesh.userData?.clayMaterial);
    });
  }
  releaseAsset?.();
  delete group.userData.releaseAsset;
}

export function buildLoadingPlaceholder(): THREE.Object3D {
  const placeholder = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial({ color: 0x3a444b, wireframe: true }),
  );
  placeholder.userData.owned = true;
  return placeholder;
}

export interface EditorViewport {
  canvas: HTMLCanvasElement;
  runtime: Runtime;
  cursorElevation(clientX: number, clientY: number, camera: THREE.PerspectiveCamera): number | null;
  labelView(terrain: ViewportTerrain, camera: THREE.PerspectiveCamera): LabelView | undefined;
  pick(camera: THREE.PerspectiveCamera, size: ViewportDimensions, pixel: Pixel, frame: ViewportFrame, revision: number): StudioHit | null;
  resize(dimensions: ViewportDimensions): void;
  update(): boolean;
  present(previewError?: string, camera?: THREE.PerspectiveCamera): void;
  interruptTransform(): void;
  dispose(): void;
}

interface EditorOptions {
  container: HTMLElement;
  camera: THREE.PerspectiveCamera;
  orbitTarget: THREE.Vector3;
  skyPixels: RgbeImage;
  viewport: ViewportModel;
  orbitAwaitingGesture: { current: boolean };
  mapGridRef: { current: MapGridHandle | null };
  orbitEnabled(): boolean;
  showMapGrid(): boolean;
  mapTerrainId(): string | undefined;
  committedTransform(id: string): Transform | undefined;
  interruptSelection(): void;
  commit(id: string, transform: Transform): void;
  cameraMoved(distance: number): void;
  cameraStopped(): void;
  scheduleFrame(): void;
  onGpuNote(note: string): void;
}

export function mountThreeEditor({
  container, camera, orbitTarget, skyPixels, viewport, orbitAwaitingGesture, mapGridRef,
  orbitEnabled, showMapGrid, mapTerrainId, committedTransform, interruptSelection, commit,
  cameraMoved, cameraStopped, scheduleFrame, onGpuNote,
}: EditorOptions): EditorViewport {
  const canvas = container.ownerDocument.createElement("canvas");
  canvas.className = "viewport-canvas";
  canvas.setAttribute("aria-label", "Compatibility viewport");
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
  let live = true;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  // The renderer tone-maps (ACES, exposure 1.35); without this the viewport
  // reads much brighter than the Rendered frame.
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.35;
  // Material preview only, but the map must exist before any light casts.
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(SOLID_BACKGROUND);

  const eye = camera.position.clone(), rotation = camera.quaternion.clone(), pivot = orbitTarget.clone();
  const orbit = new OrbitControls(camera, canvas);
  orbit.target = orbitTarget;
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.09;
  orbit.screenSpacePanning = false;
  orbit.minDistance = 0.8;
  orbit.maxDistance = 150;
  // Free orbit, Blender-style: the old 89.5° cap made it impossible to look
  // at the scene from below the ground plane.
  orbit.maxPolarAngle = Math.PI;
  orbit.update();
  camera.position.copy(eye);
  camera.quaternion.copy(rotation);
  orbitTarget.copy(pivot);
  camera.updateMatrix();
  orbit.enabled = orbitEnabled();
  orbitAwaitingGesture.current = true;

  const gizmo = new TransformControls(camera, canvas);
  gizmo.setSize(0.85);
  scene.add(gizmo.getHelper());

  const hemi = new THREE.HemisphereLight(0xc8d4e8, 0x1b1f26, 0);
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(6, 9, 4);
  // One shadow rig for every mode: Solid and Material differ by the surface
  // they show, not by how they are lit.
  sun.castShadow = false;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.bias = -0.0008;
  sun.shadow.camera.near = 0.5;
  sun.shadow.camera.far = 80;
  const shadowExtent = TERRAIN_VIEW_SIZE;
  sun.shadow.camera.left = -shadowExtent;
  sun.shadow.camera.right = shadowExtent;
  sun.shadow.camera.top = shadowExtent;
  sun.shadow.camera.bottom = -shadowExtent;
  sun.shadow.camera.updateProjectionMatrix();
  // Sun + environment only — the engine's terrain shader has no fill light,
  // so neither does the preview. `hemi` is the fallback for a device that
  // cannot sample the environment (see `applyGpuStep`).
  scene.add(hemi, sun);

  // The built-in sky is the *same* gradient the render service writes into its
  // studio HDR (`write_sky_hdr` in studio_render.py), prefiltered once at
  // mount and swapped for the project's HDRI when one is set. A device that
  // cannot filter the float target keeps the fallback hemisphere light.
  const pmrem = new THREE.PMREMGenerator(renderer);
  let studioEnvironment: THREE.Texture | null = null;
  const sky = new THREE.DataTexture(skyPixels.data, skyPixels.width, skyPixels.height, THREE.RGBAFormat, THREE.FloatType);
  sky.colorSpace = THREE.LinearSRGBColorSpace;
  sky.mapping = THREE.EquirectangularReflectionMapping;
  sky.needsUpdate = true;
  try {
    studioEnvironment = pmrem.fromEquirectangular(sky).texture;
  } catch {
    studioEnvironment = null;
  } finally {
    sky.dispose();
  }

  const grid = new THREE.GridHelper(MODELLING_GRID_SIZE, MODELLING_GRID_DIVISIONS, MODELLING_GRID_CENTRE, MODELLING_GRID_LINE);
  const gridMaterial = grid.material as THREE.Material;
  gridMaterial.transparent = true;
  gridMaterial.opacity = GRID_OPACITY;
  scene.add(grid);

  const axes = new THREE.AxesHelper(1.1);
  scene.add(axes);

  const overlay = new THREE.Group();
  overlay.matrixAutoUpdate = false;
  overlay.name = "cartography-overlay";
  overlay.userData.owned = true;
  scene.add(overlay);

  const gl = renderer.getContext();
  let needsRender = true;
  const runtime: Runtime = {
    pointSizeRange: gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE),
    maxLineWidth: gl.getParameter(gl.ALIASED_LINE_WIDTH_RANGE)[1],
    depthBits: gl.getParameter(gl.DEPTH_BITS),
    renderer,
    scene,
    camera,
    orbit,
    gizmo,
    sun,
    hemi,
    grid,
    objects: new Map(),
    helpers: [],
    helperKey: "",
    studioEnvironment,
    environment: studioEnvironment,
    environmentBackground: null,
    pmrem,
    overlay,
    lineMaterials: [],
    shadowKey: "",
    glStep: 0,
    glProbed: false,
    get needsRender() { return needsRender; },
    set needsRender(value) {
      needsRender = value;
      if (value && live) scheduleFrame();
    },
    selectionNeedsRender: false,
  };
  const resize = ({ cssWidth: width, cssHeight: height, pixelRatio }: ViewportDimensions) => {
    renderer.setDrawingBufferSize(width, height, pixelRatio);
    // Three rounds the viewport on resize but floors the drawing buffer.
    // Rebind the display target so its first draw uses the same physical
    // viewport as subsequent draws after an offscreen pick.
    renderer.setRenderTarget(null);
    for (const line of runtime.lineMaterials) line.resolution.set(width, height);
  };

  gizmo.addEventListener("dragging-changed", (event) => {
    // Fly mode owns the camera: re-enabling OrbitControls here would let its
    // own pointer handlers rotate the camera behind the fly-look handler.
    if (event.value) interruptSelection();
    orbit.enabled = !event.value && orbitEnabled();
  });
  gizmo.addEventListener("objectChange", () => {
    const dragged = gizmo.object;
    if (dragged) {
      const hierarchy = new Map(viewport.current.objects.map(o => [o.id,o]));
      const id = dragged.userData.studioId;
      const authored = hierarchy.get(id);
      if (authored) hierarchy.set(id, { ...authored, translation: dragged.position.toArray(),
        scale: dragged.scale.toArray(), rotationDeg: [dragged.rotation.x / DEG, dragged.rotation.y / DEG, dragged.rotation.z / DEG] });
      for (const object of hierarchy.values()) {
        const placement = runtime.objects.get(object.id)?.parent;
        if (!object.visible || !object.parent || !placement || placement === runtime.scene) continue;
        placement.matrix.copy(objectParentWorld(object.parent, hierarchy).matrix);
        placement.updateMatrixWorld(true);
      }
      const sun = sceneSun([...hierarchy.values()], runtime.objects);
      if (sun) runtime.sun.position.fromArray(sun.direction).multiplyScalar(-20);
    }
    for (const helper of runtime.helpers) helper.update();
    // The gizmo moves the object directly; the command that records it is
    // applied later, so this frame has to be drawn on its own.
    runtime.needsRender = true;
  });
  // Rendered mode follows the camera. A viewport frame is throttled to one
  // per 120 ms (the SSAO pass, which alone costs ~4.8 s, is reserved for
  // final stills), and the session keeps only the newest pending request, so
  // a drag does not queue frames it cannot finish.
  orbit.addEventListener("change", () => {
    if (!orbit.enabled) return;
    orbitAwaitingGesture.current = false;
    runtime.needsRender = true;
    cameraMoved(orbit.getDistance());
  });
  orbit.addEventListener("end", cameraStopped);

  gizmo.addEventListener("mouseUp", () => {
    const target = gizmo.object;
    const id = target?.userData.studioId as string | undefined;
    if (!target || !id) return;
    commit(id, readTransform(target));
  });

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();

  const cursorElevation: EditorViewport["cursorElevation"] = (clientX, clientY, displayedCamera) => {
    const rect = canvas.getBoundingClientRect();
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, displayedCamera);
    const terrains: THREE.Object3D[] = [];
    for (const [id, terrain] of viewport.current.terrains) {
      runtime.objects.get(id)?.traverseVisible(child => {
        if (child.userData.forgeTerrain === terrain && child.userData.elevation) terrains.push(child);
      });
    }
    const hit = terrains.length ? raycaster.intersectObjects(terrains, false)[0] : undefined;
    if (!hit) return null;
    const { min, scale } = hit.object.userData.elevation as { min: number; scale: number };
    return min + hit.object.worldToLocal(hit.point.clone()).y / scale;
  };

  const orbitEye = new THREE.Vector3(), orbitPivot = new THREE.Vector3();
  const update = () => {
    let moved = false;
    if (orbit.enabled && !orbitAwaitingGesture.current && !gizmo.dragging) {
      orbitEye.copy(camera.position);
      orbitPivot.copy(orbit.target);
      moved = orbit.update();
      // OrbitControls can still accumulate motion below its change threshold.
      if (orbitEye.distanceToSquared(camera.position) + orbitPivot.distanceToSquared(orbit.target) > 1e-18) {
        scheduleFrame();
      }
    }
    runtime.overlay.visible = viewport.current.terrains.size > 0;
    const surfaceId = runtime.overlay.visible && runtime.overlay.children.length > 0 && mapTerrainId();
    const terrainGroup = surfaceId ? runtime.objects.get(surfaceId) : undefined;
    if (terrainGroup) {
      // The overlay and terrain group are siblings. Follow live gizmo edits
      // as well as project edits without fetching the layer geometry again.
      terrainGroup.updateMatrix();
      if (!runtime.overlay.matrix.equals(terrainGroup.matrix)) {
        terrainGroup.updateMatrixWorld(true);
        runtime.overlay.matrix.copy(terrainGroup.matrix);
        runtime.overlay.updateMatrixWorld(true);
        runtime.needsRender = true;
      }
    }
    const mapGrid = mapGridRef.current;
    if (mapGrid && !mapGrid.attachedTo(runtime.scene)) {
      mapGrid.dispose();
      mapGridRef.current = null;
    }
    for (const helper of runtime.helpers) helper.update();
    return moved;
  };

  const present: EditorViewport["present"] = (previewError, drawCamera = camera) => {
    const accepted = viewport.current.terrains;
    for (const { id, kind, visible } of viewport.current.objects) {
      if (kind.type !== "terrain") continue;
      const group = runtime.objects.get(id);
      if (!group) continue;
      const terrain = accepted.get(id);
      group.visible = visible && group.userData.terrain === terrain && (!!terrain || !previewError);
      for (const helper of runtime.helpers) {
        if (helper.object === group) helper.visible = group.visible;
      }
    }
    grid.visible = modellingGridVisible(viewport.current);
    const mapGrid = mapGridRef.current;
    if (mapGrid) {
      mapGrid.setVisible(showMapGrid());
      drawCamera.updateMatrixWorld();
      mapGrid.update(drawCamera, container.clientWidth, container.clientHeight);
    }
    renderer.render(scene, drawCamera);
    // Some webviews reject the first draw of a shadow/float-texture pass.
    // Probe once per change; a rejected draw downgrades one step and the
    // next frame re-probes, so the error cannot repeat forever.
    if (!runtime.glProbed) {
      runtime.glProbed = true;
      const error = renderer.getContext().getError();
      if (error !== renderer.getContext().NO_ERROR) {
        onGpuNote(applyGpuStep(runtime));
        runtime.glProbed = false;
        runtime.needsRender = true;
      }
    }
  };
  const interruptTransform = () => {
    if (!gizmo.dragging) return;
    const group = gizmo.object;
    const committed = group && committedTransform(group.userData.studioId);
    if (group && committed) {
      applyTransform(group, committed);
      gizmo.dispatchEvent({ type: "objectChange" });
    }
    gizmo.axis = null;
    gizmo.pointerUp(null);
    gizmo.disconnect();
    gizmo.connect(canvas);
  };
  const pick: EditorViewport["pick"] = (drawCamera, size, pixel, frame, revision) =>
    pickEditor(drawCamera, size, pixel, frame.objects, runtime.objects, [], revision, {
      pointSizeRange: runtime.pointSizeRange, maxLineWidth: runtime.maxLineWidth,
      rasterDepths: candidates => editorRasterDepths(runtime, drawCamera, size, pixel, candidates),
      primitiveVisible: (object, offset, instanceId) =>
        editorPrimitiveVisible(renderer, runtime.depthBits, drawCamera, size, pixel, object, offset, instanceId),
      resolveDepth: candidates => editorDepthWinner(runtime, drawCamera, size, pixel, candidates, []),
    });

  container.prepend(canvas);
  const dispose = () => {
    live = false;
    gizmo.detach();
    gizmo.dispose();
    orbit.dispose();
    for (const group of runtime.objects.values()) {
      // Builds still in flight for this runtime are stale from here on
      // (React StrictMode tears the first runtime down while its DEM is
      // being sampled): they must not install anything, least of all
      // touch the map grid the next runtime owns.
      group.userData.signature = null;
      disposeChildren(group);
      removeObjectGroup(scene, group);
    }
    runtime.objects.clear();
    for (const helper of runtime.helpers) {
      scene.remove(helper);
      helper.geometry.dispose();
      (helper.material as THREE.Material).dispose();
    }
    grid.geometry.dispose();
    (grid.material as THREE.Material).dispose();
    axes.dispose();
    sun.shadow.dispose();
    runtime.studioEnvironment?.dispose();
    runtime.pmrem?.dispose();
    disposeOverlayObjects(overlay);
    scene.remove(overlay);
    overlay.clear();

    mapGridRef.current?.dispose();
    mapGridRef.current = null;
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  };
  return { canvas, runtime, resize, update, present, cursorElevation, interruptTransform, pick, dispose,
    labelView: (terrain, drawCamera) => editorLabelView(runtime, terrain, drawCamera, canvas.getBoundingClientRect()) };
}
