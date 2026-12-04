import * as THREE from "three";
import { EDGE_MARGIN, GRID_OPACITY, mapGridLayout, mapGridRulers, MEASURE_COLOUR, nearMapEdges, type MapEdge, type MapFrame } from "./mapGrid";
import { MapGridLabels } from "./mapGridLabels";

/** Measurement cyan (Field Instrument `--measure`): sRGB hex in, linear
 *  working-space components out (three's colour management). */
const MEASURE_SRGB = new THREE.Color(MEASURE_COLOUR);

export interface MapGridHandle {
  interval: number;
  setVisible(visible: boolean): void;
  /** False once the terrain has left the scene (deleted or rebuilt). */
  attachedTo(root: THREE.Object3D): boolean;
  /** Per frame: pick the near edges and move their labels with the view. */
  update(camera: THREE.Camera, width: number, height: number): void;
  dispose(): void;
}

/**
 * Drapes the map grid on a terrain mesh built by buildTerrainMesh (a unit
 * plane, row 0 north, column 0 west, scaled to its footprint) and hangs the
 * edge rulers off it. The ticks and labels sit on the two edges nearest the
 * camera, so they never read through the relief.
 */
export function buildMapGrid(
  terrain: THREE.Mesh,
  frame: MapFrame,
  labelParent: HTMLElement,
  rulerHeightScale: number,
): MapGridHandle {
  const layout = mapGridLayout(frame);
  const { interval } = layout;

  // --- the drape: lines from the map coordinates of each fragment -------
  // The offsets are taken in float64 here so the shader only ever sees
  // small numbers (a UTM northing in float32 is only good to ~0.5 m).
  const offsetX = frame.west - Math.floor(frame.west / interval) * interval;
  const offsetZ = frame.north - Math.floor(frame.north / interval) * interval;
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uSpan: { value: new THREE.Vector2(frame.spanX / interval, frame.spanZ / interval) },
      uOffset: { value: new THREE.Vector2(offsetX / interval, offsetZ / interval) },
      uColor: { value: new THREE.Vector3(MEASURE_SRGB.r, MEASURE_SRGB.g, MEASURE_SRGB.b) },
      uOpacity: { value: GRID_OPACITY },
      uMargin: { value: EDGE_MARGIN },
    },
    vertexShader: /* glsl */ `
      uniform vec2 uSpan;
      uniform vec2 uOffset;
      varying vec2 vGrid;
      varying vec2 vUnit;
      void main() {
        vUnit = vec2(position.x + 0.5, position.z + 0.5);
        // x: intervals east of the last line west of the west edge;
        // y: the same for northings (north decreases as z grows).
        vGrid = vec2(vUnit.x * uSpan.x + uOffset.x, uOffset.y - vUnit.y * uSpan.y);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uMargin;
      varying vec2 vGrid;
      varying vec2 vUnit;
      void main() {
        vec2 width = max(fwidth(vGrid), vec2(1e-6));
        vec2 distance = abs(fract(vGrid - 0.5) - 0.5) / width;
        // Lines hugging an edge are the edge: leave them to the outline.
        if (vUnit.x < uMargin || vUnit.x > 1.0 - uMargin) distance.x = 1e3;
        if (vUnit.y < uMargin || vUnit.y > 1.0 - uMargin) distance.y = 1e3;
        float line = 1.0 - clamp(min(distance.x, distance.y) - 0.35, 0.0, 1.0);
        if (line < 0.02) discard;
        gl_FragColor = vec4(uColor, line * uOpacity);
        // uColor is linear (THREE.Color converts the sRGB hex on input);
        // built-in materials end with this conversion, a ShaderMaterial must
        // ask for it, or the canvas shows the darker linear values.
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.DoubleSide,
  });
  const drape = new THREE.Mesh(terrain.geometry, material);
  drape.name = "map-grid";
  drape.renderOrder = 2;
  drape.userData.mapGrid = true;
  // Never a pick target: selection and the cursor readout hit the terrain.
  drape.raycast = () => {};

  // --- edge heights, from the terrain's own vertices --------------------
  const position = terrain.geometry.attributes.position as THREE.BufferAttribute;
  const resolution = Math.round(Math.sqrt(position.count));
  const rulers = mapGridRulers(layout, [resolution, resolution], [1, 1],
    (row, column) => position.getY(row * resolution + column), rulerHeightScale);

  // --- ticks: one segment set per edge, shown for the near edges only ----
  const tickMaterial = new THREE.LineBasicMaterial({
    color: MEASURE_SRGB,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
  });
  const ticks = new Map<MapEdge, THREE.LineSegments>();
  const labels = new MapGridLabels(labelParent, rulers);
  for (const edge of Object.keys(rulers) as MapEdge[]) {
    const points = rulers[edge].flatMap(({ base, tip }) => [...base, ...tip]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
    const segments = new THREE.LineSegments(geometry, tickMaterial);
    segments.raycast = () => {};
    segments.renderOrder = 3;
    ticks.set(edge, segments);
    drape.add(segments);
  }

  terrain.add(drape);

  let visible = true;
  const cameraLocal = new THREE.Vector3();
  const world = new THREE.Vector3();
  const view = new THREE.Vector3();
  return {
    interval,
    setVisible(next) {
      if (next === visible) return;
      visible = next;
      drape.visible = next;
      if (!next) labels.hide();
    },
    attachedTo(root) {
      let attached = false;
      terrain.traverseAncestors((ancestor) => {
        if (ancestor === root) attached = true;
      });
      return attached;
    },
    update(camera, width, height) {
      if (!visible) return;
      // The drape and ticks are children of the terrain and hide with it; the
      // DOM rulers are not, so they follow the terrain's own visibility.
      let shown = terrain.visible;
      terrain.traverseAncestors((ancestor) => {
        if (!ancestor.visible) shown = false;
      });
      if (!shown) return labels.hide();
      // The near edge of each pair faces the camera.
      cameraLocal.copy(camera.position);
      terrain.worldToLocal(cameraLocal);
      const near = nearMapEdges(cameraLocal.x, cameraLocal.z);
      for (const [edge, segments] of ticks) segments.visible = near.includes(edge);
      labels.update(near, width, height, anchor => {
        world.fromArray(anchor);
        terrain.localToWorld(world);
        view.copy(world).applyMatrix4(camera.matrixWorldInverse);
        if (view.z >= -0.05) return;
        world.project(camera);
        return [(world.x * 0.5 + 0.5) * width, (-world.y * 0.5 + 0.5) * height];
      });
    },
    dispose() {
      drape.removeFromParent();
      material.dispose();
      tickMaterial.dispose();
      for (const segments of ticks.values()) segments.geometry.dispose();
      labels.dispose();
    },
  };
}
