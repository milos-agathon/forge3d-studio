import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createFixture, CUBE_ID } from "../vp01/fixture.mjs";
import { makeFixtures } from "../vp14/fixture.mjs";
import { gltfFixture } from "../vp13/fixture.mjs";

export const structure = path => readFile(path, "utf8").then(JSON.parse);
export const retain = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");

async function localProject(path) {
  const project = await structure(path);
  for (const asset of project.assets) asset.path = resolve(dirname(path), asset.path);
  return project;
}

export async function makeReleaseFixtures(root, dir) {
  await mkdir(dir, { recursive: true });
  const save = async (name, project) => {
    const path = join(dir, `${name}.studio3d`);
    await retain(path, { ...project, name });
    return path;
  };
  const stock = await localProject(join(root, "samples", "bryce-terrain.studio3d"));
  const bryce = await save("bryce", stock);
  const reference = await createFixture(join(dir, "orbit"));
  const orbitProject = await localProject(reference.path);
  orbitProject.scene.objects = orbitProject.scene.objects.filter(object => object.id !== CUBE_ID);
  orbitProject.selection = [];
  const orbit = await save("orbit", orbitProject);
  const lowSun = structuredClone(orbitProject);
  const sun = lowSun.scene.objects.find(object => object.kind.type === "light");
  sun.transform.translation = { x: -18, y: 1.575, z: 0 };
  Object.assign(lowSun.render, { shadows: true, sunVisibility: true, shadowResolution: 1024 });
  const shadowed = await save("shadowed", lowSun);

  const labels = await makeFixtures(root, dir);
  const local = await structure(labels.ridge);
  const cube = local.scene.objects.find(object => object.id === CUBE_ID);
  Object.assign(cube.transform, { translation: { x: -2.6, y: 1.2, z: 1.3 }, scale: { x: .6, y: .6, z: .6 } });
  cube.kind.material.baseColor = [1, 0, 1];
  const glb = join(dir, "local.glb");
  const image = join(dir, "local.png"), replacement = join(dir, "replacement.png");
  const hdr = join(dir, "local.hdr");
  const panorama = Buffer.alloc(32 * 16 * 4);
  for (let i = 0; i < panorama.length; i += 4) panorama.set([29, 86, 155, 128], i);
  await writeFile(hdr, Buffer.concat([Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16 +X 32\n"), panorama]));
  await writeFile(glb, gltfFixture({ surface: "rear" }));
  execFileSync(process.env.FORGE3D_STUDIO_PYTHON ?? "python", ["-c", `
from PIL import Image
import sys
for path, colour in zip(sys.argv[1:], [(172, 103, 27), (42, 171, 49)]):
    Image.new("RGB", (128, 128), colour).save(path)
`, image, replacement]);
  const addAsset = async (kind, path, name) => {
    const id = randomUUID();
    local.assets.push({ id, kind, path, name, byteSize: (await stat(path)).size });
    return id;
  };
  const imageId = await addAsset("orthophoto", image, "local.png");
  const meshAsset = await addAsset("glb", glb, "local.glb");
  const hdrId = await addAsset("hdr", hdr, "local.hdr");
  const meshId = randomUUID();
  const mesh = structuredClone(cube);
  Object.assign(mesh, { id: meshId, name: "Local GLB" });
  mesh.transform.translation.x = 2.4;
  mesh.kind.source = { type: "gltf", asset: meshAsset, node: "Face" };
  local.scene.objects.push(mesh);
  local.scene.activeCamera = null;
  labels.survey.colour = [.16, .95, .19, 1];
  const survey = local.assets.find(asset => asset.id === labels.survey.asset);
  const surveyData = await structure(survey.path);
  surveyData.features.push({ type: "Feature", properties: { class: "Survey point" },
    geometry: { type: "Point", coordinates: [400060, 4100019] } });
  await retain(survey.path, surveyData);
  survey.byteSize = (await stat(survey.path)).size;
  local.cartography = [{ id: randomUUID(), name: "Local imagery", type: "imagery", visible: true, asset: imageId,
    opacity: 1, preserveColors: true, despeckle: false }, labels.survey,
  { id: randomUUID(), name: "Survey labels", type: "labels", visible: true, source: labels.survey.id,
    field: "class", colour: [1, 1, 1, 1], sizePx: 16 }];
  local.viewport.mode = "material";
  local.render.iblIntensity = 0;
  const mixed = await save("mixed", local);
  local.render.environment = hdrId;
  local.render.environmentBackgroundIntensity = 1;
  const offline = await save("local-assets", local);
  const empty = await save("empty", { ...local, name: "Empty viewport", assets: [], cartography: [],
    scene: { ...local.scene, objects: [] }, render: { ...local.render, environment: null } });

  const compat = join(dir, "compatibility");
  await mkdir(compat);
  for (const filename of ["A.studio3d", "B.studio3d", "C.studio3d", "control.tif", "east.tif", "west.tif", "survey.geojson"]) {
    await copyFile(join(root, "docs", "vp18-fixtures", filename), join(compat, filename));
  }
  return { bryce, orbit, reference: reference.identity, shadowed, mixed, offline, empty,
    compatibility: Object.fromEntries(["A", "B", "C"].map(name => [name, join(compat, `${name}.studio3d`)])),
    imageId, replacement, meshId, lineId: labels.survey.id };
}
