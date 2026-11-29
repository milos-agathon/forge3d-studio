import { binaryGltf, gltfFixture, rgbaPng } from "./fixture.mjs";

function editable(surface) {
  const document = JSON.parse(gltfFixture({ surface, container: "gltf" }));
  let binary = Buffer.from(document.buffers[0].uri.split(",")[1], "base64");
  const primitive = document.meshes[0].primitives[0];
  const append = (bytes, target) => {
    const byteOffset = binary.length;
    binary = Buffer.concat([binary, bytes, Buffer.alloc((4 - bytes.length % 4) % 4)]);
    return document.bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.length, target }) - 1;
  };
  const floats = (values, type, count, bounds) => document.accessors.push({
    bufferView: append(Buffer.from(new Float32Array(values).buffer), 34962),
    componentType: 5126, type, count, ...bounds,
  }) - 1;
  const pack = () => {
    document.buffers[0] = { byteLength: binary.length };
    return binaryGltf(document, binary);
  };
  return { document, primitive, floats, pack };
}

export const stressPosition = index => [(index % 17 - 8) * 1.7, (Math.floor(index / 17) - 7.5) * 1.7, 0];

function stress(count, distinct) {
  const { document, primitive, pack } = editable("rear");
  if (distinct) {
    const original = document.materials[0];
    document.materials = Array.from({ length: count }, (_, index) => ({ ...original,
      name: `Slot ${index}`, alphaMode: "MASK", alphaCutoff: .7,
      pbrMetallicRoughness: { ...original.pbrMetallicRoughness, roughnessFactor: index / (count - 1) },
    }));
    document.meshes = document.materials.map((_, material) => ({ primitives: [{ ...primitive, material }] }));
  }
  document.nodes = Array.from({ length: count }, (_, index) => ({
    name: `Occurrence ${index}`, mesh: distinct ? index : 0, translation: stressPosition(index),
  }));
  document.scenes[0].nodes = document.nodes.map((_, index) => index);
  return pack();
}

function thin(mode, covered) {
  const { primitive, floats, pack } = editable("mask");
  const line = mode === 1;
  primitive.mode = mode;
  delete primitive.indices;
  delete primitive.attributes.NORMAL;
  primitive.attributes.POSITION = floats(line ? [-.65,0,0, .65,0,0] : [0,0,0], "VEC3", line ? 2 : 1,
    { min: [line ? -.65 : 0,0,0], max: [line ? .65 : 0,0,0] });
  const u = covered ? .875 : .125;
  primitive.attributes.TEXCOORD_0 = floats(line ? [u,.5,u,.5] : [u,.5], "VEC2", line ? 2 : 1);
  return pack();
}

function occlusion(variant) {
  const { document, primitive, floats, pack } = editable("mask");
  const material = document.materials[0];
  material.alphaMode = "OPAQUE";
  const u = variant === "authored" ? 1.5 : .5;
  primitive.attributes.TEXCOORD_0 = floats([.875,.5, .875,.5, .875,.5, .875,.5], "VEC2", 4);
  primitive.attributes.TEXCOORD_1 = floats([u,.5, u,.5, u,.5, u,.5], "VEC2", 4);
  const map = rgbaPng([[[0,0,0,255], [255,255,255,255]]]);
  document.images.push({ uri: `data:image/png;base64,${map.toString("base64")}` });
  document.samplers.push({ magFilter: 9729, minFilter: 9729, wrapS: variant === "authored" ? 10497 : 33071, wrapT: 33071 });
  document.textures.push({ source: 1, sampler: 1 });
  material.occlusionTexture = { index: 1, texCoord: 1, strength: variant === "none" ? 0 : 1 };
  return pack();
}

function clearcoat(enabled) {
  const { document, pack } = editable("rear");
  document.extensionsUsed = ["KHR_materials_clearcoat"];
  document.materials[0].extensions = { KHR_materials_clearcoat: { clearcoatFactor: enabled ? 1 : 0, clearcoatRoughnessFactor: .3 } };
  return pack();
}

export function vp13RegressionFixtures() {
  const cutoff = editable("mask");
  cutoff.document.materials[0].alphaCutoff = 1.5;
  return {
    "stress-occurrences.glb": stress(257, false),
    "stress-materials.glb": stress(255, true),
    "high-cutoff.glb": cutoff.pack(),
    "uv-line.glb": thin(1, true), "uv-line-hole.glb": thin(1, false),
    "uv-point.glb": thin(0, true), "uv-point-hole.glb": thin(0, false),
    "uv-ao-authored.glb": occlusion("authored"), "uv-ao-baked.glb": occlusion("baked"), "uv-ao-none.glb": occlusion("none"),
    "clearcoat.glb": clearcoat(true), "clearcoat-control.glb": clearcoat(false),
  };
}
