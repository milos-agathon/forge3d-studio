import type { Material, Object3D, Texture } from "three";
import type { GLTF } from "three/addons/loaders/GLTFLoader.js";

interface EmbeddedResource {
  uri?: string;
  bufferView?: number;
  mimeType?: string;
}

interface GltfDocument {
  buffers?: EmbeddedResource[];
  images?: EmbeddedResource[];
  textures?: { source?: number; extensions?: Record<string, { source?: number }> }[];
  nodes?: { name?: string }[];
  meshes?: { primitives: { material?: number }[] }[];
  materials?: { alphaMode?: "OPAQUE" | "MASK" | "BLEND" }[];
}

/** Reject external resources before GLTFLoader can fetch them. In particular,
 * a failed image load can otherwise resolve with a textureless material. */
export function embeddedGltf(buffer: ArrayBuffer): GltfDocument {
  const view = new DataView(buffer);
  let offset = 0;
  let length = buffer.byteLength;
  if (length >= 4 && view.getUint32(0, true) === 0x46546c67) {
    if (length < 20 || view.getUint32(16, true) !== 0x4e4f534a || view.getUint32(12, true) > length - 20) {
      throw new Error("Invalid GLB JSON chunk");
    }
    offset = 20;
    length = view.getUint32(12, true);
  }
  const document: GltfDocument = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, offset, length)));
  for (const [resources, kind] of [[document.buffers, "buffer"], [document.images, "image"]] as const) {
    for (const resource of resources ?? []) {
      if (resource.uri !== undefined && !/^data:/i.test(resource.uri)) {
        throw new Error(`External glTF ${kind} "${resource.uri}". Embed all resources in a .glb or use data URIs in a .gltf.`);
      }
    }
  }
  return document;
}

interface EmbeddedImage {
  type: string;
  bytes(): Promise<ArrayBuffer>;
}

const sources = new WeakMap<Texture["source"], EmbeddedImage>();

/** Keep encoded sources alongside GLTFLoader's decoded images. Canvas uses
 * premultiplied pixels and loses the RGB of alpha-zero glTF OPAQUE texels. */
export function trackGltfDocument(gltf: GLTF, document: GltfDocument): void {
  for (const [object, association] of gltf.parser.associations) {
    if (!association) continue;
    const node = object as Object3D & { material?: Material | Material[] };
    if (node.isObject3D) {
      if (association.nodes !== undefined) node.userData.gltfNodeName = document.nodes?.[association.nodes]?.name ?? node.name;
      // GLTFLoader's derived line and point materials can lack a material association.
      if (association.meshes !== undefined && association.primitives !== undefined && node.material && !Array.isArray(node.material)) {
        const slot = document.meshes?.[association.meshes]?.primitives[association.primitives]?.material;
        if (slot !== undefined) node.material.userData.gltfAlphaMode = document.materials?.[slot]?.alphaMode ?? "OPAQUE";
      }
    }
    const texture = object as Texture;
    if (!texture.isTexture || association.textures === undefined) continue;
    const entry = document.textures?.[association.textures];
    const source = entry?.extensions?.EXT_texture_webp?.source ?? entry?.extensions?.EXT_texture_avif?.source ?? entry?.source;
    const image = source === undefined ? undefined : document.images?.[source];
    if (!image) continue;
    if (image.bufferView !== undefined && image.mimeType) {
      const view = image.bufferView;
      sources.set(texture.source, { type: image.mimeType, bytes: () => gltf.parser.getDependency("bufferView", view) });
    } else if (image.uri) {
      const uri = image.uri;
      const type = image.mimeType ?? /^data:([^;,]+)/i.exec(uri)?.[1];
      if (type) sources.set(texture.source, { type: type.toLowerCase(), bytes: async () => (await fetch(uri)).arrayBuffer() });
    }
  }
}

export function embeddedImage(texture: Texture): EmbeddedImage | undefined {
  return sources.get(texture.source);
}
