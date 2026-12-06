import * as THREE from "three";
import type { MaterialInput, TextureImageInput, TextureMaterialSlot, TextureSamplerConfig, TextureSetInput } from "@forge3d/web";
import { embeddedImage } from "./gltfDocument.ts";

type DecodePng = typeof import("@forge3d/web").decodePng;
type GltfMaterial = THREE.MeshStandardMaterial | THREE.MeshBasicMaterial | THREE.LineBasicMaterial | THREE.PointsMaterial;
type GltfObject = THREE.Mesh | THREE.Line | THREE.Points;
export type ThinPrimitive = "lines" | "points";

export const textureUvAttributes = {
  baseColor: "uv", normal: "uvNormal", metallicRoughness: "uvMetallicRoughness", occlusion: "uvOcclusion",
  emissive: "uvEmissive", clearcoat: "uvClearcoat", clearcoatRoughness: "uvClearcoatRoughness",
  clearcoatNormal: "uvClearcoatNormal", specular: "uvSpecular", specularColor: "uvSpecularColor",
  transmission: "uvTransmission",
  sheenColor: "uvSheenColor", sheenRoughness: "uvSheenRoughness", iridescence: "uvIridescence",
  iridescenceThickness: "uvIridescenceThickness", anisotropy: "uvAnisotropy", thickness: "uvThickness", diffuseRoughness: "uvDiffuseRoughness", bump: "uvBump",
} as const satisfies Record<TextureMaterialSlot, string>;
export const auxiliaryUvAttributes = [textureUvAttributes.normal, textureUvAttributes.metallicRoughness,
  textureUvAttributes.occlusion, textureUvAttributes.emissive, textureUvAttributes.clearcoat,
  textureUvAttributes.clearcoatRoughness, textureUvAttributes.clearcoatNormal, textureUvAttributes.transmission] as const;
export const specularUvAttributes = [textureUvAttributes.specular, textureUvAttributes.specularColor] as const;
export const physicalUvAttributes = [textureUvAttributes.sheenColor, textureUvAttributes.sheenRoughness, textureUvAttributes.iridescence,
  textureUvAttributes.iridescenceThickness, textureUvAttributes.anisotropy, textureUvAttributes.thickness] as const;

export const reliefUvAttributes = [textureUvAttributes.diffuseRoughness, textureUvAttributes.bump] as const;

export interface ImportedPrimitive {
  node: string;
  matrix: THREE.Matrix4;
  sortCenter?: THREE.Vector3Tuple;
  instanceTint?: THREE.Vector3Tuple;
  geometry: THREE.BufferGeometry;
  material: MaterialInput;
  thin?: ThinPrimitive;
}

const images = new WeakMap<THREE.Texture["source"], Promise<{ width: number; height: number; data: Uint8Array }>>();
const materials = new WeakMap<THREE.Material, Promise<MaterialInput>>();

// Keep the glTF lease until every decoder has finished using its shared images.
async function settleDecodes<T>(pending: Promise<T>[]) {
  const results = await Promise.allSettled(pending);
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

function imagePixels(source: THREE.Texture, decodePng: DecodePng) {
  let result = images.get(source.source);
  if (!result) {
    result = (async () => {
      const encoded = embeddedImage(source);
      if (encoded?.type === "image/png") {
        const { width, height, data } = decodePng(new Uint8Array(await encoded.bytes()));
        return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
      }
      if (encoded && encoded.type !== "image/jpeg" && typeof ImageDecoder !== "undefined" && await ImageDecoder.isTypeSupported(encoded.type)) {
        const decoder = new ImageDecoder({ type: encoded.type, data: await encoded.bytes(), colorSpaceConversion: "none" });
        try {
          const { image } = await decoder.decode({ frameIndex: 0 });
          try {
            const width = image.displayWidth, height = image.displayHeight;
            const data = new Uint8Array(width * height * 4);
            const bgra = image.format === "BGRA" || image.format === "BGRX";
            const format = bgra ? "BGRA" : "RGBA";
            await image.copyTo(data, { format, layout: [{ offset: 0, stride: width * 4 }] });
            if (bgra) for (let i = 0; i < data.length; i += 4) {
              const blue = data[i]; data[i] = data[i + 2]; data[i + 2] = blue;
            }
            return { width, height, data };
          } finally { image.close(); }
        } finally { decoder.close(); }
      }
      const image = source.image as CanvasImageSource & { width: number; height: number };
      const { width, height } = image;
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return { width, height, data: new Uint8Array(context.getImageData(0, 0, width, height).data.buffer) };
    })();
    images.set(source.source, result);
    void result.catch(() => { if (images.get(source.source) === result) images.delete(source.source); });
  }
  return result;
}

function textureSampler(texture: THREE.Texture): TextureSamplerConfig {
  const wrap = (mode: THREE.Wrapping) => mode === THREE.RepeatWrapping ? "repeat"
    : mode === THREE.MirroredRepeatWrapping ? "mirror-repeat" : "clamp-to-edge";
  return {
    wrapU: wrap(texture.wrapS), wrapV: wrap(texture.wrapT),
    magFilter: texture.magFilter === THREE.NearestFilter ? "nearest" : "linear",
    minFilter: texture.minFilter === THREE.NearestFilter || texture.minFilter === THREE.NearestMipmapNearestFilter ||
      texture.minFilter === THREE.NearestMipmapLinearFilter ? "nearest" : "linear",
    mipmapFilter: texture.minFilter === THREE.NearestMipmapLinearFilter || texture.minFilter === THREE.LinearMipmapLinearFilter
      ? "linear" : "nearest",
  };
}

function textureSlots(material: GltfMaterial): [TextureMaterialSlot, THREE.Texture][] {
  const slots: [TextureMaterialSlot, THREE.Texture][] = [];
  if ("map" in material && material.map) slots.push(["baseColor", material.map]);
  if (material instanceof THREE.MeshStandardMaterial) {
    if (material.normalMap) slots.push(["normal", material.normalMap]);
    if (material.metalnessMap) slots.push(["metallicRoughness", material.metalnessMap]);
    if (material.aoMap) slots.push(["occlusion", material.aoMap]);
    if (material.emissiveMap) slots.push(["emissive", material.emissiveMap]);
  }
  if (material instanceof THREE.MeshStandardMaterial && material.bumpMap) slots.push(["bump", material.bumpMap]);
  if (material instanceof THREE.MeshPhysicalMaterial) {
    if (material.clearcoatMap) slots.push(["clearcoat", material.clearcoatMap]);
    if (material.clearcoatRoughnessMap) slots.push(["clearcoatRoughness", material.clearcoatRoughnessMap]);
    if (material.clearcoatNormalMap) slots.push(["clearcoatNormal", material.clearcoatNormalMap]);
    if (material.specularIntensityMap) slots.push(["specular", material.specularIntensityMap]);
    if (material.specularColorMap) slots.push(["specularColor", material.specularColorMap]);
    if (material.transmissionMap) slots.push(["transmission", material.transmissionMap]);
    if (material.sheenColorMap) slots.push(["sheenColor", material.sheenColorMap]);
    if (material.sheenRoughnessMap) slots.push(["sheenRoughness", material.sheenRoughnessMap]);
    if (material.iridescenceMap) slots.push(["iridescence", material.iridescenceMap]);
    if (material.iridescenceThicknessMap) slots.push(["iridescenceThickness", material.iridescenceThicknessMap]);
    if (material.anisotropyMap) slots.push(["anisotropy", material.anisotropyMap]);
    if (material.diffuseRoughnessMap) slots.push(["diffuseRoughness", material.diffuseRoughnessMap]);
    if (material.thicknessMap) slots.push(["thickness", material.thicknessMap]);
  }
  return slots;
}

function authoredMaterial(material: GltfMaterial, decodePng: DecodePng) {
  let pending = materials.get(material);
  if (!pending) {
    const request = (async (): Promise<MaterialInput> => {
      const slots = textureSlots(material);
      const textures: TextureSetInput = {};
      await settleDecodes(slots.map(async ([slot, texture]) => {
        const srgb = slot === "baseColor" || slot === "emissive" || slot === "specularColor" || slot === "sheenColor";
        const image: TextureImageInput = { ...await imagePixels(texture, decodePng),
          format: srgb ? "rgba8unorm-srgb" : "rgba8unorm", colorSpace: srgb ? "srgb" : "linear",
          generateMipmaps: texture.generateMipmaps && texture.minFilter !== THREE.NearestFilter && texture.minFilter !== THREE.LinearFilter };
        textures[slot] = image;
      }));
      if (slots.length) textures.samplers = Object.fromEntries(slots.map(([slot, map]) => [slot, textureSampler(map)]));
      const standard = material instanceof THREE.MeshStandardMaterial ? material : undefined;
      const physical = material instanceof THREE.MeshPhysicalMaterial ? material : undefined;
      const coat = physical && physical.clearcoat > 0 ? physical : undefined;
      const specularColor = physical?.specularColor;
      const sheenColor = physical?.sheen ? physical.sheenColor.clone().multiplyScalar(physical.sheen) : undefined;
      const attenuation = physical?.attenuationColor;
      const { r, g, b } = material.color;
      const emission = standard?.emissive.clone().multiplyScalar(standard.emissiveIntensity);
      return { id: material.name || material.uuid, environmentModel: "three-physical", baseColor: [r, g, b, material.opacity],
        metallic: standard?.metalness ?? 0, roughness: standard?.roughness ?? 1,
        specularFactor: physical?.specularIntensity,
        specularColorFactor: specularColor && [specularColor.r, specularColor.g, specularColor.b],
        ior: physical?.ior,
        transmissionFactor: physical?.transmission,
        sheenColorFactor: sheenColor && [sheenColor.r, sheenColor.g, sheenColor.b],
        sheenRoughness: physical?.sheenRoughness, anisotropy: physical?.anisotropy,
        anisotropyRotation: physical?.anisotropyRotation,
        iridescenceFactor: physical?.iridescence, iridescenceIor: physical?.iridescenceIOR,
        iridescenceThicknessRange: physical && [physical.iridescenceThicknessMinimum, physical.iridescenceThicknessMaximum],
        diffuseRoughnessFactor: physical?.diffuseRoughness, bumpScale: standard?.bumpMap ? standard.bumpScale : undefined,
        thicknessFactor: physical?.thickness, attenuationColor: attenuation && [attenuation.r, attenuation.g, attenuation.b],
        attenuationDistance: physical && Number.isFinite(physical.attenuationDistance) ? physical.attenuationDistance : undefined,
        dispersion: physical?.dispersion,
        clearcoat: coat?.clearcoat, clearcoatRoughness: coat?.clearcoatRoughness, clearcoatNormalScale: coat?.clearcoatNormalScale.x,
        alphaMode: material.transparent ? "blend" : material.userData.gltfAlphaMode === "MASK" || material.alphaTest > 0 ? "mask" : "opaque",
        alphaCutoff: material.alphaTest, doubleSided: material.side === THREE.DoubleSide ||
          material instanceof THREE.LineBasicMaterial || material instanceof THREE.PointsMaterial,
        emissive: emission && [emission.r, emission.g, emission.b],
        normalScale: standard?.normalScale.toArray(), occlusionStrength: standard?.aoMapIntensity,
        unlit: !standard, textures } satisfies MaterialInput;
    })();
    materials.set(material, request);
    void request.catch(() => { if (materials.get(material) === request) materials.delete(material); });
    pending = request;
  }
  return pending;
}

function primitiveGeometry(mesh: GltfObject, material: GltfMaterial, start: number, count: number) {
  const source = mesh.geometry;
  const position = source.getAttribute("position");
  const normal = source.getAttribute("normal");
  const tangent = normal && mesh instanceof THREE.Mesh ? source.getAttribute("tangent") : undefined;
  const color = material.vertexColors ? source.getAttribute("color") : undefined;
  const maps = new Map(textureSlots(material));
  const uvStreams = [...Object.entries(textureUvAttributes)].flatMap(([slot, name]) => {
    const map = maps.get(slot as TextureMaterialSlot);
    if (!map && slot !== "baseColor") return [];
    const attribute = source.getAttribute(map?.channel ? `uv${map.channel}` : "uv");
    if (!attribute) return [];
    map?.updateMatrix();
    return [{ name, attribute, matrix: map?.matrix }];
  });
  const out = new THREE.BufferGeometry();
  const end = Math.min(source.index?.count ?? position.count, start + count);
  const vertices: number[] = [];
  const remap = new Map<number, number>();
  const remapped = (offset: number) => {
    const index = source.index?.getX(start + offset) ?? start + offset;
    const existing = remap.get(index);
    if (existing !== undefined) return existing;
    const next = vertices.length;
    remap.set(index, next);
    vertices.push(index);
    return next;
  };
  const elements = end - start;
  const thin = mesh instanceof THREE.Line || mesh instanceof THREE.Points;
  let indices: Uint32Array;
  if (mesh instanceof THREE.Line && !(mesh instanceof THREE.LineSegments)) {
    const segments = mesh instanceof THREE.LineLoop ? elements : elements - 1;
    indices = Uint32Array.from({ length: segments * 2 }, (_, i) => remapped((Math.floor(i / 2) + (i % 2)) % elements));
  } else {
    const stride = mesh instanceof THREE.Mesh ? 3 : mesh instanceof THREE.LineSegments ? 2 : 1;
    indices = Uint32Array.from({ length: Math.floor(elements / stride) * stride }, (_, i) => remapped(i));
  }
  const positions = new Float32Array(vertices.length * 3);
  const normals = normal && new Float32Array(vertices.length * 3);
  const tangents = tangent && new Float32Array(vertices.length * 4);
  const uvs = uvStreams.map(stream => ({ ...stream, values: new Float32Array(vertices.length * 2) }));
  const colors = color && new Float32Array(vertices.length * 4);
  const vertex = new THREE.Vector3(), zero = new THREE.Vector3(), point = new THREE.Vector2();
  const base = new THREE.Vector3(), delta = new THREE.Vector3();
  const morphAttributes = source.morphAttributes as typeof source.morphAttributes & { tangent?: typeof source.morphAttributes.normal };
  const morph = (attribute: "position" | "normal" | "tangent", index: number) => {
    base.copy(vertex);
    const values = morphAttributes[attribute];
    for (const [target, weight] of mesh.morphTargetInfluences?.entries() ?? []) {
      if (!weight || !values?.[target]) continue;
      delta.fromBufferAttribute(values[target], index);
      if (!source.morphTargetsRelative) delta.sub(base);
      vertex.addScaledVector(delta, weight);
    }
  };
  for (const [i, index] of vertices.entries()) {
    if (mesh instanceof THREE.Mesh) mesh.getVertexPosition(index, vertex);
    else {
      vertex.fromBufferAttribute(position, index);
      morph("position", index);
    }
    vertex.toArray(positions, i * 3);
    if (normals) {
      vertex.fromBufferAttribute(normal, index);
      morph("normal", index);
      if (mesh instanceof THREE.SkinnedMesh) {
        mesh.applyBoneTransform(index, vertex).sub(mesh.applyBoneTransform(index, zero.set(0, 0, 0))).normalize();
      }
      vertex.toArray(normals, i * 3);
    }
    if (tangents) {
      vertex.fromBufferAttribute(tangent, index);
      morph("tangent", index);
      if (mesh instanceof THREE.SkinnedMesh) {
        mesh.applyBoneTransform(index, vertex).sub(mesh.applyBoneTransform(index, zero.set(0, 0, 0)));
      }
      vertex.toArray(tangents, i * 4);
      tangents[i * 4 + 3] = tangent.getW(index);
    }
    for (const { attribute, matrix, values } of uvs) {
      point.set(attribute.getX(index), attribute.getY(index));
      if (matrix) point.applyMatrix3(matrix);
      point.toArray(values, i * 2);
    }
    if (colors) {
      colors[i * 4] = color.getX(index);
      colors[i * 4 + 1] = color.getY(index);
      colors[i * 4 + 2] = color.getZ(index);
      colors[i * 4 + 3] = color.itemSize === 4 ? color.getW(index) : 1;
    }
  }
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  out.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  for (const { name, values } of uvs) out.setAttribute(name, new THREE.BufferAttribute(values, 2));
  if (colors) out.setAttribute("color", new THREE.BufferAttribute(colors, 4));
  if (thin) return out;
  if (normals) out.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  else {
    const flat = out.toNonIndexed();
    flat.computeVertexNormals();
    flat.setIndex(new THREE.BufferAttribute(Uint32Array.from(indices.keys()), 1));
    computeGltfTangents(flat, material);
    return flat;
  }
  if (tangents) out.setAttribute("tangent", new THREE.BufferAttribute(tangents, 4));
  else computeGltfTangents(out, material);
  return out;
}

function computeGltfTangents(geometry: THREE.BufferGeometry, material: GltfMaterial) {
  const shadingUv = geometry.getAttribute(textureUvAttributes.normal) ??
    (material instanceof THREE.MeshPhysicalMaterial && material.anisotropy > 0 ? geometry.getAttribute("uv") : undefined);
  if (!shadingUv) return;
  const baseUv = geometry.getAttribute("uv");
  geometry.setAttribute("uv", shadingUv);
  geometry.computeTangents();
  if (baseUv) geometry.setAttribute("uv", baseUv);
  else geometry.deleteAttribute("uv");
}

/** Three supplies the default scene and local transforms, including mesh and
 * material groups created by GLTFLoader for multi-primitive mesh nodes. */
export async function importedPrimitives(root: THREE.Object3D, decodePng: DecodePng): Promise<ImportedPrimitive[]> {
  root.removeFromParent();
  root.updateMatrixWorld(true);
  const pending: Promise<ImportedPrimitive>[] = [];
  root.traverseVisible(mesh => {
    if (!(mesh instanceof THREE.Mesh || mesh instanceof THREE.Line || mesh instanceof THREE.Points) || !mesh.geometry.getAttribute("position")) return;
    const { geometry, material } = mesh;
    // Field sorts from the original mesh sphere, which includes positions
    // outside the primitive's draw range. Keep it before compacting geometry.
    const sphereOwner = mesh instanceof THREE.InstancedMesh || mesh instanceof THREE.SkinnedMesh ? mesh : geometry;
    if (!sphereOwner.boundingSphere) sphereOwner.computeBoundingSphere();
    const sortCenter = sphereOwner.boundingSphere?.center.clone().applyMatrix4(mesh.matrixWorld).toArray();
    let node: THREE.Object3D | null = mesh;
    while (node && typeof node.userData.gltfNodeName !== "string") node = node.parent;
    const nodeName: string = node?.userData.gltfNodeName ?? mesh.name;
    const { start, count } = geometry.drawRange;
    const groups = Array.isArray(material) ? geometry.groups : [{ start, count, materialIndex: 0 }];
    for (const group of groups) {
      const authored = Array.isArray(material) ? material[group.materialIndex ?? 0] : material;
      if (!(authored instanceof THREE.MeshStandardMaterial || authored instanceof THREE.MeshBasicMaterial ||
          authored instanceof THREE.LineBasicMaterial || authored instanceof THREE.PointsMaterial) || !authored.visible) continue;
      const first = Math.max(start, group.start);
      const end = Math.min(start + count, group.start + group.count, geometry.index?.count ?? geometry.getAttribute("position").count);
      const thin = mesh instanceof THREE.Line ? "lines" : mesh instanceof THREE.Points ? "points" : undefined;
      if (end - first < (thin === "lines" ? 2 : thin === "points" ? 1 : 3)) continue;
      const local = primitiveGeometry(mesh, authored, first, end - first);
      const instances = mesh instanceof THREE.InstancedMesh ? mesh.count : 1;
      const materialInput = authoredMaterial(authored, decodePng);
      for (let i = 0; i < instances; i++) {
        const matrix = mesh.matrixWorld.clone();
        let shape = local;
        let instanceTint: THREE.Vector3Tuple | undefined;
        if (mesh instanceof THREE.InstancedMesh) {
          const instance = new THREE.Matrix4();
          mesh.getMatrixAt(i, instance);
          matrix.multiply(instance);
          if (mesh.instanceColor) {
            const color = mesh.instanceColor;
            const tint = instanceTint = [color.getX(i), color.getY(i), color.getZ(i)];
            shape = local.clone();
            const count = shape.getAttribute("position").count;
            const vertexColors = shape.getAttribute("color") ?? new THREE.Float32BufferAttribute(new Float32Array(count * 4).fill(1), 4);
            for (let vertex = 0; vertex < count; vertex++) vertexColors.setXYZ(vertex,
              vertexColors.getX(vertex) * tint[0], vertexColors.getY(vertex) * tint[1], vertexColors.getZ(vertex) * tint[2]);
            shape.setAttribute("color", vertexColors);
          }
        }
        pending.push(materialInput.then(material => ({ node: nodeName, matrix, sortCenter, instanceTint, geometry: shape, material, thin })));
      }
    }
  });
  return settleDecodes(pending);
}
