import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { until } from "../viewport-desktop.mjs";
import { rgbAt } from "../vp14/pixels.mjs";
import { captureDepthFrame, openDepthProject } from "./mixed-depth.mjs";

// An opaque polygon also exercises the frame that needs both depth images.
const backgrounds = [
  {name: "clear", paneVisible: false, fillAlpha: .5},
  {name: "pane", paneVisible: true, fillAlpha: .5},
  {name: "pane-opaque-fill", paneVisible: true, fillAlpha: 1},
];
const strokeCenters = {shaft: [303,273], cap: [320,273], away: [303,286]};

export async function makeStrokeFixture(stacked, lineId, out) {
  const project = JSON.parse(await readFile(stacked.paths["no-rear"]));
  const fill = project.cartography.find(layer => layer.id === stacked.polygon);
  const line = project.cartography.find(layer => layer.id === lineId);
  const pane = project.scene.objects.find(object => object.id === stacked.pane);
  project.scene.objects.find(object => object.id === stacked.cubes[1]).visible = false;
  const metric = ([x,z]) => [400060 + 10*x, 4100030 - 10*z];
  for (const [layer, file, geometry] of [
    [fill, "stroke-patch", {type: "Polygon", coordinates: [[[-2.2,-1],[-2.2,1],[.3,1],[.3,-1],[-2.2,-1]].map(metric)]}],
    [line, "short-line", {type: "LineString", coordinates: [[-1.85,.08],[-1.05,.08]].map(metric)}],
  ]) {
    const asset = project.assets.find(a => a.id === layer.asset);
    const data = JSON.parse(await readFile(asset.path));
    data.features = [{type: "Feature", properties: {}, geometry}];
    const bytes = JSON.stringify(data);
    asset.path = join(out, file + ".geojson");
    asset.byteSize = Buffer.byteLength(bytes);
    await writeFile(asset.path, bytes);
  }
  line.colour = [.95,.05,.02,.5];
  line.widthPx = 16;
  line.visible = false;
  const states = [];
  for (const {name: background, paneVisible, fillAlpha} of backgrounds) {
    pane.visible = paneVisible;
    for (const [colour, rgb] of Object.entries({green: [.01,.95,.02], blue: [.01,.02,.95]})) {
      fill.colour = [...rgb, fillAlpha];
      const name = [background, colour].join("-");
      const path = join(out, "stroke-" + name + ".studio3d");
      await writeFile(path, JSON.stringify(project));
      states.push({path, name, paneVisible});
    }
  }
  // Keep the pane and stroke registered while moving the only fill to the
  // opposite side of the basin. Its visibility can now affect only that side.
  const asset = project.assets.find(a => a.id === fill.asset);
  const remote = JSON.parse(await readFile(asset.path));
  remote.features[0].geometry.coordinates = [[[.7,-.6],[.7,.6],[1.8,.6],[1.8,-.6],[.7,-.6]].map(metric)];
  const bytes = JSON.stringify(remote);
  asset.path = join(out, "remote-polygon.geojson");
  asset.byteSize = Buffer.byteLength(bytes);
  await writeFile(asset.path, bytes);
  fill.colour = [.01,.95,.02,.5];
  line.visible = true;
  const remoteStates = [];
  for (const paneVisible of [false,true]) {
    pane.visible = paneVisible;
    const name = paneVisible ? "pane" : "clear";
    const path = join(out, `remote-${name}.studio3d`);
    await writeFile(path, JSON.stringify(project));
    remoteStates.push({name, paneVisible, path});
  }
  return {states, remoteStates, pane: pane.id, line: lineId, lineName: line.name,
    fillName: fill.name, terrain: stacked.terrain};
}

async function openStrokeProject(cdp, role, path) {
  await openDepthProject(cdp, role, path);
  const tab = `[...document.querySelectorAll('[role="tab"]')].find(t => t.textContent.trim() === 'Cartography')`;
  await until(cdp, `!!(${tab})`);
  await cdp.evaluate(tab + ".click()");
}

async function toggleLayer(cdp, name) {
  const eye = `[...document.querySelectorAll('.layerrow')].find(r =>
    r.querySelector('.layerrow__name')?.textContent === ${JSON.stringify(name)})?.querySelector('.layerrow__eye')`;
  await until(cdp, `!!(${eye})`);
  await cdp.evaluate(eye + ".click()");
}

function strokeFrame(cdp, role, fixture, paneVisible, fillVisible, lineVisible) {
  const studio = role === "editor";
  const runtime = studio ? "forge3dViewportDiagnostics().runtime" : "__vp01FieldDiagnostics().runtime";
  return captureDepthFrame(cdp, role, fixture, "Material", Number(fillVisible), async () => {
    const pane = runtime + ".objects.get(" + JSON.stringify(fixture.pane) + ")";
    await until(cdp, pane + "?.visible === " + paneVisible);
    if (paneVisible) await until(cdp, `(() => {
      let visible = false;
      ${pane}.traverseVisible(o => { if (o.isMesh && [o.material].flat().some(m => m.transparent && m.opacity === .5)) visible = true; });
      return visible;
    })()`);
    const hasLine = studio
      ? `(window.vp14Layers ?? []).some(l => l.name === "${fixture.line}" && l.features.some(f => f.kind === "line"))`
      : runtime + ".overlay.children.some(o => o.isLineSegments2 && o.visible)";
    // Field rebuilds the overlay on a stack edit, inserting the line before
    // its asynchronous polygon load finishes. Require both in the same frame.
    const hasFill = studio
      ? "(window.vp14Layers ?? []).some(l => l.features.some(f => f.kind === 'polygon'))"
      : runtime + ".overlay.children.some(o => o.isMesh && o.visible && o.renderOrder === 3)";
    await until(cdp, `(${hasLine}) === ${lineVisible} && (${hasFill}) === ${fillVisible}`);
  });
}

function readPatches(frame, centers) {
  const patches = {};
  for (const [label, [x,y]] of Object.entries(centers)) {
    patches[label] = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      patches[label].push(rgbAt(frame, [x+dx,y+dy]));
    }
  }
  return patches;
}

export async function checkStrokeOverFill(cdp, role, fixture, out) {
  const frames = {};
  for (const {path, name, paneVisible} of fixture.states) {
    await openStrokeProject(cdp, role, path);
    for (const lineVisible of [false,true]) {
      if (lineVisible) await toggleLayer(cdp, fixture.lineName);
      const {frame, bytes} = await strokeFrame(cdp, role, fixture, paneVisible, true, lineVisible);
      const state = name + (lineVisible ? "-line" : "-off");
      const filename = `stroke-${role}-${state}.png`;
      await writeFile(join(out, filename), bytes);
      frames[state] = {filename, patches: readPatches(frame, strokeCenters)};
    }
  }
  return {centers: strokeCenters, frames};
}

export async function checkDistantPolygon(cdp, role, fixture, out) {
  const centers = {...strokeCenters, remote: [408,273]};
  const frames = {}, comparisons = {};
  const crop = {x: 275, y: 264, width: 56, height: 20};
  for (const {name, path, paneVisible} of fixture.remoteStates) {
    await openStrokeProject(cdp, role, path);
    const crops = {};
    for (const [state, toggle, fillVisible, lineVisible] of [
      ["on", null, true, true], ["off", fixture.fillName, false, true], ["restored", fixture.fillName, true, true],
      ["bare-on", fixture.lineName, true, false], ["bare-off", fixture.fillName, false, false],
    ]) {
      if (toggle) await toggleLayer(cdp, toggle);
      const {frame, bytes} = await strokeFrame(cdp, role, fixture, paneVisible, fillVisible, lineVisible);
      const filename = `remote-${role}-${name}-${state}.png`;
      await writeFile(join(out, filename), bytes);
      frames[name + "-" + state] = {filename, patches: readPatches(frame, centers)};
      crops[state] = [];
      for (let y = crop.y; y < crop.y + crop.height; y++) for (let x = crop.x; x < crop.x + crop.width; x++) {
        crops[state].push(rgbAt(frame, [x,y]));
      }
    }
    const maxChange = (a,b) => Math.max(...a.map((v,i) => Math.abs(v-b[i])));
    for (const [a,b] of [["on","off"], ["on","restored"], ["bare-on","bare-off"]]) {
      const differences = crops[a].map((rgb,i) => maxChange(rgb, crops[b][i]));
      comparisons[name + "/" + a + "/" + b] = Math.max(...differences);
    }
  }
  return {centers, crop, frames, comparisons};
}

export function assertDistantPolygon({frames, comparisons}, role) {
  const changed = (a,b) => a.every((rgb,p) => rgb.some((v,i) => Math.abs(v-b[p][i]) > 15));
  for (const label of ["shaft","cap"]) {
    assert.ok(changed(frames["pane-on"].patches[label], frames["clear-on"].patches[label]), role + " visible pane");
  }
  for (const [pair, largest] of Object.entries(comparisons)) {
    assert.ok(largest <= 2, `${role} ${pair}: a distant polygon changed the stroke crop by ${largest} levels`);
  }
  for (const backdrop of ["clear", "pane"]) {
    const samples = (state, point) => frames[backdrop + "-" + state].patches[point];
    for (const label of ["shaft","cap"]) {
      assert.ok(changed(samples("on",label), samples("bare-on",label)), role + " visible " + label);
    }
    assert.ok(changed(samples("on","remote"),samples("off","remote")), role + " visible polygon");
    assert.deepEqual(samples("restored","remote"),samples("on","remote"), role + " restored polygon");
  }
}

export function assertStrokeOverFill({centers, frames}, role) {
  for (const [p, rgb] of frames["pane-green-off"].patches.shaft.entries()) {
    const clear = frames["clear-green-off"].patches.shaft[p];
    assert.ok(rgb.some((v,i) => Math.abs(v - clear[i]) > 20), role + " foreground pane must affect the sampled polygon");
  }
  for (const {name} of backgrounds) for (const label of Object.keys(centers)) {
    const expectedFactor = label === "away" ? 1 : .5;
    for (let p = 0; p < 9; p++) {
      const sample = (colour,state) => frames[[name,colour,state].join("-")].patches[label][p];
      const delta = state => sample("green",state).map((v,i) => v - sample("blue",state)[i]);
      const bare = delta("off"), ink = delta("line");
      const point = [centers[label][0] + p%3 - 1, centers[label][1] + Math.floor(p/3) - 1];
      assert.ok(bare[1] > 30, `Distinct green and blue fills at ${role} ${name} ${point}`);
      assert.ok(ink.every((v,i) => Math.abs(v - bare[i]*expectedFactor) <= 4),
        `${role} ${name} ${label} at ${point}: fill difference ${ink}, expected ${bare.map(v => v*expectedFactor)} (tolerance 4)`);
    }
  }
}
