import { deflateSync } from "node:zlib";

function pngChunk(name, data) {
  const label = Buffer.from(name);
  const length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  let bits = 0xffffffff;
  for (const byte of Buffer.concat([label, data])) {
    bits ^= byte;
    for (let i = 0; i < 8; i++) bits = (bits >>> 1) ^ ((bits & 1) ? 0xedb88320 : 0);
  }
  crc.writeUInt32BE((bits ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, label, data, crc]);
}

export function rgbaPng(rows) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(rows[0].length, 0);
  header.writeUInt32BE(rows.length, 4);
  header[8] = 8;
  header[9] = 6;
  const scanlines = Buffer.from(rows.flatMap(row => [0, ...row.flat()]));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines)), pngChunk("IEND", Buffer.alloc(0))]);
}

function pad(buffer, byte = 0) {
  return Buffer.concat([buffer, Buffer.alloc((4 - buffer.length % 4) % 4, byte)]);
}

export function gltfFixture({ surface = "assembly", container = "glb", external, rearColor = [.03, .75, .08, 1] } = {}) {
  const document = { asset: { version: "2.0", generator: "Forge3D Studio VP-13" },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [], meshes: [], materials: [],
    buffers: [], bufferViews: [], accessors: [] };
  const binary = [];
  let byteLength = 0;
  function view(data, target) {
    const index = document.bufferViews.length;
    document.bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: data.length, target });
    const padded = pad(data);
    binary.push(padded);
    byteLength += padded.length;
    return index;
  }
  function accessor(data, componentType, type, count, target, bounds) {
    const index = document.accessors.length;
    document.accessors.push({ bufferView: view(Buffer.from(data.buffer), target), componentType, type, count, ...bounds });
    return index;
  }
  function plane(x, material, indexed = true) {
    const points = [[x - .75, -.75, 0], [x + .75, -.75, 0], [x + .75, .75, 0], [x - .75, .75, 0]];
    const coords = [[0, 1], [1, 1], [1, 0], [0, 0]];
    const indices = [0, 1, 2, 0, 2, 3];
    const order = indexed ? [0, 1, 2, 3] : indices;
    return { material, attributes: {
      POSITION: accessor(Float32Array.from(order.flatMap(i => points[i])), 5126, "VEC3", order.length, 34962,
        { min: points[0], max: points[2] }),
      NORMAL: accessor(Float32Array.from(order.flatMap(() => [0, 0, 1])), 5126, "VEC3", order.length, 34962),
      TEXCOORD_0: accessor(Float32Array.from(order.flatMap(i => coords[i])), 5126, "VEC2", order.length, 34962),
    }, ...(indexed ? { indices: accessor(Uint16Array.from(indices), 5123, "SCALAR", 6, 34963) } : {}) };
  }
  function material(name, color, { map = false, doubleSided = false, alphaMode = "OPAQUE", alphaCutoff } = {}) {
    const index = document.materials.length;
    document.materials.push({ name, doubleSided, alphaMode, alphaCutoff, pbrMetallicRoughness: {
      baseColorFactor: color, roughnessFactor: .62, metallicFactor: 0, ...(map ? { baseColorTexture: { index: 0 } } : {}),
    } });
    return index;
  }
  if (surface === "assembly") {
    document.nodes.push({ name: "Parent", translation: [5, 0, 0], mesh: 0, children: [1] },
      { name: "Child", translation: [2, 0, 0], mesh: 1 });
    document.meshes.push({ name: "Parent draws", primitives: [
      plane(-2.7, material("Asymmetric texture", [1, 1, 1, 1], { map: true })),
      plane(-.75, material("Double-sided blue", [.03, .19, .85, 1], { doubleSided: true }), false),
    ] }, { name: "Child draw", primitives: [plane(0, material("Child orange", [.85, .24, .03, 1]))] });
  } else {
    document.nodes.push({ name: "Face", mesh: 0 });
    const properties = {
      mask: ["Mask", [1, 1, 1, 1], { map: true, alphaMode: "MASK", alphaCutoff: .7 }],
      red: ["Translucent red", [.9, .02, .04, .52], { alphaMode: "BLEND" }],
      blue: ["Translucent blue", [.02, .05, .9, .62], { alphaMode: "BLEND" }],
      rear: ["Opaque green", rearColor],
    }[surface];
    document.meshes.push({ primitives: [plane(0, material(...properties))] });
  }
  if (document.materials.some(entry => entry.pbrMetallicRoughness.baseColorTexture)) {
    const red = [230, 36, 24, 255], green = [26, 215, 59, 255], blue = [32, 65, 229, 255], yellow = [242, 187, 22, 0];
    const rows = surface === "mask"
      ? Array.from({ length: 4 }, () => [[220, 28, 45, 153], [220, 28, 45, 153], [225, 35, 50, 204], [225, 35, 50, 204]])
      : [[red, red, green, green], [red, red, green, green], [blue, blue, yellow, yellow], [blue, blue, yellow, yellow]];
    const image = rgbaPng(rows);
    document.images = [external === "image" ? { uri: "missing.png" } : container === "glb"
      ? { bufferView: view(image), mimeType: "image/png" } : { uri: `data:image/png;base64,${image.toString("base64")}` }];
    document.samplers = [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }];
    document.textures = [{ sampler: 0, source: 0 }];
  }
  const blob = Buffer.concat(binary);
  document.buffers.push({ byteLength: blob.length });
  if (container !== "glb") {
    document.buffers[0].uri = external === "buffer" ? "missing.bin" : `data:application/octet-stream;base64,${blob.toString("base64")}`;
    return Buffer.from(JSON.stringify(document));
  }
  return binaryGltf(document, blob);
}

export function binaryGltf(document, binary) {
  const json = pad(Buffer.from(JSON.stringify(document)), 32);
  const blob = pad(binary);
  const header = Buffer.alloc(12), jsonHeader = Buffer.alloc(8), blobHeader = Buffer.alloc(8);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + blob.length, 8);
  jsonHeader.writeUInt32LE(json.length);
  jsonHeader.write("JSON", 4);
  blobHeader.writeUInt32LE(blob.length);
  blobHeader.write("BIN\0", 4);
  return Buffer.concat([header, jsonHeader, json, blobHeader, blob]);
}
