import type { ViewportCamera, ViewportDimensions } from "./viewportState";

type Point = [number, number, number];
type Colour = readonly [number, number, number, number];
type Wrap = "repeat" | "mirror-repeat" | "clamp-to-edge";

export interface CompatibilityImage {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
  wrapU?: Wrap;
  wrapV?: Wrap;
}

export interface CompatibilityGeometry {
  positions: Float64Array;
  indices?: Uint32Array;
  uv?: Float32Array;
  colours?: Float32Array;
  elevations?: ArrayLike<number>;
  topology?: "lines" | "points";
}

export interface CompatibilityMaterial {
  colour: Colour;
  texture?: CompatibilityImage;
  alpha?: "opaque" | "mask" | "blend";
  cutoff?: number;
  doubleSided?: boolean;
  unlit?: boolean;
}

export interface CompatibilitySurface {
  geometry: CompatibilityGeometry;
  material: CompatibilityMaterial;
  terrain?: boolean;
  mirrored?: boolean;
  objectId?: string;
}

export interface CompatibilityPickBuffer {
  owners: Uint32Array;
  inverseDepth: Float64Array;
  elevation: Float64Array;
}

export interface CompatibilityBounds {
  min: Point;
  max: Point;
}

export interface CompatibilitySky {
  width: number;
  height: number;
  data: Float32Array;
}

export interface Lighting {
  solid: boolean;
  exposure: number;
  sky: CompatibilitySky;
  backdrop?: CompatibilitySky;
  backdropIntensity: number;
  ambientIntensity: number;
  sun: { direction: Point; color: Point; intensity: number } | null;
  sunShadows: boolean;
  terrainShadows: boolean;
  shadowResolution: number;
}

const tau = Math.PI * 2;
const clay: Colour = [0.254, 0.296, 0.323, 1];
const noSun: Point = [0, 0, 0];
const srgb = Uint8ClampedArray.from({ length: 4096 }, (_, index) => {
  const value = index / 4095;
  return 255 * (value < 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055);
});
const linear = Float32Array.from({ length: 256 }, (_, index) => {
  const value = index / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});

const subtract = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Point, b: Point): Point => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];
function normalise(a: Point): Point {
  const length = Math.hypot(...a) || 1;
  return [a[0] / length, a[1] / length, a[2] / length];
}

export function compatibilityProjection(camera: ViewportCamera, width: number, height: number) {
  const forward = normalise("orbitTarget" in camera.aim
    ? subtract(camera.aim.orbitTarget, camera.eye) : camera.aim.forward);
  const right = normalise(cross(forward, camera.up));
  const up = cross(right, forward);
  const focal = height / (2 * Math.tan(camera.fovYDegrees * Math.PI / 360));
  function view(point: Point, out: Point = [0,0,0]): Point {
    const x = point[0]-camera.eye[0], y = point[1]-camera.eye[1], z = point[2]-camera.eye[2];
    out[0] = x*right[0]+y*right[1]+z*right[2];
    out[1] = x*up[0]+y*up[1]+z*up[2];
    out[2] = x*forward[0]+y*forward[1]+z*forward[2];
    return out;
  }
  function screen(x: number, y: number, z: number) {
    return { x: width / 2 + x * focal / z, y: height / 2 - y * focal / z };
  }
  function project(point: Point) {
    const [x, y, depth] = view(point);
    return depth >= camera.near && depth <= camera.far ? { ...screen(x, y, depth), depth } : undefined;
  }
  function ray(x: number, y: number): Point {
    const u = (x - width / 2) / focal, v = (height / 2 - y) / focal;
    return [forward[0] + right[0] * u + up[0] * v,
      forward[1] + right[1] * u + up[1] * v, forward[2] + right[2] * u + up[2] * v];
  }
  return { forward, right, up, focal, view, screen, project, ray };
}

export function compatibilityFit(bounds: CompatibilityBounds, camera: ViewportCamera, dimensions: ViewportDimensions) {
  const center: Point = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) center[axis] = (bounds.min[axis] + bounds.max[axis]) / 2;
  const radius = Math.max(0.25, Math.hypot(...subtract(bounds.max, center)));
  const halfVertical = camera.fovYDegrees * Math.PI / 360;
  const halfHorizontal = Math.atan(Math.tan(halfVertical) * dimensions.width / dimensions.height);
  const distance = Math.max(0.8, camera.near + radius / Math.sin(Math.min(halfVertical, halfHorizontal)) * 1.08);
  const { forward } = compatibilityProjection(camera, dimensions.width, dimensions.height);
  const eye: Point = [center[0] - forward[0] * distance, center[1] - forward[1] * distance, center[2] - forward[2] * distance];
  return { eye, target: center, far: distance + radius };
}

export function compatibilityBounds(surfaces: readonly CompatibilitySurface[]): CompatibilityBounds | undefined {
  const min: Point = [Infinity, Infinity, Infinity];
  const max: Point = [-Infinity, -Infinity, -Infinity];
  for (const { geometry: { positions, indices } } of surfaces) {
    const count = indices?.length ?? positions.length / 3;
    for (let vertex = 0; vertex < count; vertex++) {
      const offset = (indices?.[vertex] ?? vertex) * 3;
      for (let axis = 0; axis < 3; axis++) {
        const value = positions[offset + axis];
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
      }
    }
  }
  return min.every(Number.isFinite) && max.every(Number.isFinite) ? { min, max } : undefined;
}

interface Vertex {
  position: Point;
  u: number;
  v: number;
  r: number;
  g: number;
  b: number;
  a: number;
  elevation: number;
  shadow: Point;
}

function interpolate(a: Vertex, b: Vertex, fraction: number): Vertex {
  const mix = (x: number, y: number) => x + (y - x) * fraction;
  return {
    position: [mix(a.position[0], b.position[0]), mix(a.position[1], b.position[1]), mix(a.position[2], b.position[2])],
    u: mix(a.u, b.u), v: mix(a.v, b.v),
    r: mix(a.r, b.r), g: mix(a.g, b.g), b: mix(a.b, b.b), a: mix(a.a, b.a),
    elevation: mix(a.elevation, b.elevation),
    shadow: [mix(a.shadow[0], b.shadow[0]), mix(a.shadow[1], b.shadow[1]), mix(a.shadow[2], b.shadow[2])],
  };
}

function clipDepth(vertices: Vertex[], depth: number, sign: 1 | -1) {
  if (vertices.length === 0 || vertices.every(v => (v.position[2] - depth) * sign >= 0)) return vertices;
  const clipped = [];
  let a = vertices[vertices.length - 1];
  for (const b of vertices) {
    const aInside = (a.position[2] - depth) * sign >= 0;
    const bInside = (b.position[2] - depth) * sign >= 0;
    if (aInside !== bInside) clipped.push(interpolate(a, b, (depth - a.position[2]) / (b.position[2] - a.position[2])));
    if (bInside) clipped.push(b);
    a = b;
  }
  return clipped;
}

/** One of `count` interleaved sets of rows. Each 16-row block belongs to one
 * lane, so lanes can be drawn on separate threads into the same planes. */
export interface RasterLane { index: number; count: number }
const laneShift = 4;
const ownsRow = (lane: RasterLane | undefined, y: number) => !lane || (y >> laneShift) % lane.count === lane.index;
function ownsRows(lane: RasterLane | undefined, from: number, to: number) {
  if (!lane) return true;
  const first = from >> laneShift, last = to >> laneShift;
  return (lane.index - first % lane.count + lane.count) % lane.count <= last - first;
}

interface PixelPoint { x: number; y: number }

const edge = (a: PixelPoint, b: PixelPoint, x: number, y: number) =>
  (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);

function trianglePixels(a: PixelPoint, b: PixelPoint, c: PixelPoint, width: number, height: number,
  atPixel: (index: number, w0: number, w1: number, w2: number) => void, lane?: RasterLane) {
  const area = edge(a, b, c.x, c.y);
  if (Math.abs(area) < 1e-8) return;
  const x0 = Math.max(0, Math.ceil(Math.min(a.x, b.x, c.x) - 0.5));
  const x1 = Math.min(width - 1, Math.floor(Math.max(a.x, b.x, c.x) - 0.5));
  const y0 = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y) - 0.5));
  const y1 = Math.min(height - 1, Math.floor(Math.max(a.y, b.y, c.y) - 0.5));
  if (x1 < x0 || y1 < y0) return;
  const w0Step = (b.y - c.y) / area;
  const w1Step = (c.y - a.y) / area;
  const w2Step = (a.y - b.y) / area;
  for (let y = y0; y <= y1; y++) {
    if (!ownsRow(lane, y)) continue;
    let w0 = edge(b, c, x0 + 0.5, y + 0.5) / area;
    let w1 = edge(c, a, x0 + 0.5, y + 0.5) / area;
    let w2 = edge(a, b, x0 + 0.5, y + 0.5) / area;
    let index = y * width + x0;
    for (let x = x0; x <= x1; x++, index++) {
      if (w0 >= -1e-8 && w1 >= -1e-8 && w2 >= -1e-8) atPixel(index, w0, w1, w2);
      w0 += w0Step;
      w1 += w1Step;
      w2 += w2Step;
    }
  }
}

const pointAt = (positions: Float64Array, index: number): Point =>
  [positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2]];

function skyOffset(sky: CompatibilitySky, x: number, y: number, z: number) {
  const length = Math.hypot(x, y, z) || 1;
  // Match the native and WebGPU equirectangular panorama seam at −X.
  const u = (Math.atan2(z, x) / tau + 0.5) % 1;
  const v = Math.acos(Math.max(-1, Math.min(1, y / length))) / Math.PI;
  return 4 * (Math.min(sky.height - 1, Math.floor(v * sky.height)) * sky.width + Math.floor(u * sky.width));
}

function encode(value: number, exposure: number) {
  const exposed = Math.max(0, value * exposure);
  return srgb[Math.min(4095, Math.round(4095 * exposed / (exposed + 1)))];
}

function textureCoordinate(value: number, size: number, wrap?: Wrap) {
  if (wrap === "repeat") value -= Math.floor(value);
  if (wrap === "mirror-repeat") value = 1 - Math.abs(1 - ((value % 2 + 2) % 2));
  return Math.min(size - 1, Math.max(0, Math.floor(value * size)));
}

/** Plain shadow data, so another thread can rebuild the same map. */
export interface ShadowSource {
  size: number;
  unitsPerTexel: number;
  center: Point;
  right: Point;
  up: Point;
  direction: Point;
  depth: Float32Array;
}

interface ShadowMap {
  bytes: number;
  source: ShadowSource;
  project(point: Point, out?: Point): Point;
  light(x: number, y: number, z: number): number;
}

export function compatibilityShadows(surfaces: readonly CompatibilitySurface[],
  bounds: CompatibilityBounds | undefined, lighting: Lighting): ShadowMap | undefined {
  if (!bounds || !lighting.sun || (!lighting.sunShadows && !lighting.terrainShadows)) return;
  const direction = lighting.sun.direction;
  const right = normalise(cross(direction, Math.abs(direction[1]) > 0.98 ? [1, 0, 0] : [0, 1, 0]));
  const up = cross(direction, right);
  const center: Point = [0, 1, 2].map(axis => (bounds.min[axis] + bounds.max[axis]) / 2) as Point;
  const radius = Math.hypot(...subtract(bounds.max, center));
  if (radius <= 0) return;
  const size = Math.max(128, Math.min(512, lighting.shadowResolution));
  const unitsPerTexel = 2 * radius / (size - 4);
  const depth = new Float32Array(size * size).fill(Infinity);
  const map = compatibilityShadowMap({ size, unitsPerTexel, center, right, up, direction, depth });
  const { project } = map;
  for (const { geometry, terrain, material } of surfaces) {
    if (geometry.topology || material.alpha === "blend" || (!lighting.sunShadows && !terrain)) continue;
    const { indices, positions } = geometry;
    const vertices = Array.from({ length: positions.length / 3 }, (_, index) => {
      const [x, y, z] = project(pointAt(positions, index));
      return { x, y, z };
    });
    const count = indices?.length ?? vertices.length;
    for (let index = 0; index + 2 < count; index += 3) {
      const a = vertices[indices?.[index] ?? index], b = vertices[indices?.[index + 1] ?? index + 1];
      const c = vertices[indices?.[index + 2] ?? index + 2];
      trianglePixels(a, b, c, size, size, (pixel, u, v, w) => {
        const distance = a.z * u + b.z * v + c.z * w;
        if (distance < depth[pixel]) depth[pixel] = distance;
      });
    }
  }
  return map;
}

export function compatibilityShadowMap(source: ShadowSource): ShadowMap {
  const { size, unitsPerTexel, center, right, up, direction, depth } = source;
  const project = (point: Point, out: Point = [0,0,0]): Point => {
    const x = point[0]-center[0], y = point[1]-center[1], z = point[2]-center[2];
    out[0] = size/2 + (x*right[0]+y*right[1]+z*right[2])/unitsPerTexel;
    out[1] = size/2 + (x*up[0]+y*up[1]+z*up[2])/unitsPerTexel;
    out[2] = x*direction[0]+y*direction[1]+z*direction[2];
    return out;
  };
  return { bytes: depth.byteLength, source, project, light(x, y, z) {
    const tx = Math.floor(x), ty = Math.floor(y);
    if (tx < 0 || ty < 0 || tx + 1 >= size || ty + 1 >= size) return 1;
    const index = ty * size + tx;
    const front = z - unitsPerTexel * 1.7;
    const lower = Number(front <= depth[index]) * (1 - (x - tx)) + Number(front <= depth[index + 1]) * (x - tx);
    const upper = Number(front <= depth[index + size]) * (1 - (x - tx)) + Number(front <= depth[index + size + 1]) * (x - tx);
    return lower * (1 - (y - ty)) + upper * (y - ty);
  } };
}

// Opaque triangles finish synchronously. Blended draws retain their vertices
// until depth sorting and must never share this scratch space.
export const scratchVertexLimit = 65536;
export const vertexBytes = 9 * Float64Array.BYTES_PER_ELEMENT;
export function rasterScratch() {
  const world: Point[] = [], vertices: Vertex[] = [];
  let coordinates = new Float64Array();
  function resize(count: number) {
    coordinates = new Float64Array(count * 9);
    world.length = vertices.length = 0;
    // Exactly three contiguous doubles per vector. The tuple view lets the
    // clipper use the same operations on transient interpolated vertices.
    const point = (at: number) => coordinates.subarray(at, at + 3) as unknown as Point;
    for (let i=0; i<count; i++) {
      world.push(point(i*9));
      vertices.push({position:point(i*9 + 3), shadow:point(i*9 + 6), u:0, v:0, r:1, g:1, b:1, a:1, elevation:0});
    }
  }
  return {
    world, vertices,
    get bytes() { return coordinates.byteLength; },
    prepare(count: number) { if (count > vertices.length) resize(count); },
    trim(count: number) { if (!count || vertices.length > 4*count) resize(0); },
  };
}

export interface RasterTiming {
  clip?: number;
  callbacks?: number;
  sort?: number;
  transparent?: number;
  records?: number;
  clearMs?: number;
  backdropMs?: number;
  verticesMs?: number;
  rasterMs?: number;
  sortMs?: number;
  blendMs?: number;
  blendedTriangles?: number;
}

export function drawCompatibilityFrame(image: ImageData, depth: Float64Array, camera: ViewportCamera,
  surfaces: readonly CompatibilitySurface[], lighting: Lighting, shadowMap?: ShadowMap, picks?: CompatibilityPickBuffer,
  scratch = rasterScratch(), timing?: RasterTiming, lane?: RasterLane) {
  const started = timing ? performance.now() : 0;
  const { width, height, data } = image;
  const projection = compatibilityProjection(camera, width, height);
  const background = lighting.solid ? 0xff13110e : 0xff1b1814;
  const pixels = new Uint32Array(data.buffer, data.byteOffset, width * height);
  const block = lane ? 1 << laneShift : height;
  for (let row = lane ? lane.index * block : 0; row < height; row += block * (lane?.count ?? 1)) {
    const from = row * width, to = Math.min(height, row + block) * width;
    depth.fill(0, from, to);
    picks?.owners.fill(0, from, to);
    picks?.inverseDepth.fill(0, from, to);
    picks?.elevation.fill(0, from, to);
    pixels.fill(background, from, to);
  }
  const cleared = timing ? performance.now() : 0;
  // The backdrop shows only where no opaque surface wrote depth. It is drawn
  // after them, before blending, so covered pixels skip the sky lookup.
  let backdropMs = 0;
  const drawBackdrop = () => {
    if (lighting.solid || !lighting.backdrop || lighting.backdropIntensity <= 0) return;
    const beforeBackdrop = timing ? performance.now() : 0;
    const sky = lighting.backdrop;
    const { forward, up, right, focal } = projection;
    const exposure = lighting.exposure * lighting.backdropIntensity;
    for (let y = 0; y < height; y += 2) if (ownsRow(lane, y)) for (let x = 0; x < width; x += 2) {
      const at = y * width + x;
      const east = x + 1 < width, south = y + 1 < height;
      const open = depth[at] === 0, openEast = east && depth[at + 1] === 0;
      const openSouth = south && depth[at + width] === 0, openCorner = east && south && depth[at + width + 1] === 0;
      if (!open && !openEast && !openSouth && !openCorner) continue;
      const u = (x + 1 - width / 2) / focal, v = (height / 2 - y - 1) / focal;
      const sample = skyOffset(sky, forward[0] + right[0] * u + up[0] * v,
        forward[1] + right[1] * u + up[1] * v, forward[2] + right[2] * u + up[2] * v);
      for (let channel = 0; channel < 3; channel++) {
        const value = encode(sky.data[sample + channel], exposure);
        const offset = at * 4 + channel;
        if (open) data[offset] = value;
        if (openEast) data[offset + 4] = value;
        if (openSouth) data[offset + width * 4] = value;
        if (openCorner) data[offset + width * 4 + 4] = value;
      }
    }
    if (timing) backdropMs = performance.now() - beforeBackdrop;
  };
  const backdrop = timing ? performance.now() : 0;
  let verticesMs = 0;
  const translucent: { depth: number; draw(): void }[] = [];
  for (const [surfaceIndex, surface] of surfaces.entries()) {
    const vertexStart = timing ? performance.now() : 0;
    const { geometry, material, mirrored } = surface;
    const { positions, indices, uv, colours, topology, elevations } = geometry;
    const record = surface.objectId ? picks : undefined;
    const colour = lighting.solid && !material.unlit ? clay : material.colour;
    const texture = lighting.solid && material.alpha !== "mask" ? undefined : material.texture;
    const modulated = !lighting.solid && !!colours;
    const alpha = lighting.solid && material.alpha === "blend" ? "opaque" : material.alpha;
    const shadows = !material.unlit && (lighting.sunShadows || surface.terrain) ? shadowMap : undefined;
    const n = positions.length / 3;
    const storage = alpha === "blend" || n > scratchVertexLimit ? rasterScratch() : scratch;
    storage.prepare(n);
    const { world, vertices } = storage;
    for (let index = 0; index < n; index++) {
      const point = world[index];
      point[0] = positions[index*3];
      point[1] = positions[index*3+1];
      point[2] = positions[index*3+2];
      const v = vertices[index];
      projection.view(point,v.position);
      if (shadows) shadows.project(point,v.shadow);
      else v.shadow.fill(0);
      v.u = uv?.[index*2] ?? 0;
      v.v = uv?.[index*2+1] ?? 0;
      v.r = modulated ? colours[index*4] : 1;
      v.g = modulated ? colours[index*4+1] : 1;
      v.b = modulated ? colours[index*4+2] : 1;
      v.a = modulated ? colours[index*4+3] : 1;
      v.elevation = elevations?.[index] ?? 0;
    }
    if (timing) verticesMs += performance.now() - vertexStart;
    const count = indices?.length ?? n;
    const exposure = material.unlit ? 1 : lighting.exposure;

    if (topology) {
      const paint = (x: number, y: number, d: number) => {
        const col = Math.floor(x), row = Math.floor(y);
        if (col < 0 || col >= width || row < 0 || row >= height || !ownsRow(lane, row)) return;
        const index = row * width + col;
        if (depth[index] > d + 1e-6) return;
        depth[index] = d;
        if (record) {
          record.owners[index] = surfaceIndex + 1;
          record.inverseDepth[index] = d;
        }
        for (let channel = 0; channel < 3; channel++) data[index * 4 + channel] = srgb[Math.round(
          Math.max(0, Math.min(1, colour[channel])) * (srgb.length - 1))];
      };
      for (let index = 0; index + (topology === "lines" ? 1 : 0) < count; index += topology === "lines" ? 2 : 1) {
        const a = vertices[indices?.[index] ?? index];
        const b = topology === "lines" ? vertices[indices?.[index + 1] ?? index + 1] : a;
        const aDepth = a.position[2], bDepth = b.position[2];
        if (Math.max(aDepth, bDepth) < camera.near || Math.min(aDepth, bDepth) > camera.far) continue;
        const start = aDepth < camera.near ? interpolate(a, b, (camera.near - aDepth) / (bDepth - aDepth)) : a;
        const end = bDepth < camera.near ? interpolate(b, a, (camera.near - bDepth) / (aDepth - bDepth)) : b;
        const p = projection.screen(...start.position), q = projection.screen(...end.position);
        // Limit steps even for geometry that projects beyond the viewport.
        const steps = Math.max(1, Math.min(width + height, Math.ceil(Math.hypot(p.x - q.x, p.y - q.y))));
        for (let step = 0; step <= steps; step++) {
          const t = step / steps;
          paint(p.x + (q.x - p.x) * t, p.y + (q.y - p.y) * t, (1 - t) / start.position[2] + t / end.position[2]);
          if (topology === "points") paint(p.x + 1, p.y, 1 / start.position[2]);
        }
      }
      continue;
    }

    const near = camera.near, far = camera.far;
    const [eyeX, eyeY, eyeZ] = camera.eye;
    const sunColour = lighting.sun?.color ?? noSun;
    const cutoff = material.cutoff ?? 0.5;
    const blend = alpha === "blend", mask = alpha === "mask";
    for (let index = 0; index + 2 < count; index += 3) {
      const ia = indices?.[index] ?? index, ib = indices?.[index + 1] ?? index + 1, ic = indices?.[index + 2] ?? index + 2;
      const va = vertices[ia], vb = vertices[ib], vc = vertices[ic];
      const za = va.position[2], zb = vb.position[2], zc = vc.position[2];
      let polygon: Vertex[];
      // Clip only triangles that cross the near or far plane.
      if (za - near >= 0 && zb - near >= 0 && zc - near >= 0 && za - far <= 0 && zb - far <= 0 && zc - far <= 0) {
        polygon = [va, vb, vc];
      } else {
        const beforeClip = timing ? performance.now() : 0;
        polygon = clipDepth(clipDepth([va, vb, vc], near, 1), far, -1);
        if (timing) timing.clip = (timing.clip ?? 0) + performance.now() - beforeClip;
        if (polygon.length < 3) continue;
      }
      if (lane) {
        let top = Infinity, bottom = -Infinity;
        for (const vertex of polygon) {
          const { y } = projection.screen(vertex.position[0], vertex.position[1], vertex.position[2]);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
        const y0 = Math.max(0, Math.ceil(top - 0.5)), y1 = Math.min(height - 1, Math.floor(bottom - 0.5));
        if (y1 < y0 || !ownsRows(lane, y0, y1)) continue;
      }
      const wa = world[ia], wb = world[ib], wc = world[ic];
      const e1x = wb[0] - wa[0], e1y = wb[1] - wa[1], e1z = wb[2] - wa[2];
      const e2x = wc[0] - wa[0], e2y = wc[1] - wa[1], e2z = wc[2] - wa[2];
      const crossX = e1y * e2z - e1z * e2y, crossY = e1z * e2x - e1x * e2z, crossZ = e1x * e2y - e1y * e2x;
      const length = Math.hypot(crossX, crossY, crossZ) || 1;
      let nx = crossX / length, ny = crossY / length, nz = crossZ / length;
      if (mirrored) { nx = -nx; ny = -ny; nz = -nz; }
      if (material.doubleSided && nx * (eyeX - wa[0]) + ny * (eyeY - wa[1]) + nz * (eyeZ - wa[2]) < 0) {
        nx = -nx; ny = -ny; nz = -nz;
      }
      const sun = lighting.sun;
      const towardSun = sun && Math.max(0, -(nx * sun.direction[0] + ny * sun.direction[1] + nz * sun.direction[2]));
      const direct = typeof towardSun === "number" && sun ? towardSun * sun.intensity * 0.29 : 0;
      const ambientSample = skyOffset(lighting.sky, nx, ny, nz);
      const skyData = lighting.sky.data;
      const ambientR = material.unlit ? 1 : 0.24 + 0.42 * lighting.ambientIntensity * skyData[ambientSample];
      const ambientG = material.unlit ? 1 : 0.24 + 0.42 * lighting.ambientIntensity * skyData[ambientSample + 1];
      const ambientB = material.unlit ? 1 : 0.24 + 0.42 * lighting.ambientIntensity * skyData[ambientSample + 2];
      const directR = material.unlit ? 0 : sunColour[0] * direct;
      const directG = material.unlit ? 0 : sunColour[1] * direct;
      const directB = material.unlit ? 0 : sunColour[2] * direct;
      const a = polygon[0], p = projection.screen(a.position[0], a.position[1], a.position[2]);
      for (let corner = 1; corner + 1 < polygon.length; corner++) {
        const b = polygon[corner], c = polygon[corner + 1];
        const q = projection.screen(b.position[0], b.position[1], b.position[2]);
        const r = projection.screen(c.position[0], c.position[1], c.position[2]);
        if (!material.doubleSided && edge(p, q, r.x, r.y) * (mirrored ? -1 : 1) >= 0) continue;
        if (blend) {
          translucent.push({ depth: a.position[2] + b.position[2] + c.position[2], draw: () => trianglePixels(p, q, r, width, height,
            (pixel, w0, w1, w2) => {
              const aWeight = w0 / a.position[2], bWeight = w1 / b.position[2], cWeight = w2 / c.position[2];
              const inverseDepth = aWeight + bWeight + cWeight;
              if (inverseDepth <= depth[pixel]) return;
              const u = aWeight / inverseDepth, v = bWeight / inverseDepth, w = cWeight / inverseDepth;
              let tr = 1, tg = 1, tb = 1, ta = 1;
              if (texture) {
                const tx = textureCoordinate(a.u * u + b.u * v + c.u * w, texture.width, texture.wrapU);
                const ty = textureCoordinate(a.v * u + b.v * v + c.v * w, texture.height, texture.wrapV);
                const offset = (ty * texture.width + tx) * 4;
                if (!lighting.solid) {
                  tr = linear[texture.data[offset]];
                  tg = linear[texture.data[offset + 1]];
                  tb = linear[texture.data[offset + 2]];
                }
                ta = texture.data[offset + 3] / 255;
              }
              const opacity = colour[3] * ta * (a.a * u + b.a * v + c.a * w);
              if (opacity <= 0) return;
              const light = shadows && direct > 0 ? shadows.light(
                a.shadow[0] * u + b.shadow[0] * v + c.shadow[0] * w,
                a.shadow[1] * u + b.shadow[1] * v + c.shadow[1] * w,
                a.shadow[2] * u + b.shadow[2] * v + c.shadow[2] * w,
              ) : 1;
              const red = encode(colour[0] * tr * (a.r * u + b.r * v + c.r * w) * (ambientR + directR * light), exposure);
              const green = encode(colour[1] * tg * (a.g * u + b.g * v + c.g * w) * (ambientG + directG * light), exposure);
              const blue = encode(colour[2] * tb * (a.b * u + b.b * v + c.b * w) * (ambientB + directB * light), exposure);
              const offset = pixel * 4;
              const mix = Math.min(1, opacity);
              data[offset] = red * mix + data[offset] * (1 - mix);
              data[offset + 1] = green * mix + data[offset + 1] * (1 - mix);
              data[offset + 2] = blue * mix + data[offset + 2] * (1 - mix);
              if (record) {
                record.owners[pixel] = surfaceIndex + 1;
                record.inverseDepth[pixel] = inverseDepth;
                record.elevation[pixel] = elevations ? a.elevation * u + b.elevation * v + c.elevation * w : 0;
              }
            }, lane) });
          continue;
        }
        // Opaque and masked triangles: the same coverage rule and shading as
        // trianglePixels with the per-pixel callback, without per-triangle closures.
        const beforeDraw = timing ? performance.now() : 0;
        const area = edge(p, q, r.x, r.y);
        if (Math.abs(area) < 1e-8) continue;
        const x0 = Math.max(0, Math.ceil(Math.min(p.x, q.x, r.x) - 0.5));
        const x1 = Math.min(width - 1, Math.floor(Math.max(p.x, q.x, r.x) - 0.5));
        const y0 = Math.max(0, Math.ceil(Math.min(p.y, q.y, r.y) - 0.5));
        const y1 = Math.min(height - 1, Math.floor(Math.max(p.y, q.y, r.y) - 0.5));
        if (x1 < x0 || y1 < y0) continue;
        const w0Step = (q.y - r.y) / area, w1Step = (r.y - p.y) / area, w2Step = (p.y - q.y) / area;
        const az = a.position[2], bz = b.position[2], cz = c.position[2];
        const shaded = !!shadows && direct > 0;
        for (let y = y0; y <= y1; y++) {
          if (!ownsRow(lane, y)) continue;
          let w0 = edge(q, r, x0 + 0.5, y + 0.5) / area;
          let w1 = edge(r, p, x0 + 0.5, y + 0.5) / area;
          let w2 = edge(p, q, x0 + 0.5, y + 0.5) / area;
          let pixel = y * width + x0;
          for (let x = x0; x <= x1; x++, pixel++, w0 += w0Step, w1 += w1Step, w2 += w2Step) {
            if (!(w0 >= -1e-8 && w1 >= -1e-8 && w2 >= -1e-8)) continue;
            const aWeight = w0 / az, bWeight = w1 / bz, cWeight = w2 / cz;
            const inverseDepth = aWeight + bWeight + cWeight;
            if (inverseDepth <= depth[pixel]) continue;
            const u = aWeight / inverseDepth, v = bWeight / inverseDepth, w = cWeight / inverseDepth;
            let tr = 1, tg = 1, tb = 1, ta = 1;
            if (texture) {
              const tx = textureCoordinate(a.u * u + b.u * v + c.u * w, texture.width, texture.wrapU);
              const ty = textureCoordinate(a.v * u + b.v * v + c.v * w, texture.height, texture.wrapV);
              const offset = (ty * texture.width + tx) * 4;
              if (!lighting.solid) {
                tr = linear[texture.data[offset]];
                tg = linear[texture.data[offset + 1]];
                tb = linear[texture.data[offset + 2]];
              }
              ta = texture.data[offset + 3] / 255;
            }
            if (mask && colour[3] * ta * (a.a * u + b.a * v + c.a * w) < cutoff) continue;
            const light = shaded ? shadows!.light(
              a.shadow[0] * u + b.shadow[0] * v + c.shadow[0] * w,
              a.shadow[1] * u + b.shadow[1] * v + c.shadow[1] * w,
              a.shadow[2] * u + b.shadow[2] * v + c.shadow[2] * w,
            ) : 1;
            const offset = pixel * 4;
            data[offset] = encode(colour[0] * tr * (a.r * u + b.r * v + c.r * w) * (ambientR + directR * light), exposure);
            data[offset + 1] = encode(colour[1] * tg * (a.g * u + b.g * v + c.g * w) * (ambientG + directG * light), exposure);
            data[offset + 2] = encode(colour[2] * tb * (a.b * u + b.b * v + c.b * w) * (ambientB + directB * light), exposure);
            if (record) {
              record.owners[pixel] = surfaceIndex + 1;
              record.inverseDepth[pixel] = inverseDepth;
              record.elevation[pixel] = elevations ? a.elevation * u + b.elevation * v + c.elevation * w : 0;
            }
            depth[pixel] = inverseDepth;
          }
        }
        if (timing) timing.callbacks = (timing.callbacks ?? 0) + performance.now() - beforeDraw;
      }
    }
  }
  drawBackdrop();
  const beforeSort = timing ? performance.now() : 0;
  translucent.sort((a, b) => b.depth - a.depth);
  const afterSort = timing ? performance.now() : 0;
  for (const { draw } of translucent) draw();
  if (timing) {
    const blended = performance.now() - afterSort;
    timing.records = (timing.records ?? 0) + translucent.length;
    timing.sort = (timing.sort ?? 0) + afterSort - beforeSort;
    timing.transparent = (timing.transparent ?? 0) + blended;
    Object.assign(timing, {
      clearMs: cleared - started, backdropMs, verticesMs,
      rasterMs: Math.max(0, beforeSort - backdrop - verticesMs - backdropMs), sortMs: afterSort - beforeSort,
      blendMs: blended, blendedTriangles: translucent.length,
    });
  }
  return projection;
}
