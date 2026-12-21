import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const FIELD_REVISION = "64b7cf093cf38d73cd88b8b099193f44a36bf764";
export const CANDIDATE_REVISION = "c3acc19ce65996c52474d3fbbabc6d1145e42f76";
export const WEB_REVISION = "d6459a26f04c637909360a0351c7ed98d6e0b84a";
export const CUBE_ID = "efcc1898-70bc-49d6-a20a-e534cabd1498";
export const TERRAIN_ID = "eaa87546-a5bb-41d7-8e41-f9c69af58371";
const WEB_TREE = "1d8209975d7da1c9bedaaef6de52bf12b0e68c7c";
const WEB_UPSTREAM_SHA256 = "abafa69a5eeeb219cb8d7f8ff67b3c49c1263512ddbca2abd0ec1ca64b0d5850";
const WEB_STUDIO_SHA256 = "523493d8e22434def1091d68a7b427e55aac18588861b0932ea99fcf41b83eaa";
// SHA-256 of the sorted [URL path, file SHA-256] pairs from the pinned archive's
// prepared browser files, using the same exclusions as prepare-viewport-runtime.
const WEB_RUNTIME_INVENTORY_SHA256 = "b587317f867baacc02f9f21215c6b7496b5fdc1201f376ba3c06c52f38b6d2e0";
const root = fileURLToPath(new URL("../../", import.meta.url));
const pinnedArchive = join(root, "vendor", "forge3d-web", "forge3d-web-d6459a26-studio.tgz");
const samples = join(root, "samples");
const fixtureName = "vp01-bryce.studio3d";
const recipe = "vp01-bryce-v1";

const sha256 = data => createHash("sha256").update(data).digest("hex");
const readJson = async path => JSON.parse(await readFile(path, "utf8"));

export async function runtimeArchivePath({ historical = false } = {}) {
  if (historical) return pinnedArchive;
  const manifest = await readJson(join(root, "package.json"));
  const dependency = manifest.dependencies?.["@forge3d/web"];
  if (!dependency?.startsWith("file:")) throw new Error("Expected a vendored @forge3d/web tarball");
  return resolve(root, dependency.slice("file:".length));
}

export async function verifyProvenance({ historical = false } = {}) {
  if (historical) {
    if (sha256(await readFile(pinnedArchive)) !== WEB_STUDIO_SHA256) {
      throw new Error("PROVENANCE_MISMATCH: historical VP-01 runtime archive checksum differs");
    }
    return { commit: WEB_REVISION, tree: WEB_TREE, sha256: WEB_STUDIO_SHA256, upstreamArchiveSha256: WEB_UPSTREAM_SHA256 };
  }
  const provenance = await readJson(join(root, "vendor", "forge3d-web", "provenance.json"));
  const archive = await runtimeArchivePath();
  if (provenance.branch === "phase2/async-pipelines") {
    // The patches are in the runtime's Git history. There is no local pick patch.
    const vendor = join(root, "vendor", "forge3d-web");
    if (provenance.patch || provenance.patchSha256 ||
        provenance.commit !== "dd577fa342c209ab713e91323729994ffb51c9b6" ||
        provenance.tree !== "20924f6b54b589a7341d1a4ddf24035905cc3863" ||
        provenance.package !== "forge3d-web-dd577fa3-p2async-studio.tgz" ||
        archive !== join(vendor, provenance.package) ||
        provenance.sha256 !== "c11f331707607193880061435c5ed5ae4acbaf776256ebfd4f06abf21d625aa2" ||
        sha256(await readFile(archive)) !== provenance.sha256) {
      throw new Error("PROVENANCE_MISMATCH: the Phase 2 runtime pin or archive differs");
    }
    for (const patch of ["vp13-materials.patch", "vp15-polygon-opacity.patch", "vp26-runtime.patch", "p04-vector-rows.patch"]) {
      if (sha256(await readFile(join(vendor, patch))) !== provenance.portedPatches?.[patch]) {
        throw new Error(`PROVENANCE_MISMATCH: ${patch} differs from the ported patch`);
      }
    }
    const wgpu = "wgpu-29.0.3-async.patch";
    if (provenance.wgpu?.patch !== wgpu || sha256(await readFile(join(vendor, wgpu))) !== provenance.wgpu.patchSha256) {
      throw new Error("PROVENANCE_MISMATCH: the async wgpu patch differs");
    }
    return provenance;
  }
  if (provenance.patch === "vp26-runtime.patch") {
    const patch = await readFile(join(root, "vendor", "forge3d-web", provenance.patch));
    if (provenance.commit !== "d0569a1559b804ae1775ae27a44487d61f7d7b30" ||
        provenance.tree !== "9c4467f06ea241d8ee4507d019402af6f2fc21a4" ||
        sha256(patch) !== provenance.patchSha256 || sha256(await readFile(archive)) !== provenance.sha256) {
      throw new Error("PROVENANCE_MISMATCH: the VP-26 runtime source patch or archive checksum differs");
    }
    return provenance;
  }
  if (provenance.patchSha256) {
    const patch = await readFile(join(root, "vendor", "forge3d-web", "vp13-materials.patch"));
    if (provenance.commit !== WEB_REVISION || provenance.tree !== WEB_TREE || provenance.baseStudioArchiveSha256 !== WEB_STUDIO_SHA256 ||
        sha256(patch) !== provenance.patchSha256 || sha256(await readFile(archive)) !== provenance.sha256) {
      throw new Error("PROVENANCE_MISMATCH: the VP-13 runtime source patch or archive checksum differs");
    }
    if (provenance.vp15) {
      const polygonPatch = await readFile(join(root,"vendor/forge3d-web/vp15-polygon-opacity.patch"));
      const parent = await readFile(join(root,"vendor/forge3d-web/forge3d-web-d6459a26-vp13-studio.tgz"));
      const parentSha = "dbd09a86356ee93b86542ba30ccf2bfbc37e15d2c1752f2ed97085b91ae2b4d2";
      if (provenance.vp15.baseArchiveSha256 !== parentSha || sha256(parent) !== parentSha ||
          sha256(polygonPatch) !== provenance.vp15.patchSha256) {
        throw new Error("PROVENANCE_MISMATCH: the VP-15 polygon shader patch or parent archive differs");
      }
    }
    return provenance;
  }
  if (!isPinnedProvenance(provenance) || provenance.sha256 !== WEB_STUDIO_SHA256 ||
      sha256(await readFile(archive)) !== WEB_STUDIO_SHA256) {
    throw new Error("PROVENANCE_MISMATCH: PR #2 vendored forge3d-web commit, tree or archive checksum differs");
  }
  return provenance;
}

export function isPinnedProvenance(provenance) {
  // Earlier captures record the original archive. The smaller Studio archive
  // has the same pinned browser inventory and records its upstream checksum.
  return provenance?.commit === WEB_REVISION && provenance.tree === WEB_TREE &&
    (provenance.sha256 === WEB_UPSTREAM_SHA256 ||
      (provenance.sha256 === WEB_STUDIO_SHA256 && provenance.upstreamArchiveSha256 === WEB_UPSTREAM_SHA256));
}

// Only the original VP-01 build has the 247-file inventory. Later verified
// runtimes are checked file by file against their own archive.
export function usesVp01Inventory(provenance) {
  return provenance.commit === WEB_REVISION && !provenance.patchSha256;
}

export function isPinnedRuntimeInventory(runtime) {
  if (!runtime || typeof runtime !== "object") return false;
  const paths = Object.keys(runtime).sort();
  return paths.length === 247 &&
    sha256(JSON.stringify(paths.map(path => [path, runtime[path]]))) === WEB_RUNTIME_INVENTORY_SHA256;
}

async function fixtureRecipe() {
  const [project, animation] = await Promise.all([
    readJson(join(samples, "bryce-terrain.studio3d")),
    readJson(join(samples, "cube-animation.studio3d")),
  ]);
  const cube = animation.scene.objects.find(object => object.id === CUBE_ID);
  const terrain = project.scene.objects.find(object => object.id === TERRAIN_ID);
  if (cube?.kind.source?.primitive?.type !== "cube" || cube.kind.source.primitive.size !== 2 ||
      !isDeepStrictEqual(terrain?.kind.worldSpanXz, [4000, 3800])) {
    throw new Error("FIXTURE_RECIPE_MISMATCH: supplied Bryce or cube sample differs");
  }

  cube.name = "VP-01 cube";
  cube.transform.translation = { x: 0, y: 0.85, z: 0 };
  cube.kind.material.baseColor = [1, 0, 1];
  cube.kind.material.metallic = 0;
  project.name = "VP-01 Bryce";
  project.scene.objects.push(cube);
  project.viewport = { ...project.viewport, mode: "material", gridVisible: false, hillshade: false };
  project.render = { ...project.render, environment: null, sky: true, shadows: false, sunVisibility: false };
  // Store only the referenced DEM and imagery, and keep the project relocatable.
  const used = new Set([terrain.kind.asset, terrain.kind.overlay.asset]);
  project.assets = project.assets.filter(asset => used.has(asset.id));
  if (project.assets.length !== used.size) throw new Error("FIXTURE_RECIPE_MISMATCH: missing sampled asset");
  const sources = new Map(project.assets.map(asset => [asset.id, resolve(samples, asset.path)]));
  for (const asset of project.assets) asset.path = `assets/${basename(asset.path)}`;
  return { project, sources };
}

export async function createFixture(outDir) {
  const path = resolve(outDir, fixtureName);
  const { project, sources } = await fixtureRecipe();
  await mkdir(join(dirname(path), "assets"), { recursive: true });
  for (const asset of project.assets) {
    await copyFile(sources.get(asset.id), join(dirname(path), asset.path), constants.COPYFILE_EXCL);
  }
  await writeFile(path, `${JSON.stringify(project, null, 2)}\n`, { flag: "wx" });
  return verifyFixture(path);
}

export async function verifyFixture(projectPath) {
  const path = resolve(projectPath);
  const { project, sources } = await fixtureRecipe();
  if (!isDeepStrictEqual(await readJson(path), project)) {
    throw new Error("FIXTURE_RECIPE_MISMATCH: project differs from the VP-01 recipe");
  }
  const assets = await Promise.all(project.assets.map(async asset => {
    const [source, copy] = await Promise.all([
      readFile(sources.get(asset.id)),
      readFile(join(dirname(path), asset.path)),
    ]);
    if (copy.length !== asset.byteSize || !source.equals(copy)) {
      throw new Error(`FIXTURE_ASSET_MISMATCH: ${asset.name}`);
    }
    return { id: asset.id, name: asset.name, bytes: copy.length, sha256: sha256(copy) };
  }));
  return { path, identity: { recipe, projectId: project.id, projectSha256: sha256(JSON.stringify(project)), assets } };
}
