import type { Camera } from "@forge3d/web";
import { BufferGeometry, Float32BufferAttribute, Uint32BufferAttribute, Vector3 } from "three";
import type { ThinPrimitive } from "./gltfPrimitives";

/** GLTFLoader's line and non-attenuated point materials have a one-pixel
 * footprint. Expand them at the submitted lens so scatter depth, alpha and
 * VP-06's triangle coverage tests use the same geometry. */
export function rasterizedPrimitive(source: BufferGeometry, type: ThinPrimitive, camera: Camera,
  size: { width: number; height: number }): BufferGeometry {
  const result = new BufferGeometry();
  const index = source.index!, position = source.getAttribute("position");
  const interpolated = Object.entries(source.attributes)
    .filter(([name]) => name.startsWith("uv") || name === "color")
    .map(([name, attribute]) => ({ name, attribute, values: [] as number[] }));
  const spriteUv = type === "points" && !source.hasAttribute("uv") ? [] as number[] : undefined;
  const { position: eye, target, near, far } = camera.toInput();
  const origin = new Vector3(...eye), axis = new Vector3(...target).sub(origin).normalize();
  const positions: number[] = [], indices: number[] = [];
  const a = new Vector3(), b = new Vector3(), left = new Vector3(), right = new Vector3();
  const stride = type === "lines" ? 2 : 1;
  const distance = (point: Vector3) => axis.dot(point) - axis.dot(origin);
  for (let i = 0; i < index.count; i += stride) {
    const va = index.getX(i), vb = stride === 1 ? va : index.getX(i + 1);
    a.fromBufferAttribute(position, va);
    b.fromBufferAttribute(position, vb);
    const za = distance(a), zb = distance(b), delta = zb - za;
    if (Math.max(za, zb) < near || Math.min(za, zb) > far) continue;
    let first = 0, last = 1;
    if (delta) {
      const p = (near - za) / delta, q = (far - za) / delta;
      first = Math.max(0, Math.min(p, q));
      last = Math.min(1, Math.max(p, q));
    }
    const p = camera.worldToScreen(left.copy(a).lerp(b, first).toArray(), size);
    const q = camera.worldToScreen(right.copy(a).lerp(b, last).toArray(), size);
    if (!p || !q) continue;
    if (Math.max(p.x, q.x) < -.5 || Math.min(p.x, q.x) > size.width + .5 ||
        Math.max(p.y, q.y) < -.5 || Math.min(p.y, q.y) > size.height + .5) continue;
    const dx = q.x - p.x, dy = q.y - p.y, length = Math.hypot(dx, dy);
    const corners = length > 1e-5
      ? [[p.x - dy / (2 * length), p.y + dx / (2 * length), p.depth],
        [p.x + dy / (2 * length), p.y - dx / (2 * length), p.depth],
        [q.x + dy / (2 * length), q.y - dx / (2 * length), q.depth],
        [q.x - dy / (2 * length), q.y + dx / (2 * length), q.depth]]
      : [[p.x - .5, p.y + .5, p.depth], [p.x - .5, p.y - .5, p.depth],
        [p.x + .5, p.y - .5, p.depth], [p.x + .5, p.y + .5, p.depth]];
    const firstVertex = positions.length / 3;
    for (const [x, y, depth] of corners) positions.push(...camera.screenToWorld(x, y, depth, size));
    indices.push(firstVertex, firstVertex + 1, firstVertex + 2, firstVertex, firstVertex + 2, firstVertex + 3);
    spriteUv?.push(0, 1, 0, 0, 1, 0, 1, 1);
    for (const { attribute, values } of interpolated) for (const t of [first, first, last, last]) {
      for (let channel = 0; channel < attribute.itemSize; channel++) {
        values.push(attribute.getComponent(va, channel) * (1 - t) + attribute.getComponent(vb, channel) * t);
      }
    }
  }
  const normals = new Float32Array(positions.length);
  for (let i = 2; i < normals.length; i += 3) normals[i] = 1;
  result.setAttribute("position", new Float32BufferAttribute(positions, 3));
  result.setAttribute("normal", new Float32BufferAttribute(normals, 3));
  if (spriteUv?.length) result.setAttribute("uv", new Float32BufferAttribute(spriteUv, 2));
  for (const { name, attribute, values } of interpolated) {
    result.setAttribute(name, new Float32BufferAttribute(values, attribute.itemSize));
  }
  result.setIndex(new Uint32BufferAttribute(indices, 1));
  return result;
}
