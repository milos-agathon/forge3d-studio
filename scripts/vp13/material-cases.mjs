import { binaryGltf, rgbaPng } from "./fixture.mjs";

function makeAsset(name) {
  const document = { asset: {version: '2.0'}, scene: 0, scenes: [{nodes: [0]}],
    nodes: [{name: 'Face', mesh: 0}], meshes: [], materials: [], buffers: [], bufferViews: [], accessors: [] };
  const chunks = [];
  let size = 0;
  function add(values, type, bounds = {}) {
    const bytes = Buffer.from(Float32Array.from(values).buffer);
    const bufferView = document.bufferViews.push({buffer:0, byteOffset:size, byteLength:bytes.length, target:34962}) - 1;
    size += bytes.length;
    chunks.push(bytes);
    return document.accessors.push({bufferView, componentType:5126, type,
      count: values.length / Number(type.slice(-1)), ...bounds}) - 1;
  }
  const mat = { name, pbrMetallicRoughness: {baseColorFactor:[.7,.7,.7,1], metallicFactor:0, roughnessFactor:.7} };
  const attributes = {};
  if (name.startsWith('blend-')) {
    const front = { pos:[-1,-1,.25, 1,-1,.25, 0,1,.25], rgb:[1,0,0], n:[0,0,1] };
    const back = { pos:[-1,-1,0, 0,1,0, 1,-1,0], rgb:[0,0,1], n:[0,0,-1] };
    const faces = name === 'blend-near-first' ? [front,back] : [back,front];
    attributes.POSITION = add(faces.flatMap(f=>f.pos), 'VEC3', { min:[-1,-1,0], max:[1,1,.25] });
    attributes.COLOR_0 = add(faces.flatMap(f=>[...f.rgb,...f.rgb,...f.rgb]), 'VEC3');
    attributes.NORMAL = add(faces.flatMap(f=>[...f.n,...f.n,...f.n]), 'VEC3');
    Object.assign(mat, { doubleSided:true, alphaMode:'BLEND', extensions:{ KHR_materials_unlit:{} } });
    mat.pbrMetallicRoughness.baseColorFactor = [1,1,1,.5];
    document.extensionsUsed = ['KHR_materials_unlit'];
  } else {
    attributes.POSITION = add([-1,-1,0, 1,-1,0, 0,1,0], 'VEC3', {min:[-1,-1,0],max:[1,1,0]});
    attributes.NORMAL = add([0,0,1,0,0,1,0,0,1], 'VEC3');
    attributes.TEXCOORD_0 = add([0,0,1,0,.5,1], 'VEC2');
    if (name.startsWith('tangent-')) {
      const w = name === 'tangent-positive' ? 1 : -1;
      attributes.TANGENT = add([1,0,0,w, 1,0,0,w, 1,0,0,w], 'VEC4');
      const image = rgbaPng([[[128,250,166,255]]]);
      document.images = [{uri:'data:image/png;base64,' + image.toString('base64')}];
      document.textures = [{ source:0 }];
      mat.normalTexture = { index:0 };
    } else {
      // A normal-incidence dielectric reflection control, with a black base.
      mat.pbrMetallicRoughness.baseColorFactor = [0,0,0,1];
      mat.pbrMetallicRoughness.roughnessFactor = .16;
      document.extensionsUsed = ['KHR_materials_specular'];
      mat.extensions = { KHR_materials_specular: {specularFactor: name === 'specular-full' ? 1 : 0} };
    }
  }
  document.buffers = [{byteLength:size}];
  document.materials.push(mat);
  document.meshes.push({primitives:[{attributes,material:0}]});
  return binaryGltf(document, Buffer.concat(chunks));
}
const cases = ["blend-near-first", "blend-far-first", "tangent-positive", "tangent-negative", "specular-full", "specular-zero"];
export function caseAssets() {
  const assets = Object.fromEntries(cases.map(name => [`${name}.glb`, makeAsset(name)]));
  function variant(name, source, modify) {
    const original = assets[`${source}.glb`];
    const end = 20 + original.readUInt32LE(12);
    const document = JSON.parse(original.subarray(20, end));
    const data = Buffer.from(original.subarray(end + 8, end + 8 + document.buffers[0].byteLength));
    modify(document, data);
    assets[`${name}.glb`] = binaryGltf(document, data);
  }
  for (const order of ["near-first", "far-first"]) {
    variant(`parallel-${order}`, `blend-${order}`, (document, data) => {
      const { attributes } = document.meshes[0].primitives[0];
      const blueFace = order === "near-first" ? 3 : 0;
      const offset = key => document.bufferViews[document.accessors[attributes[key]].bufferView].byteOffset;
      const start = offset("POSITION") + blueFace * 12;
      const vertex = Buffer.from(data.subarray(start + 12, start + 24));
      data.copy(data, start + 12, start + 24, start + 36);
      vertex.copy(data, start + 24);
      for (let vertex = blueFace; vertex < blueFace + 3; vertex++) {
        data.writeFloatLE(1, offset("NORMAL") + vertex * 12 + 8);
      }
      document.materials[0].doubleSided = false;
    });
    variant(`parallel-double-${order}`, `parallel-${order}`, document => {
      document.materials[0].doubleSided = true;
    });
  }
  function specularVariant(name, modify) {
    variant(name, "specular-full", document => modify(document.materials[0].extensions.KHR_materials_specular, document));
  }
  for (const ior of [1, 1.5, 2.5]) {
    variant(`ior-${ior}`, "specular-full", document => {
      document.extensionsUsed.push("KHR_materials_ior");
      document.materials[0].extensions.KHR_materials_ior = { ior };
    });
  }
  function texture(document, pixel) {
    document.images = [{ uri: "data:image/png;base64," + rgbaPng([[pixel]]).toString("base64") }];
    document.textures = [{ source: 0 }];
  }
  for (const alpha of [0, 255]) {
    specularVariant(`specmap-${alpha}`, (specular, document) => {
      texture(document, [255, 255, 255, alpha]);
      specular.specularTexture = { index: 0 };
    });
  }
  for (const [name, color] of [["red", [1, 0, 0]], ["white", [1, 1, 1]]]) {
    specularVariant(`spec-color-${name}`, specular => { specular.specularColorFactor = color; });
  }
  specularVariant("spec-color-texture", (specular, document) => {
    texture(document, [0, 255, 0, 0]);
    specular.specularColorTexture = { index: 0 };
  });
  specularVariant("specular-texture-uvs", (specular, document) => {
    const image = rgbaPng([[[255, 0, 0, 255], [0, 255, 0, 0]]]);
    document.extensionsUsed.push("KHR_texture_transform");
    document.images = [{ uri: "data:image/png;base64," + image.toString("base64") }];
    document.samplers = [
      { magFilter: 9728, minFilter: 9728, wrapS: 33071 },
      { magFilter: 9728, minFilter: 9728, wrapS: 10497 },
    ];
    document.textures = [{ source: 0, sampler: 0 }, { source: 0, sampler: 1 }];
    const mapped = (index, u) => ({
      index, extensions: { KHR_texture_transform: { offset: [u, .5], scale: [0, 0] } },
    });
    specular.specularTexture = mapped(0, .25);
    specular.specularColorTexture = mapped(1, .75);
  });
  return assets;
}
