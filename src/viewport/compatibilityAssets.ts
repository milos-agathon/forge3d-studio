import type { BufferGeometry } from "three";
import type { Primitive } from "../bridge/types";
import { bridge } from "../bridge/env";
import { checkDrapeHeader } from "./frameMemory";
import type { AssetSource } from "./assetIdentity";
import { loadAssetScene, type ReadMesh } from "./assets";
import { importedPrimitives } from "./gltfPrimitives";
import { primitiveGeometry } from "./viewportGeometry";
import type { CompatibilityPart } from "./compatibilityEditor";
import type { CompatibilityGeometry, CompatibilityImage } from "./compatibilityRaster";

export async function readViewportImage(path: string, drape: boolean, signal: AbortSignal, drapeWidth = 2048) {
  const { base64 } = await (drape ? bridge.rasterPreview(path, drapeWidth) : bridge.readImageAsset(path));
  signal.throwIfAborted();
  if (drape) checkDrapeHeader(base64, drapeWidth);
  const image = new Image();
  const cancel = () => image.removeAttribute("src");
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const format = drape || path.toLowerCase().endsWith(".png") ? "png" : "jpeg";
    image.src = `data:image/${format};base64,${base64}`;
    await image.decode();
    signal.throwIfAborted();
    return image;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function readCompatibilityImage(source: AssetSource, drape: boolean, signal: AbortSignal, drapeWidth = 2048): Promise<CompatibilityImage> {
  const image = await readViewportImage(source.path, drape, signal, drapeWidth);
  const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not decode the viewport image into pixels");
  context.drawImage(image, 0, 0);
  const { width, height, data } = context.getImageData(0, 0, canvas.width, canvas.height);
  return { width, height, data, wrapU: drape ? "clamp-to-edge" : "repeat", wrapV: drape ? "clamp-to-edge" : "repeat" };
}

function copyGeometry(geometry: BufferGeometry, flipV = false): CompatibilityGeometry {
  const position = geometry.getAttribute("position");
  const texcoords = geometry.getAttribute("uv");
  const colour = geometry.getAttribute("color");
  const positions = new Float64Array(position.count * 3);
  const uv = texcoords && new Float32Array(position.count * 2);
  const colours = colour && new Float32Array(position.count * 4);
  for (let vertex = 0; vertex < position.count; vertex++) {
    positions.set([position.getX(vertex), position.getY(vertex), position.getZ(vertex)], vertex * 3);
    if (uv) {
      const v = texcoords.getY(vertex);
      uv.set([texcoords.getX(vertex), flipV ? 1 - v : v], vertex * 2);
    }
    if (colours) colours.set([colour.getX(vertex), colour.getY(vertex), colour.getZ(vertex),
      colour.itemSize === 4 ? colour.getW(vertex) : 1], vertex * 4);
  }
  const indices = geometry.index ? Uint32Array.from(geometry.index.array) : undefined;
  return { positions, indices, uv, colours };
}

export function compatibilityPrimitive(primitive: Primitive): CompatibilityGeometry {
  const geometry = primitiveGeometry(primitive);
  try { return copyGeometry(geometry, true); }
  finally { geometry.dispose(); }
}

export async function readCompatibilityModel(source: AssetSource, read: ReadMesh, node: string | null | undefined,
  signal: AbortSignal): Promise<CompatibilityPart[]> {
  // Use the packaged PNG decoder and the common glTF lease. Neither requires
  // the WebGPU runtime or a WebGL context to decode the local mesh.
  const url = new URL("forge3d-web/png-decode.js", document.baseURI).href;
  const { decodePng } = await import(/* @vite-ignore */ url) as Pick<typeof import("@forge3d/web"), "decodePng">;
  signal.throwIfAborted();
  const { root, release } = await loadAssetScene(source, read, node);
  try {
    signal.throwIfAborted();
    const primitives = await importedPrimitives(root, decodePng);
    try {
      signal.throwIfAborted();
      return primitives.map(({ geometry, matrix, material, thin }) => {
        const textures = material.textures;
        const texture = textures && "baseColor" in textures ? textures.baseColor : undefined;
        const sampler = textures && "samplers" in textures ? textures.samplers?.baseColor : undefined;
        return { geometry: { ...copyGeometry(geometry), topology: thin }, matrix: Array.from(matrix.elements),
          material: { colour: material.baseColor ?? [1, 1, 1, 1], alpha: material.alphaMode, cutoff: material.alphaCutoff,
            unlit: material.unlit, doubleSided: material.doubleSided,
            texture: texture && "data" in texture ? { width: texture.width, height: texture.height,
              data: texture.data, wrapU: sampler?.wrapU, wrapV: sampler?.wrapV } : undefined } };
      });
    } finally { for (const geometry of new Set(primitives.map(primitive => primitive.geometry))) geometry.dispose(); }
  } finally { release(); }
}
