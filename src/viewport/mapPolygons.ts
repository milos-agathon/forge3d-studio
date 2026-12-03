import { Box3, Color, Vector3 } from "three";
import type { Camera, VectorLayers } from "@forge3d/web";
import type { TerrainPreview } from "../bridge/types";
import type { LightingSun } from "./lighting";
import { polygonTriangles, type PolygonPart, type Position } from "./polygonMesh.ts";
import { studioUnitsPerGroundUnit } from "./forge3dWebMapping.ts";
import { vectorDisplayColor } from "./viewportObjects.ts";

type RGBA = [number, number, number, number];

export interface MapFillLayer {
  uuid: string;
  colour: RGBA;
  parts: PolygonPart[];
  center: Position;
  triangleVertices: number;
  surfaces: FillSurface[];
}

interface FillSurface {
  points: Position[];
  normals: Vector3[];
  faces: { indices: number[]; normal: Vector3; divisions: number }[];
}

export function prepareFill(uuid: string, colour: RGBA, placed: PolygonPart[], preview: TerrainPreview) {
  const scale = studioUnitsPerGroundUnit(preview);
  const bounds = new Box3(), point = new Vector3();
  const parts: PolygonPart[] = [];
  let triangleVertices = 0;
  const surfaces: FillSurface[] = [];
  for (const part of placed) {
    // Field triangulates before writing its Float32 position attribute. Its
    // vertex normals and bounding sphere then use the stored positions.
    const triangles = polygonTriangles(part);
    if (!triangles.length) continue;
    const source = part.flat();
    const points = source.map(p => p.map(v => Math.fround(v) / scale) as Position);
    const normals = points.map(() => new Vector3());
    const faces = triangles.map(corners => {
      const [a, b, c] = corners.map(i => new Vector3(...points[i]));
      const normal = c.sub(b).cross(a.sub(b));
      for (const index of corners) normals[index].add(normal);
      return { indices: corners, normal: normal.normalize(), divisions: 1 };
    });
    for (const n of normals) n.normalize();
    // Bound the lighting interpolation spacing by the change of normal across
    // this face. All new samples stay on Field's original triangle plane.
    const maxDivisions = Math.min(8, Math.max(1, Math.floor(Math.sqrt(1000000 / faces.length))));
    for (const face of faces) {
      const [a,b,c] = face.indices.map(i => normals[i]);
      const variation = Math.max(a.distanceTo(b), b.distanceTo(c), c.distanceTo(a));
      face.divisions = Math.max(1, Math.min(maxDivisions, Math.ceil(variation * 6)));
      triangleVertices += 3 * face.divisions ** 2;
    }
    for (const p of points) bounds.expandByPoint(point.fromArray(p));
    parts.push(part.map(ring => ring.map(p => p.map(v => v / scale) as Position)));
    surfaces.push({ points, normals, faces });
  }
  if (parts.length) return { uuid, colour, parts, center: bounds.getCenter(point).toArray(), triangleVertices, surfaces };
}

export function orderFills(layers: MapFillLayer[], camera: Camera) {
  const [x,y,z] = camera.forward;
  const depth = ({center: c}: MapFillLayer) => x*c[0] + y*c[1] + z*c[2];
  return [...layers].sort((a,b) => Number(a.colour[3] < 1) - Number(b.colour[3] < 1)
    || (a.colour[3] < 1 ? depth(b)-depth(a) : 0));
}

export interface FillLight {
  sun: LightingSun;
  view: Vector3;
  sky: number;
  irradiance?: (normal: Vector3) => readonly number[];
  eye?: Vector3;
}

// Evaluate Field's rough, nonmetallic material in linear space at each sample.
function fillColor(fill: MapFillLayer, n: Vector3, view: Vector3, exposure: number, light: FillLight): RGBA {
  const { sun, sky } = light;
  const l = new Vector3(...sun.direction).negate(), h = view.clone().add(l).normalize();
  const nl = Math.max(0,n.dot(l)), nv = Math.max(0,n.dot(view)), nh = Math.max(0,n.dot(h));
  const vh = Math.max(0,view.dot(h)), a2 = .95 ** 4;
  const distribution = a2 / (Math.PI * (nh*nh*(a2-1)+1)**2);
  const visibility = .5 / Math.max(1e-6,nl*Math.sqrt(a2+(1-a2)*nv*nv) + nv*Math.sqrt(a2+(1-a2)*nl*nl));
  const specular = (.04 + .96*(1-vh)**5)*visibility*distribution;
  const ambient = sky && light.irradiance ? light.irradiance(n) : [0,0,0];
  const channels = sun.color.map((v,i)=>sun.intensity*nl*v*(fill.colour[i]/Math.PI+specular) +
    sky*ambient[i]*(fill.colour[i]+.04));
  return [...vectorDisplayColor(new Color(channels[0],channels[1],channels[2]), exposure),fill.colour[3]];
}

function shadeSurface(fill: MapFillLayer, part: number, exposure: number, light: FillLight) {
  const { points, normals, faces } = fill.surfaces[part];
  const count = faces.reduce((sum, f) => sum + 3 * f.divisions ** 2, 0);
  const shadedVertices = new Float32Array(count * 6);
  let offset = 0;
  const position = new Vector3(), normal = new Vector3(), view = new Vector3();
  for (const { indices, normal: faceNormal, divisions } of faces) {
    const [a,b,c] = indices.map(i => new Vector3(...points[i]));
    const [na,nb,nc] = indices.map(i => normals[i]);
    const back = faceNormal.dot(light.eye ? view.copy(light.eye).sub(a) : light.view) < 0;
    function vertex(i: number, j: number) {
      const u = i / divisions, v = j / divisions, w = 1 - u - v;
      position.copy(a).multiplyScalar(w).addScaledVector(b,u).addScaledVector(c,v);
      normal.copy(na).multiplyScalar(w).addScaledVector(nb,u).addScaledVector(nc,v).normalize();
      if (back) normal.negate();
      const direction = light.eye ? view.copy(light.eye).sub(position).normalize() : light.view;
      const rgb = fillColor(fill, normal, direction, exposure, light);
      position.toArray(shadedVertices, offset);
      shadedVertices[offset+3] = rgb[0];
      shadedVertices[offset+4] = rgb[1];
      shadedVertices[offset+5] = rgb[2];
      offset += 6;
    }
    for (let i = 0; i < divisions; i++) for (let j = 0; j < divisions - i; j++) {
      vertex(i,j); vertex(i+1,j); vertex(i,j+1);
      if (i+j+1 < divisions) { vertex(i+1,j); vertex(i+1,j+1); vertex(i,j+1); }
    }
  }
  return shadedVertices;
}

export function addMapFills(vectors: VectorLayers, fills: readonly MapFillLayer[], firstId: number,
  strokeCount: number, exposure: number, light: FillLight) {
  let id = firstId;
  for (const [order, fill] of fills.entries()) {
    vectors.add({ name: fill.uuid, zOrder: order - fills.length - strokeCount,
      style: { opacity: fill.colour[3] === 1 ? 1 - 2 ** -24 : 1, drape: false, extrusion: 0, depthBias: .01 },
      features: fill.parts.map((rings,index) => {
        const shadedVertices = shadeSurface(fill, index, exposure, light);
        const color: RGBA = [shadedVertices[3], shadedVertices[4], shadedVertices[5], fill.colour[3]];
        return {kind: "polygon", id: id++, rings, shadedVertices, style: {color}};
      }) });
  }
  return id;
}
