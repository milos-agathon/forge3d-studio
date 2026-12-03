/**
 * Polygon meshes for the viewport overlay.
 *
 * The still fills polygons with the engine's polygon rasterizer on the
 * frame; the viewport is a live preview, so it rebuilds the same rings as a
 * draped triangle mesh. Colour, opacity, ring and hole semantics come from
 * the project layer; earcut does the triangulation (THREE.ShapeUtils).
 */
import * as THREE from "three";

import type { HeightPreview } from "./cartography.ts";
import { worldPosition } from "./cartography.ts";

export const polygonRenderOrder = 3;

export interface PolygonMeshData {
  positions: Float32Array;
  indices: Uint32Array;
}

/** Signed area of a ring in the lattice's own 2D frame (u, v). */
function signedArea(ring: [number, number][]): number {
  let area = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const [x0, y0] = ring[index];
    const [x1, y1] = ring[(index + 1) % ring.length];
    area += x0 * y1 - x1 * y0;
  }
  return area / 2;
}

type UV = [number, number];
export type Position = [number, number, number];
export type PolygonPart = Position[][] & { triangles?: number[][] };

function normalizeRing(raw: UV[], exterior: boolean) {
  const ring = raw.filter(([u,v], i) => !i || u !== raw[i-1][0] || v !== raw[i-1][1]);
  const area = signedArea(ring);
  if (ring.length < 3 || !Number.isFinite(area) || !area) return [];
  if ((area > 0) !== exterior) ring.reverse();
  if (ring[0][0] === ring.at(-1)![0] && ring[0][1] === ring.at(-1)![1]) ring.pop();
  return ring;
}

function triangulate(rings: UV[][]) {
  const [outer, ...holes] = rings.map(ring => ring.map(([x,y]) => new THREE.Vector2(x,y)));
  return THREE.ShapeUtils.triangulateShape(outer, holes);
}

export function polygonTriangles(part: PolygonPart) {
  return part.triangles ?? triangulate(part.map(ring => ring.map(([x,,z]) => [x,z])));
}

export function placePolygons(exteriors: UV[][], holes: UV[][][], preview: HeightPreview,
  span: [number,number], zScale: number, lift: number): PolygonPart[] {
  const parts: PolygonPart[] = [];
  for (const [i, raw] of exteriors.entries()) {
    const outer = normalizeRing(raw, true);
    if (!outer.length) continue;
    const interiors = (holes[i] ?? []).map(r => normalizeRing(r, false)).filter(r => r.length);
    const rings = [outer, ...interiors];
    const part: PolygonPart = rings.map(ring => ring.map(([u,v]) => worldPosition(preview, span, zScale, u, v, lift)));
    // Field makes its diagonal and hole-bridge choices in source UV space.
    // A non-square DEM can change Earcut's choices if triangulated in metres.
    part.triangles = triangulate(rings);
    if (part.triangles.length) parts.push(part);
  }
  return parts;
}

function meshData(parts: PolygonPart[]): PolygonMeshData {
  const positions: number[] = [], indices: number[] = [];
  for (const rings of parts) {
    const triangles = polygonTriangles(rings);
    if (!triangles.length) continue;
    const base = positions.length / 3;
    for (const ring of rings) for (const p of ring) positions.push(...p);
    for (const tri of triangles) indices.push(base + tri[0], base + tri[1], base + tri[2]);
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

export function buildPolygonGeometry(exteriors: UV[][], holes: UV[][][], preview: HeightPreview,
  span: [number,number], zScale: number, lift: number) {
  return meshData(placePolygons(exteriors, holes, preview, span, zScale, lift));
}

export function buildPolygonMesh(parts: PolygonPart[], colour: [number, number, number, number]) {
  const { positions, indices } = meshData(parts);
  if (!positions.length) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color(colour[0], colour[1], colour[2]),
    roughness: 0.95, metalness: 0, transparent: colour[3] < 1, opacity: colour[3],
    side: THREE.DoubleSide, depthWrite: false, polygonOffset: true,
    polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = polygonRenderOrder;
  mesh.frustumCulled = false;
  return mesh;
}
