/**
 * glTF/GLB loading for the Studio viewport.
 *
 * Bytes come from the shell (`read_mesh_file`) or from an in-flight import.
 * Parsed scenes are cached per path: a project can reference the same asset
 * from several objects, and re-parsing a GLB on every state change would make
 * the viewport unusable.
 */

import type { Group, Material, Object3D } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { embeddedGltf, trackGltfDocument } from "./gltfDocument.ts";

const MAX_PENDING_ASSET_BYTES = 128 * 1024 * 1024;
const bytesByPath = new Map<string, ArrayBuffer>();
let pendingAssetBytes = 0;
const scenesByPath = new Map<string, Promise<Group>>();
const nodesByPath = new Map<string, Promise<string[]>>();

/** Decode the base64 payload the shell returns for a mesh file. */
export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export function putAssetBytes(path: string, buffer: ArrayBuffer): void {
  forgetAssetPath(path);
  bytesByPath.set(path, buffer);
  pendingAssetBytes += buffer.byteLength;
  // Bound raw bytes even if the viewport never consumes them (failed/stale
  // imports, WebGL init failure). One 128 MiB file fits; two do not.
  while (pendingAssetBytes > MAX_PENDING_ASSET_BYTES) {
    const oldest = bytesByPath.keys().next();
    if (oldest.done) break;
    releaseAssetBytes(oldest.value);
  }
}

/** Drop one path's raw bytes and account for them. */
function releaseAssetBytes(path: string): void {
  const bytes = bytesByPath.get(path);
  if (!bytes) return;
  pendingAssetBytes -= bytes.byteLength;
  bytesByPath.delete(path);
}

export function forgetAssetPath(path: string): void {
  releaseAssetBytes(path);
  scenesByPath.delete(path);
  nodesByPath.delete(path);
}

/** Drop the parse caches. Call when the project closes: scene objects are
 *  disposed by the viewport, and these maps would otherwise keep them alive. */
export function clearAssetCaches(): void {
  bytesByPath.clear();
  pendingAssetBytes = 0;
  scenesByPath.clear();
  nodesByPath.clear();
}

async function parseGltf(buffer: ArrayBuffer, path: string): Promise<Group> {
  try {
    const document = embeddedGltf(buffer);
    const gltf = await new GLTFLoader().parseAsync(buffer, "");
    trackGltfDocument(gltf, document);
    return gltf.scene;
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
  const scene = await parseGltf(buffer, path);
  const { meshes, nodes } = inventoryGltf(scene);
  disposeTree(scene);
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

/** Named mesh-bearing nodes of an asset, cached by path (the Inspector shows
 *  them when the user picks which node an imported object draws). */
export function listGltfNodes(
  path: string,
  read: (path: string) => Promise<ArrayBuffer>,
): Promise<string[]> {
  let pending = nodesByPath.get(path);
  if (!pending) {
    const request = loadSceneGroup(path, read).then((scene) => inventoryGltf(scene).nodes);
    nodesByPath.set(path, request);
    void request.catch(() => { if (nodesByPath.get(path) === request) nodesByPath.delete(path); });
    pending = request;
  }
  return pending;
}

function loadSceneGroup(
  path: string,
  read: (path: string) => Promise<ArrayBuffer>,
): Promise<Group> {
  let pending = scenesByPath.get(path);
  if (!pending) {
    const bytes = bytesByPath.get(path);
    // Raw bytes are a handoff, not a cache: the parsed scene is the cache.
    releaseAssetBytes(path);
    const request = bytes
      ? parseGltf(bytes, path)
      : read(path).then((buffer) => parseGltf(buffer, path));
    scenesByPath.set(path, request);
    void request.catch(() => { if (scenesByPath.get(path) === request) scenesByPath.delete(path); });
    pending = request;
  }
  return pending;
}

/**
 * Load an asset, either from the import cache or through `read` (the shell).
 * Returns a clone, so two objects can use the same asset independently. With
 * `node`, only that node's subtree is returned — the unused rest of the clone
 * goes to the JS GC untouched (its geometry/materials are shared with the
 * cache and must not be disposed).
 */
export async function loadAssetScene(
  path: string,
  read: (path: string) => Promise<ArrayBuffer>,
  node?: string | null,
): Promise<Object3D> {
  const scene = await loadSceneGroup(path, read);
  const instance = clone(scene);
  if (!node) return instance;
  const chosen = instance.getObjectByName(node);
  if (!chosen) {
    throw new Error(
      `${path}: node "${node}" no longer exists — re-pick it in the object's Mesh section.`,
    );
  }
  return chosen;
}

export function disposeTree(root: Object3D | null): void {
  root?.traverse((object) => {
    const mesh = object as { geometry?: { dispose(): void }; material?: Material | Material[] };
    mesh.geometry?.dispose();
    const material = mesh.material;
    if (Array.isArray(material)) material.forEach((entry) => entry.dispose());
    else material?.dispose();
  });
}
