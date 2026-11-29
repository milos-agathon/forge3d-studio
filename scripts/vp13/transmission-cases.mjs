import { binaryGltf, rgbaPng } from "./fixture.mjs";

// Two indexed mesh nodes draw different triangles from one vertex buffer. The
// compact variant gives the selected red primitive its own three-vertex accessor.
function fixture(shared, blue = false) {
  const depth = blue ? 0 : .25;
  const pos = new Float32Array([-1,-1,depth, 1,-1,depth, 0,1,depth, 4,-1,-4, 6,-1,-4, 5,1,-4]);
  const data = Buffer.alloc(84);
  Buffer.from(pos.buffer).copy(data);
  Buffer.from([0,1,2,0,3,4,5,0]).copy(data,72);
  const primitive = (position,indices) => ({attributes:{POSITION:position},indices,material:0});
  const doc = {
    asset:{version:"2.0"}, extensionsUsed:["KHR_materials_unlit"], scene:0, scenes:[{nodes:[0,1]}],
    nodes:[{name:"Face",mesh:0},{name:"Offcut",mesh:1}],
    meshes:[{primitives:[primitive(shared ? 0 : 1,2)]},{primitives:[primitive(0,3)]}],
    materials:[{name:blue ? "Blue" : "Red", alphaMode:"BLEND", extensions:{KHR_materials_unlit:{}},
      pbrMetallicRoughness:{baseColorFactor:blue ? [0,0,1,.5] : [1,0,0,.5], metallicFactor:0}}],
    buffers:[{byteLength:data.length}],
    bufferViews:[{buffer:0,byteLength:72,target:34962},{buffer:0,byteOffset:72,byteLength:3,target:34963},
      {buffer:0,byteOffset:76,byteLength:3,target:34963}],
    accessors:[{bufferView:0,count:6,type:"VEC3",componentType:5126,min:[-1,-1,-4],max:[6,1,depth]},
      {bufferView:0,count:3,type:"VEC3",componentType:5126,min:[-1,-1,depth],max:[1,1,depth]},
      {bufferView:1,count:3,type:"SCALAR",componentType:5121},{bufferView:2,count:3,type:"SCALAR",componentType:5121}]
  };
  return binaryGltf(doc,data);
}
export const sharedPositionAssets = { "shared.glb":fixture(true),"compact.glb":fixture(false),"back.glb":fixture(false,true) };
export function variant(source, edit) {
  const end = 20 + source.readUInt32LE(12);
  const doc = JSON.parse(source.subarray(20, end));
  const bin = source.subarray(end + 8, end + 8 + doc.buffers[0].byteLength);
  const data = edit(doc, bin) ?? bin;
  doc.buffers[0].byteLength = data.length;
  return binaryGltf(doc, data);
}

function replaceMaterial(source, material, extensionsUsed) {
  return variant(source, doc => {
    doc.materials[0] = material;
    doc.extensionsUsed = extensionsUsed;
  });
}
for (const factor of [0,1]) {
  sharedPositionAssets["glass-"+factor+".glb"] = replaceMaterial(sharedPositionAssets["compact.glb"], {
    name:"Pane", pbrMetallicRoughness:{baseColorFactor:[1,1,1,1],roughnessFactor:0,metallicFactor:0},
    extensions:{KHR_materials_transmission:{transmissionFactor:factor}}
  },["KHR_materials_transmission"]);
}
sharedPositionAssets["blue-card.glb"] = replaceMaterial(sharedPositionAssets["back.glb"],{
  name:"Blue backing", pbrMetallicRoughness:{baseColorFactor:[0,0,1,1],metallicFactor:0},
  extensions:{KHR_materials_unlit:{}}
},["KHR_materials_unlit"]);

for (const [label, roughness] of [["mid", .45], ["rough", 1]]) {
  sharedPositionAssets[`glass-${label}.glb`] = variant(sharedPositionAssets["glass-1.glb"], doc => {
    doc.materials[0].pbrMetallicRoughness.roughnessFactor = roughness;
  });
}

sharedPositionAssets["stripes.glb"] = variant(sharedPositionAssets["blue-card.glb"], (doc, bin) => {
  const material = doc.materials[0].pbrMetallicRoughness;
  material.baseColorFactor = [1, 1, 1, 1];
  material.baseColorTexture = { index: 0 };
  const row = Array.from({ length: 64 }, (_, column) => column % 2 ? [255, 0, 0, 255] : [0, 0, 255, 255]);
  doc.images = [{ uri: "data:image/png;base64," + rgbaPng([row]).toString("base64") }];
  doc.samplers = [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }];
  doc.textures = [{ source: 0, sampler: 0 }];
  const uv = Buffer.from(new Float32Array([0, 1, 1, 1, .5, 0, 0, 1, 1, 1, .5, 0]).buffer);
  const bufferView = doc.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: uv.length, target: 34962 }) - 1;
  for (const [i, mesh] of doc.meshes.entries()) {
    mesh.primitives[0].attributes.TEXCOORD_0 = doc.accessors.push({ bufferView, count: i === 0 ? 3 : 6,
      type: "VEC2", componentType: 5126 }) - 1;
  }
  return Buffer.concat([bin, uv]);
});

// Complementary red and alpha channels expose a mix-up at the shader.
// Both panes use the same texture and sampler with a different authored UV.
for (const [name, u] of [["off", .25], ["on", .75]]) {
  const asset = sharedPositionAssets["glass-1.glb"];
  const end = 20 + asset.readUInt32LE(12);
  const doc = JSON.parse(asset.subarray(20, end));
  const length = doc.buffers[0].byteLength;
  const uvData = new Float32Array([0, 0, 1, 0, .5, 1, 0, 0, 1, 0, .5, 1]);
  const bufferView = doc.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: uvData.byteLength, target: 34962 }) - 1;
  for (const [mesh, count] of doc.meshes.map((mesh, index) => [mesh, index === 0 ? 3 : 6])) {
    mesh.primitives[0].attributes.TEXCOORD_0 = doc.accessors.push({ bufferView, count, type: "VEC2", componentType: 5126 }) - 1;
  }
  doc.buffers[0].byteLength += uvData.byteLength;
  doc.extensionsUsed.push("KHR_texture_transform");
  const image = rgbaPng([[[0, 255, 0, 255], [255, 0, 0, 0]]]);
  doc.images = [{ uri: "data:image/png;base64," + image.toString("base64") }];
  doc.samplers = [{ magFilter: 9728, minFilter: 9728 }];
  doc.textures = [{ source: 0, sampler: 0 }];
  doc.materials[0].extensions.KHR_materials_transmission.transmissionTexture = {
    index: 0,
    extensions: { KHR_texture_transform: { offset: [u, .5], scale: [0, 0] } },
  };
  const data = Buffer.concat([asset.subarray(end + 8, end + 8 + length), Buffer.from(uvData.buffer)]);
  sharedPositionAssets[`glass-map-${name}.glb`] = binaryGltf(doc, data);
  if (name === "on") {
    const material = doc.materials[0];
    material.pbrMetallicRoughness.metallicFactor = 1;
    material.pbrMetallicRoughness.metallicRoughnessTexture = material.extensions.KHR_materials_transmission.transmissionTexture;
    sharedPositionAssets["glass-metallic-map.glb"] = binaryGltf(doc, data);
  }
}
