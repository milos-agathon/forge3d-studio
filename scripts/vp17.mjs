import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decodePng } from "../node_modules/@forge3d/web/dist/png-decode.js";
import "./prepare-viewport-runtime.mjs";
import { desktop, fieldCheckout, until } from "./viewport-desktop.mjs";
import { FIELD_REVISION } from "./vp01/fixture.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { instrument } from "./vp07-page.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: { out: { type: "string" }, field: { type: "string" },
  shell: { type: "string" }, "field-shell": { type: "string" }, fixture: { type: "string" } } });
const fixtureNames = ["empty", "bryce", "survey-feet", "survey-feet-clipping", "unknown-scale", "graticule-control"];
if (values.fixture) assert.ok(fixtureNames.includes(values.fixture), `Unknown fixture ${values.fixture}`);
const selectedFixtures = values.fixture === "survey-feet" ? ["survey-feet", "survey-feet-clipping"]
  : values.fixture ? [values.fixture] : fixtureNames;
const field = fieldCheckout(root, values.field);
const evidence = join(root, "output/playwright");
await mkdir(evidence, { recursive: true });
const out = values.out ? resolve(values.out) : await mkdtemp(join(evidence, "vp17-"));
await mkdir(out, { recursive: true });
const scratch = join(root, ".preview");
await mkdir(scratch, { recursive: true });
const profiles = await mkdtemp(join(scratch, "vp17-webviews-"));
console.log("VP-17 evidence", out);
process.env.PYTHONDONTWRITEBYTECODE = "1";
process.env.FORGE3D_STUDIO_PYTHON ??= execFileSync("python", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();

const j = JSON.stringify;
const report = { base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  field: FIELD_REVISION, sourceSha256: {}, fixtures: {}, frames: [], pixels: [], rulers: [], ticks: [], native: {} };
for (const path of ["scripts/vp17.mjs", "src/viewport/Viewport3D.tsx", "src/viewport/forge3dWebViewport.ts",
  "src/viewport/viewportState.ts", "src/viewport/mapGrid.ts", "src/viewport/mapGridLabels.ts", "src/viewport/mapGridLayer.ts",
  "src/viewport/viewportGrid.ts", "src/viewport/viewportGrid.wgsl"]) {
  report.sourceSha256[path] = sha256(await readFile(join(root, path)));
}

const size = [800, 640];
const se = [9.5, 9.5, 11];
const pivot = [0, 0.6, 0];
const emptyGrid = { kind: "modelling", size: 20, divisions: 40 };
const bryceGrid = { interval: 1000, projected: true, eastings: [397000, 398000, 399000],
  northings: [4165000, 4164000, 4163000, 4162000] };
const feetGrid = { interval: 200, projected: false, eastings: [200, 400, 600, 800, 1000],
  northings: [1000, 800, 600, 400, 200] };

async function fixtures() {
  const dir = join(out, "fixtures");
  await mkdir(dir);
  const bryce = resolve(root, "assets/tif/Bryce_Canyon_1024.tif");
  execFileSync(process.env.FORGE3D_STUDIO_PYTHON, ["-c", `
from pathlib import Path
import sys, numpy as np, rasterio
from rasterio.enums import Resampling
from rasterio.transform import Affine
from rasterio.transform import from_origin
root = Path(sys.argv[1])
r, c = np.indices((96, 128))
heights = (125 + .2*r + .1*c + 40*np.exp(-((r-35)**2+(c-72)**2)/550)).astype('float32')
for name, crs in [('survey-feet', 'EPSG:2229'), ('survey-feet-clipping', 'EPSG:2229'), ('unknown-scale', None)]:
    transform = from_origin(6300000, 1900000, 4000/128, 3800/96) if crs else from_origin(0, 96, 1, 1)
    # Keep the original survey-foot edge relief. Retain the old level-edge
    # raster only as a control for the narrow Material clipping regression.
    data = np.where((r < 4) | (r >= 92) | (c < 4) | (c >= 124), 125., heights) if name.endswith('-clipping') else heights
    with rasterio.open(root/(name+'.tif'), 'w', driver='GTiff', width=128, height=96, count=1,
                       dtype=heights.dtype, crs=crs, transform=transform) as dst:
        dst.write(data, 1)
# The engine's degree graticule supports WGS84 UTM, while the Bryce sample
# uses NAD83 UTM. Use a reduced copy with the same planar extent for the
# graticule and native render controls.
with rasterio.open(sys.argv[2]) as source:
    size = 128
    transform = source.transform * Affine.scale(source.width/size, source.height/size)
    profile = dict(source.profile, crs='EPSG:32612', width=size, height=size, transform=transform)
    with rasterio.open(root/'graticule-control.tif', 'w', **profile) as dst:
        dst.write(source.read(out_shape=(source.count, size, size), resampling=Resampling.bilinear))
`, dir, bryce]);
  const source = JSON.parse(await readFile(join(root, "samples/bryce-terrain.studio3d"), "utf8"));
  for (const name of selectedFixtures) {
    const project = structuredClone(source);
    project.id = randomUUID();
    project.name = "VP-17 " + name;
    project.selection = [];
    project.cartography = [];
    project.viewport = { mode: "solid", gridVisible: true, hillshade: false };
    Object.assign(project.render, { width: 640, height: 360, environment: null, shadows: false, sunVisibility: false, iblIntensity: 0 });
    const dem = project.scene.objects.find(o => o.kind.type === "terrain");
    const asset = project.assets.find(a => a.id === dem.kind.asset);
    project.scene.objects = name === "empty" ? [] : [dem];
    project.scene.activeCamera = null;
    project.assets = name === "empty" ? [] : [asset];
    delete dem.kind.overlay;
    const surveyFeet = name.startsWith("survey-feet");
    const translation = surveyFeet ? [18, 2, 18] : [0, 0, 0];
    const scale = surveyFeet ? 1.25 : 1;
    dem.transform.translation = { x: translation[0], y: translation[1], z: translation[2] };
    dem.transform.scale = { x: scale, y: scale, z: scale };
    const units = name === "bryce" || name === "graticule-control" ? 1 : surveyFeet ? 1200 / 3937 : null;
    if (name === "bryce") {
      asset.path = bryce;
      const camera = structuredClone(source.scene.objects.find(o => o.kind.type === "camera"));
      camera.visible = false;
      project.scene.objects.push(camera);
      project.scene.activeCamera = camera.id;
      project.cartography = [{ id: randomUUID(), name: "16:9 Plate", type: "plate", title: "Bryce", caption: "", visible: false,
        northArrow: true, scaleBar: true, legend: true }];
    } else if (name === "graticule-control") {
      asset.path = join(dir, "graticule-control.tif");
      asset.name = "graticule-control.tif";
      dem.kind.dimensions = [128, 128];
      const camera = structuredClone(source.scene.objects.find(o => o.kind.type === "camera"));
      camera.visible = false;
      project.scene.objects.push(camera);
      project.scene.activeCamera = camera.id;
      project.cartography = [{ id: randomUUID(), name: "VP-14 Graticule", type: "graticule", visible: false,
        intervalDeg: 0.05, widthPx: 3, colour: [1, 0.2, 0.07, 0.8], labels: true }];
    } else if (name !== "empty") {
      asset.path = join(dir, name + ".tif");
      asset.name = name + ".tif";
      const metric = units !== null;
      Object.assign(dem.kind, { dimensions: [128, 96], worldSpanXz: metric ? [4000, 3800] : [128, 96],
        worldOriginXz: metric ? [6300000, -1900000] : [0, 0], spanMetresPerUnit: units,
        elevationRange: [125, 185], zScale: metric ? 3 : 1 });
    }
    if (name !== "empty") asset.byteSize = (await stat(asset.path)).size;
    const demSha256 = name === "empty" ? null : sha256(await readFile(asset.path));
    const path = join(dir, name + ".studio3d");
    await writeFile(path, j(project, null, 2));
    report.fixtures[name] = { path, id: project.id, terrain: name === "empty" ? null : dem.id,
      demSha256, translation, scale, units };
  }
}

// Record grid draws only when their command buffer reaches the viewport device's queue.
function observePage(gpu) {
  window.vp17 = { submits: [], gpuErrors: [], native: {}, gridOverride: null, gridEdits: [] };
  const observed = window.vp17;
  if (gpu) {
    const byEncoder = new WeakMap(), byPass = new WeakMap(), byBuffer = new WeakMap(), devices = new WeakSet();
    const configure = GPUCanvasContext.prototype.configure;
    GPUCanvasContext.prototype.configure = function (config) {
      if (this.canvas.classList?.contains("viewport-canvas--terrain") && !devices.has(config.device)) {
        devices.add(config.device);
        config.device.addEventListener("uncapturederror", event => observed.gpuErrors.push(event.error.message));
      }
      return configure.apply(this, arguments);
    };
    const begin = GPUCommandEncoder.prototype.beginRenderPass;
    GPUCommandEncoder.prototype.beginRenderPass = function (desc) {
      const pass = begin.apply(this, arguments);
      if (["Studio modelling grid", "Studio map grid"].includes(desc.label)) {
        const row = { pass: desc.label, readOnlyDepth: desc.depthStencilAttachment?.depthReadOnly === true, draws: [] };
        if (!byEncoder.has(this)) byEncoder.set(this, []);
        byEncoder.get(this).push(row);
        byPass.set(pass, row);
      }
      return pass;
    };
    const draw = GPURenderPassEncoder.prototype.draw;
    GPURenderPassEncoder.prototype.draw = function (...args) {
      byPass.get(this)?.draws.push(args);
      return draw.apply(this, args);
    };
    const finish = GPUCommandEncoder.prototype.finish;
    GPUCommandEncoder.prototype.finish = function () {
      const buffer = finish.apply(this, arguments);
      byBuffer.set(buffer, byEncoder.get(this));
      return buffer;
    };
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function (buffers) {
      const result = submit.apply(this, arguments);
      for (const buffer of buffers) observed.submits.push(...byBuffer.get(buffer) ?? []);
      return result;
    };
  }
  const fetch = window.fetch;
  window.fetch = async function (resource, init) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.hostname !== "ipc.localhost") return fetch.call(this, resource, init);
    const command = url.pathname.slice(1);
    if (command === "apply_command" && observed.gridOverride !== null) {
      const body = JSON.parse(init.body);
      if (body.command.type === "setViewport") {
        body.command.viewport.gridVisible = observed.gridOverride;
        observed.gridEdits.push(body.command.viewport);
        observed.gridOverride = null;
        init = { ...init, body: JSON.stringify(body) };
      }
    }
    const response = await fetch.call(this, resource, init);
    if (command === "render_frame" || command === "render_still") {
      const body = await response.clone().json();
      observed.native[command] = { ok: response.headers.get("Tauri-Response") === "ok", error: typeof body === "string" ? body : null,
        width: body?.width, height: body?.height, renderPath: body?.renderPath };
    }
    return response;
  };
}

function readPage(runtime, projectTicks = false) {
  const viewport = document.querySelector(".viewport");
  const box = viewport.getBoundingClientRect();
  const clip = { x: box.x + viewport.clientLeft, y: box.y + viewport.clientTop, width: viewport.clientWidth, height: viewport.clientHeight };
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  const labels = [...viewport.querySelectorAll(".map-grid-label")].filter(visible).map(el => {
    const anchor = el.style.transform.match(/^translate3d\(([-.\d]+)px, ([-.\d]+)px,/).slice(1).map(Number);
    const r = el.getBoundingClientRect();
    return { text: el.textContent, axis: el.classList.contains("map-grid-label--easting") ? "E" : "N", anchor,
      rect: [r.x - clip.x, r.y - clip.y, r.width, r.height] };
  });
  const plate = viewport.querySelector(".viewport-plate-frame")?.getBoundingClientRect();
  const model = runtime?.grid;
  const mesh = runtime && [...runtime.objects.values()].flatMap(group => group.children).find(child => child.userData.elevation);
  const drape = mesh?.children.find(child => child.userData.mapGrid);
  const allText = [...viewport.querySelectorAll(".map-grid-label")].map(label => label.textContent);
  let first = 0;
  const edges = drape?.children.flatMap(line => {
    const p = line.geometry.attributes.position;
    const ticks = p.count / 2;
    const text = allText.slice(first, first + ticks);
    first += ticks;
    if (!line.visible || !ticks) return [];
    const edge = p.getX(1) > p.getX(0) ? "east" : p.getX(1) < p.getX(0) ? "west" : p.getZ(1) > p.getZ(0) ? "south" : "north";
    let segments;
    if (projectTicks) {
      const point = runtime.camera.position.clone();
      const project = i => {
        line.localToWorld(point.fromBufferAttribute(p, i)).project(runtime.camera);
        return [(point.x * 0.5 + 0.5) * clip.width, (0.5 - point.y * 0.5) * clip.height];
      };
      segments = text.map((label, i) => ({ label, base: project(2 * i), tip: project(2 * i + 1) }));
    }
    return [{ edge, ticks, text, segments }];
  });
  const grid = viewport.querySelector(".map-grid-toggle");
  return { clip, dpr: devicePixelRatio, labels, gridButton: grid && { text: grid.innerText, on: grid.getAttribute("aria-pressed") === "true" },
    compass: viewport.querySelector(".north-arrow__readout")?.innerText ?? null,
    axes: viewport.querySelectorAll(".axis-gizmo__axis").length,
    plate: plate ? [plate.x - clip.x, plate.y - clip.y, plate.width, plate.height] : null,
    graticule: [...viewport.querySelectorAll(".cartography-label--graticule")].filter(visible).map(el => el.textContent).sort(),
    editorGrid: model ? { visible: model.visible, vertices: model.geometry.attributes.position.count } : null,
    editorMap: drape ? { visible: drape.visible, edges } : null };
}

const modelSignature = ({ kind, size, divisions }) => ({ kind, size, divisions });
const gridSignature = ({ interval, projected, eastings, northings }) => ({ interval, projected,
  eastings: eastings.map(line => line.value), northings: northings.map(line => line.value) });
const pixelCount = (a, b, tolerance = 0) => {
  assert.deepEqual([a.width, a.height], [b.width, b.height]);
  let different = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if ([0, 1, 2, 3].some(channel => Math.abs(a.data[i + channel] - b.data[i + channel]) > tolerance)) different++;
  }
  return different;
};

// Trace the Field line in the grid-on/off canvas diff. Sampling inside the
// tick as well as at the tip rejects a stray changed pixel near the endpoint.
function paintedTick({ base, tip }, on, off) {
  const [dx, dy] = tip.map((v, i) => v - base[i]);
  const length = Math.hypot(dx, dy);
  if (length < 6 || ![base, tip].every(([x, y]) => x >= 3 && y >= 3 && x < on.width - 3 && y < on.height - 3)) return;
  const u = dx / length, v = dy / length;
  const lastPixel = ([x, y]) => {
    let farthest = -Infinity, pixel;
    for (let py = Math.floor(y) - 2; py <= Math.floor(y) + 2; py++) {
      for (let px = Math.floor(x) - 2; px <= Math.floor(x) + 2; px++) {
        const rx = px + 0.5 - x, ry = py + 0.5 - y;
        const along = rx * u + ry * v;
        if (along <= farthest || along < -2 || along > 1.25 || Math.abs(ry * u - rx * v) > 1.25) continue;
        const i = 4 * (py * on.width + px);
        if ([0, 1, 2, 3].some(c => Math.abs(on.data[i + c] - off.data[i + c]) > 12)) {
          farthest = along;
          pixel = [px, py];
        }
      }
    }
    return pixel;
  };
  const middle = lastPixel(base.map((x, i) => (x + tip[i]) / 2));
  const end = lastPixel(tip);
  return middle && end ? { middle, tip: end } : undefined;
}

function compareTickPixels(role, tag, on, off) {
  if (role === "field") {
    const ticks = on.row.editorMap.edges.flatMap(({ edge, segments }) => segments.flatMap(guide => {
      const field = paintedTick(guide, on.image, off.image);
      return field ? [{ tag, edge, guide, field, comparisons: [] }] : [];
    }));
    assert.ok(ticks.some(tick => tick.edge === "south" && tick.guide.label === "1\u202f000 m"), `${tag} must show Field's 1,000 m easting tick`);
    assert.ok(ticks.some(tick => tick.edge === "east"), `${tag} must show an east-edge tick`);
    report.ticks.push(...ticks);
    return;
  }
  const ticks = report.ticks.filter(tick => tick.tag === tag);
  assert.ok(ticks.length, `${tag} needs Field tick measurements`);
  for (const tick of ticks) {
    const studio = paintedTick(tick.guide, on.image, off.image);
    const error = studio && Math.hypot(...studio.tip.map((p, i) => p - tick.field.tip[i]));
    const description = `${role} ${tag} ${tick.edge} ${tick.guide.label} tick`;
    tick.comparisons.push({ role, studio: studio ?? null, error: error ?? null });
    assert.ok(studio, `${description} missing at Field's painted tick tip ${tick.field.tip}`);
    // WebGL antialiases the line. WebGPU can end in a neighboring pixel.
    assert.ok(error <= 2, `${description} ${error} CSS px from Field`);
  }
}

async function replay(cdp, role) {
  const gpu = role === "candidate", studio = role !== "field";
  const ev = expr => cdp.evaluate(expr);
  const wait = expr => until(cdp, expr);
  const runtime = studio ? "forge3dViewportDiagnostics().runtime" : "__vp01FieldDiagnostics().runtime";
  const diag = "forge3dViewportDiagnostics()";
  const S = `${diag}.terrainViewport.diagnosticSubmission`;
  const state = '__TAURI_INTERNALS__.invoke("project_state")';
  const backend = 'document.querySelector("[data-viewport-backend]")?.textContent';
  const canvas = gpu ? 'document.querySelector(".viewport-canvas--terrain")' : `${runtime}.renderer.domElement`;
  const editorMesh = id => `${runtime}.objects.get(${j(id)})?.children.find(el => el.userData.elevation)`;
  const flags = `(${readPage})(${runtime})`;
  const raf = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
  const install = `(${instrument})(); (${observePage})(${gpu});`;
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: install });
  await wait(`!!document.querySelector('.menu__button')`);

  let current, mode, width, height;
  let lastSubmit = 0;
  const visibleTerrain = id => gpu ? `${S}?.terrain?.objectId === ${j(id)}` : `!!(${editorMesh(id)}) && (${editorMesh(id)}).parent.visible`;
  const frameReady = (id = current.terrain) => gpu ? `${S}?.projectId === ${j(current.id)} && !${canvas}.hidden &&
    (${id ? visibleTerrain(id) : `!${S}.terrain`}) && ${S}.width === ${width} && ${S}.height === ${height}`
    : `${canvas}.width === ${width} && ${canvas}.height === ${height} && (${id ? visibleTerrain(id) : "true"})`;
  const button = async (label, selector = "button") => {
    const target = `[...document.querySelectorAll(${j(selector)})].find(el => el.textContent.trim() === ${j(label)})`;
    await wait(`!!(${target}) && !(${target}).disabled`);
    await ev(`${target}.click()`);
  };
  const resize = async ([w, h]) => {
    [width, height] = [w, h];
    await ev(`void Object.assign(document.querySelector('.viewport').style, { boxSizing:'content-box', flex:'none', width:${j(w + "px")}, height:${j(h + "px")} })`);
    await wait(frameReady());
    await ev(raf);
  };
  const open = async (name, dimensions = size) => {
    current = report.fixtures[name];
    mode = "solid";
    console.log("VP-17", role, name);
    const id = await ev(`localStorage.setItem('studio.viewport.mapGrid', '1'); ${studio ?
      `localStorage.setItem('studio.viewport.renderer', ${j(gpu ? "auto" : "three")});` : ""}
      __TAURI_INTERNALS__.invoke('open_project', { path: ${j(current.path)} }).then(s => s.project.id, error => { throw Error(String(error)); })`);
    assert.equal(id, current.id);
    await ev("window.vp17Leaving = true");
    await cdp.send("Page.reload", { ignoreCache: true });
    await wait(`!window.vp17Leaving && !!window.vp17 && !!window.${studio ? "forge3dViewportDiagnostics" : "__vp01FieldDiagnostics"} && document.readyState === 'complete'`);
    await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click()`);
    lastSubmit = 0;
    await resize(dimensions);
    if (gpu) {
      assert.equal(await ev('document.createElement("canvas").getContext("webgl2") === null && !' + diag + '.runtime'), true);
      const requests = await ev(`window.__vp01Contexts.filter(c => c.requested.includes("webgl"))`);
      assert.ok(requests.length && requests.every(context => context.result === null));
      report.contexts = requests;
    }
  };
  const setMode = async (next, gridVisible) => {
    mode = next.toLowerCase();
    const sequence = gpu ? await ev(`${S}?.sequence ?? 0`) : 0;
    if (gridVisible !== undefined) await ev(`vp17.gridOverride = ${gridVisible}`);
    await button(next, '[aria-label="Viewport mode"] button');
    await wait(`(async () => { const { viewport } = (await ${state}).project;
      return viewport.mode === ${j(mode)} ${gridVisible === undefined ? "" : `&& viewport.gridVisible === ${gridVisible}`}; })()`);
    if (mode !== "rendered") await wait(gpu ? `(${frameReady()}) && ${S}.sequence > ${sequence}` : frameReady());
    await ev(raf);
  };
  const place = point => point.map((value, i) => value * current.scale + current.translation[i]);
  const pose = async (eye, target = pivot) => {
    const sequence = gpu ? await ev(`${S}?.sequence ?? 0`) : 0;
    if (studio) await ev(`${diag}.setOrbitPose(${j(place(eye))}, ${j(place(target))})`);
    else await ev(`{const r = ${runtime}; r.camera.position.fromArray(${j(place(eye))}); r.orbit.target.fromArray(${j(place(target))}); r.orbit.update(); r.needsRender = true;}`);
    if (gpu) await wait(`${S}?.sequence > ${sequence}`);
    await ev(raf);
  };
  const camera = () => ev(gpu ? `(() => {const s = ${S}; return {
    eye:s.camera.position.map((v,i)=>v*s.placement.scale+s.placement.translation[i]),
    target:s.camera.target.map((v,i)=>v*s.placement.scale+s.placement.translation[i])};})()`
    : `({ eye:${runtime}.camera.position.toArray(), target:${runtime}.orbit.target.toArray() })`);
  const orbitNorthwest = async () => {
    const { clip } = await ev(flags);
    const x = clip.x + clip.width * .2, y = clip.y + clip.height * .44;
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + clip.height / 2, y, button: "left", buttons: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x + clip.height / 2, y, button: "left", buttons: 0, clickCount: 1 });
    const expected = place([-se[0], se[1], -se[2]]);
    const position = gpu ? `(${S}?.camera.position.map((v,i)=>v*${S}.placement.scale+${S}.placement.translation[i]))` : `${runtime}.camera.position.toArray()`;
    await wait(`${position}?.every((v,i)=>Math.abs(v-${j(expected)}[i])<0.001)`);
    // Let both controllers finish rendering their last damping steps.
    await ev("new Promise(resolve => { let n = 30; const tick = () => --n ? requestAnimationFrame(tick) : resolve(); requestAnimationFrame(tick); })");
  };
  const toggleMap = async on => {
    const s = gpu ? await ev(`${S}.sequence`) : 0;
    await wait(`!!document.querySelector('.map-grid-toggle')`);
    const pressed = await ev(`document.querySelector('.map-grid-toggle').getAttribute('aria-pressed') === 'true'`);
    assert.notEqual(pressed, on);
    await ev(`document.querySelector('.map-grid-toggle').click()`);
    await wait(`localStorage.getItem('studio.viewport.mapGrid') === ${j(on ? "1" : "0")} &&
      document.querySelector('.map-grid-toggle').getAttribute('aria-pressed') === ${j(String(on))}`);
    if (gpu) await wait(`${S}?.sequence > ${s} && (${on ? `${S}.grid?.kind === 'map'` : `!${S}.grid`})`);
    await ev(raf);
  };
  const eyeLayer = async name => {
    const row = `[...document.querySelectorAll('.layerrow')].find(row => row.querySelector('.layerrow__name')?.textContent === ${j(name)})`;
    await wait(`!!(${row})`);
    await ev(`${row}.querySelector('.layerrow__eye').click()`);
  };
  const capture = async (tag, { grid, edges, bitmap = false, projectTicks = false } = {}) => {
    await ev(raf);
    const snapshot = await ev(projectTicks ? `(${readPage})(${runtime}, true)` : flags);
    const submission = gpu && mode !== "rendered" ? await ev(S) : null;
    const submitted = gpu ? await ev(`vp17.submits.slice(${lastSubmit})`) : [];
    lastSubmit += submitted.length;
    const screenshot = `${role}-${tag}.png`;
    await writeFile(join(out, screenshot), await cdp.screenshot(snapshot.clip));
    const row = { role, tag, mode, screenshot, ...snapshot, camera: mode === "rendered" ? null : await camera(), submission, submitted };
    report.frames.push(row);
    assert.equal(snapshot.dpr, 1);
    assert.deepEqual([snapshot.clip.width, snapshot.clip.height], [width, height]);
    if (gpu && mode !== "rendered") {
      assert.match(await ev(backend), /forge3d-web · WebGPU available/);
      assert.deepEqual([submission.width, submission.height], [width, height]);
      assert.equal(submission.grid?.kind, grid);
      if (grid) {
        const pass = submitted.at(-1);
        assert.ok(pass?.readOnlyDepth, tag + " needs a depth-tested queue submission");
        if (grid === "modelling") {
          assert.deepEqual(modelSignature(submission.grid), emptyGrid);
          assert.deepEqual(pass.draws, [[164]]);
        } else {
          assert.deepEqual(gridSignature(submission.grid), current.units === 1 ? bryceGrid : feetGrid);
          assert.deepEqual(submission.grid.edges, edges);
          assert.equal(submission.grid.terrainId, current.terrain);
          assert.equal(pass.draws[0][0], 6 * (submission.terrain.resolution - 1) ** 2);
          assert.deepEqual(pass.draws.slice(1).map(draw => draw[0]), current.units === 1 ? [6, 8] : [10, 10]);
        }
      }
      assert.deepEqual(await ev("vp17.gpuErrors"), [], tag);
    } else if (mode !== "rendered") {
      assert.equal(snapshot.editorGrid.visible, grid === "modelling");
      if (grid === "modelling") assert.equal(snapshot.editorGrid.vertices, 164);
      if (grid === "map") {
        assert.equal(snapshot.editorMap?.visible, true);
        assert.deepEqual(snapshot.editorMap.edges.map(item => item.edge).sort(), [...edges].sort());
      }
      if (role === "editor") assert.match(await ev(backend), /three\.js · View menu override/);
    }
    if (grid === "map") {
      assert.ok(snapshot.labels.length > 0);
      for (const { rect: [x, y, w, h] } of snapshot.labels) assert.ok(x >= 0 && y >= 0 && x + w <= width && y + h <= height);
    } else assert.deepEqual(snapshot.labels, []);
    if (!bitmap) return row;
    const base64 = await ev(gpu ? `(async () => { const runtime = ${diag}.terrainViewport.diagnosticRuntime;
      const { encodePng } = await import('/forge3d-web/index.js');
      const png = await encodePng(runtime.width, runtime.height, await runtime.readRgba());
      const result = new Uint8Array(await png.arrayBuffer());
      let raw = ''; for (let i=0;i<result.length;i+=32768) raw += String.fromCharCode(...result.subarray(i,i+32768)); return btoa(raw);
    })()` : `(() => {const r = ${runtime}; r.renderer.render(r.scene, r.camera); return r.renderer.domElement.toDataURL('image/png').split(',')[1];})()`);
    const bytes = Buffer.from(base64, "base64");
    row.canvas = `${role}-${tag}-canvas.png`;
    await writeFile(join(out, row.canvas), bytes);
    // Readback replays the accepted GPU frame. Exclude its queue calls from the next on-screen observation.
    if (gpu) lastSubmit = await ev("vp17.submits.length");
    return { row, image: decodePng(bytes) };
  };
  const diff = (label, a, b, expected) => {
    const changed = pixelCount(a.image, b.image);
    const changedBeyondTwo = expected ? undefined : pixelCount(a.image, b.image, 2);
    report.pixels.push({ role, label, changed, changedBeyondTwo, on: a.row.canvas, off: b.row.canvas });
    if (expected) assert.ok(changed > 500, `${role} ${label} changed ${changed} canvas pixels`);
    else {
      // Field can vary by up to two channel levels in a repeat antialiased draw.
      assert.equal(changedBeyondTwo, 0, `${role} ${label} changed more than two channel levels`);
      assert.ok(changed <= 128, `${role} ${label} changed ${changed} edge pixels`);
    }
  };

  async function pickInk(on, off) {
    const image = on.image, base = off.image;
    let pixel;
    let strongest = 0;
    for (let y = height / 3 | 0; y < height * 2 / 3; y++) for (let x = width / 3 | 0; x < width * 2 / 3; x++) {
      const i = 4 * (y * width + x);
      if (base.data[i + 3] !== 255) continue;
      const difference = (image.data[i + 2] - base.data[i + 2]) - (image.data[i] - base.data[i]);
      if (difference > strongest) { strongest = difference; pixel = [x, y]; }
    }
    assert.ok(pixel && strongest > 20, "Expected a changed map-ink pixel on the terrain");
    const read = () => ev(`(async () => { const d = ${diag}, pixel = ${j(pixel)};
      const picked = await d.terrainViewport.pick(d.frame, pixel);
      const vector = await d.terrainViewport.pickMapLayer(pixel);
      return { id: picked?.hit?.id, kind: picked?.hit?.kind, world: picked?.hit?.worldPosition, vector: vector ?? null }; })()`);
    const hidden = await read();
    await toggleMap(true);
    const shown = await read();
    assert.equal(shown.id, current.terrain);
    assert.equal(shown.kind, "terrain");
    assert.equal(shown.vector, null);
    assert.deepEqual(shown, hidden);
    (report.picks ??= []).push({ role, mode, pixel, shown, hidden });
  }

  async function snaps(tag, terrain) {
    const before = await camera();
    for (const axis of terrain ? ["north"] : ["x", "y", "z"]) {
      const selector = axis === "north" ? ".north-arrow" : `[aria-label="Look along the ${axis.toUpperCase()} axis"] circle`;
      const sequence = gpu ? await ev(`${S}.sequence`) : 0;
      const point = await ev(`(() => {const r = document.querySelector(${j(selector)}).getBoundingClientRect(); return [r.x+r.width/2,r.y+r.height/2];})()`);
      await cdp.click(point);
      if (gpu) await wait(`${S}.sequence > ${sequence}`);
      await ev(raf);
      const after = await camera();
      const offset = after.eye.map((n, i) => n - after.target[i]);
      const radius = Math.hypot(...before.eye.map((n, i) => n - before.target[i]));
      assert.ok(Math.abs(Math.hypot(...offset) - radius) < 0.001);
      if (axis === "north") {
        assert.ok(Math.abs(offset[0]) < 0.001 && offset[2] > 0);
        const beforeY = before.eye[1] - before.target[1];
        assert.ok(Math.abs(beforeY - offset[1]) < 0.001);
        assert.match((await ev(flags)).compass, /BRG 000°/);
      } else {
        ["x", "y", "z"].forEach((a, i) => assert.ok(Math.abs(offset[i] - (a === axis ? radius : 0)) < 0.01, axis));
      }
      (report.snaps ??= []).push({ role, tag, axis, before, after, offset, compass: (await ev(flags)).compass });
    }
  }

  async function graticuleControl(label, baseline) {
    const hasLabels = `[...document.querySelectorAll('.cartography-label--graticule')].some(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible')`;
    await button("Cartography", '[aria-label="Workspace"] [role="tab"]');
    await eyeLayer("VP-14 Graticule");
    await wait(hasLabels);
    await toggleMap(false);
    const graticule = await capture(label + "-graticule-grid-off", { bitmap: true });
    assert.ok(graticule.row.graticule.length > 0);
    diff(label + " graticule", graticule, baseline, true);
    await toggleMap(true);
    const both = await capture(label + "-graticule-grid-on", { grid: "map", edges: ["south", "east"] });
    assert.deepEqual(graticule.row.graticule, both.graticule);
    await eyeLayer("VP-14 Graticule");
    await wait(`!(${hasLabels})`);
  }

  async function plateControl(label) {
    await button("Cartography", '[aria-label="Workspace"] [role="tab"]');
    for (const [orientation, dimensions] of [["wide", [1050, 500]], ["tall", [650, 735]]]) {
      await resize(dimensions);
      await eyeLayer("16:9 Plate");
      await wait(`!!document.querySelector('.viewport-plate-frame')`);
      const pane = await capture(`${label}-plate-${orientation}`, { grid: "map", edges: ["south", "east"] });
      const fitWidth = Math.min(width, height * 16 / 9), fitHeight = fitWidth * 9 / 16;
      const expected = [(width - fitWidth) / 2, (height - fitHeight) / 2, fitWidth, fitHeight];
      pane.plate.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) <= 1, `${orientation} rect ${pane.plate} vs ${expected}`));
      await eyeLayer("16:9 Plate");
      await wait(`!document.querySelector('.viewport-plate-frame')`);
      await capture(`${label}-plate-${orientation}-off`, { grid: "map", edges: ["south", "east"] });
    }
    await resize(size);
  }

  async function nativeControl() {
    await setMode("Solid", true);
    await resize([424, 312]);
    await pose(se);
    await setMode("Rendered");
    await wait(`vp17.native.render_frame?.ok && !!document.querySelector('.viewport-rendered img')?.naturalWidth`);
    await capture("native-rendered");
    assert.match(await ev(backend), /native · Rendered mode/);
    const nativeStill = async suffix => {
      const path = join(out, `studio-native-${suffix}.png`);
      await ev(`probe.path = ${j(path)}; delete vp17.native.render_still`);
      await button("Render", ".topbar__actions button");
      await wait("!!vp17.native.render_still");
      const reply = await ev("vp17.native.render_still");
      assert.equal(reply.ok, true, reply.error);
      const image = decodePng(await readFile(path));
      assert.deepEqual([image.width, image.height], [640, 360]);
      return { path, image, reply };
    };
    const on = await nativeStill("on");
    await setMode("Solid");
    await toggleMap(false);
    await pose(se);
    await setMode("Rendered", false);
    const off = await nativeStill("off");
    assert.equal(pixelCount(on.image, off.image), 0);
    report.native = { preview: await ev("vp17.native.render_frame"), on: on.path, off: off.path, still: off.reply, changedPixels: 0 };
  }

  async function liveFixture(name, dimensions = size, suffix = "") {
    await open(name, dimensions);
    for (const title of ["Solid", "Material"]) {
      const tag = `${name}-${title.toLowerCase()}${suffix}`;
      await setMode(title, true);
      await pose(se);
      if (name === "empty") {
        const on = await capture(tag + "-on", { grid: "modelling", bitmap: true });
        await setMode(title, false);
        const off = await capture(tag + "-off", { bitmap: true });
        diff(tag, on, off, true);
        if (title === "Solid") await snaps(tag, false);
      } else if (name === "unknown-scale") {
        const on = await capture(tag + "-on", { bitmap: true });
        assert.equal(on.row.gridButton, null);
        if (gpu) assert.equal(await ev(`${diag}.frame.terrains.get(${j(current.terrain)}).preview.spanMetresPerUnit`), null);
        await setMode(title, false);
        diff(tag, on, await capture(tag + "-off", { bitmap: true }), false);
      } else {
        const on = await capture(tag + "-se", { grid: "map", edges: ["south", "east"], bitmap: true,
          projectTicks: role === "field" && name === "survey-feet" });
        if (gpu) {
          const units = await ev(`${diag}.frame.terrains.get(${j(current.terrain)}).preview.spanMetresPerUnit`);
          assert.ok(Math.abs(units - current.units) < 1e-12);
          if (name.startsWith("survey-feet")) {
            const ranges = await ev(`(() => {
              const {heights, resolution:n} = ${diag}.frame.terrains.get(${j(current.terrain)}).preview;
              const edge = sample => Array.from({length:n}, (_,i) => heights[sample(i)]);
              return Object.fromEntries(Object.entries({north:edge(i=>i),south:edge(i=>(n-1)*n+i),
                west:edge(i=>i*n),east:edge(i=>i*n+n-1)}).map(([name,values]) => [name,[Math.min(...values),Math.max(...values)]]));
            })()`);
            for (const [low, high] of Object.values(ranges)) {
              if (name === "survey-feet") assert.ok(high - low > 1, "The admitted survey-foot perimeter must retain relief");
              else assert.equal(high, low, "The clipping control uses the retained level perimeter");
            }
            on.row.edgeElevations = ranges;
          }
        }
        await toggleMap(false);
        const off = await capture(tag + "-off", { bitmap: true });
        diff(tag, on, off, true);
        if (name === "survey-feet") compareTickPixels(role, tag, on, off);
        if (name === "bryce" && gpu) await pickInk(on, off);
        else await toggleMap(true);
        if (name === "bryce" && role !== "editor") {
          await setMode(title, false);
          const projectGridOff = await capture(tag + "-project-grid-off", { grid: "map", edges: ["south", "east"], bitmap: true });
          diff(tag + " project grid switch on terrain", on, projectGridOff, false);
          await plateControl(tag);
        }
        if (name === "graticule-control") await graticuleControl(tag, off);
        await orbitNorthwest();
        await capture(tag + "-nw", { grid: "map", edges: ["north", "west"] });
        if (name === "bryce" && title === "Solid") await snaps(tag, true);
      }
    }
  }

  const names = Object.keys(report.fixtures).filter(name => role !== "editor" || name === "bryce" || name === "survey-feet");
  for (const name of names) {
    await liveFixture(name);
    if (name === "survey-feet") await liveFixture(name, [864, 640], "-864");
    if (name !== "bryce" || role === "editor") continue;
    await setMode("Solid", true);
    await pose(se);
    await button("Scene", '[aria-label="Workspace"] [role="tab"]');
    const row = `[...document.querySelectorAll('.tree-row')].find(el => el.querySelector('.tree-name')?.textContent === 'Bryce Canyon')`;
    await wait(`!!(${row})`);
    await ev(`${row}.querySelector('[aria-label="Hide object"]').click()`);
    await wait(`!!(${row})?.querySelector('[aria-label="Show object"]')`);
    await wait(frameReady(null));
    const hidden = await capture("bryce-hidden", { bitmap: true });
    assert.equal(hidden.row.axes, 0);
    assert.ok(hidden.row.compass);
    await ev(`${row}.click()`);
    await wait(`(${row})?.getAttribute('aria-selected') === 'true'`);
    await ev(`document.querySelector('button[title="Delete (X or Del)"]').click()`);
    await wait(`!(${row})`);
    if (gpu) await wait(`${S}.grid?.kind === 'modelling'`);
    const deleted = await capture("bryce-deleted", { grid: "modelling", bitmap: true });
    diff("hidden-to-deleted", deleted, hidden, true);
  }
  if (gpu && report.fixtures["graticule-control"]) await nativeControl();
}

try {
  await fixtures();
  const launch = (role, profileRoot) => desktop({ root, field, out: profileRoot, values, report, role, direct: true,
    metrics: { width: 1740, height: 925 },
    candidatePlugins: [{ name: "vp17-vite-cache", config: () => ({ cacheDir: join(profileRoot, `vite-${role}`) }) }],
    observeCandidate: cdp => role === "candidate" ? cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      runImmediately: true, source: `(${observeContexts})(true, 'document');` }) : undefined,
  }, cdp => replay(cdp, role));
  const errors = [];
  const roles = report.fixtures.bryce ? ["field", "candidate", "editor"] : ["field", "candidate"];
  for (const role of roles) {
    try {
      try {
        await launch(role, profiles);
      } catch (error) {
        if (error.code !== "CDP_COMMAND_TIMEOUT" || report.frames.some(frame => frame.role === role)) throw error;
        console.log("VP-17 retrying", role, "after a WebView startup timeout");
        await launch(role, await mkdtemp(join(profiles, "retry-")));
      }
    } catch (error) {
      errors.push(error);
      (report.replayErrors ??= {})[role] = error.stack ?? String(error);
      console.error(role, error.message);
    }
  }
  if (errors.length) throw new AggregateError(errors, "VP-17 desktop lanes failed");
  for (const candidate of report.frames.filter(frame => frame.role !== "field" && frame.mode !== "rendered")) {
    const reference = report.frames.find(frame => frame.role === "field" && frame.tag === candidate.tag);
    assert.ok(reference, candidate.tag);
    assert.deepEqual(candidate.labels.map(({ text, axis }) => ({ text, axis })), reference.labels.map(({ text, axis }) => ({ text, axis })), candidate.tag);
    assert.equal(candidate.compass, reference.compass, candidate.tag);
    assert.equal(candidate.axes, reference.axes, candidate.tag);
    assert.deepEqual(candidate.plate, reference.plate, candidate.tag);
    for (const [i, label] of candidate.labels.entries()) {
      const field = reference.labels[i].anchor;
      const error = Math.hypot(label.anchor[0] - field[0], label.anchor[1] - field[1]);
      report.rulers.push({ role: candidate.role, tag: candidate.tag, text: label.text, field, studio: label.anchor, error });
      assert.ok(error <= 1, `${candidate.role} ${candidate.tag} ${label.text}: ${error} CSS px`);
    }
  }
  report.passed = true;
  console.log("VP-17 passed", out);
} catch (error) {
  report.passed = false;
  report.error = error.stack ?? String(error);
  throw error;
} finally {
  await writeFile(join(out, "results.json"), j(report, null, 2) + "\n");
}
