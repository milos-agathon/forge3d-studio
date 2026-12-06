import { Frustum, Line, LineBasicMaterial, LineLoop, LineSegments, Matrix4, Mesh, Points, PointsMaterial, Raycaster, Vector2, Vector3,
  type Group, type Intersection, type Material, type PerspectiveCamera, type Ray } from "three";
import { intersectEditorObject, isEditorTriangleMesh, terrainHitElevation } from "./editorTrianglePicking.ts";
import { sampleHeight } from "./cartography.ts";
import type { Pixel, StudioHit } from "./viewportPicking.ts";
import type { ViewportObject, ViewportTerrain } from "./viewportState.ts";

type Size = { width: number; height: number; pixelRatio?: number };

// Three's vertex-position reader applies the object's current relative or
// absolute morph weights in local space. Lines and points use the same inputs.
function thinVertexWorld(object: Line | Points, drawOffset: number, target: Vector3) {
  const vertex = object.geometry.index?.getX(drawOffset) ?? drawOffset;
  return Mesh.prototype.getVertexPosition.call(object, vertex, target).applyMatrix4(object.matrixWorld);
}

// Clip the centreline to the candidate pixel footprint before estimating depth.
function intersectWire(line: Line, frustum: Frustum, ray: Ray, forward: Vector3, cosine: number,
  visit: (offset: number, distance: number) => void) {
  const { index, attributes, drawRange } = line.geometry;
  const position = attributes.position;
  if (!position) return;
  const end = Math.min(index?.count ?? position.count, drawRange.start + drawRange.count);
  const step = line instanceof LineSegments ? 2 : 1;
  const a = new Vector3(), b = new Vector3(), start = new Vector3(), finish = new Vector3(), point = new Vector3();
  function segment(i: number, j: number) {
    thinVertexWorld(line, i, a);
    thinVertexWorld(line, j, b);
    let enter = 0, exit = 1;
    for (const plane of frustum.planes) {
      const da = plane.distanceToPoint(a), db = plane.distanceToPoint(b);
      if (da < 0 && db < 0) return;
      if (da < 0) enter = Math.max(enter, da / (da - db));
      if (db < 0) exit = Math.min(exit, da / (da - db));
      if (enter > exit) return;
    }
    start.lerpVectors(a, b, enter);
    finish.lerpVectors(a, b, exit);
    ray.distanceSqToSegment(start, finish, undefined, point);
    // The line covers the pixel at the clipped segment's camera-space depth.
    visit(i, point.sub(ray.origin).dot(forward) / cosine);
  }
  for (let i = drawRange.start; i + 1 < end; i += step) segment(i, i + 1);
  if (line instanceof LineLoop && end > drawRange.start + 1) segment(end - 1, drawRange.start);
}

// Three's point shader sizes the sprite in drawing-buffer pixels. Attenuated
// points use half the framebuffer height divided by camera-space depth.
function intersectPoints(points: Points, camera: PerspectiveCamera, size: Size, pixel: Pixel,
  cosine: number, limits: ArrayLike<number>, sampleMargin: number, visit: (offset: number, distance: number) => void) {
  const material = points.material;
  if (!(material instanceof PointsMaterial) || !material.visible) return;
  const { index, attributes, drawRange } = points.geometry;
  const position = attributes.position;
  const end = Math.min(index?.count ?? position.count, drawRange.start + drawRange.count);
  const world = new Vector3(), view = new Vector3();
  for (let i = drawRange.start; i < end; i++) {
    thinVertexWorld(points, i, world);
    view.copy(world).applyMatrix4(camera.matrixWorldInverse);
    const depth = -view.z;
    if (depth < camera.near || depth > camera.far) continue;
    view.applyMatrix4(camera.projectionMatrix);
    if (Math.abs(view.x) > 1 || Math.abs(view.y) > 1) continue;
    const diameter = material.size * (material.sizeAttenuation ? size.height / (2 * depth) : size.pixelRatio ?? 1);
    const half = Math.min(limits[1], Math.max(limits[0], diameter)) / 2 + sampleMargin;
    const dx = pixel[0] + .5 - (1 + view.x) * size.width / 2;
    const dy = pixel[1] + .5 - (1 - view.y) * size.height / 2;
    if (dx >= -half && dx < half && dy >= -half && dy < half) visit(i, depth / cosine);
  }
}

function requiresCoverage(material: Material) {
  return material.transparent || material.alphaTest > 0 || material.alphaHash;
}

export interface RasterCandidate {
  object: Mesh | Line | Points;
  rayDepths: () => number[];
}

interface EditorPickOptions {
  pointSizeRange?: ArrayLike<number>;
  maxLineWidth?: number;
  gpuHit?: StudioHit | null;
  /** Offset in the indexed or non-indexed draw, before vertex lookup. */
  primitiveVisible?: (object: Mesh | Line | Points, offset: number, instanceId?: number) => boolean;
  rasterDepths?: (candidates: readonly RasterCandidate[]) => (number | undefined)[];
  resolveDepth?: (candidates: StudioHit[]) => StudioHit | null;
}

export function pickEditor(camera: PerspectiveCamera, size: Size, pixel: Pixel, objects: readonly ViewportObject[],
  groups: ReadonlyMap<string, Group>, owned: readonly string[], frameRevision: number,
  { pointSizeRange = [1, Infinity], maxLineWidth = Infinity, gpuHit, primitiveVisible, rasterDepths, resolveDepth }: EditorPickOptions = {}): StudioHit | null {
  const raycaster = new Raycaster();
  raycaster.setFromCamera(new Vector2(2 * (pixel[0] + 0.5) / size.width - 1,
    1 - 2 * (pixel[1] + 0.5) / size.height), camera);
  const forward = camera.getWorldDirection(new Vector3());
  const cosine = raycaster.ray.direction.dot(forward);
  raycaster.near = camera.near / cosine;
  raycaster.far = camera.far / cosine;
  const viewProjection = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const cameraFrustum = new Frustum().setFromProjectionMatrix(viewProjection);
  const strokeFrusta = new Map<number, Frustum>();
  function strokeFrustum(line: Line) {
    // A stroke centred outside the pixel can cover its samples. Include the
    // pixel and the stroke width, then ask the renderer about actual coverage.
    const materials = Array.isArray(line.material) ? line.material : [line.material];
    const cssWidth = materials.reduce((width, m) => Math.max(width, m instanceof LineBasicMaterial ? m.linewidth : 1), 0);
    const width = rasterDepths || primitiveVisible ? Math.min(maxLineWidth, Math.max(1, cssWidth * (size.pixelRatio ?? 1))) : 0;
    let frustum = strokeFrusta.get(width);
    if (!frustum) {
      const span = 1 + width;
      const crop = new Matrix4().makeScale(size.width / span, size.height / span, 1)
        .setPosition((size.width - 2 * pixel[0] - 1) / span, (2 * pixel[1] + 1 - size.height) / span, 0);
      frustum = new Frustum().setFromProjectionMatrix(crop.multiply(viewProjection));
      strokeFrusta.set(width, frustum);
    }
    return frustum;
  }
  const hits: { hit: StudioHit; coversPixel?: () => boolean }[] = gpuHit ? [{ hit: gpuHit }] : [];
  const draws: (RasterCandidate & { addHit: (depth: number) => void })[] = [];
  for (const { id, visible, kind } of objects) {
    if (!visible || owned.includes(id)) continue;
    groups.get(id)?.traverseVisible(child => {
      if (!child.layers.test(raycaster.layers)) return;
      const wire = child instanceof Line && child.raycast === Line.prototype.raycast;
      const points = child instanceof Points && child.raycast === Points.prototype.raycast;
      const cube = kind.type === "mesh" && kind.source.type === "primitive" && kind.source.primitive.type === "cube";
      const lineFrustum = wire ? strokeFrustum(child) : undefined;
      if (rasterDepths && (isEditorTriangleMesh(child) || wire || points)) {
        if (child.frustumCulled && !cameraFrustum.intersectsObject(child)) return;
        let surfaces: Intersection[] = [];
        draws.push({ object: child, rayDepths: () => {
          if (child instanceof Mesh) {
            surfaces = intersectEditorObject(child, raycaster, cameraFrustum);
            return surfaces.map(surface => surface.distance * cosine);
          }
          // A thin primitive's CPU projection can miss a covered sample.
          // Its intersections only accelerate the depth query after coverage.
          const hints: number[] = [];
          const visit = (_offset: number, distance: number) => { hints.push(distance * cosine); };
          if (child instanceof Line) intersectWire(child, lineFrustum!, raycaster.ray, forward, cosine, visit);
          else intersectPoints(child, camera, size, pixel, cosine, pointSizeRange, .5, visit);
          return hints.sort((a, b) => a - b);
        }, addHit: depth => {
          const distance = depth / cosine;
          const point = raycaster.ray.at(distance, new Vector3());
          const hit: StudioHit = { id, kind: cube ? "cube" : kind.type, frameRevision, distance, worldPosition: point.toArray() };
          const terrain: ViewportTerrain | undefined = child.userData.forgeTerrain;
          if (terrain && child instanceof Mesh) {
            hit.elevation = terrainHitElevation(child, terrain, point, surfaces.find(s => s.distance * cosine === depth));
          }
          hits.push({ hit });
        } });
        return;
      }
      if (wire || points) {
        // A combination of morph targets can extend beyond the geometry's
        // static sphere. Apply the renderer's camera cull, then test posed edges.
        const posed = child.geometry.morphAttributes.position && child.morphTargetInfluences?.some(weight => weight !== 0);
        const bounds = lineFrustum && !posed ? lineFrustum : cameraFrustum;
        if (child.frustumCulled && !bounds.intersectsObject(child)) return;
        const material = child.material;
        if (Array.isArray(material) ? !material.some(m => m.visible) : !material.visible) return;
        const add = (distance: number, coversPixel?: () => boolean) => {
          const worldPosition = raycaster.ray.at(distance, new Vector3()).toArray();
          hits.push({ hit: { id, kind: kind.type, distance, frameRevision, worldPosition }, coversPixel });
        };
        let nearest = Infinity;
        const visit = (offset: number, distance: number) => {
          if (primitiveVisible) add(distance, () => primitiveVisible(child, offset));
          else nearest = Math.min(nearest, distance);
        };
        if (child instanceof Line) intersectWire(child, lineFrustum!, raycaster.ray, forward, cosine, visit);
        else intersectPoints(child, camera, size, pixel, cosine, pointSizeRange, primitiveVisible ? .5 : 0, visit);
        if (nearest < Infinity) add(nearest);
        return;
      }
      for (const surface of intersectEditorObject(child, raycaster, cameraFrustum)) {
        let coversPixel: (() => boolean) | undefined;
        const face = surface.faceIndex;
        if (child instanceof Mesh && face != null) {
          const material = Array.isArray(child.material) ? child.material[surface.face?.materialIndex ?? 0] : child.material;
          if (!material?.visible) continue;
          if (primitiveVisible && requiresCoverage(material)) {
            coversPixel = () => primitiveVisible(child, 3 * face, surface.instanceId);
          }
        }
        const hit: StudioHit = { id, kind: cube ? "cube" : kind.type, worldPosition: surface.point.toArray(),
          distance: surface.distance, frameRevision };
        const terrain: ViewportTerrain | undefined = child.userData.forgeTerrain;
        if (kind.type === "terrain" && terrain && surface.uv) {
          hit.elevation = sampleHeight(terrain.preview, surface.uv.x, 1 - surface.uv.y, terrain.heightOrigin);
        }
        hits.push({ hit, coversPixel });
        if (!coversPixel) break;
      }
    });
  }
  if (rasterDepths && draws.length) {
    rasterDepths(draws).forEach((depth, index) => {
      if (depth !== undefined) draws[index].addHit(depth);
    });
  }

  // Test coverage front to back. A discarded fragment leaves deeper
  // candidates eligible, including other primitives in the same draw.
  hits.sort((a, b) => a.hit.distance - b.hit.distance);
  const candidates = new Map<string, StudioHit>();
  for (const { hit, coversPixel } of hits) {
    if (candidates.has(hit.id)) continue;
    if (coversPixel && !coversPixel()) continue;
    if (!resolveDepth) return hit;
    candidates.set(hit.id, hit);
  }
  const visible = [...candidates.values()];
  // A sloping face can lose every covered sample to a surface whose centre
  // depth is farther away. Replay competing owners with their shared depth.
  if (resolveDepth && (visible.length > 1 || (visible.length === 1 && owned.length > 0 && !gpuHit))) {
    return resolveDepth(visible);
  }
  return visible[0] ?? null;
}
