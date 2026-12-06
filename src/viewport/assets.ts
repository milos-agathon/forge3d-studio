/**
 * glTF/GLB loading for the Studio viewport.
 *
 * Bytes come from the shell (`read_mesh_file`) or from an in-flight import.
 * The Inspector and both viewport renderers share the parse for a project
 * generation and asset revision. Clones lease the shared GPU resources.
 */

import { InstancedMesh, SkinnedMesh, Texture, type BufferGeometry, type Group, type Material, type Object3D } from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { embeddedGltf, trackGltfDocument } from "./gltfDocument.ts";
import { assetKey, type AssetSource } from "./assetIdentity.ts";

const MAX_PENDING_ASSET_BYTES = 128 * 1024 * 1024;
const pendingBytes = new Map<string, ArrayBuffer>();
let pendingAssetBytes = 0;
interface SceneEntry {
  pending: Promise<GLTF>;
  parsed?: GLTF;
  nodes?: string[];
  abort: AbortController;
  users: number;
}
const scenes = new Map<string, SceneEntry>();
export type ReadMesh = (path: string, signal: AbortSignal) => Promise<ArrayBuffer>;

/** Decode the base64 payload the shell returns for a mesh file. */
export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export function putAssetBytes(source: AssetSource, buffer: ArrayBuffer): void {
  const key = assetKey(source);
  releaseAssetBytes(key);
  if (scenes.has(key)) return;
  pendingBytes.set(key, buffer);
  pendingAssetBytes += buffer.byteLength;
  // Bound raw bytes even if the viewport never consumes them (failed/stale
  // imports, WebGL init failure). One 128 MiB file fits; two do not.
  while (pendingAssetBytes > MAX_PENDING_ASSET_BYTES) {
    const oldest = pendingBytes.keys().next();
    if (oldest.done) break;
    releaseAssetBytes(oldest.value);
  }
}

function releaseAssetBytes(key: string): void {
  const bytes = pendingBytes.get(key);
  if (!bytes) return;
  pendingAssetBytes -= bytes.byteLength;
  pendingBytes.delete(key);
}

function disposeRetiredScene(entry: SceneEntry) {
  if (!entry.abort.signal.aborted || entry.users || !entry.parsed) return;
  const { scenes } = entry.parsed;
  entry.parsed = undefined;
  disposeGltf(scenes);
}

/** Evict the previous project and replaced revisions, including pending reads. */
export function retainAssetCaches(keys: ReadonlySet<string>): void {
  for (const key of pendingBytes.keys()) if (!keys.has(key)) releaseAssetBytes(key);
  for (const [key, entry] of scenes) {
    if (keys.has(key)) continue;
    scenes.delete(key);
    entry.abort.abort();
    disposeRetiredScene(entry);
  }
}

export function clearAssetCaches(): void { retainAssetCaches(new Set()); }

async function parseGltf(buffer: ArrayBuffer, path: string): Promise<GLTF> {
  try {
    const document = embeddedGltf(buffer);
    const gltf = await new GLTFLoader().parseAsync(buffer, "");
    trackGltfDocument(gltf, document);
    return gltf;
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Parse without keeping anything: used to validate a file before importing.
 *  Also reports the named, mesh-bearing nodes so the Inspector can offer a
 *  per-object selection. */
export async function inspectGltf(
  buffer: ArrayBuffer,
  path: string,
): Promise<{ meshes: number; nodes: string[] }> {
  const gltf = await parseGltf(buffer, path);
  const { meshes, nodes } = inventoryGltf(gltf.scene);
  disposeGltf(gltf.scenes);
  if (meshes === 0) {
    throw new Error(`${path} contains no meshes to import`);
  }
  return { meshes, nodes };
}

/** Mesh count plus the names of nodes whose subtree carries a mesh. */
function inventoryGltf(scene: Group): { meshes: number; nodes: string[] } {
  let meshes = 0;
  const nodes = new Set<string>();
  scene.traverse((object) => {
    const primitive = object as { isMesh?: boolean; isLine?: boolean; isPoints?: boolean };
    if (!(primitive.isMesh || primitive.isLine || primitive.isPoints)) return;
    meshes += 1;
    // Offer every NAMED ancestor between the mesh and the scene: picking a
    // leaf selects one submesh, picking a parent group the whole assembly —
    // the granularity glTF authoring exposes.
    let node: Object3D | null = object;
    while (node && node !== scene) {
      if (node.name) nodes.add(node.name);
      node = node.parent;
    }
    if (scene.name) nodes.add(scene.name);
  });
  return { meshes, nodes: [...nodes].sort() };
}

/** Named mesh-bearing nodes for the Inspector's subtree chooser. */
export async function listGltfNodes(source: AssetSource, read: ReadMesh): Promise<string[]> {
  const entry = loadSceneGroup(source, read);
  const gltf = await entry.pending;
  entry.abort.signal.throwIfAborted();
  return entry.nodes ??= inventoryGltf(gltf.scene).nodes;
}

function loadSceneGroup(source: AssetSource, read: ReadMesh): SceneEntry {
  const key = assetKey(source);
  const cached = scenes.get(key);
  if (cached) return cached;
  const bytes = pendingBytes.get(key);
  releaseAssetBytes(key);
  const abort = new AbortController();
  const { signal } = abort;
  const pending = Promise.resolve().then(async () => {
    signal.throwIfAborted();
    const buffer = bytes ?? await read(source.path, signal);
    // Shell IPC cannot be aborted. Skip the parser if that reply is stale.
    signal.throwIfAborted();
    const gltf = await parseGltf(buffer, source.path);
    entry.parsed = gltf;
    disposeRetiredScene(entry);
    signal.throwIfAborted();
    return gltf;
  });
  const entry: SceneEntry = { pending, abort, users: 0 };
  scenes.set(key, entry);
  void pending.catch(() => { if (scenes.get(key) === entry) scenes.delete(key); });
  return entry;
}

/**
 * Lease a clone so the editor and the WebGPU converter can use the scene
 * independently. Geometry, materials and image sources stay live until the
 * revision is retired and the last clone releases it.
 */
export async function loadAssetScene(
  source: AssetSource,
  read: ReadMesh,
  node?: string | null,
): Promise<{ root: Object3D; release(): void }> {
  const entry = loadSceneGroup(source, read);
  const gltf = await entry.pending;
  entry.abort.signal.throwIfAborted();
  const instance = clone(gltf.scene);
  const root = node ? instance.getObjectByName(node) : instance;
  if (!root) {
    throw new Error(
      `${source.path}: node "${node}" no longer exists — re-pick it in the object's Mesh section.`,
    );
  }
  entry.users++;
  let released = false;
  return { root, release() {
    if (released) return;
    released = true;
    root.traverse(disposeInstance);
    entry.users--;
    disposeRetiredScene(entry);
  } };
}

function disposeInstance(object: Object3D) {
  if (object instanceof InstancedMesh) object.dispose();
  if (object instanceof SkinnedMesh) object.skeleton.dispose();
}

function disposeGltf(roots: Group[]) {
  const objects = new Set<Object3D>();
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const bitmaps = new Set<ImageBitmap>();
  for (const root of roots) root.traverse(object => {
    if (objects.has(object)) return;
    objects.add(object);
    disposeInstance(object);
    const { geometry, material } = object as { geometry?: BufferGeometry; material?: Material | Material[] };
    if (geometry) geometries.add(geometry);
    if (material) for (const entry of Array.isArray(material) ? material : [material]) materials.add(entry);
  });
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    if (typeof ImageBitmap !== "undefined" && texture.image instanceof ImageBitmap) bitmaps.add(texture.image);
    texture.dispose();
  }
  for (const bitmap of bitmaps) bitmap.close();
}
