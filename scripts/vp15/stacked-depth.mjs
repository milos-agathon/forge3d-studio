import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { until } from "../viewport-desktop.mjs";
import { sharedPositionAssets } from "../vp13/transmission-cases.mjs";
import { pixel } from "../vp14/page.mjs";
import { rgbAt } from "../vp14/pixels.mjs";
import { captureDepthFrame, openDepthProject } from "./mixed-depth.mjs";

const states = {
  all: {}, "no-rear": {rear: false}, "no-map": {fill: false}, "no-pane": {pane: false},
  half: {alpha: .5}, almost: {alpha: .99},
  "half-no-pane": {alpha: .5, pane: false}, "half-no-rear": {alpha: .5, rear: false},
  "no-map-no-rear": {fill: false, rear: false},
  overlap: {blue: true},
  "ridge-off": {ridge: true, rear: false, fill: false},
  "ridge-half": {ridge: true, rear: false, alpha: .5},
};

export async function makeStackedDepthFixture(basin, out) {
  const project = JSON.parse(await readFile(basin.paths.opaque));
  const rear = project.scene.objects.find(o => o.id === basin.cubes[0]);
  rear.transform.translation.x = 0;
  rear.transform.scale = { x: 3, y: .5, z: 1.5 };
  const bytes = sharedPositionAssets["compact.glb"];
  const asset = { id: randomUUID(), kind: "glb", name: "Red pane", path: join(out, "pane.glb"), byteSize: bytes.length };
  await writeFile(asset.path, bytes);
  project.assets.push(asset);
  const pane = structuredClone(rear);
  pane.id = randomUUID();
  pane.name = "50 percent red front pane";
  pane.kind.source = { type: "gltf", asset: asset.id, node: "Face" };
  pane.transform = { translation: { x: -.7, y: 6, z: 0 }, rotationDeg: { x: -90, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } };
  project.scene.objects.push(pane);
  const fill = project.cartography.find(l => l.id === basin.polygon);
  const blue = {...fill, id: randomUUID(), name: "Half-opacity blue fill", colour: [.01, .02, .95, .5]};
  const terrain = project.scene.objects.find(o => o.id === basin.terrain);
  const dem = project.assets.find(a => a.id === terrain.kind.asset);
  const ridge = {...dem, path: basin.ridge, byteSize: (await stat(basin.ridge)).size};
  const upper = project.scene.objects.find(o => o.id === basin.cubes[1]);
  const paths = {};
  for (const [state, options] of Object.entries(states)) {
    fill.visible = options.fill ?? true;
    fill.colour[3] = options.alpha ?? 1;
    rear.visible = options.rear ?? true;
    upper.visible = !options.ridge;
    pane.visible = options.pane ?? true;
    paths[state] = join(out, `stacked-${state}.studio3d`);
    const cartography = options.blue ? [...project.cartography, blue] : project.cartography;
    const assets = options.ridge ? project.assets.map(a => a === dem ? ridge : a) : project.assets;
    await writeFile(paths[state], JSON.stringify({...project, cartography, assets}));
  }
  const cut = JSON.parse(await readFile(paths.all));
  const cutAsset = cut.assets.find(item => item.id === fill.asset);
  const polygon = JSON.parse(await readFile(cutAsset.path));
  // Place the right edge between the centre and the left MSAA samples of a
  // pixel over the rear cube, with both ends still on the high basin rim.
  const ring = [[.12,.12],[.52186,.12],[.52186,.88],[.12,.88],[.12,.12]];
  polygon.features[0].geometry.coordinates = [ring.map(([u,v]) => [400000 + 120*u, 4100060 - 60*v])];
  const cutBytes = JSON.stringify(polygon);
  cutAsset.path = join(out, "stacked-cut.geojson");
  cutAsset.byteSize = Buffer.byteLength(cutBytes);
  await writeFile(cutAsset.path, cutBytes);
  const cutPath = join(out, "stacked-cut.studio3d");
  await writeFile(cutPath, JSON.stringify(cut));
  return { ...basin, paths, cutPath, pane: pane.id };
}

const difference = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

function interiorPatch([x, y]) {
  const points = [];
  for (let dy = -8; dy <= 8; dy++) for (let dx = -8; dx <= 8; dx++) points.push([x + dx, y + dy]);
  return points;
}

export async function checkStackedDepth(cdp, role, fixture, out) {
  const studio = role === "editor", host = "forge3dViewportDiagnostics()";
  const runtime = studio ? `${host}.runtime` : "__vp01FieldDiagnostics().runtime";
  const paneVisible = `(() => {
    const pane = ${runtime}.objects.get(${JSON.stringify(fixture.pane)}), materials = [];
    pane?.traverseVisible(o => { if (o.isMesh) materials.push(...[o.material].flat()); });
    return materials.some(m => m.transparent && m.opacity === .5);
  })()`;
  const frames = {}, images = {};
  for (const [state, path] of Object.entries(fixture.paths)) {
    await openDepthProject(cdp, role, path);
    const options = states[state];
    const fillCount = options.blue ? 2 : Number(options.fill ?? true);
    const {bytes, frame} = await captureDepthFrame(cdp, role, fixture, "Material", fillCount, async () => {
      await until(cdp, `${runtime}.objects.get("${fixture.cubes[0]}")?.visible === ${options.rear ?? true} &&
        ${runtime}.objects.get("${fixture.pane}")?.visible === ${options.pane ?? true}`);
      if (options.pane !== false) await until(cdp, paneVisible);
      if (studio) {
        const owned = await cdp.evaluate(`${host}.terrainViewport.diagnosticSubmission.objects.map(o=>o.id)`);
        assert.ok([...fixture.cubes, fixture.pane].every(id => !owned.includes(id)), "The stacked meshes remain editor-owned");
      }
    });
    const filename = `stacked-${role}-${state}.png`;
    await writeFile(join(out, filename), bytes);
    const project = world => cdp.evaluate(`(${pixel})(${studio},${JSON.stringify(world)}).map(Math.floor)`);
    const [x, y] = await project([-.7, 6, 0]);
    const [edgeX, edgeY] = await project([.9, 5.5, 0]);
    const point = [x, y + 4];
    const edge = [-3,-2,-1,0,1,2,3].map(dx => [edgeX + dx, edgeY]);
    frames[state] = { filename, point, rgb: rgbAt(frame, point), edge, edgeRgb: edge.map(p => rgbAt(frame, p)) };
    images[state] = frame;
  }
  const {point, edge} = frames.all;
  const patch = interiorPatch(point);
  const controls = {};
  for (const state of ["no-rear", "no-map", "no-pane"]) {
    assert.deepEqual(frames[state].point, point, "Pane framebuffer registration");
    assert.deepEqual(frames[state].edge, edge, "Silhouette framebuffer registration");
    const changes = patch.map(p => difference(rgbAt(images.all, p), rgbAt(images[state], p)));
    controls[state] = { patchMin: Math.min(...changes), patchMax: Math.max(...changes),
      edgeMax: Math.max(...edge.map(p => difference(rgbAt(images.all, p), rgbAt(images[state], p)))) };
  }
  const partialEffect = {};
  for (const [state, baseline] of [["half", "no-map"], ["almost", "no-map"], ["overlap", "all"]]) {
    const changes = patch.map(p => difference(rgbAt(images[state], p), rgbAt(images[baseline], p)));
    partialEffect[state] = { patchMin: Math.min(...changes), patchMax: Math.max(...changes) };
  }
  const noRearSourceOverMax = Math.max(...patch.map(p => {
    const groundAndPane = rgbAt(images["no-map-no-rear"], p), green = rgbAt(images["no-pane"], p);
    return difference(rgbAt(images["half-no-rear"], p), green.map((v, i) => (v + groundAndPane[i]) / 2));
  }));
  const ridgeMax = Math.max(...patch.map(p => difference(rgbAt(images["ridge-half"], p), rgbAt(images["ridge-off"], p))));
  let max = 0, changedOverTwo = 0;
  const {width, height, data: all} = images.all;
  const {data: noRear} = images["no-rear"];
  for (let i = 0; i < all.length; i += 4) {
    const change = Math.max(Math.abs(all[i] - noRear[i]), Math.abs(all[i+1] - noRear[i+1]), Math.abs(all[i+2] - noRear[i+2]));
    max = Math.max(max, change);
    if (change > 2) changedOverTwo++;
  }
  let boundary;
  if (studio) {
    await openDepthProject(cdp, role, fixture.cutPath);
    const {bytes, frame} = await captureDepthFrame(cdp, role, fixture, "Material", true,
      () => until(cdp, paneVisible));
    const filename = "stacked-editor-cut.png";
    await writeFile(join(out, filename), bytes);
    const samples = Array.from({length: 22}, (_, i) => {
      const point = [width/2 + 8 + i, frames.all.point[1]];
      return {point, rgb: rgbAt(frame, point), fill: rgbAt(images.all, point), cube: rgbAt(images["no-map"], point)};
    });
    boundary = {filename, samples};
  }
  return { eye: [0,16,.01], target: [0,0,0], dpr: 1, framebuffer: [width,height], patchSize: 17,
    frames, controls, partialEffect, noRearSourceOverMax, ridgeMax, rearFrame: { max, changedOverTwo }, boundary };
}

// Compare the registered interior of every state, including each single-mesh control.
export async function compareStackedDepth(field, editor, out) {
  const maximumDifferences = {};
  const exposedTerrain = {};
  for (const [state, expected] of Object.entries(field.frames)) {
    const actual = editor.frames[state];
    assert.deepEqual(actual.point, expected.point, "Stacked-depth framebuffer registration");
    const [reference, candidate] = await Promise.all([expected, actual].map(async frame =>
      decodePng(await readFile(join(out, frame.filename)))));
    const channelDeltas = interiorPatch(expected.point).map(point => {
      const a = rgbAt(reference, point), b = rgbAt(candidate, point);
      return a.map((v, i) => v - b[i]);
    });
    maximumDifferences[state] = Math.max(...channelDeltas.flat().map(Math.abs));
    // Both ridge frames show the renderer's own terrain through the pane.
    // Their paired on/off change is checked separately for each renderer.
    if (states[state].ridge) continue;
    if (state === "half-no-rear" || state === "no-map-no-rear") {
      exposedTerrain[state] = channelDeltas;
      continue;
    }
    assert.ok(maximumDifferences[state] <= 7,
      `Material stacked depth ${state} differs by ${maximumDifferences[state]} in the 17 × 17 patch (tolerance 7)`);
  }
  // Recover the difference between the two fills after subtracting each
  // renderer's measured background from twice its half-opacity result.
  const bare = exposedTerrain["no-map-no-rear"];
  const recovered = exposedTerrain["half-no-rear"].flatMap((rgb, p) => rgb.map((v, i) => 2 * v - bare[p][i]));
  maximumDifferences.noRearFillContribution = Math.max(...recovered.map(Math.abs));
  assert.ok(maximumDifferences.noRearFillContribution <= 7,
    `Material stacked fill over exposed terrain differs by ${maximumDifferences.noRearFillContribution} (tolerance 7)`);
  return maximumDifferences;
}

export function assertStackedDepth(result) {
  const {controls, rearFrame} = result;
  assert.ok(controls["no-rear"].patchMax <= 2, "Rear cube affects pixels inside the opaque fill and foreground pane");
  assert.ok(controls["no-rear"].edgeMax <= 2, "Rear cube affects the upper cube's silhouette");
  assert.equal(rearFrame.changedOverTwo, 0, "Rear cube affects the registered frame outside the test samples");
  assert.ok(controls["no-map"].patchMin > 20, "Opaque fill remains visible through the foreground pane");
  assert.ok(controls["no-pane"].patchMin > 20, "The foreground pane remains visible above the opaque fill");
  for (const [state, effect] of Object.entries(result.partialEffect)) {
    assert.ok(effect.patchMin > 20, `The ${state} fill must change every pixel in the foreground pane patch`);
  }
  assert.ok(result.noRearSourceOverMax <= 3,
    `Half fill over the pane and exposed terrain has source-over error ${result.noRearSourceOverMax}`);
  assert.ok(result.ridgeMax <= 1, `A terrain-hidden polygon changes the foreground pane by ${result.ridgeMax} levels`);
  if (result.boundary) {
    let fill = 0, cube = 0;
    for (const sample of result.boundary.samples) {
      assert.ok(difference(sample.fill, sample.cube) > 30, "The edge crosses distinct fill and cube colours");
      if (difference(sample.rgb, sample.fill) <= 2) fill++;
      else if (difference(sample.rgb, sample.cube) <= 2) cube++;
      else assert.fail("Opaque polygon edge exposes the terrain through the rear cube " + JSON.stringify(sample));
    }
    assert.ok(fill >= 3 && cube >= 3, "The strip crosses both sides of the opaque polygon edge");
  }
}
