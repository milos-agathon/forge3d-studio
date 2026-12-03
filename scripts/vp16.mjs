import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng } from "../node_modules/@forge3d/web/dist/png-decode.js";
import "./prepare-viewport-runtime.mjs";
import { desktop, fieldCheckout, until } from "./viewport-desktop.mjs";
import { instrument } from "./vp07-page.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { sha256 } from "./vp03/identity.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const field = fieldCheckout(root);
const evidence = join(root, ".preview");
await mkdir(evidence, { recursive: true });
const out = await mkdtemp(join(evidence, "vp16-"));
console.log("VP-16 evidence", out);
process.env.PYTHONDONTWRITEBYTECODE = "1";
const python = process.env.FORGE3D_STUDIO_PYTHON ??= execFileSync("python", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();

const json = JSON.stringify;
const previewSize = 96;
const size = [720, 540];
const low = { eye: [0, 2.2, 6], aim: [0, 1.3, 0] };
const high = { eye: [0, 19, 6], aim: low.aim };
const initialNames = ["Far slope", "Near slope"];
const points = [
  { col: 35, row: 60, name: "Near slope", alternate: "Near edited", replacement: "New near" },
  { col: 60, row: 35, name: "Far slope", alternate: "Far edited", replacement: "New far" },
];

async function fixture() {
  const [west, south, east, north] = [7.88, 45.93, 8.12, 46.07];
  const dem = join(out, "ridge.tif");
  const { span, elevations } = JSON.parse(execFileSync(python, ["-c", `
import json
import sys
import numpy as np
import rasterio
from rasterio.transform import from_bounds
from rasterio.warp import transform_bounds

path, size, *bounds = sys.argv[1:]
n = int(size)
bounds = list(map(float, bounds))
v = np.linspace(0, 1, n)
ridge = np.maximum(0, 1 - abs(v - 0.5) / 0.28)
data = np.repeat((450 + 4300 * ridge)[:, None], n, axis=1).astype('float32')
with rasterio.open(path, 'w', driver='GTiff', width=n, height=n, count=1, dtype=data.dtype,
                   crs='EPSG:4326', transform=from_bounds(*bounds, n, n)) as ds:
    ds.write(data, 1)
left, bottom, right, top = transform_bounds('EPSG:4326', 'EPSG:32632', *bounds, densify_pts=21)
print(json.dumps(dict(span=[right-left, top-bottom], elevations=[float(data.min()), float(data.max())])))
`, dem, String(previewSize), ...[west, south, east, north].map(String)], { encoding: "utf8" }));
  const project = JSON.parse(await readFile(join(root, "samples/bryce-terrain.studio3d")));
  const terrain = project.scene.objects.find(object => object.kind.type === "terrain");
  const camera = project.scene.objects.find(object => object.kind.type === "camera");
  const ground = project.assets.find(asset => asset.id === terrain.kind.asset);
  Object.assign(ground, { name: "Ridge", path: dem, byteSize: (await stat(dem)).size });
  Object.assign(terrain.kind, {
    overlay: null, dimensions: [previewSize, previewSize], elevationRange: elevations,
    worldSpanXz: span, worldOriginXz: [0, 0],
  });
  project.name = "VP-16 ridge";
  // Field's native handoff requires a scene camera even in orbit view.
  camera.visible = false;
  project.scene.objects = [terrain, camera];
  project.scene.activeCamera = camera.id;
  project.selection = [];
  project.viewport = { mode: "solid", gridVisible: false, hillshade: false };
  Object.assign(project.render, { width: 480, height: 360, environment: null, shadows: false, sunVisibility: false, iblIntensity: 0 });
  const relief = { id: randomUUID(), name: "Relief", type: "relief", visible: true };
  const vectorAsset = { id: randomUUID(), kind: "vector" };
  const vector = { id: randomUUID(), name: "Slope points", type: "vector", visible: true,
    asset: vectorAsset.id, colour: [1, 1, 1, 1], widthPx: 1 };
  const labels = { id: randomUUID(), name: "Slope names", type: "labels", visible: true, source: vector.id,
    field: "name", colour: [.15, .42, .3, .85], sizePx: 13 };
  const grid = { id: randomUUID(), name: "Coordinate grid", type: "graticule", visible: false, labels: true,
    intervalDeg: .05, widthPx: 1, colour: [.92, .8, .7, .9] };
  project.assets = [ground, vectorAsset];
  project.cartography = [relief, vector, labels, grid];

  async function save(name, fieldName) {
    const vectorPath = join(out, name + ".geojson");
    const features = points.map(point => ({
      type: "Feature", properties: { name: point[fieldName], alternate: point.alternate },
      geometry: { type: "Point", coordinates: [west + (east - west) * point.col / (previewSize - 1),
        north - (north - south) * point.row / (previewSize - 1)] },
    }));
    await writeFile(vectorPath, json({ type: "FeatureCollection", features }, null, 2));
    Object.assign(vectorAsset, { name: name + ".geojson", path: vectorPath, byteSize: (await stat(vectorPath)).size });
    const path = join(out, name + ".studio3d");
    await writeFile(path, json(project, null, 2));
    return { path, vectorPath, name: project.name };
  }
  const original = await save("ridge", "name");
  // Keep the project, DEM, object, label and vector IDs across the replacement.
  project.name = "VP-16 replacement";
  const translation = [3, .4, -2], scale = 1.5;
  terrain.transform.translation = { x: translation[0], y: translation[1], z: translation[2] };
  terrain.transform.scale = { x: scale, y: scale, z: scale };
  return { dem, terrain: terrain.id, points, original, replacement: await save("replacement", "replacement"),
    placement: { translation, scale } };
}

// Observe the real Tauri replies. The replacement case can hold an old
// vector response across the project transition without touching its content.
function observeNative() {
  const fetch = window.fetch;
  window.vp16 = { replies: {}, held: false };
  window.fetch = async function (resource, init) {
    const response = await fetch.apply(this, arguments);
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.hostname !== "ipc.localhost") return response;
    const command = url.pathname.slice(1);
    if (command === "vector_geometry" && vp16.hold) {
      const { vectorPath, labelField } = JSON.parse(init.body);
      if (vectorPath === vp16.holdVector && labelField === "name") {
        vp16.held = true;
        await vp16.hold;
      }
    }
    if (["open_project", "render_frame", "render_still"].includes(command)) {
      const body = await response.clone().json();
      vp16.replies[command] = { ok: response.headers.get("Tauri-Response") === "ok", error: typeof body === "string" ? body : null,
        width: body?.width, height: body?.height, renderPath: body?.renderPath };
    }
    return response;
  };
}

function readLabels() {
  const layer = document.querySelector(".viewport-cartography");
  if (!layer) return [];
  return [...layer.querySelectorAll(".cartography-label")].map(label => {
    const style = getComputedStyle(label);
    const visible = style.display !== "none" && style.visibility === "visible" && label.getClientRects().length > 0;
    const anchor = label.style.transform.match(/^translate3d\(([-.\d]+)px, ([-.\d]+)px,/);
    return { text: label.textContent, className: label.className, visible,
      anchorPixel: visible && anchor ? anchor.slice(1).map(Number) : null, transform: label.style.transform,
      style: { display: style.display, visibility: style.visibility, colour: style.color, halo: style.textShadow,
        fontSize: style.fontSize, fontFamily: style.fontFamily, fontWeight: style.fontWeight, letterSpacing: style.letterSpacing } };
  });
}

const data = await fixture();
const revision = cwd => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
const report = { studio: revision(root), field: revision(field), fixture: data, sourceSha256: {}, frames: [], parity: [] };
for (const path of ["scripts/vp16.mjs", "src/viewport/Viewport3D.tsx", "src/viewport/forge3dWebViewport.ts",
  "src/viewport/viewportPicking.ts", "src/viewport/viewportState.ts"]) report.sourceSha256[path] = sha256(await readFile(join(root, path)));

const D = "forge3dViewportDiagnostics()";
const S = `${D}.terrainViewport.diagnosticSubmission`;
const projectState = '__TAURI_INTERNALS__.invoke("project_state")';
const viewport = 'document.querySelector(".viewport")';
const layer = 'document.querySelector(".viewport-cartography")';
const raf = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
const labelList = `(${readLabels.toString()})()`;
const features = labels => labels.filter(label => label.className.includes("--feature"));
const annotations = labels => labels.filter(label => label.className.includes("--graticule"));
const visibleNames = labels => labels.filter(label => label.visible).map(label => label.text).sort();

async function seedProject(cdp, role) {
  await cdp.evaluate(`localStorage.setItem("studio.viewport.mapGrid", "0");
    localStorage.setItem("studio.viewport.renderer", ${json(role === "editor" ? "three" : "auto")});
    __TAURI_INTERNALS__.invoke("open_project", { path: ${json(data.original.path)} })
      .then(() => null, error => { throw Error(String(error)); })`);
}

async function replay(cdp, role) {
  const gpu = role === "candidate", studio = role !== "field";
  const runtime = studio ? `${D}.runtime` : "__vp01FieldDiagnostics().runtime";
  const canvas = gpu ? 'document.querySelector(".viewport-canvas--terrain")' : `${runtime}.renderer.domElement`;
  const mesh = `${runtime}?.objects.get(${json(data.terrain)})?.children.find(child => child.userData.elevation)`;
  const ev = expr => cdp.evaluate(expr);
  const wait = expr => until(cdp, expr);
  const textButton = (text, selector) => `[...document.querySelectorAll(${json(selector)})].find(el => el.textContent.trim() === ${json(text)})`;
  const button = async (text, selector = "button") => {
    const query = textButton(text, selector);
    await wait(`(${query}) && !(${query}).disabled`);
    await ev(query + ".click()");
  };
  const row = name => `[...document.querySelectorAll(".layerrow")].find(el => el.querySelector(".layerrow__name").textContent === ${json(name)})`;
  const select = async name => {
    await wait(`!!(${row(name)})`);
    await ev(row(name) + '.querySelector(".layerrow__main").click()');
    await wait(row(name) + '.classList.contains("is-selected")');
  };
  const eye = name => ev(row(name) + '.querySelector(".layerrow__eye").click()');
  const input = async (text, value) => {
    const query = `[...document.querySelectorAll("label.field")].find(el => el.querySelector(".field-label")?.textContent.trim() === ${json(text)})?.querySelector("input")`;
    await wait(`!!(${query})`);
    await ev(`{const el = ${query}; el.focus(); el.select();}`);
    await cdp.send("Input.insertText", { text: String(value) });
    await ev("document.activeElement.blur()");
  };
  let mode = "solid", zScale = 1;
  const terrainReady = () => gpu
    ? wait(`${S}?.terrain?.objectId === ${json(data.terrain)} && ${S}.terrain.zScale === ${zScale} && !${canvas}.hidden`)
    : wait(`!!(${mesh}) && ${mesh}.visible && ${mesh}.parent.visible`);
  const resize = async ([width, height]) => {
    await ev(`void Object.assign(${viewport}.style, { boxSizing: "content-box", flex: "none", width: "${width}px", height: "${height}px" })`);
    const sized = `${canvas}.width === ${width} && ${canvas}.height === ${height}`;
    try { await wait(sized); }
    catch (error) {
      // Allow cold WebView2 profiles extra time to load the pinned runtime.
      if (!gpu || !await ev(`${D}.terrainViewport.holdsRuntimeSlot`)) throw error;
      await wait(sized);
    }
    await terrainReady();
    if (gpu) await wait(`${S}.width === ${width} && ${S}.height === ${height}`);
  };
  const pose = async ({ eye, aim }) => {
    if (studio) {
      const sequence = gpu ? await ev(`${S}?.sequence ?? 0`) : 0;
      await ev(`${D}.setOrbitPose(${json(eye)}, ${json(aim)})`);
      if (gpu) await wait(`${S}?.sequence > ${sequence} && ${S}.terrain?.zScale === ${zScale}`);
    } else await ev(`{const r = ${runtime}; r.camera.position.fromArray(${json(eye)}); r.orbit.target.fromArray(${json(aim)}); r.orbit.update(); r.needsRender = true;}`);
    await ev(raf);
  };
  const setMode = async next => {
    await button(next, '.viewport-toolbar [aria-label="Viewport mode"] button');
    mode = next.toLowerCase();
    await wait(`(async () => (await ${projectState}).project.viewport.mode === ${json(mode)})()`);
    if (mode !== "rendered") await terrainReady();
    await ev(raf);
  };
  const domNames = expected => wait(`${labelList}.filter(l => l.className.includes("--feature")).map(l => l.text).sort().join() === ${json(expected.join())}`);

  async function capture(tag, expected) {
    await ev(raf);
    const camera = studio ? `${D}.readCamera()` : `(() => {const r = ${runtime}; return { eye: r.camera.position.toArray(),
      aim: { orbitTarget: r.orbit.target.toArray() }, up: r.camera.up.toArray(), quaternion: r.camera.quaternion.toArray(),
      fovYDegrees: r.camera.fov, near: r.camera.near, far: r.camera.far };})()`;
    const submission = gpu ? `(${S} ?? null)` : "null";
    const terrainRevision = gpu ? `${S}?.terrain ?? ${D}.frame.terrains.get(${json(data.terrain)})?.request ?? null`
      : `(${mesh})?.geometry.uuid ?? null`;
    const backend = studio ? 'document.querySelector("[data-viewport-backend]").textContent' : json(mode === "rendered" ? "Field native" : "Field WebGL2");
    const snapshot = await ev(`(() => {const v = ${viewport}, rect = v.getBoundingClientRect(); return {
      camera: ${camera}, terrainRevision: ${terrainRevision}, submission: ${submission}, backend: ${backend},
      layerDisplay: getComputedStyle(${layer}).display, labels: ${labelList}, dpr: devicePixelRatio,
      nativeFrameReady: !!document.querySelector(".viewport-rendered img")?.naturalWidth,
      clip: { x: rect.x + v.clientLeft, y: rect.y + v.clientTop, width: v.clientWidth, height: v.clientHeight }
    };})()`);
    const screenshot = `${role}-${tag}.png`;
    await writeFile(join(out, screenshot), await cdp.screenshot(snapshot.clip));
    const item = { role, tag, mode, zScale, screenshot, ...snapshot };
    report.frames.push(item);
    assert.equal(item.dpr, 1);
    if (gpu && mode !== "rendered") {
      assert.match(item.backend, /forge3d-web · WebGPU available/);
      assert.equal(item.submission?.terrain?.objectId, data.terrain);
      assert.equal(item.submission.terrain.resolution, previewSize);
      assert.equal(item.submission.terrain.zScale, item.zScale);
      assert.ok(item.submission.visibleIds.includes(data.terrain));
    }
    if (role === "editor" && mode !== "rendered") assert.match(item.backend, /three\.js · View menu override/);
    if (expected) assert.deepEqual(visibleNames(features(item.labels)), expected, `${role} ${tag}`);
    return item;
  }

  if (!studio) {
    await seedProject(cdp, role);
    await ev("window.vp16Leaving = true");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${instrument})(); (${observeNative})();` });
    await cdp.send("Page.reload", { ignoreCache: true });
  }
  await wait(`!window.vp16Leaving && !!window.${studio ? "forge3dViewportDiagnostics" : "__vp01FieldDiagnostics"}`);
  await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click()`);
  await resize(size);
  await button("Cartography", '[role="tab"]');
  await domNames(initialNames);
  if (gpu) {
    report.webgl = await ev('__vp01Contexts.filter(context => context.requested.includes("webgl"))');
    assert.ok(report.webgl.length && report.webgl.every(context => context.result === null), "Studio attempted only blocked WebGL contexts");
    assert.equal(await ev(`${runtime} === null`), true);
  } else {
    assert.equal(await ev(`${runtime}.renderer.getContext().constructor.name`), "WebGL2RenderingContext");
    assert.equal(await ev(`${mesh}.geometry.getAttribute("position").count`), previewSize ** 2);
  }

  async function poses(suffix = "") {
    for (const next of ["Solid", "Material"]) {
      await setMode(next);
      await pose(low);
      await capture(`${mode}-low${suffix}`, ["Near slope"]);
      await pose(high);
      await capture(`${mode}-high${suffix}`, initialNames);
    }
  }
  await poses();
  if (role === "editor") return;

  const oldGrid = gpu ? null : await ev(`${mesh}.geometry.uuid`);
  await select("Relief");
  await input("Vertical scale", 1.6);
  zScale = 1.6;
  await wait(`(async () => (await ${projectState}).project.scene.objects.find(o => o.id === ${json(data.terrain)}).kind.zScale === ${zScale})()`);
  if (!gpu) await wait(`${mesh} && ${mesh}.geometry.uuid !== ${json(oldGrid)}`);
  await terrainReady();
  await domNames(initialNames);
  await poses("-exaggerated");

  await resize([676, 480]);
  await capture("resized", initialNames);
  await resize(size);
  const reflectedAim = high.eye.map((value, index) => 2 * value - high.aim[index]);
  await pose({ eye: high.eye, aim: reflectedAim });
  await capture("behind-eye", []);

  // Independent anchor calculation at a vertex of the common preview grid.
  const preview = await ev(`__TAURI_INTERNALS__.invoke("terrain_preview", { path: ${json(data.dem)}, resolution: ${previewSize} })`);
  const [w, h] = preview.spanXz;
  const metric = preview.spanMetresPerUnit ?? 1;
  const scale = 12 / (Math.max(w, h) * metric);
  const { col, row: v } = points[0];
  const center = (previewSize - 1) / 2;
  const [x, y, z] = [(col - center) / (previewSize - 1) * w * metric * scale,
    (preview.heights[v * previewSize + col] - preview.minElevation) * zScale * scale + .02,
    (v - center) / (previewSize - 1) * h * metric * scale];
  const frontal = async (eyeX, eyeY, distance) => pose({ eye: [eyeX, eyeY, z + distance], aim: [eyeX, eyeY, z + distance - 1] });
  const focal = size[1] / (2 * Math.tan(Math.PI / 8));
  for (const [tag, distance, offsetX, offsetY, shown] of [
    ["near-plane-inside", .04, 0, 0, false], ["near-plane-outside", .06, 0, 0, true],
    ["horizontal-margin-inside", 8, -79 - size[0] / 2, 0, true],
    ["horizontal-margin-outside", 8, -81 - size[0] / 2, 0, false],
    ["vertical-margin-inside", 8, 0, 39 + size[1] / 2, true],
    ["vertical-margin-outside", 8, 0, 41 + size[1] / 2, false],
  ]) {
    await frontal(x - offsetX * distance / focal, y + offsetY * distance / focal, distance);
    const frame = await capture(tag);
    const near = features(frame.labels).find(label => label.text === "Near slope");
    assert.equal(near?.visible, shown, `${role} ${tag}`);
    if (shown) assert.ok(Math.hypot(near.anchorPixel[0] - (size[0] / 2 + offsetX),
      near.anchorPixel[1] - (size[1] / 2 + offsetY)) <= 1, `${role} ${tag} anchor`);
  }

  await pose(high);
  await select("Slope names");
  await input("Label size (px)", 18);
  await wait(`${labelList}.some(l => l.text === "Near slope" && l.style.fontSize === "18px")`);
  await input("G", .8);
  await wait(`${labelList}.some(l => l.text === "Near slope" && l.style.colour === "rgb(38, 204, 77)")`);
  await input("Label field", "alternate");
  await domNames(["Far edited", "Near edited"]);
  const edited = await capture("style-and-field-edit", ["Far edited", "Near edited"]);
  for (const label of features(edited.labels)) {
    assert.equal(label.style.fontSize, "18px");
    assert.match(label.style.halo, /rgba\(0, 0, 0, 0\.85\)/);
  }
  await eye("Slope names");
  await domNames([]);
  await capture("label-layer-hidden", []);
  await eye("Slope names");
  await domNames(["Far edited", "Near edited"]);
  await capture("label-layer-restored", ["Far edited", "Near edited"]);

  await select("Coordinate grid");
  await eye("Coordinate grid");
  await wait(`${labelList}.some(l => l.className.includes("--graticule") && l.visible)`);
  const gridHigh = await capture("graticule-high", ["Far edited", "Near edited"]);
  assert.ok(annotations(gridHigh.labels).some(l => l.visible && l.className.includes("--meridian")));
  assert.ok(annotations(gridHigh.labels).some(l => l.visible && l.className.includes("--parallel")));
  assert.equal(annotations(gridHigh.labels).find(l => l.text === "46.05 degN")?.visible, true);
  assert.ok(annotations(gridHigh.labels).every(l => l.style.fontSize === "12px"));
  await pose({ eye: [0, 2.2, 14], aim: low.aim });
  const gridLow = await capture("graticule-low", ["Near edited"]);
  assert.equal(annotations(gridLow.labels).find(l => l.text === "46.05 degN")?.visible, false);
  assert.ok(annotations(gridLow.labels).some(l => l.visible));
  await ev('[...document.querySelectorAll("label")].find(el => el.textContent.trim() === "Coordinate annotations").querySelector("input").click()');
  await wait(`!${labelList}.some(l => l.className.includes("--graticule"))`);
  await domNames(["Far edited", "Near edited"]);
  await capture("graticule-annotations-off", ["Near edited"]);
  await eye("Coordinate grid");
  await wait(`(async () => !(await ${projectState}).project.cartography.find(l => l.name === "Coordinate grid").visible)()`);
  await pose(high);

  await setMode("Rendered");
  if (gpu) {
    await wait('document.querySelector(".viewport-rendered img")?.complete && document.querySelector(".viewport-rendered img").naturalWidth > 0');
  } else {
    await wait(`!!document.querySelector(".viewport-rendered") && getComputedStyle(${layer}).display === "none"`);
  }
  const rendered = await capture("native-rendered", []);
  assert.equal(rendered.layerDisplay, "none");
  assert.equal(rendered.submission, null);
  if (!gpu) return;
  assert.match(rendered.backend, /native · Rendered mode/);

  async function still(name) {
    const path = join(out, name + ".png");
    await ev(`probe.path = ${json(path)}; delete vp16.replies.render_still`);
    await button("Render", ".topbar__actions button");
    await wait("vp16.replies.render_still");
    const reply = await ev("vp16.replies.render_still");
    assert.equal(reply.ok, true, reply.error);
    assert.equal(reply.renderPath, "mapscene");
    const pixels = decodePng(await readFile(path));
    assert.deepEqual([pixels.width, pixels.height], [480, 360]);
    const { camera } = JSON.parse(await readFile(join(out, name + ".json")));
    return { camera, path, pixels: pixels.data };
  }
  const on = await still("native-labels-on");
  await eye("Slope names");
  await wait(`!${labelList}.some(l => l.className.includes("--feature"))`);
  const off = await still("native-labels-off");
  assert.deepEqual(on.camera, off.camera);
  let changed = 0;
  for (let i = 0; i < on.pixels.length; i += 4) {
    if ([0, 1, 2].some(channel => on.pixels[i + channel] !== off.pixels[i + channel])) changed++;
  }
  assert.ok(changed > 100, `Native label composite changed only ${changed} pixels`);
  report.nativeExport = { on: on.path, off: off.path, camera: on.camera, changedPixels: changed };

  await setMode("Solid");
  await pose(high);
  await select("Slope names");
  await eye("Slope names");
  await domNames(["Far edited", "Near edited"]);
  await ev(`vp16.holdVector = ${json(data.original.vectorPath)};
    vp16.hold = new Promise(resolve => { vp16.release = resolve; }); void 0`);
  await input("Label field", "name");
  await wait("vp16.held");
  await ev(`probe.path = ${json(data.replacement.path)}; delete vp16.replies.open_project`);
  await button("File", ".menu__button");
  const open = '[...document.querySelectorAll("[role=menuitem]")].find(el => el.textContent.includes("Open…"))';
  await wait(`(${open}) && !(${open}).disabled`);
  await ev(open + ".click()");
  await wait("vp16.replies.open_project");
  assert.equal(await ev("vp16.replies.open_project.ok"), true);
  zScale = 1;
  await terrainReady();
  const place = point => point.map((value, i) => value * data.placement.scale + data.placement.translation[i]);
  const placedPose = ({ eye, aim }) => pose({ eye: place(eye), aim: place(aim) });
  await placedPose(low);
  await domNames(["New far", "New near"]);
  await ev("vp16.release(); vp16.hold = null");
  await capture("project-replaced-low", ["New near"]);
  await placedPose(high);
  const replaced = await capture("project-replaced-high", ["New far", "New near"]);
  assert.deepEqual(replaced.submission.placement.translation, data.placement.translation);
  assert.equal(replaced.submission.placement.objectScale, data.placement.scale);
  const baseline = report.frames.find(frame => frame.role === role && frame.tag === "solid-high");
  for (const point of points) {
    const previous = baseline.labels.find(label => label.text === point.name).anchorPixel;
    const current = replaced.labels.find(label => label.text === point.replacement).anchorPixel;
    assert.ok(Math.hypot(previous[0] - current[0], previous[1] - current[1]) <= 1, point.name + " with terrain placement");
  }
}

try {
  for (const role of ["candidate", "field", "editor"]) {
    console.log("VP-16 running", role);
    await desktop({ root, field, out, values: {}, report, role, direct: true,
      beforeStudio: async cdp => {
        if (role === "candidate") {
          await cdp.evaluate(`(${observeContexts})(false, "document")`);
        }
        await cdp.evaluate(`(${instrument})(); (${observeNative})();`);
        await seedProject(cdp, role);
      } }, cdp => replay(cdp, role));
  }
  for (const reference of report.frames.filter(frame => frame.role === "field")) {
    const candidate = report.frames.find(frame => frame.role === "candidate" && frame.tag === reference.tag);
    assert.deepEqual(visibleNames(candidate.labels), visibleNames(reference.labels), reference.tag + " visibility");
    if (reference.mode === "rendered") continue;
    assert.equal(candidate.labels.length, reference.labels.length, reference.tag);
    for (const [index, label] of reference.labels.entries()) {
      const other = candidate.labels[index];
      // Graticule and feature labels can be appended in a different stack order.
      const matching = other.text === label.text ? other : candidate.labels.find(l => l.text === label.text);
      assert.ok(matching, reference.tag + " " + label.text);
      assert.deepEqual(matching.style, label.style, reference.tag + " " + label.text + " style");
      if (!label.visible) continue;
      const delta = Math.hypot(...label.anchorPixel.map((value, i) => value - matching.anchorPixel[i]));
      report.parity.push({ tag: reference.tag, label: label.text, field: label.anchorPixel, studio: matching.anchorPixel, delta });
      assert.ok(delta <= 1, `${reference.tag} ${label.text} differs by ${delta} CSS pixels`);
    }
  }
  report.passed = true;
  console.log("VP-16 passed", out);
} catch (error) {
  report.error = error.stack ?? String(error);
  throw error;
} finally {
  await writeFile(join(out, "results.json"), json(report, null, 2) + "\n");
}
