import { binaryGltf } from "./fixture.mjs";

const width = 794, height = 727;

// The camera is five units from the origin with a 45-degree vertical field of view.
function rectangle(left, right, top, bottom, z) {
  const unitsPerPixel = 2 * (5 - z) * Math.tan(Math.PI / 8) / height;
  const vertex = (x, y) => [(x - width / 2) * unitsPerPixel, (height / 2 - y) * unitsPerPixel, z];
  const lowerLeft = vertex(left, bottom), lowerRight = vertex(right, bottom);
  const upperLeft = vertex(left, top), upperRight = vertex(right, top);
  return [lowerLeft, lowerRight, upperLeft, lowerRight, upperRight, upperLeft];
}

function unlit(name, baseColorFactor) {
  return { name, extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor, metallicFactor: 0 } };
}

const rear = { positions: rectangle(385, 450, 359, 419, -1), material: unlit("Rear blue", [0,0,1,1]) };
const discarded = {
  positions: rectangle(385, 450, 359, 419, 1),
  material: { ...unlit("Front cutout", [0,1,0,0]), alphaMode: "MASK", alphaCutoff: .5 },
};
const red = (left, right) => ({
  positions: rectangle(left, right, 361, 417, 0),
  material: unlit("Near red", [1,0,0,1]),
});
const pane = transmissionFactor => ({
  positions: rectangle(518, 571, 363, 416, .35),
  material: { name: "Separate pane",
    pbrMetallicRoughness: { baseColorFactor: [1,1,1,1], metallicFactor: 0, roughnessFactor: .2 },
    extensions: { KHR_materials_transmission: { transmissionFactor } } },
});

function fixture(draws) {
  const chunks = [], bufferViews = [], accessors = [], primitives = [];
  let byteOffset = 0;
  for (const [index, { positions }] of draws.entries()) {
    const bytes = Buffer.from(Float32Array.from(positions.flat()).buffer);
    chunks.push(bytes);
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.length, target: 34962 });
    byteOffset += bytes.length;
    const bounds = bound => [0, 1, 2].map(axis => bound(...positions.map(point => Math.fround(point[axis]))));
    accessors.push({ bufferView: index, componentType: 5126, count: positions.length, type: "VEC3",
      min: bounds(Math.min), max: bounds(Math.max) });
    primitives.push({ attributes: { POSITION: index }, material: index });
  }
  const materials = draws.map(draw => draw.material);
  const extensionsUsed = [...new Set(materials.flatMap(material => Object.keys(material.extensions)))];
  return binaryGltf({
    asset: { version: "2.0" }, extensionsUsed, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: "Face", mesh: 0 }], meshes: [{ primitives }], materials,
    buffers: [{ byteLength: byteOffset }], bufferViews, accessors,
  }, Buffer.concat(chunks));
}

const cases = {
  blue: [rear], holed: [discarded, rear],
  broad: [red(390, 417.65)], narrow: [red(417.08, 417.42)],
  pane0: [pane(0)], pane1: [pane(1)],
};
// Each layout covers one sample with the red owner and three with the blue
// owner. The centre ray intersects a different owner in the two layouts.
for (const [name, minor, major] of [
  ["left", [[390, 417.25]], [[417.28, 451]]],
  ["middle", [[417.3, 417.53]], [[390, 417.29], [417.56, 451]]],
]) {
  for (const [owner, ranges, color] of [["minor", minor, [1,0,0,1]], ["major", major, [0,0,1,1]]]) {
    cases[`tie-${name}-${owner}`] = [{ positions: ranges.flatMap(([a,b]) => rectangle(a,b,365,416,0)),
      material: unlit(owner,color) }];
  }
}
export const edgeAssets = Object.fromEntries(
  Object.entries(cases).map(([name, draws]) => [`control-${name}.glb`, fixture(draws)]),
);
