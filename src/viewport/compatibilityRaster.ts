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
  elevations?: readonly number[];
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

interface Lighting {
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
const srgb = Uint8ClampedArray.from({ length: 4096 }, (_, index) => {
  const value = index / 4095;
  return 255 * (value < 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055);
});
const linear = Float32Array.from({ length: 256 }, (_, index) => {
  const value = index / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});

const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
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

interface PixelPoint { x: number; y: number }

const edge = (a: PixelPoint, b: PixelPoint, x: number, y: number) =>
  (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);

function trianglePixels(a: PixelPoint, b: PixelPoint, c: PixelPoint, width: number, height: number,
  atPixel: (index: number, w0: number, w1: number, w2: number) => void) {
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

interface ShadowMap {
  bytes: number;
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
  const project = (point: Point, out: Point = [0,0,0]): Point => {
    const x = point[0]-center[0], y = point[1]-center[1], z = point[2]-center[2];
    out[0] = size/2 + (x*right[0]+y*right[1]+z*right[2])/unitsPerTexel;
    out[1] = size/2 + (x*up[0]+y*up[1]+z*up[2])/unitsPerTexel;
    out[2] = x*direction[0]+y*direction[1]+z*direction[2];
    return out;
  };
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
  return { bytes: depth.byteLength, project, light(x, y, z) {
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
  scratch = rasterScratch(), timing?: RasterTiming) {
  const started = timing ? performance.now() : 0;
  const { width, height, data } = image;
  const projection = compatibilityProjection(camera, width, height);
  depth.fill(0);
  picks?.owners.fill(0);
  picks?.inverseDepth.fill(0);
  picks?.elevation.fill(0);
  const background = lighting.solid ? 0xff13110e : 0xff1b1814;
  new Uint32Array(data.buffer, data.byteOffset, width * height).fill(background);
  const cleared = timing ? performance.now() : 0;
  if (!lighting.solid && lighting.backdrop && lighting.backdropIntensity > 0) {
    const sky = lighting.backdrop;
    const { forward, up, right, focal } = projection;
    const exposure = lighting.exposure * lighting.backdropIntensity;
    for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) {
      const u = (x + 1 - width / 2) / focal, v = (height / 2 - y - 1) / focal;
      const sample = skyOffset(sky, forward[0] + right[0] * u + up[0] * v,
        forward[1] + right[1] * u + up[1] * v, forward[2] + right[2] * u + up[2] * v);
      for (let channel = 0; channel < 3; channel++) {
        const value = encode(sky.data[sample + channel], exposure);
        const offset = (y * width + x) * 4 + channel;
        data[offset] = value;
        if (x + 1 < width) data[offset + 4] = value;
        if (y + 1 < height) {
          data[offset + width * 4] = value;
          if (x + 1 < width) data[offset + width * 4 + 4] = value;
        }
      }
    }
  }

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
        if (col < 0 || col >= width || row < 0 || row >= height) return;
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

    for (let index = 0; index + 2 < count; index += 3) {
      const ia = indices?.[index] ?? index, ib = indices?.[index + 1] ?? index + 1, ic = indices?.[index + 2] ?? index + 2;
      const beforeClip = timing ? performance.now() : 0;
      const polygon = clipDepth(clipDepth([vertices[ia], vertices[ib], vertices[ic]], camera.near, 1), camera.far, -1);
      if (timing) timing.clip = (timing.clip ?? 0) + performance.now() - beforeClip;
      if (polygon.length < 3) continue;
      let normal = normalise(cross(subtract(world[ib], world[ia]), subtract(world[ic], world[ia])));
      if (mirrored) normal = [-normal[0], -normal[1], -normal[2]];
      if (material.doubleSided && dot(normal, subtract(camera.eye, world[ia])) < 0) {
        normal = [-normal[0], -normal[1], -normal[2]];
      }
      const towardSun = lighting.sun && Math.max(0, -dot(normal, lighting.sun.direction));
      const direct = typeof towardSun === "number" && lighting.sun ? towardSun * lighting.sun.intensity * 0.29 : 0;
      const ambientSample = skyOffset(lighting.sky, ...normal);
      const ambient = (channel: number) => material.unlit ? 1
        : 0.24 + 0.42 * lighting.ambientIntensity * lighting.sky.data[ambientSample + channel];
      const [ar, ag, ab] = [ambient(0), ambient(1), ambient(2)];
      const [dr, dg, db] = (lighting.sun?.color ?? [0, 0, 0]).map(value => material.unlit ? 0 : value * direct);
      const a = polygon[0], p = projection.screen(...a.position);
      for (let corner = 1; corner + 1 < polygon.length; corner++) {
        const b = polygon[corner], c = polygon[corner + 1];
        const q = projection.screen(...b.position), r = projection.screen(...c.position);
        if (!material.doubleSided && edge(p, q, r.x, r.y) * (mirrored ? -1 : 1) >= 0) continue;
        const draw = () => trianglePixels(p, q, r, width, height, (pixel, w0, w1, w2) => {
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
          const opacity = alpha === "mask" || alpha === "blend" ? colour[3] * ta * (a.a * u + b.a * v + c.a * w) : 1;
          if (alpha === "mask" && opacity < (material.cutoff ?? 0.5) || alpha === "blend" && opacity <= 0) return;
          const light = shadows && direct > 0 ? shadows.light(
            a.shadow[0] * u + b.shadow[0] * v + c.shadow[0] * w,
            a.shadow[1] * u + b.shadow[1] * v + c.shadow[1] * w,
            a.shadow[2] * u + b.shadow[2] * v + c.shadow[2] * w,
          ) : 1;
          const red = encode(colour[0] * tr * (a.r * u + b.r * v + c.r * w) * (ar + dr * light), exposure);
          const green = encode(colour[1] * tg * (a.g * u + b.g * v + c.g * w) * (ag + dg * light), exposure);
          const blue = encode(colour[2] * tb * (a.b * u + b.b * v + c.b * w) * (ab + db * light), exposure);
          const offset = pixel * 4;
          const mix = alpha === "blend" ? Math.min(1, opacity) : 1;
          data[offset] = red * mix + data[offset] * (1 - mix);
          data[offset + 1] = green * mix + data[offset + 1] * (1 - mix);
          data[offset + 2] = blue * mix + data[offset + 2] * (1 - mix);
          if (record) {
            record.owners[pixel] = surfaceIndex + 1;
            record.inverseDepth[pixel] = inverseDepth;
            record.elevation[pixel] = elevations ? a.elevation * u + b.elevation * v + c.elevation * w : 0;
          }
          if (alpha !== "blend") depth[pixel] = inverseDepth;
        });
        if (alpha === "blend") translucent.push({ depth: a.position[2] + b.position[2] + c.position[2], draw });
        else if (timing) {
          const beforeDraw = performance.now();
          draw();
          timing.callbacks = (timing.callbacks ?? 0) + performance.now() - beforeDraw;
        } else draw();
      }
    }
  }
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
      clearMs: cleared - started, backdropMs: backdrop - cleared, verticesMs,
      rasterMs: Math.max(0, beforeSort - backdrop - verticesMs), sortMs: afterSort - beforeSort,
      blendMs: blended, blendedTriangles: translucent.length,
    });
  }
  return projection;
}
