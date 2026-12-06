import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import * as forge from "@forge3d/web";
import { thinCutouts } from "../../scripts/vp06/cutouts.mjs";
import { binaryGltf, gltfFixture } from "../../scripts/vp13/fixture.mjs";
import { caseAssets } from "../../scripts/vp13/material-cases.mjs";
import { sharedPositionAssets, variant } from "../../scripts/vp13/transmission-cases.mjs";
import { physicalAssets, reliefKinds } from "../../scripts/vp13/physical-cases.mjs";
import { vp13RegressionFixtures } from "../../scripts/vp13/regression-fixtures.mjs";
import { embeddedGltf } from "./gltfDocument.ts";
import { clearAssetCaches as clearScenes, inspectGltf, loadAssetScene as leaseScene } from "./assets.ts";
import { importedPrimitives } from "./gltfPrimitives.ts";
import { surfacePositionAtDepth } from "./viewportPicking.ts";
import { buildObjects, objectMaskPass, submitObjectBatches, updateFaces, updateRasterPrimitives } from "./viewportObjects.ts";
import { rasterizedPrimitive } from "./viewportRasterPrimitives.ts";

const bytes = options => Uint8Array.from(gltfFixture(options)).buffer;
const leases = [];
async function loadAssetScene(path, read, node) {
  const { root, release } = await leaseScene({
    projectId: "test", projectGeneration: 0, assetId: path, path, assetRevision: path,
  }, read, node);
  leases.push(release);
  return root;
}
function clearAssetCaches() {
  for (const release of leases.splice(0)) release();
  clearScenes();
}

test("diffuse roughness and bump retain independent UVs, red-channel maps and authored factors", async () => {
  const oldSelf = globalThis.self, oldBitmap = globalThis.createImageBitmap;
  globalThis.self = globalThis;
  globalThis.createImageBitmap = async () => ({width:32,height:1,close() {}});
  try {
    for (const [kind,extension] of Object.entries(reliefKinds)) for (const factor of [0,1]) {
      const slot = kind==="bump" ? "bump" : "diffuseRoughness";
      const file = `relief-${kind}-${factor}.glb`;
      const asset = variant(physicalAssets[file], doc => {
        doc.extensionsUsed.push("KHR_texture_transform");
        const primitive = doc.meshes[0].primitives[0];
        primitive.attributes.TEXCOORD_1 = primitive.attributes.TEXCOORD_0;
        doc.materials[0].extensions[extension][slot+"Texture"] = {
          index:0,texCoord:1,extensions:{KHR_texture_transform:{offset:[.25,.5]}},
        };
      });
      const root = await loadAssetScene(file,async()=>Uint8Array.from(asset).buffer,"Face");
      const draws = await importedPrimitives(root,forge.decodePng);
      const mesh = {id:file,kind:{type:"mesh",source:{type:"gltf"}},translation:[0,0,0],rotationDeg:[0,0,0],scale:[1,1,1]};
      const frame = buildObjects(forge,[mesh],new Map([[file,mesh]]),{translation:[0,0,0],scale:1},new THREE.Color(),
        {mode:"material",exposure:1},undefined,new Map([[file,draws]]));
      updateFaces(frame,[0,0,5]);
      submitObjectBatches(forge,frame,frame.records.get(file).draws,[0,0,-1]);
      const submitted = frame.materials.materials.find(m=>m.index===1).material;
      const gpu = frame.batches[0].levels[0].mesh;
      assert.equal(submitted.environmentModel, "three-physical");
      assert.equal(submitted[kind==="bump"?"bumpScale":"diffuseRoughnessFactor"],factor);
      assert.equal(submitted.textures[slot].colorSpace,"linear");
      assert.equal(submitted.textures[slot].levels[0].data[8*4],255);
      assert.equal(gpu.textureUvs.length,gpu.positions.length/3*36);
      const lane = kind==="bump" ? 34 : 32;
      assert.deepEqual([...gpu.textureUvs.slice(lane,lane+2)],[gpu.uvs[0]+.25,gpu.uvs[1]+.5]);
    }
  } finally {
    clearAssetCaches();
    globalThis.self = oldSelf;
    globalThis.createImageBitmap = oldBitmap;
  }
});

test("clearing the default material resets the authored surface and updates its revision", () => {
  const collection = new forge.MaterialCollection();
  const original = collection.get("default");
  collection.set("default",{id:"default",alphaMode:"mask",alphaCutoff:.7,doubleSided:true,ior:2.5,
    sheenColorFactor:[1,0,0],iridescenceThicknessRange:[150,400]});
  const before = collection.revision;
  collection.clear();
  assert.deepEqual(collection.get("default"),original);
  assert.equal(collection.revision,before + 1);
  assert.equal(new forge.MaterialCollection(2).estimatedGpuBytes()-new forge.MaterialCollection(1).estimatedGpuBytes(),208);
});

test("all six optical maps retain authored UV1, colour space, samplers and mip data in submitted batches", async () => {
  const oldSelf = globalThis.self, oldBitmap = globalThis.createImageBitmap;
  globalThis.self = globalThis;
  globalThis.createImageBitmap = async () => ({width:2,height:1,close() {}});
  try {
    for (const [kind,slots] of Object.entries({sheen:["sheenColor","sheenRoughness"],iridescence:["iridescence","iridescenceThickness"],
      anisotropy:["anisotropy"],volume:["thickness"]})) {
      const file = "optics-" + kind + "-map-on.glb";
      const root = await loadAssetScene(file, async()=>Uint8Array.from(physicalAssets[file]).buffer,"Face");
      const draws = await importedPrimitives(root,forge.decodePng);
      const object = {id:file,kind:{type:"mesh",source:{type:"gltf"}},translation:[0,0,0],rotationDeg:[0,0,0],scale:[1,1,1]};
      const scene = buildObjects(forge,[object],new Map([[file,object]]),{translation:[0,0,0],scale:1},new THREE.Color(),
        {mode:"material",exposure:1},undefined,new Map([[file,draws]]));
      updateFaces(scene,[0,0,5]);
      submitObjectBatches(forge,scene,scene.records.get(file).draws,[0,0,-1]);
      const material = scene.materials.materials.find(row=>row.index===1).material;
      const mesh = scene.batches[0].levels[0].mesh;
      assert.equal(mesh.textureUvs.length,mesh.positions.length/3*32);
      const channels = ["sheenColor","sheenRoughness","iridescence","iridescenceThickness","anisotropy","thickness"];
      for (const slot of slots) {
        const index = 20 + 2*channels.indexOf(slot);
        assert.deepEqual([...mesh.textureUvs.slice(index,index+2)],[.75,.5]);
        assert.equal(material.textures[slot].colorSpace,slot==="sheenColor"?"srgb":"linear");
        assert.equal(material.textures[slot].levels[0].data.length,8);
        assert.equal(material.textures.samplers[slot].magFilter,"nearest");
      }
    }
  } finally {
    clearAssetCaches();
    globalThis.self = oldSelf;
    globalThis.createImageBitmap = oldBitmap;
  }
});

test("authored glTF IOR reaches the runtime material collection", async () => {
  const materials = new forge.MaterialCollection();
  const assets = caseAssets();
  for (const ior of [1, 1.5, 2.5]) {
    const file = `ior-${ior}.glb`;
    const root = await loadAssetScene(file, async () => Uint8Array.from(assets[file]).buffer, "Face");
    const [primitive] = await importedPrimitives(root, forge.decodePng);
    assert.equal(primitive.material.ior, ior);
    materials.set(file, primitive.material);
    assert.equal(materials.get(file).ior, ior);
  }
});

test("a named transparent node keeps the source sphere for draw order and only its own faces for bounds", async () => {
  for (const [file, depth] of [["compact.glb", .25], ["shared.glb", -1.875]]) {
    const root = await loadAssetScene(file, async () => Uint8Array.from(sharedPositionAssets[file]).buffer, "Face");
    const imported = await importedPrimitives(root, forge.decodePng);
    const object = { id: file, kind: { type: "mesh", source: { type: "gltf" } },
      translation: [0, 0, 2], rotationDeg: [0, 0, 0], scale: [1, 1, 2] };
    const scene = buildObjects(forge, [object], new Map([[file, object]]), { translation: [0, 0, 0], scale: 1 },
      new THREE.Color(), { mode: "material", exposure: 1 }, undefined, new Map([[file, imported]]));
    const draw = scene.records.get(file).draws[0];
    assert.equal(draw.sortCenter[2], 2 + 2 * depth);
    assert.deepEqual(draw.bounds.min.toArray(), [-1, -1, 2.5]);
    assert.deepEqual(draw.bounds.max.toArray(), [1, 1, 2.5]);
  }
});

test("glTF thin glass keeps authored optical transmission and opaque coverage", async () => {
  const materials = new forge.MaterialCollection();
  for (const factor of [0, 1]) {
    const file = `glass-${factor}.glb`;
    const root = await loadAssetScene(file, async () => Uint8Array.from(sharedPositionAssets[file]).buffer, "Face");
    const [primitive] = await importedPrimitives(root, forge.decodePng);
    materials.set(file, primitive.material);
    assert.equal(materials.get(file).transmissionFactor, factor);
    assert.equal(materials.get(file).alphaMode, "opaque");
    assert.equal(materials.get(file).baseColor[3], 1);
  }
});

test("a glTF transmission map keeps linear texels and its transformed UVs", async () => {
  const previousSelf = globalThis.self, previousBitmap = globalThis.createImageBitmap;
  globalThis.self = globalThis;
  globalThis.createImageBitmap = async () => ({ width: 2, height: 1, close() {} });
  try {
    const file = "glass-metallic-map.glb";
    const root = await loadAssetScene(file, async () => Uint8Array.from(sharedPositionAssets[file]).buffer, "Face");
    const imported = await importedPrimitives(root, forge.decodePng);
    const object = { id: file, kind: { type: "mesh", source: { type: "gltf" } },
      translation: [0, 0, 0], rotationDeg: [0, 0, 0], scale: [1, 1, 1] };
    const scene = buildObjects(forge, [object], new Map([[file, object]]), { translation: [0, 0, 0], scale: 1 },
      new THREE.Color(), { mode: "material", exposure: 1 }, undefined, new Map([[file, imported]]));
    updateFaces(scene, [0, 0, 5]);
    submitObjectBatches(forge, scene, scene.records.get(file).draws, [0, 0, -1]);
    const material = scene.materials.materials.find(row => row.index === 1).material;
    const { textures } = material;
    assert.equal(material.metallic, 1);
    assert.deepEqual([...textures.metallicRoughness.levels[0].data], [0, 255, 0, 255, 255, 0, 0, 0]);
    assert.equal(textures.transmission.format, "rgba8unorm");
    assert.equal(textures.samplers.transmission.magFilter, "nearest");
    assert.deepEqual([...textures.transmission.levels[0].data], [0, 255, 0, 255, 255, 0, 0, 0]);
    assert.deepEqual(scene.batches[0].color, [1, 1, 1, 1]);
    const { textureUvs } = scene.batches[0].levels[0].mesh;
    assert.equal(textureUvs.length, 48);
    assert.deepEqual([...textureUvs.slice(14, 16)], [.75, .5]);
    assert.deepEqual([...textureUvs.slice(30, 32)], [.75, .5]);
  } finally {
    clearAssetCaches();
    globalThis.self = previousSelf;
    globalThis.createImageBitmap = previousBitmap;
  }
});

test("two-sided BLEND submits the back faces before the front faces from either view", async () => {
  const assets = caseAssets();
  for (const order of ["near-first", "far-first"]) {
    const file = `blend-${order}.glb`;
    const root = await loadAssetScene(file, async () => Uint8Array.from(assets[file]).buffer);
    const imported = await importedPrimitives(root, forge.decodePng);
    const object = { id: order, kind: { type:"mesh", source:{ type:"gltf" } },
      translation:[0,0,0], rotationDeg:[0,0,0], scale:[1,1,1] };
    const scene = buildObjects(forge, [object], new Map([[object.id, object]]), { translation:[0,0,0],scale:1 },
      new THREE.Color(), { mode:"material",exposure:1 }, undefined, new Map([[object.id,imported]]));
    for (const [eyeZ, expected] of [[5,[0,.25]], [-5,[.25,0]], [5,[0,.25]]]) {
      updateFaces(scene, [0,0,eyeZ]);
      submitObjectBatches(forge, scene, scene.records.get(object.id).draws, [0,0,-1]);
      const { indices, positions } = scene.batches[0].levels[0].mesh;
      assert.deepEqual([positions[indices[0]*3+2], positions[indices[3]*3+2]], expected);
    }
  }
});

test("the authored normal-map tangent sign survives conversion and scatter packing", async () => {
  const previousSelf = globalThis.self, previousBitmap = globalThis.createImageBitmap;
  globalThis.self = globalThis;
  globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
  const assets = caseAssets();
  try {
    for (const [file, sign] of [["tangent-positive.glb",1], ["tangent-negative.glb",-1]]) {
      const root = await loadAssetScene(file, async () => Uint8Array.from(assets[file]).buffer);
      const imported = await importedPrimitives(root, forge.decodePng);
      assert.deepEqual([...imported[0].geometry.getAttribute("tangent").array], [1,0,0,sign, 1,0,0,sign, 1,0,0,sign]);
      const object = { id:file, kind:{ type:"mesh", source:{ type:"gltf" } },
        translation:[0,0,0], rotationDeg:[0,0,0], scale:[-1,1,1] };
      const scene = buildObjects(forge, [object], new Map([[object.id, object]]), { translation:[0,0,0],scale:1 },
        new THREE.Color(), { mode:"material",exposure:1 }, undefined, new Map([[object.id,imported]]));
      updateFaces(scene, [0,0,5]);
      submitObjectBatches(forge, scene, scene.records.get(object.id).draws, [0,0,-1]);
      assert.deepEqual([...scene.batches[0].levels[0].mesh.tangents], [-1,0,0,-sign, -1,0,0,-sign, -1,0,0,-sign]);
    }
  } finally {
    clearAssetCaches();
    globalThis.self = previousSelf;
    globalThis.createImageBitmap = previousBitmap;
  }
});

test("BLEND submits the authored order of triangles within a single facing", async () => {
  const assets = caseAssets();
  for (const doubleSided of [false, true]) for (const [order, expected] of [["near-first", [.25, 0]], ["far-first", [0, .25]]]) {
    const file = `parallel-${doubleSided ? "double-" : ""}${order}.glb`;
    const root = await loadAssetScene(file, async () => Uint8Array.from(assets[file]).buffer);
    const imported = await importedPrimitives(root, forge.decodePng);
    const object = { id: order, kind: { type: "mesh", source: { type: "gltf" } },
      translation: [0, 0, 0], rotationDeg: [0, 0, 0], scale: [1, 1, 1] };
    const scene = buildObjects(forge, [object], new Map([[object.id, object]]), { translation: [0, 0, 0], scale: 1 },
      new THREE.Color(), { mode: "material", exposure: 1 }, undefined, new Map([[object.id, imported]]));
    updateFaces(scene, [0, 0, 5]);
    submitObjectBatches(forge, scene, scene.records.get(object.id).draws, [0, 0, -1]);
    const { indices, positions } = scene.batches[0].levels[0].mesh;
    assert.deepEqual([positions[indices[0] * 3 + 2], positions[indices[3] * 3 + 2]], expected);
    updateFaces(scene, [0, 0, -5]);
    assert.equal(scene.records.get(object.id).draws[0].surface.geometry.index.count, doubleSided ? 6 : 0);
  }
});

test("the glTF dielectric specular factor survives the material table", async () => {
  const assets = caseAssets();
  const materials = new forge.MaterialCollection();
  for (const [file, factor] of [["specular-full.glb",1], ["specular-zero.glb",0]]) {
    const root = await loadAssetScene(file, async () => Uint8Array.from(assets[file]).buffer);
    const [primitive] = await importedPrimitives(root, forge.decodePng);
    materials.set(file, primitive.material);
    assert.equal(materials.get(file).specularFactor, factor);
  }
});

test("the glTF specular colour factor survives the material table", async () => {
  const assets = caseAssets();
  const materials = new forge.MaterialCollection();
  for (const [file, color] of [["spec-color-red.glb", [1, 0, 0]], ["spec-color-white.glb", [1, 1, 1]]]) {
    const root = await loadAssetScene(file, async () => Uint8Array.from(assets[file]).buffer);
    const [primitive] = await importedPrimitives(root, forge.decodePng);
    materials.set(file, primitive.material);
    assert.deepEqual(materials.get(file).specularColorFactor, color);
  }
});

test("glTF specular strength retains linear alpha and the colour map retains sRGB", async () => {
  const previousSelf = globalThis.self, previousBitmap = globalThis.createImageBitmap;
  globalThis.self = globalThis;
  globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
  const assets = caseAssets();
  const materials = new forge.MaterialCollection();
  try {
    for (const [file, slot, format, pixel] of [
      ["specmap-0.glb", "specular", "rgba8unorm", [255, 255, 255, 0]],
      ["specmap-255.glb", "specular", "rgba8unorm", [255, 255, 255, 255]],
      ["spec-color-texture.glb", "specularColor", "rgba8unorm-srgb", [0, 255, 0, 0]],
    ]) {
      const root = await loadAssetScene(file, async () => Uint8Array.from(assets[file]).buffer);
      const [primitive] = await importedPrimitives(root, forge.decodePng);
      materials.set(file, primitive.material);
      const image = materials.get(file).textures[slot];
      assert.equal(image.format, format);
      assert.deepEqual([...image.levels[0].data], pixel);
      assert.ok(materials.get(file).textures.samplers[slot]);
    }
    const file = "specular-texture-uvs.glb";
    const root = await loadAssetScene(file, async () => Uint8Array.from(assets[file]).buffer);
    const imported = await importedPrimitives(root, forge.decodePng);
    materials.set(file, imported[0].material);
    const { samplers } = materials.get(file).textures;
    assert.equal(samplers.specular.wrapU, "clamp-to-edge");
    assert.equal(samplers.specularColor.wrapU, "repeat");
    const object = { id: file, kind: { type: "mesh", source: { type: "gltf" } },
      translation: [0, 0, 0], rotationDeg: [0, 0, 0], scale: [1, 1, 1] };
    const scene = buildObjects(forge, [object], new Map([[file, object]]), { translation: [0, 0, 0], scale: 1 },
      new THREE.Color(), { mode: "material", exposure: 1 }, undefined, new Map([[file, imported]]));
    updateFaces(scene, [0, 0, 5]);
    submitObjectBatches(forge, scene, scene.records.get(file).draws, [0, 0, -1]);
    const { textureUvs } = scene.batches[0].levels[0].mesh;
    assert.equal(textureUvs.length, 60);
    assert.deepEqual([...textureUvs.slice(16, 20)], [.25, .5, .75, .5]);
    assert.deepEqual([...textureUvs.slice(36, 40)], [.25, .5, .75, .5]);
  } finally {
    clearAssetCaches();
    globalThis.self = previousSelf;
    globalThis.createImageBitmap = previousBitmap;
  }
});

test("glTF validation distinguishes embedded data from external buffers and images", () => {
  assert.equal(embeddedGltf(bytes()).images.length, 1);
  assert.match(embeddedGltf(bytes({ container: "gltf" })).buffers[0].uri, /^data:/);
  assert.throws(() => embeddedGltf(bytes({ container: "gltf", external: "buffer" })), /External glTF buffer "missing.bin"/);
  assert.throws(() => embeddedGltf(bytes({ container: "gltf", external: "image" })), /External glTF image "missing.png"/);
});

test("GLTFLoader retains the fixture hierarchy and straight-alpha PNG bytes", async () => {
  const previousSelf = globalThis.self, previousBitmap = globalThis.createImageBitmap;
  globalThis.self = globalThis;
  globalThis.createImageBitmap = async () => ({ width: 4, height: 4, close() {} });
  try {
    const fixture = bytes();
    const inspected = await inspectGltf(fixture, "assembly.glb");
    assert.equal(inspected.meshes, 3);
    assert.ok(inspected.nodes.includes("Parent") && inspected.nodes.includes("Child"));
    const whole = await importedPrimitives(await loadAssetScene("assembly.glb", async () => fixture), forge.decodePng);
    const child = await importedPrimitives(await loadAssetScene("assembly.glb", async () => fixture, "Child"), forge.decodePng);
    assert.deepEqual(whole.map(draw => [draw.node, draw.matrix.elements[12]]), [["Parent", 5], ["Parent", 5], ["Child", 7]]);
    assert.deepEqual(child.map(draw => [draw.node, draw.matrix.elements[12]]), [["Child", 2]]);
    const texture = whole[0].material.textures.baseColor;
    assert.deepEqual([texture.width, texture.height], [4, 4]);
    assert.deepEqual([...texture.data.slice(-4)], [242, 187, 22, 0]);
  } finally {
    clearAssetCaches();
    globalThis.self = previousSelf;
    globalThis.createImageBitmap = previousBitmap;
  }
});

test("whole scene and named root keep their transforms and one UUID across separate draws", async () => {
  const scene = new THREE.Group(), parent = new THREE.Group();
  parent.name = "Parent";
  parent.position.x = 5;
  const material = new THREE.MeshStandardMaterial({ color: "orange", side: THREE.DoubleSide });
  const geometry = new THREE.PlaneGeometry(1, 1);
  const first = new THREE.Mesh(geometry, material);
  first.position.x = -2.5;
  const second = new THREE.Mesh(geometry.toNonIndexed(), material);
  second.position.x = -.5;
  const child = new THREE.Mesh(geometry, material);
  child.name = "Child";
  child.position.x = 2;
  scene.add(parent);
  parent.add(first, second, child);
  const whole = await importedPrimitives(scene, forge.decodePng);
  const named = await importedPrimitives(child, forge.decodePng);
  const firstId = "19dc8572-f684-4173-a40c-d4374ab60773", copyId = "bd6dddfa-7548-46bb-a215-30583b92bb15";
  const object = { id: firstId, visible: true, kind: { type: "mesh", source: { type: "gltf", asset: "asset", node: null } },
    translation: [10, 0, 0], rotationDeg: [0, 0, 0], scale: [1, 1, 1] };
  const copy = { ...object, id: copyId };
  const displayed = buildObjects(forge, [object, copy], new Map([[firstId, object], [copyId, copy]]),
    { translation: [0, 0, 0], scale: 1 }, new THREE.Color(0x8a949a), { mode: "material", exposure: 1.35 }, undefined,
    new Map([[firstId, whole], [copyId, named]]));
  const [original, duplicate] = [...displayed.records.values()];
  assert.deepEqual(original.draws.map(draw => draw.imported.origin[0]), [12.5, 14.5, 17]);
  assert.deepEqual(duplicate.draws.map(draw => draw.imported.origin[0]), [12]);
  assert.deepEqual(original.draws.map(draw => draw.surface.id), Array(3).fill(firstId));
  assert.equal(duplicate.draws[0].surface.id, copyId);
  assert.equal(original.bounds.max.x, 17.5);
  assert.equal(duplicate.bounds.max.x, 12.5);
  updateFaces(displayed, [14, 0, 9]);
  submitObjectBatches(forge, displayed, [original, duplicate].flatMap(record => record.draws), [0, 0, -1]);
  assert.deepEqual(displayed.batches.map(batch => batch.levels[0].mesh.indices.length), [6, 6, 6, 6]);
  assert.deepEqual(displayed.batches.map(batch => batch.levels[0].mesh.uvs.length), [8, 12, 8, 8]);
  assert.equal(displayed.materials.materials.length, 2, "copies share the authored slot");
});

test("one point and one line close to the camera have a submitted pixel footprint", async () => {
  const group = new THREE.Group();
  group.add(new THREE.Points(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0], 3)),
    new THREE.PointsMaterial({ size: 1, sizeAttenuation: false })));
  group.add(new THREE.Line(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0], 3)),
    new THREE.LineBasicMaterial()));
  const draws = await importedPrimitives(group, forge.decodePng);
  const id = "304a98fb-de89-4977-b2c1-cbcc020ba2b2";
  const mesh = { id, kind: { type: "mesh", source: { type: "gltf" } }, translation: [0,0,0], rotationDeg: [0,0,0], scale:[1,1,1] };
  const scene = buildObjects(forge, [mesh], new Map([[id, mesh]]), { translation: [0,0,0], scale: 1 }, new THREE.Color(),
    { mode: "solid", exposure: 1.35 }, undefined, new Map([[id, draws]]));
  const camera = new forge.Camera({ position:[0,0,4], target:[0,0,0], up:[0,1,0], fovYDegrees:45, near:.1, far:10 });
  updateRasterPrimitives(scene, camera, { width:101, height:101 });
  const surfaces = scene.records.get(id).draws;
  assert.deepEqual(surfaces.map(draw => draw.imported.thin), ["points", "lines"]);
  assert.deepEqual(surfaces.map(draw => draw.surface.geometry.index.count), [6, 6]);
});

test("GLTFLoader line and point material variants retain their authored alpha modes", async () => {
  try {
    for (const points of [true, false]) {
      const { document, binary } = thinCutouts(points, "morph");
      if (points) document.materials[2].alphaCutoff = 0;
      const path = points ? "points.glb" : "lines.glb";
      const file = Uint8Array.from(binaryGltf(document, binary)).buffer;
      const scene = await loadAssetScene(path, async () => file);
      const draws = await importedPrimitives(scene, forge.decodePng);
      assert.deepEqual(draws.map(draw => draw.thin), Array(4).fill(points ? "points" : "lines"));
      assert.deepEqual(draws.map(draw => draw.material.alphaMode), ["blend", "opaque", points ? "mask" : "blend", "blend"]);
      assert.equal(draws[2].material.alphaCutoff, 0);
    }
  } finally {
    clearAssetCaches();
  }
});

test("each material group is retained at each instanced mesh placement", async () => {
  const geometry = new THREE.PlaneGeometry(2, 2);
  geometry.addGroup(0, 3, 0);
  geometry.addGroup(3, 3, 1);
  const materials = [new THREE.MeshStandardMaterial({ name: "first" }), new THREE.MeshStandardMaterial({ name: "second" })];
  const mesh = new THREE.InstancedMesh(geometry, materials, 2);
  mesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(4, 0, 0));
  mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(7, 0, 0));
  mesh.setColorAt(1, new THREE.Color(1, .25, .5));
  const draws = await importedPrimitives(mesh, forge.decodePng);
  assert.deepEqual(draws.map(draw => [draw.material.id, draw.matrix.elements[12], draw.geometry.index.count]),
    [["first", 4, 3], ["first", 7, 3], ["second", 4, 3], ["second", 7, 3]]);
  assert.equal(draws[0].material, draws[1].material);
  assert.deepEqual([...draws[1].geometry.getAttribute("color").array.slice(0, 4)], [1, .25, .5, 1]);
});

test("RGBA instance attributes keep their RGB stride and tint Solid clay", async () => {
  const geometry = new THREE.PlaneGeometry(1, 1);
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(
    Float32Array.from({ length: 16 }, (_, i) => [.5, .25, .75, .3][i % 4]), 4));
  const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true }), 2);
  mesh.instanceColor = new THREE.InstancedBufferAttribute(new Uint8Array([255,0,0,255, 0,255,0,255]), 4, true);
  const draws = await importedPrimitives(mesh, forge.decodePng);
  const id = "rgba-instances";
  const object = { id, kind: { type: "mesh", source: { type: "gltf" } }, translation: [0,0,0], rotationDeg: [0,0,0], scale: [1,1,1] };
  const colors = mode => buildObjects(forge, [object], new Map([[id, object]]), { translation: [0,0,0], scale: 1 },
    new THREE.Color(), { mode, exposure: 1 }, undefined, new Map([[id, draws]])).records.get(id).draws
    .map(draw => {
      const color = draw.surface.geometry.getAttribute("color");
      return color && [color.getX(0), color.getY(0), color.getZ(0), Math.round(10 * color.getW(0)) / 10];
    });
  assert.deepEqual(colors("material"), [[.5,0,0,.3],[0,.25,0,.3]]);
  assert.deepEqual(colors("solid"), [[1,0,0,1],[0,1,0,1]]);
  assert.deepEqual(colors("material"), [[.5,0,0,.3],[0,.25,0,.3]]);
});

test("large local coordinates cancel their node translation before vertex packing", async () => {
  const origin = 10_000_000;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2).translate(origin, 0, 0), new THREE.MeshBasicMaterial());
  mesh.position.x = -origin;
  const draws = await importedPrimitives(mesh, forge.decodePng);
  const id = "377d22fb-1792-4ca0-adc3-1ff138abbc9c";
  const object = { id, kind: { type: "mesh", source: { type: "gltf" } }, translation: [.4,0,0], rotationDeg:[0,0,0], scale:[1,1,1] };
  for (const scale of [1, 6.3]) {
    const scene = buildObjects(forge, [object], new Map([[id, object]]), { translation:[0,0,0], scale }, new THREE.Color(),
      { mode: "material", exposure: 1.35 }, undefined, new Map([[id, draws]]));
    const { geometry } = scene.records.get(id).draws[0].surface;
    assert.ok(Math.abs(geometry.getAttribute("position").getX(0) * scale - (-.6)) < 1e-6);
    const camera = new forge.Camera({ position: [0, 8 / scale, 4 / scale], target: [0,0,0], fovYDegrees: 45, near: .05, far: 2000 });
    updateRasterPrimitives(scene, camera, { width: 794, height: 727 });
    assert.ok(Math.abs(geometry.getAttribute("position").getX(0) * scale - (-1)) < 1e-6);
    assert.ok(Math.abs(scene.records.get(id).bounds.min.x * scale - (-.6)) < 1e-6);
  }
});

test("the measured depth picks the exact rear face when a mask rejects the nearest triangle", () => {
  const camera = new forge.Camera({ position:[0,0,5], target:[0,0,0], up:[0,1,0], fovYDegrees:45, near:.1, far:10 });
  const size = { width:101, height:101 };
  const front = new THREE.PlaneGeometry(2, 2).translate(0, 0, 1);
  const rear = new THREE.PlaneGeometry(2, 2);
  const depth = camera.worldToScreen([0,0,0], size).depth + 1 / 2 ** 24;
  assert.deepEqual(surfacePositionAtDepth(camera, size, [50, 50], { meshes: [front, rear] }, depth), [0,0,0]);
});

test("glTF keeps independent UVs, samplers and clearcoat through material and mesh submission", async () => {
  const previousSelf = globalThis.self, previousBitmap = globalThis.createImageBitmap;
  globalThis.self = globalThis;
  globalThis.createImageBitmap = async () => ({ width: 4, height: 4, close() {} });
  const fixtures = vp13RegressionFixtures();
  const read = async name => Uint8Array.from(fixtures[name]).buffer;
  try {
    const [ao] = await importedPrimitives(await loadAssetScene("uv-ao-authored.glb", read), forge.decodePng);
    assert.deepEqual([...ao.geometry.attributes.uv.array.slice(0,2)], [.875,.5]);
    assert.deepEqual([...ao.geometry.attributes.uvOcclusion.array.slice(0,2)], [1.5,.5]);
    assert.equal(ao.material.textures.samplers.baseColor.magFilter, "nearest");
    assert.deepEqual([ao.material.textures.samplers.occlusion.magFilter, ao.material.textures.samplers.occlusion.wrapU], ["linear", "repeat"]);
    const [coat] = await importedPrimitives(await loadAssetScene("clearcoat.glb", read), forge.decodePng);
    const materials = new forge.MaterialCollection();
    materials.set("coat", coat.material);
    assert.equal(materials.get("coat").clearcoat, 1);
    assert.equal(materials.get("coat").clearcoatRoughness, .3);

    const camera = new forge.Camera({ position:[0,0,5], target:[0,0,0], up:[0,1,0], fovYDegrees:45, near:.1, far:10 });
    for (const type of ["line", "point"]) {
      const [thin] = await importedPrimitives(await loadAssetScene(`uv-${type}.glb`, read), forge.decodePng);
      const geometry = rasterizedPrimitive(thin.geometry, thin.thin, camera, { width:795,height:735 });
      assert.deepEqual([...geometry.attributes.uv.array], [.875,.5, .875,.5, .875,.5, .875,.5]);
    }
  } finally {
    clearAssetCaches();
    globalThis.self = previousSelf;
    globalThis.createImageBitmap = previousBitmap;
  }
});

test("display and UUID-coverage batches size their material tables independently", async () => {
  const bytes = vp13RegressionFixtures()["stress-materials.glb"];
  try {
    const root = await loadAssetScene("stress-materials.glb", async () => Uint8Array.from(bytes).buffer);
    const draws = await importedPrimitives(root, forge.decodePng);
    const object = { id: "stress", kind: { type: "mesh", source: { type: "gltf" } }, translation:[0,0,0], rotationDeg:[0,0,0], scale:[1,1,1] };
    const scene = buildObjects(forge, [object], new Map([[object.id, object]]), { translation:[0,0,0],scale:1 }, new THREE.Color(),
      { mode:"material",exposure:1.35 }, undefined, new Map([[object.id,draws]]));
    updateFaces(scene, [0,0,42]);
    submitObjectBatches(forge, scene, scene.records.get(object.id).draws, [0,0,-1]);
    assert.equal(scene.batches.length, 255);
    assert.equal(scene.materials.materials.length, 256);
    const mask = objectMaskPass(forge, scene, () => true);
    assert.equal(mask.batches.length, 255);
    assert.equal(mask.materials.materials.length, 257);
    assert.equal(mask.materials.materials.at(-1).material.coverageColor, "red");
  } finally {
    clearAssetCaches();
  }
});
