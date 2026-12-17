import { ecoMaxPixels } from "../state/performanceProfile.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as forge from "@forge3d/web";
import { buildPolygonMesh, placePolygons } from "./polygonMesh.ts";
import { compileVectorPacket } from "../../node_modules/@forge3d/web/dist/vector-geometry.js";
import { prepareFill, orderFills, addMapFills } from "./mapPolygons.ts";
import { Color, Frustum, Matrix4, Vector3, WebGPUCoordinateSystem } from "three";
import { buildObjects, orderedObjectDraws, updateFaces, submitObjectBatches, objectMaskBatches, helperVectors } from "./viewportObjects.ts";
import { TerrainDataset } from "@forge3d/web";
import { queryTerrainDataset } from "./forge3dWebMapping.ts";
import { worldPosition } from "./cartography.ts";
import {
  cameraInput, runtimeToStudio, studioToRuntime, terrainInput, terrainSamplePoint, terrainTransform,
} from "./forge3dWebMapping.ts";
import {
  assetRevision, boundedTerrainResolution, neighbourTerrainGrids, cameraTarget, modellingGridVisible, nativeRenderView, sameCursorTerrain, validateTerrainPreview,
  viewportDimensions, ViewportModel, viewportTerrainBackend,
} from "./viewportState.ts";

function sample(name) {
  return JSON.parse(readFileSync(new URL(`../../samples/${name}.studio3d`, import.meta.url), "utf8"));
}

const bryce = sample("bryce-terrain");
const [terrainObject, authoredCamera] = bryce.scene.objects;
const meshObject = sample("cube-animation").scene.objects.find(object => object.kind.type === "mesh");
const orbitCamera = {
  eye: [11, 7.5, 13], aim: { orbitTarget: [0, 0.8, 0] }, up: [0, 1, 0],
  fovYDegrees: 45, near: 0.05, far: 2000,
};

// A small synthetic grid with the Bryce project's metadata. The live parity
// capture exercises the bridge and samples from the actual DEM.
function brycePreview() {
  const { worldSpanXz, worldOriginXz, elevationRange, dimensions } = terrainObject.kind;
  return {
    ok: true, width: dimensions[0], height: dimensions[1], resolution: 2,
    spanXz: worldSpanXz, originXz: worldOriginXz, extentMeters: worldSpanXz, spanMetresPerUnit: 1,
    minElevation: elevationRange[0], maxElevation: elevationRange[1],
    heights: [2210, 2380, 2200, 2490],
  };
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) <= 1e-5, `expected ${expected}, got ${actual}`);
}

function nearPoint(actual, expected) {
  assert.equal(actual.length, 3);
  actual.forEach((value, axis) => near(value, expected[axis]));
}

test("the modelling grid obeys the project setting and all authored terrains count", () => {
  const project = structuredClone(bryce);
  const terrain = project.scene.objects.find(object => object.kind.type === "terrain");
  terrain.visible = false;
  project.viewport.gridVisible = true;
  const model = new ViewportModel(project);
  assert.equal(model.current.settings.gridVisible, true);
  assert.equal(modellingGridVisible(model.current), false);
  project.scene.objects = [meshObject];
  model.setProject(project, 1, false);
  assert.equal(modellingGridVisible(model.current), true);
  project.viewport.gridVisible = false;
  model.setProject(project, 1, false);
  assert.equal(model.current.settings.gridVisible, false);
  assert.equal(modellingGridVisible(model.current), false);
});

test("the visible terrain appearance and its asset revision are available without the editor", () => {
  const project = structuredClone(bryce);
  const imagery = project.assets.find(asset => asset.id === terrainObject.kind.overlay.asset);
  project.scene.objects.push(meshObject);
  project.viewport.mode = "material";
  Object.assign(project.render, { environment: null, shadows: false, sunVisibility: false });
  project.cartography = [
    { id: "image", type: "imagery", asset: imagery.id, visible: true },
    { type: "elevationRamp", colormap: "terrain", visible: true },
    { type: "imagery", asset: "hidden", visible: false },
    { id: "ramp", type: "elevationRamp", colormap: "viridis", strength: 0.25, visible: true },
  ];
  const model = new ViewportModel(project, 1);
  const { settings } = model.current;
  assert.deepEqual(settings.imagery, { layerId: "image", asset: imagery, revision: assetRevision(imagery) });
  assert.deepEqual(settings.elevationRamp, { layerId: "ramp", colormap: "viridis", strength: 0.25 });
  const choice = viewportTerrainBackend(model.current, "auto", { gpu: true });
  assert.equal(choice.backend, "forge3d-web");
  assert.ok(choice.objects.some(object => object.id === meshObject.id));
  model.setProject(project, 1, false, new Map([[imagery.id, 2]]));
  assert.equal(model.current.settings.imagery.revision, assetRevision(imagery, 2));
  project.cartography[0].visible = false;
  model.setProject(project, 1, false);
  assert.equal(model.current.settings.imagery, null);
});

test("cursor lifetime follows the admitted DEM and its placement across scene snapshots", () => {
  const project = structuredClone(bryce), model = new ViewportModel(project, 1);
  const dem = project.scene.objects[0];
  const request = model.beginTerrain(dem.id,2);
  assert.ok(model.acceptTerrain(request,brycePreview()));
  const displayed = model.current;
  model.setProject(project,1,false);
  assert.notEqual(displayed.terrains,model.current.terrains);
  assert.ok(sameCursorTerrain(displayed,model.current));
  for (const key of ["translation","rotationDeg","scale"]) {
    dem.transform[key].x += 1;
    model.setProject(project,1,false);
    assert.equal(sameCursorTerrain(displayed,model.current),false,key);
    dem.transform[key].x -= 1;
  }
  dem.visible = false;
  model.setProject(project,1,false);
  assert.equal(sameCursorTerrain(displayed,model.current),false);
  dem.visible = true;
  model.setProject(project,1,false);
  assert.ok(model.acceptTerrain(model.beginTerrain(dem.id,2),brycePreview()));
  assert.equal(sameCursorTerrain(displayed,model.current),false);
  model.setProject(project,2,false);
  assert.equal(sameCursorTerrain(displayed,model.current),false);
});

test("empty project and Bryce build headlessly from their project objects", () => {
  const emptyProject = { ...bryce, assets: [], scene: { ...bryce.scene, objects: [], activeCamera: null } };
  const model = new ViewportModel(emptyProject, 1);
  model.setCamera(orbitCamera);
  model.setDimensions(viewportDimensions(801, 599, 1.5));
  assert.deepEqual(model.current.objects, []);
  assert.equal(model.current.terrains.size, 0);
  assert.equal(nativeRenderView(model.current), null);

  const project = {
    ...bryce, scene: { ...bryce.scene, objects: [...bryce.scene.objects, meshObject] },
  };
  model.setProject(project, 2, true);
  const { objects, assets } = model.current;
  assert.deepEqual(objects.map(object => object.id), project.scene.objects.map(object => object.id));
  assert.equal(objects[0].visible, true);
  assert.equal(objects[1].id, authoredCamera.id);
  assert.equal(objects[1].visible, false);
  assert.deepEqual(objects[1].translation, [11, 7.5, 13]);
  assert.deepEqual(objects[1].rotationDeg, [-24, 40, 0]);
  assert.deepEqual(objects[1].scale, [1, 1, 1]);
  assert.deepEqual(objects.at(-1).kind.material, meshObject.kind.material);
  assert.deepEqual(objects.at(-1).kind.source, meshObject.kind.source);
  assert.ok(assets.some(asset => asset.id === objects[0].kind.asset));

  const preview = brycePreview();
  const request = model.beginTerrain(terrainObject.id, preview.resolution);
  const terrain = model.acceptTerrain(request, preview);
  assert.equal(terrain.zScale, terrainObject.kind.zScale);
  assert.equal(terrain.preview.resolution, 2);
  assert.deepEqual(terrain.preview.originXz, [395998.5, -4165574.5]);
  assert.deepEqual(terrain.preview.spanXz, [4000, 3800]);
  assert.equal(terrain.preview.spanMetresPerUnit, 1);
  assert.deepEqual([terrain.preview.minElevation, terrain.preview.maxElevation], [2099.23, 2553.58]);
  assert.equal(terrain.preview.heights, preview.heights);

  model.setCamera({ ...orbitCamera, eye: [2, 6, 12] });
  assert.deepEqual(model.current.camera.eye, [2, 6, 12]);
  assert.equal(model.current.objects, objects);
  assert.equal(model.current.terrains.get(terrainObject.id).preview.heights, terrain.preview.heights);
});

test("a delayed response cannot populate another project or a reopened generation", () => {
  const model = new ViewportModel(bryce, 1);
  const responseFromA = model.beginTerrain(terrainObject.id, 2);
  const projectB = { ...bryce, id: "57385d55-c293-4daf-9663-c1456f90e659" };
  model.setProject(projectB, 2, false);
  const responseFromB = model.beginTerrain(terrainObject.id, 2);
  assert.equal(model.acceptTerrain(responseFromA, brycePreview()), undefined);
  assert.equal(model.current.terrains.size, 0);
  model.setProject(projectB, 3, false);
  const reopened = model.beginTerrain(terrainObject.id, 2);
  assert.equal(model.acceptTerrain(responseFromB, brycePreview()), undefined);
  assert.equal(model.current.terrains.size, 0);
  assert.equal(model.acceptTerrain(reopened, brycePreview()).request.projectGeneration, 3);
});

test("relinks and superseded requests invalidate stale samples", () => {
  const model = new ViewportModel(bryce, 1);
  const oldAsset = model.beginTerrain(terrainObject.id, 2);
  const relinked = { ...bryce, assets: bryce.assets.map(asset => asset.id === terrainObject.kind.asset
    ? { ...asset, path: "relinked.tif", byteSize: asset.byteSize + 1 } : asset) };
  model.setProject(relinked, 1, false);
  assert.equal(model.acceptTerrain(oldAsset, brycePreview()), undefined);
  const staleRung = model.beginTerrain(terrainObject.id, 2);
  const currentRung = model.beginTerrain(terrainObject.id, 3);
  assert.equal(model.acceptTerrain(staleRung, brycePreview()), undefined);
  const preview = { ...brycePreview(), extentMeters: null, spanMetresPerUnit: undefined,
    resolution: 3, heights: [2210, 2240, 2380, 2190, 2400, 2440, 2200, 2460, 2490] };
  const accepted = model.acceptTerrain(currentRung, preview);
  assert.notEqual(accepted.request.terrainRevision, oldAsset.terrainRevision);
  assert.equal(accepted.preview.spanMetresPerUnit, null);
  assert.equal(model.acceptTerrain(currentRung, preview), undefined);
  assert.equal(model.current.terrains.get(terrainObject.id), accepted);

  model.setProject(bryce, 1, false);
  assert.equal(model.current.terrains.size, 0);
  assert.equal(model.acceptTerrain(oldAsset, brycePreview()), undefined);

  const beforeExaggeration = model.beginTerrain(terrainObject.id, 2);
  const exaggerated = { ...terrainObject, kind: { ...terrainObject.kind, zScale: 4 } };
  model.setProject({ ...bryce, scene: { ...bryce.scene, objects: [exaggerated] } }, 1, false);
  assert.equal(model.acceptTerrain(beforeExaggeration, brycePreview()), undefined);
  const afterExaggeration = model.beginTerrain(terrainObject.id, 2);
  assert.equal(model.acceptTerrain(afterExaggeration, brycePreview()).zScale, 4);
});

test("relief-only edits rebind accepted DEM samples without recycling stale requests or renderer owners", () => {
  const model=new ViewportModel(bryce,1);
  const request=model.beginTerrain(terrainObject.id,2);
  const owner={};
  const first=model.acceptTerrain(request,brycePreview(),{owner,requestedResolution:3});
  let prior=first;
  for(let i=0;i<30;i++){
    const zScale=.6+.11*i;
    const object={...terrainObject,kind:{...terrainObject.kind,zScale}};
    model.setProject({...bryce,scene:{...bryce.scene,objects:[object]}},1,false);
    const accepted=model.current.terrains.get(terrainObject.id);
    assert.ok(accepted,"changing relief discarded the accepted heightfield");
    assert.equal(accepted.preview,first.preview);
    assert.equal(accepted.heightOrigin,first.heightOrigin);
    assert.equal(accepted.zScale,zScale);
    assert.equal(accepted.request.zScale,zScale);
    assert.equal(accepted.admission.owner,owner);
    assert.equal(model.isCurrent(accepted.request),true);
    assert.equal(model.isCurrent(prior.request),false);
    assert.equal(model.acceptTerrain(prior.request,brycePreview()),undefined);
    prior=accepted;
  }
  model.setProject(bryce,2,false);
  assert.equal(model.current.terrains.size,0);
  assert.equal(model.isCurrent(prior.request),false);
});

test("a successful relink changes revision even when the asset record is identical", () => {
  const model = new ViewportModel(bryce, 1);
  const asset = bryce.assets.find(entry => entry.id === terrainObject.kind.asset);
  const stale = model.beginTerrain(terrainObject.id, 2);
  model.acceptTerrain(stale, brycePreview());

  model.setProject(bryce, 1, false, new Map([[asset.id, 1]]));
  assert.equal(model.current.terrains.size, 0);
  assert.notEqual(assetRevision(asset, 1), assetRevision(asset));
  assert.equal(model.acceptTerrain(stale, brycePreview()), undefined);
  const request = model.beginTerrain(terrainObject.id, 2);
  assert.notEqual(request.terrainRevision, stale.terrainRevision);
  const replacement = { ...brycePreview(), heights: [700, 700, 700, 700] };
  assert.equal(model.acceptTerrain(request, replacement).preview.heights, replacement.heights);
});

test("backend eligibility follows the headless project's mode, environment and shadows", () => {
  const project = { ...bryce, viewport: { ...bryce.viewport, mode: "material" },
    render: { ...bryce.render, environment: null, shadows: false, sunVisibility: false } };
  const model = new ViewportModel(project, 1);
  const choose = (device = { gpu: true }) => viewportTerrainBackend(model.current, "auto", device);
  assert.equal(choose().terrain, undefined);
  assert.equal(choose().backend, "forge3d-web");
  model.acceptTerrain(model.beginTerrain(terrainObject.id, 2), brycePreview());
  assert.equal(choose({ gpu: false }).reason, "WebGPU unavailable");
  for (const mode of ["solid", "material"]) for (const shadows of [false, true]) for (const sunVisibility of [false, true]) {
    model.setProject({ ...project, viewport: { ...project.viewport, mode }, render: { ...project.render, shadows, sunVisibility,
      shadowTechnique: "pcss", shadowResolution: 1024, sunVisibilityDistance: 4800, sunVisibilitySteps: 48 } }, 1, false);
    assert.equal(choose().backend, "forge3d-web");
    const s = model.current.settings;
    assert.deepEqual([s.sunShadows, s.shadowTechnique, s.shadowResolution, s.terrainSunShadows, s.sunVisibilityDistance,
      s.sunVisibilitySteps], [shadows, "pcss", 1024, sunVisibility, 4800, 48]);
  }
  const hdr = { id: "project-hdri", kind: "hdr", path: "environment.hdr", byteSize: 64 };
  const environment = { ...project, assets: [...project.assets, hdr],
    render: { ...project.render, environment: hdr.id, iblIntensity: 0.6, environmentBackgroundIntensity: 0.2 } };
  for (const mode of ["solid", "material"]) {
    model.setProject({ ...environment, viewport: { ...project.viewport, mode } }, 1, false, new Map([[hdr.id, 2]]));
    const { iblIntensity, environmentBackgroundIntensity, environmentRevision } = model.current.settings;
    assert.deepEqual([iblIntensity, environmentBackgroundIntensity, environmentRevision], [0.6, 0.2, assetRevision(hdr, 2)]);
    assert.equal(choose().backend, "forge3d-web");
    assert.equal(viewportTerrainBackend(model.current, "compatibility", { gpu: true }).backend, "compatibility");
  }
  model.setProject({ ...project, render: { ...project.render, shadows: true, shadowResolution: 8192 } }, 1, false);
  assert.equal(choose().backend, "unavailable");
  assert.match(choose().reason, /shadow map size/);
  model.setProject({ ...project, viewport: { ...project.viewport, mode: "rendered" } }, 1, false);
  assert.equal(choose().backend, "native");
});

test("the replacement can be selected before WebGPU and retains the saved-layout route", () => {
  const project = structuredClone(bryce);
  project.viewport.mode = "solid";
  const model = new ViewportModel(project, 1);
  const choose = (preference, gpu, failure) => viewportTerrainBackend(model.current, preference, { gpu, failure });
  assert.equal(choose("auto", false).backend, "compatibility");
  assert.equal(choose("auto", true, "WebGPU startup failed").backend, "compatibility");
  assert.equal(choose("auto", true, "WebGPU recovery failed").backend, "compatibility");
  assert.equal(choose("auto", true).backend, "forge3d-web");
  for (const gpu of [false, true]) {
    assert.equal(choose("compatibility", gpu).backend, "compatibility");
  }
  for (const [policy, reason] of [["multipleTerrains", "Multiple visible terrains"], ["terrainTransform", "Terrain transform"]]) {
    model.setProject(project, 1, false, undefined, undefined, policy);
    for (const preference of ["auto", "forge3d-web", "compatibility"]) {
      const result = choose(preference, true);
      assert.equal(result.backend, "compatibility");
      assert.equal(result.reason, reason);
    }
  }
  project.viewport.mode = "rendered";
  model.setProject(project, 1, false, undefined, undefined, "multipleTerrains");
  assert.equal(choose("compatibility", false).backend, "native");
});

test("a failed sibling DEM does not disqualify the admitted terrain from WebGPU", () => {
  const project = structuredClone(bryce);
  project.viewport.mode = "solid";
  project.render.shadows = project.render.sunVisibility = false;
  const first = project.scene.objects[0];
  const second = { ...first, id: "second" };
  project.scene.objects = [first, second];
  const model = new ViewportModel(project, 1);
  const choose = failedTerrains => viewportTerrainBackend(model.current, "auto", { gpu: true, failedTerrains });
  const good = model.acceptTerrain(model.beginTerrain(second.id, 2), brycePreview());
  assert.equal(choose(new Map()).backend, "unavailable");
  const result = choose(new Map([[first.id, "missing DEM"]]));
  assert.equal(result.backend, "forge3d-web");
  assert.equal(result.object.id, second.id);
  assert.equal(result.terrain, good);
  model.acceptTerrain(model.beginTerrain(first.id, 2), brycePreview());
  assert.equal(choose(new Map()).reason, "WebGPU preview supports one visible terrain");
});

test("saved terrain compatibility takes effect before submission and preserves native Rendered", () => {
  const project = structuredClone(bryce);
  project.render.environment = null;
  project.render.shadows = project.render.sunVisibility = false;
  const model = new ViewportModel();
  const device = { gpu: true, failedTerrains: new Map([[terrainObject.id, "pending relink"]]) };
  for (const [policy, reason] of [["multipleTerrains", "Multiple visible terrains"], ["terrainTransform", "Terrain transform"]]) {
    for (const mode of ["solid", "material", "rendered"]) {
      project.viewport.mode = mode;
      model.setProject(project, 1, false, undefined, undefined, policy);
      const result = viewportTerrainBackend(model.current, "forge3d-web", device);
      assert.equal(result.backend, mode === "rendered" ? "native" : "compatibility");
      assert.equal(result.reason, mode === "rendered" ? "Rendered mode" : reason);
      assert.deepEqual(result.objects, []);
    }
  }
  project.viewport.mode = "material";
  model.setProject(project, 2, false);
  assert.equal(viewportTerrainBackend(model.current, "auto", { gpu: true }).backend, "forge3d-web");
});

test("untextured primitives share the terrain backend and keep their UUIDs without a DEM", () => {
  const model = new ViewportModel();
  const choose = (objects, layers = [], mode = "material") => {
    model.setProject({ ...bryce, scene: { ...bryce.scene, objects }, cartography: layers,
      viewport: { ...bryce.viewport, mode },
      render: { ...bryce.render, environment: null, shadows: false } }, 1, false);
    return viewportTerrainBackend(model.current, "auto", { gpu: true });
  };
  for (const objects of [[meshObject], [meshObject, terrainObject]]) {
    const result = choose(objects);
    assert.equal(result.backend, "forge3d-web");
    assert.equal(result.objects[0].id, meshObject.id);
    assert.equal(result.objects[0].kind.source.primitive.size, 2);
  }
  const duplicate = { ...meshObject, id: "second-cube" };
  assert.deepEqual(choose([meshObject, duplicate]).objects.map(o => o.id), [meshObject.id, duplicate.id]);
  assert.equal(choose([{ ...meshObject, visible: false }]).objects.length, 0);
  const layers = [{ type: "labels", visible: true }, { type: "polygon", visible: true },
    { type: "imagery", visible: true, asset: terrainObject.kind.overlay.asset }];
  assert.equal(choose([meshObject, terrainObject], layers).objects[0].id, meshObject.id);
  const textured = { ...meshObject, kind: { ...meshObject.kind, material: { ...meshObject.kind.material, texture: "image" } } };
  assert.equal(choose([textured]).backend, "unavailable");
  assert.equal(choose([textured], [], "solid").backend, "forge3d-web");
});

function submittedCube(pose, placement, parent) {
  const cube = { id:"cube", visible:true, kind:{...meshObject.kind, source:{type:"primitive",primitive:{type:"cube",size:2}}}, ...pose, parent:parent?.id };
  const hierarchy = new Map([[cube.id,cube]]);
  if (parent) hierarchy.set(parent.id,parent);
  const scene = buildObjects(forge,[cube],hierarchy,placement,new Color(0x8a949a),{mode:"solid",exposure:1.35});
  updateFaces(scene,[20,20,20]);
  const record = scene.records.get(cube.id);
  submitObjectBatches(forge,scene,record.draws,[0,0,-1]);
  return {...record, ...record.draws[0], batch:scene.batches[0]};
}

test("dense display and UUID masks keep scene order across alternating material runs", () => {
  const objects = Array.from({length:257},(_,i) => ({
    id:String(i), translation:[i,0,0], scale:[1,1,1], rotationDeg:[0,0,0],
    kind:{...meshObject.kind, material:{...meshObject.kind.material,
      baseColor:i%2 ? [0,1,0] : [1,0,0], roughness:i%2 ? .3 : .7}},
  }));
  const scene = buildObjects(forge,objects,new Map(objects.map(o => [o.id,o])),
    {translation:[0,0,0],scale:1},new Color(),{mode:"material",exposure:1.35});
  updateFaces(scene,[0,0,10]);
  const records = [...scene.records.values()].flatMap(record => record.draws);
  submitObjectBatches(forge,scene,records,[0,0,-1]);
  function assertOrder(batch, expected) {
    const mesh = batch.levels[0].mesh;
    let offset = 0;
    for (const r of expected) {
      const positions = r.surface.geometry.attributes.position.array;
      assert.deepEqual(mesh.positions.subarray(offset,offset+positions.length),positions);
      offset += positions.length;
    }
    assert.equal(mesh.positions.length,offset);
  }
  assert.equal(scene.batches.length,1);
  assertOrder(scene.batches[0],records);
  const masks = objectMaskBatches(forge,scene,id => id==="128");
  assert.deepEqual(masks.map(b => b.materialIndex),[0,1,0]);
  assertOrder(masks[0],records.slice(0,128));
  assertOrder(masks[1],[records[128]]);
  assertOrder(masks[2],records.slice(129));
});

function sampleAtlasChannel(texture, u, v, channel) {
  const x = u * texture.width - .5, y = v * texture.height - .5;
  const dx = x - Math.floor(x), dy = y - Math.floor(y);
  return [0,1,2,3].reduce((sum,tap) => {
    const index = (Math.floor(y) + (tap >> 1)) * texture.width + Math.floor(x) + (tap & 1);
    const value = texture.levels[0].data[index * 4 + channel] / 255;
    const linear = texture.colorSpace === "srgb" ? new Color(value,0,0).convertSRGBToLinear().r : value;
    return sum + linear * (tap & 1 ? dx : 1-dx) * (tap & 2 ? dy : 1-dy);
  }, 0);
}

test("Solid ray and spoke styles follow Field exposure and keep their owner and opacity", () => {
  const lights = ["directional","point"].map(kind => ({
    id:kind, translation:[0,0,0], scale:[1,1,1], rotationDeg:[0,0,0],
    kind:{type:"light",kind,color:[.75,.25,.125],intensity:1},
  }));
  for (const [exposure,expected] of [[.5,[180,104,69]],[8,[255,243,232]]]) {
    const scene = buildObjects(forge,lights,new Map(lights.map(light => [light.id,light])),
      {translation:[0,0,0],scale:1},new Color(),{mode:"solid",exposure});
    const { vectors,owners } = helperVectors(forge,scene.records,new Map());
    const strokes = vectors.snapshot().layers[0].features;
    assert.deepEqual(strokes.map(s => owners.get(s.id)), ["directional",...Array(8).fill("point")]);
    for (const stroke of strokes) {
      assert.equal(stroke.style.opacity,owners.get(stroke.id)==="point" ? .6 : .75);
      assert.deepEqual(stroke.style.color.slice(0,3).map(c => Math.round(255*c)),expected);
    }
  }
});

test("Solid emission preserves the three Field bulb colours at default exposure", () => {
  const lights = [[1,.75,.02], [.75,1,.02], [.8,.8,.02]].map((color,i) => ({
    id:String(i), translation:[i,0,0], scale:[1,1,1], rotationDeg:[0,0,0],
    kind:{type:"light",kind:"directional",intensity:1,color},
  }));
  const scene = buildObjects(forge,lights,new Map(lights.map(light => [light.id,light])),
    {translation:[0,0,0],scale:1},new Color(),{mode:"solid",exposure:1.35});
  updateFaces(scene,[0,0,10]);
  submitObjectBatches(forge,scene,[...scene.records.values()].flatMap(record => record.draws),[0,0,-1]);
  const emission = scene.materials.materials[1].material.textures.emissive;
  const pixels = scene.batches.map(batch => {
    const [u,v] = batch.levels[0].mesh.uvs;
    return [0,1,2].map(c => Math.round(255 * sampleAtlasChannel(emission,u,v,c)));
  });
  assert.deepEqual(pixels, [[238,227,123], [231,235,136], [232,229,123]]);
});

test("flying past a light and back keeps the submitted draw list stable", () => {
  const light = {
    id: "sun", translation: [0, 0, 0], scale: [1, 1, 1], rotationDeg: [0, 0, 0],
    kind: { type: "light", kind: "directional", intensity: 1, color: [1, .75, .02] },
  };
  const scene = buildObjects(forge, [light], new Map([[light.id, light]]),
    { translation: [0, 0, 0], scale: 1 }, new Color(), { mode: "solid", exposure: 1 });
  const bulb = scene.records.get(light.id).draws[0];
  const camera = x => new forge.Camera({ position: [x, 0, 5], target: [x, 0, 0], near: .05, far: 100 });
  const start = camera(0);
  updateFaces(scene, start.position, start);
  submitObjectBatches(forge, scene, orderedObjectDraws(scene, start.forward), [0, 0, -1]);
  assert.equal(scene.drawn.length, 1);
  for (const x of [10, 0]) {
    const view = camera(x);
    const projection = view.viewProjectionMatrix(1);
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().fromArray(projection), WebGPUCoordinateSystem);
    assert.equal(frustum.intersectsBox(bulb.bounds), x === 0);
    assert.equal(updateFaces(scene, view.position, view), false);
    const draws = orderedObjectDraws(scene, view.forward);
    assert.equal(draws.length, scene.drawn.length);
    assert.equal(draws[0], bulb);
  }
});

test("Orbit keeps opaque light bulb geometry stable until the near plane clips it", () => {
  const light = {
    id: "sun", translation: [0, 0, 0], scale: [1, 1, 1], rotationDeg: [0, 0, 0],
    kind: { type: "light", kind: "directional", intensity: 1, color: [1, .75, .02] },
  };
  const scene = buildObjects(forge, [light], new Map([[light.id, light]]),
    { translation: [0, 0, 0], scale: 1 }, new Color(), { mode: "material", exposure: 1.35 });
  const bulb = scene.records.get(light.id).draws[0];
  const camera = position => new forge.Camera({ position, target: [0, 0, 0], near: .05, far: 100 });
  const original = camera([0, 0, 5]);
  assert.equal(updateFaces(scene, original.position, original), true);
  const geometry = bulb.surface.geometry.index;
  assert.equal(geometry.count, bulb.scatter.local.index.count);
  const orbited = camera([3, 0, 4]);
  assert.equal(updateFaces(scene, orbited.position, orbited), false);
  assert.equal(bulb.surface.geometry.index, geometry);
  const narrowed = new forge.Camera({ position: orbited.position, target: [0, 0, 0], near: 4.97, far: 100 });
  assert.equal(updateFaces(scene, narrowed.position, narrowed, false), true);
  assert.ok(bulb.surface.geometry.index.count < geometry.count);
  const clipped = camera([0, 0, .12]);
  assert.equal(updateFaces(scene, clipped.position, clipped), true);
  assert.ok(bulb.surface.geometry.index.count > 0);
  assert.ok(bulb.surface.geometry.index.count < geometry.count);
});

test("material samples preserve low linear channels through atlas resizing and reordering", () => {
  const cube = {id:"dim",translation:[0,0,0],scale:[1,1,1],rotationDeg:[0,0,0],
    kind:{...meshObject.kind,material:{baseColor:[.0018,.0008,.123456],roughness:.1234,metallic:.9876}}};
  const scene=buildObjects(forge,[cube],new Map([[cube.id,cube]]),{translation:[0,0,0],scale:1},new Color(),{mode:"material",exposure:1.35});
  updateFaces(scene,[0,0,10]);
  const [record]=scene.records.get(cube.id).draws, bright={...record,scatter:{...record.scatter,tint:[1,1,1,1]}};
  for(const records of [[record],[bright,record],Array(256).fill(bright).concat(record)]) {
    submitObjectBatches(forge,scene,records,[0,0,-1]);
    const mesh=scene.batches.at(-1).levels[0].mesh;
    const [u,v]=mesh.uvs.slice(-2);
    const textures=scene.materials.materials[1].material.textures;

    cube.kind.material.baseColor.forEach((value,c)=>assert.ok(Math.abs(sampleAtlasChannel(textures.baseColor,u,v,c)-value)<.000002));
    assert.ok(Math.abs(sampleAtlasChannel(textures.metallicRoughness,u,v,1)-.1234)<.000001);
    assert.ok(Math.abs(sampleAtlasChannel(textures.metallicRoughness,u,v,2)-.9876)<.000001);
  }
});

test("scatter packs rotated and nonuniformly scaled cube axes and relative translations into rows", () => {
  const cube = { rotationDeg: [90,90,0], scale: [2,3,4], translation: [4e9+3,8,1] };
  const { transforms: rows } = submittedCube(cube, { translation: [4e9,10,-4], scale: 0.5 }).scatter;
  const expected = [0,6,0,6, 0,0,-8,-4, -4,0,0,10, 0,0,0,1];
  expected.forEach((value, i) => near(rows[i], value));
});

test("flattened and very thin cubes retain their transformed faces in a valid scatter batch", () => {
  for (const scaleX of [0, 1e-16, -1e-16]) {
    const cube = { rotationDeg: [0, 0, 90], scale: [scaleX, 3, 2], translation: [4e9+2, 9, 4] };
    const record = submittedCube(cube, { translation: [4e9, 10, -4], scale: 0.5 });
    const { local:geometry, transforms } = record.scatter;
    assert.deepEqual([...transforms], [1,0,0,4, 0,1,0,-2, 0,0,1,16, 0,0,0,1]);
    const { position, normal } = geometry.attributes;
    for (let i = 0; i < position.count; i++) {
      near(Math.abs(position.getX(i)), 6);
      near(position.getY(i), 0);
      near(Math.abs(position.getZ(i)), 4);
    }
    // The two X faces become opposite sides of an XZ plane after rotation.
    near(Math.abs(normal.getY(0)), 1);
    near(normal.getY(4), -normal.getY(0));
    assert.ok(record.batch.levels[0].mesh.indices.length);
  }
});

test("a cube below a rotated singular parent bakes its displayed geometry", () => {
  const parent = {id:"parent", rotationDeg:[20,30,40], translation:[4e9,10,0], scale:[0,2,3]};
  const cube = {rotationDeg:[10,20,30], translation:[1,2,3], scale:[1,1,1]};
  const record = submittedCube(cube,{translation:parent.translation,scale:1},parent);
  assert.equal(record.axis,undefined);
  assert.deepEqual(Array.from(record.scatter.transforms).filter((_,i)=>![3,7,11].includes(i)),
    [1,0,0,0,1,0,0,0,1,0,0,0,1]);
  assert.ok(record.batch.levels[0].mesh.indices.length);
});

test("hiding a terrain invalidates its pending and accepted previews", () => {
  const model = new ViewportModel(bryce, 1);
  const pending = model.beginTerrain(terrainObject.id, 2);
  const hidden = { ...terrainObject, visible: false };
  model.setProject({ ...bryce, scene: { ...bryce.scene, objects: [hidden] } }, 1, false);
  assert.equal(model.acceptTerrain(pending, brycePreview()), undefined);
  assert.equal(model.beginTerrain(terrainObject.id, 2), undefined);

  model.setProject(bryce, 1, false);
  assert.ok(model.acceptTerrain(model.beginTerrain(terrainObject.id, 2), brycePreview()));
  model.setProject({ ...bryce, scene: { ...bryce.scene, objects: [hidden] } }, 1, false);
  assert.equal(model.current.terrains.size, 0);
});

test("the preview limit is applied to the sampled grid, independent of source dimensions", () => {
  assert.equal(boundedTerrainResolution(256, 128), 128);
  assert.equal(boundedTerrainResolution(256, 7), undefined);
  const preview = { ...brycePreview(), resolution: 128, heights: Array(128 ** 2).fill(2210) };
  assert.deepEqual([preview.width, preview.height], [1024, 1024]);
  assert.doesNotThrow(() => validateTerrainPreview(preview, 128));
  assert.throws(() => validateTerrainPreview(preview, 127), /GPU texture limit of 127/);
  assert.throws(() => validateTerrainPreview({ ...preview, heights: [] }), /invalid height grid/);
  const wrongSize = { ...preview, resolution: 8, heights: Array(8 ** 2).fill(2210) };
  assert.throws(() => validateTerrainPreview(wrongSize, 256, 160), /8 × 8.*160 × 160/);
});

test("translated, uniformly scaled unequal spans round-trip all four corners and the aim", () => {
  const preview = { ...brycePreview(), spanXz: [4000, 2000], extentMeters: [4000, 2000],
    minElevation: 100, maxElevation: 125, heights: [110, 100, 125, 120] };
  const zScale = 2;
  const transform = terrainTransform(preview, [3, 4, -5], 2);
  const corners = [
    { row: 0, column: 0, studio: [-9, 4.12, -11], runtime: [-2000, 20, -1000] },
    { row: 0, column: 1, studio: [15, 4, -11], runtime: [2000, 0, -1000] },
    { row: 1, column: 0, studio: [-9, 4.3, 1], runtime: [-2000, 50, 1000] },
    { row: 1, column: 1, studio: [15, 4.24, 1], runtime: [2000, 40, 1000] },
  ];
  for (const { row, column, studio, runtime } of corners) {
    const point = terrainSamplePoint(preview, zScale, row, column);
    nearPoint(point, runtime);
    nearPoint(runtimeToStudio(point, transform), studio);
    nearPoint(studioToRuntime(studio, transform), runtime);
    nearPoint(runtimeToStudio(studioToRuntime(studio, transform), transform), studio);
  }

  const eye = [3, 9, 15];
  const aim = [3, 9, -2.6];
  const rolledUp = [-Math.SQRT1_2, Math.SQRT1_2, 0];
  const camera = cameraInput(eye, aim, rolledUp, 42, 0.3, 120, transform.translation, transform.scale);
  nearPoint(camera.up, rolledUp);
  nearPoint(camera.target, [0, 2500 / 3, 400]);
  nearPoint(runtimeToStudio(camera.target, transform), aim);
  near(camera.near, 50);
  near(camera.far, 20000);
  assert.equal(camera.fovYDegrees, 42);

  const input = terrainInput(preview, zScale, [0.2, 0.3, 0.4]);
  assert.deepEqual(input.spacing, [4000, 2000]);
  assert.deepEqual(input.domain, [100, 125]);
  assert.deepEqual(Array.from(input.heights), preview.heights);
  assert.deepEqual([input.exaggeration, preview.heights[0]], [2, 110]);
  const flat = { ...preview, maxElevation: 100, heights: [100, 100, 100, 100] };
  const flatInput = terrainInput(flat, zScale, [0.2, 0.3, 0.4]);
  assert.equal(flatInput.domain[0], 100);
  assert.ok(flatInput.domain[1] > flatInput.domain[0]);
  nearPoint(runtimeToStudio(terrainSamplePoint(flat, zScale, 0, 0), transform), [-9, 4, -11]);
  const fractionalDatum = 12345678.9;
  const fractionalFlat = { ...flat, minElevation: fractionalDatum, maxElevation: fractionalDatum,
    heights: [fractionalDatum, fractionalDatum, fractionalDatum, fractionalDatum] };
  assert.equal(terrainSamplePoint(fractionalFlat, zScale, 0, 0)[1], 0);

  const inFeet = { ...preview, spanMetresPerUnit: 0.3048 };
  const feetTransform = terrainTransform(inFeet, transform.translation, 2);
  const feetInput = terrainInput(inFeet, zScale, [0.2, 0.3, 0.4]);
  near(feetInput.spacing[0], 1219.2);
  near(feetInput.spacing[1], 609.6);
  nearPoint(runtimeToStudio(terrainSamplePoint(inFeet, zScale, 0, 0), feetTransform), [-9, 4 + 0.12 / 0.3048, -11]);
});

test("camera aim distances and half-relief preserve the native handoff", () => {
  const model = new ViewportModel(bryce, 1);
  model.setCamera(orbitCamera);
  assert.deepEqual(cameraTarget(orbitCamera, 10), [0, 0.8, 0]);
  near(nativeRenderView(model.current).target[2], 39.4916666667);

  const forwardCamera = { ...orbitCamera, eye: [3, 4, 15], aim: { forward: [0, 0, -1] } };
  model.setCamera(forwardCamera);
  assert.deepEqual(cameraTarget(forwardCamera), [3, 4, 14]);
  assert.deepEqual(cameraTarget(forwardCamera, 10), [3, 4, 5]);
  const native = nativeRenderView(model.current);
  nearPoint(native.target, [1000, -1666.666666667, 1106.158333333]);
  near(native.radius, 3333.333333333);
  near(native.phiDeg, 270);
  near(native.thetaDeg, 90);
  assert.equal(native.fovDeg, orbitCamera.fovYDegrees);
  const sampled = { ...brycePreview(), minElevation: 2150, maxElevation: 2500 };
  assert.deepEqual(nativeRenderView(model.current, sampled), native,
    "changing preview relief must preserve the authored native camera target");
});

test("native orbit and forward cameras use the translated and uniformly scaled terrain frame", () => {
  const moved = structuredClone(bryce);
  const placement = moved.scene.objects.find(node => node.kind.type === "terrain").transform;
  placement.translation = { x: 2.5, y: 1, z: -3 };
  placement.scale = { x: 1.5, y: 1.5, z: 1.5 };
  const identity = new ViewportModel(bryce, 1);
  const model = new ViewportModel(moved, 1);
  const [low, high] = terrainObject.kind.elevationRange;
  const halfRelief = (high - low) * terrainObject.kind.zScale / 2;
  for (const camera of [orbitCamera, { ...orbitCamera, aim: { forward: [0, 0, -1] } }]) {
    identity.setCamera(camera);
    model.setCamera(camera);
    const previous = nativeRenderView(identity.current);
    const current = nativeRenderView(model.current);
    const aim = cameraTarget(camera, 10);
    const unit = 4000 / 12 / 1.5;
    nearPoint(current.target, [(aim[0] - 2.5) * unit, -(aim[2] + 3) * unit, (aim[1] - 1) * unit - halfRelief]);
    near(current.radius, previous.radius / 1.5);
    near(current.phiDeg, previous.phiDeg);
    near(current.thetaDeg, previous.thetaDeg);
  }
});

test("native roll uses map north at the pole and camera local up at the horizon", () => {
  const model = new ViewportModel(bryce, 1);
  for (const [forward, up, roll] of [
    [[0,-1,0], [0,0,-1], 0], [[0,-1,0], [-1,0,0], 90],
    [[0,0,-1], [0.5,Math.sqrt(0.75),0], -30],
  ]) {
    model.setCamera({ ...orbitCamera, aim: { forward }, up });
    near(nativeRenderView(model.current).rollDeg ?? 0, roll);
  }
});

test("legacy remote camera framing waits for the current measured footprint", () => {
  const legacyTerrain = { ...terrainObject, kind: { ...terrainObject.kind,
    worldSpanXz: null, worldOriginXz: null, elevationRange: null } };
  const legacy = { ...bryce, assets: bryce.assets.map(asset => asset.id === terrainObject.kind.asset
    ? { ...asset, path: "https://example.com/elevations.tif" } : asset),
  scene: { ...bryce.scene, objects: [legacyTerrain, authoredCamera] } };
  const model = new ViewportModel(legacy, 1);
  model.setCamera(orbitCamera);
  assert.equal(nativeRenderView(model.current), null);
  model.acceptTerrain(model.beginTerrain(legacyTerrain.id, 2), brycePreview());
  const known = new ViewportModel(bryce, 1);
  known.setCamera(orbitCamera);
  const pending = nativeRenderView(model.current);
  assert.equal(pending.measureRelief, true);
  const { measureRelief, ...resolved } = pending;
  const [lo, hi] = terrainObject.kind.elevationRange;
  resolved.target[2] -= (hi - lo) * terrainObject.kind.zScale / 2;
  assert.deepEqual(resolved, nativeRenderView(known.current));
  model.setProject(legacy, 2, false);
  assert.equal(nativeRenderView(model.current), null);
});

test("the viewport keeps CSS size and caps and floors physical size", () => {
  assert.deepEqual(viewportDimensions(801, 599, 1.5), {
    cssWidth: 801, cssHeight: 599, width: 1201, height: 898, pixelRatio: 1.5,
  });
  assert.deepEqual(viewportDimensions(801, 599, 2.5), {
    cssWidth: 801, cssHeight: 599, width: 1602, height: 1198, pixelRatio: 2,
  });
});

test("suspended surfaces have no physical frame and invalid DPR falls back to one", () => {
  for (const [width, height] of [[0, 599], [801, 0], [Infinity, 599], [-801, 599]]) {
    const frame = viewportDimensions(width, height, 1.5);
    assert.equal(frame.width, 0);
    assert.equal(frame.height, 0);
    assert.equal(frame.pixelRatio, 0);
  }
  for (const dpr of [-1, 0, NaN, Infinity]) {
    assert.equal(viewportDimensions(801, 599, dpr).width, 801);
    assert.equal(viewportDimensions(801, 599, dpr, 1).height, 599);
  }
});

test("Eco retains CSS coordinates and admits bounded physical dimensions", () => {
  assert.deepEqual(viewportDimensions(801, 599, 1.75, 1), {
    cssWidth: 801, cssHeight: 599, width: 801, height: 599, pixelRatio: 1,
  });
  const big = viewportDimensions(3840, 2160, 2, 1);
  assert.equal(big.cssWidth, 3840);
  assert.ok(big.pixelRatio < 1 && big.width * big.height <= ecoMaxPixels);
  assert.equal(big.width, Math.floor(big.cssWidth * big.pixelRatio));
  assert.equal(big.height, Math.floor(big.cssHeight * big.pixelRatio));
});

test("queries include exact projected corners and exclude the adjacent exterior coordinates", () => {
  // Exact rational half-spans rounded once to binary64, and their next floats.
  for (const [width, depth, edgeZ, exteriorZ, scale = 1] of [
    [171.2, 85.6, 3, 3.0000000000000004],
    [25.1, 12.55, 3, 3.0000000000000004],
    [10, 7, 4.2, 4.200000000000001],
    [10.2, 7.1, 4.176470588235294, 4.176470588235295],
    [100.3, 51.1, 3.056829511465603, 3.0568295114656037],
    [84, 61, 30.5, 30.500000000000004, 7],
    [42, 29, 29, 29.000000000000004, 7],
    [4000, 3800, 5.7, 5.700000000000001],
  ]) {
    for (const unit of [1, 0.3048]) {
      const preview = { ...brycePreview(), resolution: 96, spanXz: [width, depth], spanMetresPerUnit: unit,
        minElevation: 0, maxElevation: 9215, heights: Array.from({length: 96 ** 2}, (_, i) => i) };
      const terrain = {preview, zScale: 1, heightOrigin: 0};
      const dataset = TerrainDataset.fromArray(terrainInput(preview, 1, [1,1,1]));
      const transform = terrainTransform(preview, [0,0,0], scale);
      const query = (x, z) => queryTerrainDataset(dataset, terrain, transform, x, z);
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const row = sz > 0 ? 95 : 0, col = sx > 0 ? 95 : 0;
        const [x,,z] = runtimeToStudio(terrainSamplePoint(preview, 1, row, col), transform);
        assert.deepEqual([x,z], [sx * 6 * scale, sz * edgeZ]);
        near(query(x,z)?.elevation, row * 96 + col);
        assert.equal(query(sx * (scale === 7 ? 42.00000000000001 : 6.000000000000001), z), undefined);
        assert.equal(query(x, sz * exteriorZ), undefined);
      }
    }
  }
});

test("a reduced datum-relative texture retains the original raw elevation and relief", () => {
  const model = new ViewportModel(bryce, 3);
  const preview = { ...brycePreview(), resolution: 16, spanXz: [2, 1],
    minElevation: 4150.24, maxElevation: 4150.25, heights: Array(256).fill(4150.25) };
  const source = model.acceptTerrain(model.beginTerrain(terrainObject.id, 16), preview);
  const relative = Math.fround(4150.25 - 4150.24);
  const reduced = model.admitTerrain(source, 12, new Float32Array(144).fill(relative), {});
  assert.equal(reduced.preview.heights[0], 4150.25);
  const upload = terrainInput(reduced.preview, 20, [1, 1, 1]);
  assert.equal(upload.heights[0], relative);
  nearPoint(terrainSamplePoint(reduced.preview, 20, 0, 0), [-1, 0.2, -0.5]);
});

test("admitted texels keep their source vertex and draped line on the two plateaux", () => {
  const model = new ViewportModel(bryce, 3);
  for (const width of [2, 4000]) {
    const preview = { ...brycePreview(), resolution: 256, spanXz: [width, width / 2],
      minElevation: 4150.24, maxElevation: 4151.24,
      heights: Array.from({length: 256 ** 2}, (_, i) => i % 256 < 128 ? 4150.24 : 4151.24) };
    const source = model.acceptTerrain(model.beginTerrain(terrainObject.id, 256), preview);
    const upload = terrainInput(preview, 20, [1,1,1]);
    const texture = Float32Array.from({length: 148 ** 2}, (_, i) => upload.heights[i % 148 < 74 ? 0 : 255]);
    const reduced = model.admitTerrain(source, 148, texture, {});
    for (const [u, expected] of [[0, 4150.24], [1, 4151.24]]) {
      assert.equal(reduced.preview.heights[147 * u], expected);
      const fullY = terrainSamplePoint(preview, 20, 0, 255 * u)[1];
      assert.equal(terrainSamplePoint(reduced.preview, 20, 0, 147 * u)[1], fullY);
      assert.equal(worldPosition(reduced.preview, preview.spanXz, 20, u, 0, 0.96)[1], fullY * (12 / width) + 0.96);
    }
  }
});

test("admission preserves the encoding when the only fractional interior column is dropped", () => {
  const model = new ViewportModel(bryce, 3);
  const preview = { ...brycePreview(), resolution: 16, spanXz: [2, 1], minElevation: 4150.24, maxElevation: 4151.24,
    heights: Array.from({length:256}, (_, i) => i % 16 === 1 ? 4150.25 : i % 16 < 8 ? 4150.24 : 4151.24) };
  const source = model.acceptTerrain(model.beginTerrain(terrainObject.id, 16), preview);
  const reduced = model.admitTerrain(source, 12, Float32Array.from({length:144}, (_, i) => Number(i % 12 >= 6)), {});
  assert.equal(source.heightOrigin, 4150.24);
  assert.equal(reduced.heightOrigin, source.heightOrigin);
  assert.equal(reduced.preview.heights[0], source.preview.heights[0]);
});

test("admitted heights belong only to the current terrain and retain its source footprint", () => {
  const model = new ViewportModel(bryce, 3);
  const grid = { ...brycePreview(), resolution: 16, heights: Array(256).fill(10) };
  const request = model.beginTerrain(terrainObject.id, 16);
  const source = model.acceptTerrain(request, grid);
  const owner = {};
  assert.throws(() => model.admitTerrain(source, 12, new Float32Array(143), owner), /invalid height grid/);
  assert.equal(model.current.terrains.get(terrainObject.id), source);
  const heights = Float32Array.from({ length: 144 }, (_, i) => i);
  const reduced = model.admitTerrain(source, 12, heights, owner);
  assert.equal(reduced.preview.resolution, 12);
  assert.equal(reduced.request.resolution, 12);
  assert.deepEqual(reduced.preview.heights, Array.from(heights));
  assert.deepEqual(reduced.preview.spanXz, grid.spanXz);
  assert.equal(reduced.preview.width, grid.width);
  assert.equal(reduced.admission.owner, owner);
  assert.equal(reduced.admission.requestedResolution, 16);
  assert.equal(model.admitTerrain(source, 8, new Float32Array(64), owner), undefined);
  const again = model.admitTerrain(reduced, 8, new Float32Array(64), owner);
  assert.equal(again.admission.requestedResolution, 16);
  model.setProject(bryce, 4, false);
  assert.equal(model.admitTerrain(again, 8, new Float32Array(64), owner), undefined);
  assert.equal(grid.resolution, 16);
});

test("camera view hides its fallback camera when no camera is explicitly active", () => {
  const second = { ...authoredCamera, id:"second-camera" };
  const project = {...bryce, scene:{...bryce.scene, activeCamera:null, objects:[authoredCamera,second]}};
  const model = new ViewportModel();
  model.setProject(project, 1, true);
  assert.deepEqual(model.current.objects.map(o=>o.visible),[false,true]);
});

test("default empty projects can add a primitive in the standalone viewport", () => {
  const project = {...bryce, render:{...bryce.render, shadows:true}, scene:{...bryce.scene,objects:[meshObject]}};
  const model = new ViewportModel(project);
  const choice = viewportTerrainBackend(model.current,"auto",{gpu:true});
  assert.equal(choice.backend,"forge3d-web");
  assert.deepEqual(choice.objects.map(o=>o.id),[meshObject.id]);
});

test("polygon parts retain their own open rings, unclipped footprint and triangle heights", () => {
  const close = points => [...points,points[0],points[0]];
  const first = close([[-.2,0],[0,.2],[0,0]]);
  const outer = close([[0,0],[0,1],[1,1],[1,0]]);
  const hole = close([[.45,.45],[.55,.45],[.55,.55],[.45,.55]]);
  const grid = {resolution:2,heights:[0,8,8,0],minElevation:0,maxElevation:8,spanXz:[8,4]};
  const placed = placePolygons([first,outer,[[0,0],[1,0],[2,0]]],[[],[hole,[[0,0]]]],grid,grid.spanXz,2,.03);
  const fill = prepareFill("red",[1,0,0,.5],placed,grid);
  assert.deepEqual(fill.parts.map(part=>part.map(r=>r.length)),[[3],[4,4]]);
  const area = ring => ring.reduce((a,[x,,z],i) => a+x*ring[(i+1)%ring.length][2]-z*ring[(i+1)%ring.length][0],0);
  assert.ok(fill.parts.every(([outer,...holes])=>area(outer)>0 && holes.every(r=>area(r)<0)));
  assert.ok(fill.parts[0][0].some(([x])=>x < -4));
  const [x,y,z] = fill.parts[1][1].find(([x,,z])=>x<0 && z<0);
  assert.ok(Math.abs(x+.4)<1e-10 && Math.abs(z+.2)<1e-10 && Math.abs(y-14.42)<1e-6);
  const blue={...fill,uuid:"blue"};
  const camera = new forge.Camera({position:[0,5,10],target:[0,0,0]});
  assert.deepEqual(orderFills([blue,fill],camera).map(f=>f.uuid),["blue","red"]);
  const far={...blue,center:[0,0,-10]};
  assert.deepEqual(orderFills([fill,far],camera).map(f=>f.uuid),["blue","red"]);
  const packet = new forge.VectorLayers();
  assert.equal(addMapFills(packet,[far,fill],7,1,1,{sun:{direction:[0,-1,0],
    color:[1,1,1],intensity:3},view:new Vector3(0,1,0),sky:0}),11);
  assert.deepEqual(packet.snapshot().layers.flatMap(l=>l.features.map(f=>f.id)),[7,8,9,10]);
});

test("the emitted fill preserves Field holes, saddle diagonal, shading and Float32 sort ties", () => {
  const grid = {resolution:9, heights:Array(81).fill(0), minElevation:0, maxElevation:8, spanXz:[12,12]};
  const rectangle = (x,z,w,h) => [[x,0,z],[x+w,0,z],[x+w,0,z+h],[x,0,z+h]];
  const outer = rectangle(-5,-5,10,10);
  const color = [1,.4,.1,.5];
  const light = { sun:{direction:[.6,-.8,0],color:[1,1,1],intensity:3},
    view:new Vector3(0,1,0),sky:0 };
  function packet(part) {
    const fill = prepareFill("polygon",color,[part],grid);
    const layers = new forge.VectorLayers();
    addMapFills(layers,[fill],11,0,1,light);
    return compileVectorPacket(layers);
  }
  for (const [part,count] of [
    [[outer,rectangle(-2,-2,1,1).reverse()],8],
    [[outer,rectangle(-4,-4,1,1).reverse(),rectangle(-4,-2,1,1).reverse()],14],
  ]) {
    const vertices = [...packet(part).vertices];
    assert.equal(vertices.length,count*3);
    const field = buildPolygonMesh([part],color).geometry;
    assert.deepEqual(vertices.map(v=>v.slice(0,3)),Array.from(field.index.array,i=>
      new Vector3().fromBufferAttribute(field.attributes.position,i).toArray()));
  }
  const saddle = [rectangle(-3,-3,1.5,1.5)];
  saddle[0].forEach((p,i)=>{ p[1]=(i%2)*8+.01; });
  const shaded = packet(saddle);
  assert.equal(shaded.featureCount,1);
  const shadedRows = [...shaded.vertices];
  assert.ok(shadedRows.every(v=>v[20]===11));
  // Every emitted vertex must remain on one of Field's two original planes.
  for (const [x,y,z] of shadedRows)
    assert.ok(Math.abs(y-(.01+8*Math.abs(x-z)/1.5))<2e-6);
  assert.ok(new Set(shadedRows.map(v=>v.slice(16,19).join(","))).size>3);
  const camera = {forward:[Math.SQRT1_2,-Math.SQRT1_2,0]};
  const ties = [0,1e-8].map((shift,i)=>prepareFill(String(i),color,[[rectangle(-1+shift,-1,2,2)]],grid));
  assert.deepEqual(ties.map(f=>f.center),[[0,0,0],[0,0,0]]);
  assert.deepEqual(orderFills(ties,camera),ties);
  assert.deepEqual(orderFills(ties.toReversed(),camera),ties.toReversed());
});

test("the viewport samples the slider's neighbouring terrain grids within each tier's range", () => {
  assert.deepEqual(neighbourTerrainGrids(96, 8192, false), [128, 64]);
  assert.deepEqual(neighbourTerrainGrids(256, 8192, false), [224]);
  assert.deepEqual(neighbourTerrainGrids(32, 8192, false), [64]);
  // Eco's slider stops at 64.
  assert.deepEqual(neighbourTerrainGrids(64, 8192, true), [32]);
  assert.deepEqual(neighbourTerrainGrids(32, 8192, true), [64]);
  // A small GPU texture limit caps the finer grid.
  assert.deepEqual(neighbourTerrainGrids(96, 100, false), [64]);
  // Grids off the slider's steps (the 48 metadata grid, remote rungs) have no neighbours to guess.
  assert.deepEqual(neighbourTerrainGrids(48, 8192, false), []);
  assert.deepEqual(neighbourTerrainGrids(Number.NaN, 8192, false), []);
});
