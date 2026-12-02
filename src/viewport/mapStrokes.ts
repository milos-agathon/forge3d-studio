import { Color } from "three";
import { vectorDisplayColor } from "./viewportObjects";
import type { CartographyLayer, TerrainPreview, VectorGeometry } from "../bridge/types";
import type { VectorLayers } from "@forge3d/web";
import { drapePolylines, drapeLift } from "./cartography";
import { studioUnitsPerGroundUnit, terrainGroundSpan } from "./forge3dWebMapping";

type RGBA = [number, number, number, number];
type Position = [number, number, number];

export interface MapStrokeLayer {
  uuid: string;
  width: number;
  // Each source line retains its category and its independent clipped segments.
  lines: { index: number; colour: RGBA; endpoints: Float32Array }[];
}

export function prepareStrokes(layer: CartographyLayer, geometry: Pick<VectorGeometry, "lines" | "categories" | "palette">,
  preview: TerrainPreview, zScale: number): MapStrokeLayer {
  const span = terrainGroundSpan(preview);
  const lift = drapeLift(span, [preview.minElevation, preview.maxElevation], zScale);
  const fallback: RGBA = layer.colour ?? [1, 0.62, 0.2, 1];
  const lines: MapStrokeLayer["lines"] = [];
  geometry.lines.forEach((line, index) => {
    const { positions } = drapePolylines([line], preview, span, zScale, lift);
    if (!positions.length) return;
    const category = geometry.categories?.[index];
    const rgb = category !== undefined && geometry.palette && Object.hasOwn(geometry.palette, category)
      ? geometry.palette[category] : fallback;
    lines.push({ index, colour: [rgb[0], rgb[1], rgb[2], fallback[3]], endpoints: positions });
  });
  return { uuid: layer.id, width: Math.max(1, layer.widthPx ?? 2), lines };
}

// VP-04 moves the camera into terrain-local ground units. Translation and
// object scale are already in that camera transform.
export function addMapStrokes(vectors: VectorLayers, layers: readonly MapStrokeLayer[],
  preview: TerrainPreview, pixelRatio: number, firstId: number, exposure: number) {
  const scale = studioUnitsPerGroundUnit(preview);
  let id = firstId;
  vectors.setOit("standard");
  for (const [order, layer] of layers.entries()) {
    const features: Parameters<VectorLayers["add"]>[0]["features"] = [];
    for (const { index, colour, endpoints } of layer.lines) {
      // Match LineMaterial's fragment transfer before source-over blending.
      // W12 writes depth for alpha 1 before drawing its ordered pass. Keep
      // cartography in that single ordered pass, including visually opaque ink.
      const color: RGBA = [...vectorDisplayColor(new Color(colour[0], colour[1], colour[2]), exposure), colour[3]];
      const point = (i: number): Position => [endpoints[i] / scale, endpoints[i+1] / scale, endpoints[i+2] / scale];
      for (let i = 0; i < endpoints.length; i += 6) {
        features.push({ kind: "line", id: id++, positions: [point(i), point(i+3)],
          style: { color, opacity: colour[3] === 1 ? 1 - 2 ** -24 : 1 }, properties: { line: index } });
      }
    }
    if (features.length) vectors.add({ name: layer.uuid, zOrder: order - layers.length, features,
      style: { drape: false, depthBias: .01, cap: "round", lineWidth: layer.width * pixelRatio } });
  }
}
