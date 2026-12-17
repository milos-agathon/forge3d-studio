// A glTF with nine boxes: three opaque, three alpha-blended and three
// transmissive. The pipeline capture imports it to record the material
// pipelines, and the P02 dense-scene probe places four copies of it.
import { binaryGltf } from "../vp13/fixture.mjs";

export function transparentGlb() {
  // One unit box, 24 vertices (flat normals), 36 indices; nine nodes reuse it at different offsets.
  const faces = [[0, 0, 1], [0, 0, -1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]];
  const pos = [], nor = [], idx = [];
  for (const n of faces) {
    const [a, b] = n[0] ? [[0, 1, 0], [0, 0, 1]] : n[1] ? [[1, 0, 0], [0, 0, 1]] : [[1, 0, 0], [0, 1, 0]];
    const base = pos.length / 3;
    for (const [s, t] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      for (let k = 0; k < 3; k++) pos.push(.5 * (n[k] + s * a[k] + t * b[k]));
      nor.push(...n);
    }
    const flip = (n[0] + n[1] + n[2]) < 0 !== (n[1] !== 0);
    idx.push(...(flip ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3]).map(i => base + i));
  }
  const P = new Float32Array(pos), N = new Float32Array(nor), I = new Uint16Array(idx);
  const data = Buffer.concat([Buffer.from(P.buffer), Buffer.from(N.buffer), Buffer.from(I.buffer)]);
  const mins = [0, 1, 2].map(k => Math.min(...pos.filter((_, i) => i % 3 === k))), maxs = [0, 1, 2].map(k => Math.max(...pos.filter((_, i) => i % 3 === k)));
  const materials = [
    { name: "Opaque", pbrMetallicRoughness: { baseColorFactor: [.85, .55, .2, 1], metallicFactor: 0, roughnessFactor: .5 } },
    { name: "Blended", alphaMode: "BLEND", doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [.2, .5, .95, .45], metallicFactor: 0, roughnessFactor: .4 } },
    { name: "Glass", extensions: { KHR_materials_transmission: { transmissionFactor: .85 } }, pbrMetallicRoughness: { baseColorFactor: [.9, .95, 1, 1], metallicFactor: 0, roughnessFactor: .08 } },
  ];
  const nodes = [];
  for (let i = 0; i < 9; i++) nodes.push({ name: `Box ${i + 1} ${materials[i % 3].name}`, mesh: i % 3, translation: [(i % 3 - 1) * 1.6, .5, (Math.floor(i / 3) - 1) * 1.6] });
  const doc = {
    asset: { version: "2.0" }, extensionsUsed: ["KHR_materials_transmission"], scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes,
    meshes: [0, 1, 2].map(m => ({ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: m }] })), materials,
    buffers: [{ byteLength: data.length }],
    bufferViews: [{ buffer: 0, byteLength: P.byteLength, target: 34962 }, { buffer: 0, byteOffset: P.byteLength, byteLength: N.byteLength, target: 34962 },
      { buffer: 0, byteOffset: P.byteLength + N.byteLength, byteLength: I.byteLength, target: 34963 }],
    accessors: [{ bufferView: 0, count: 24, type: "VEC3", componentType: 5126, min: mins, max: maxs },
      { bufferView: 1, count: 24, type: "VEC3", componentType: 5126 }, { bufferView: 2, count: 36, type: "SCALAR", componentType: 5123 }],
  };
  return binaryGltf(doc, data);
}
