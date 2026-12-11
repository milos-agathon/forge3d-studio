import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { arch, release, tmpdir, version } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Euler, PerspectiveCamera, Plane, Raycaster, Vector3 } from "three";
import { decodePng } from "../node_modules/@forge3d/web/dist/png-decode.js";
import { CUBE_ID, verifyProvenance } from "./vp01/fixture.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { beginWorldXDrag } from "./vp07-page.mjs";
import { delta, gpuTrace, noWork } from "./vp28-trace.mjs";
import { until } from "./viewport-desktop.mjs";
import { makeReleaseFixtures, retain, structure } from "./vp30-33/fixtures.mjs";
import { activate, assertRetiredEditor, backend, fitViewport, invoke, menu, open, raf, state } from "./vp30-33/page.mjs";
import { animationTab, nativeVariants, renderCall } from "./vp30-33/paired.mjs";
import { desktopRelease, observeReleaseViewport, releaseProbe, releaseSource } from "./vp30-33/release.mjs";
import { inventoryGpu } from "./rev3/gpu-inventory.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  shell: { type: "string" }, out: { type: "string" }, case: { type: "string", multiple: true },
} });
assert.ok(positionals.length <= 1, "Supply one evidence directory with --out or as a positional argument");
values.shell ??= process.env.FORGE3D_STUDIO_REPLAY_SHELL ?? join(root, "target", "release", "forge3d-studio-shell.exe");
const requestedOut = values.out ?? positionals[0];
const out = requestedOut ? resolve(requestedOut) : await mkdtemp(join(tmpdir(), "studio-fallback-"));
if (requestedOut) await mkdir(out);
const fixtureRoot = join(root, "docs", "vp18-fixtures");
const manifest = await structure(join(fixtureRoot, "manifest.json"));
const reference = (await structure(join(root, "docs", "vp18-results.json"))).backends;
const { inputs, ...source } = await releaseSource(root);
const gpuProviders = inventoryGpu();
const report = { ...source, runtime: (await verifyProvenance()).commit,
  executableSha256: sha256(await readFile(values.shell)),
  host: { os: version(), build: release(), arch: arch(),
    gpu: gpuProviders.nvidia.details ??
      (gpuProviders.windows.adapters.map(adapter => `${adapter.Name}, ${adapter.DriverVersion}`).join("\n") || "unavailable"),
    gpuProviders },
  cases: {} };
await retain(join(out, "source-inputs.json"), inputs);

const json = JSON.stringify;
const surface = 'document.querySelector(".viewport canvas.viewport-canvas:not([hidden])")';
const grip = 'document.querySelector(".world-x-grip")';
const selectTool = 'document.querySelector(\'button[title="Select (V)"]\')';
const camera = `${releaseProbe}.frame.camera`;
const healthy = "Viewport forge3d-web · WebGPU available";
const compatibility = reason => `Viewport compatibility editor · ${reason}`;
const explicitStatus = compatibility("View menu override");
const noAdapter = compatibility("WebGPU startup failed · No compatible WebGPU adapter is available");
const startupStatus = {
  missing: compatibility("WebGPU unavailable"),
  "adapter-unavailable": noAdapter,
  "adapter-rejected": noAdapter,
  "device-rejected": compatibility("WebGPU startup failed · Device request failed"),
};
const lossFallback = compatibility("WebGPU recovery failed · Device recreation rejected");
const retryRejected = compatibility("WebGPU startup failed · Device recreation rejected");
const protectionError = "Use Save As to preserve the original file. Choose a different path.";
const hash = async path => sha256(await readFile(path));
const object = (project, id) => project.scene.objects.find(candidate => candidate.id === id);
const position = ({ x, y, z }) => [x, y, z];
const sameProjectContents = (actual, expected) => assert.deepEqual(actual, { ...expected, updatedUnixMs: actual.updatedUnixMs });
async function readSavedProject(path) {
  const project = await structure(path);
  // The shell resolves local asset paths on open and writes sibling paths relative to the project file.
  return { ...project, assets: project.assets.map(asset => ({ ...asset, path: resolve(dirname(path), asset.path) })) };
}
const menuButton = label => `[...document.querySelectorAll(".menu__button")].find(button => button.textContent.trim() === ${json(label)})`;
const menuItem = text => `[...document.querySelectorAll('[role="menuitem"]')].find(item =>
  item.textContent.replace(item.querySelector("kbd")?.textContent ?? "", "").trim() === ${json(text)})`;

// Trace commands on the transport the shell actually receives. Tauri may
// fall back to WebView2 messages when its fetch transport is blocked by CSP.
function observeSession(fault) {
  const replay = window.vp36 = { calls: [], transitions: [], pointer: [], cpuDraws: 0, hadGpu: !!navigator.gpu,
    startup: { fault, attempts: [] } };
  if (fault === "missing") {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "gpu");
    Object.defineProperty(navigator, "gpu", { configurable: true, value: undefined });
    window.restoreVp36WebGpu = () => {
      if (descriptor) Object.defineProperty(navigator, "gpu", descriptor);
      else delete navigator.gpu;
    };
  } else if (fault && replay.hadGpu) {
    const requestAdapter = GPU.prototype.requestAdapter;
    const requestDevice = GPUAdapter.prototype.requestDevice;
    GPU.prototype.requestAdapter = async function (...args) {
      if (fault === "adapter-unavailable") {
        replay.startup.attempts.push({ api: "requestAdapter", outcome: "unavailable" });
        return null;
      }
      if (fault === "adapter-rejected") {
        replay.startup.attempts.push({ api: "requestAdapter", outcome: "rejected" });
        throw new Error("VP-34 injected requestAdapter rejection");
      }
      const adapter = await requestAdapter.apply(this, args);
      replay.startup.attempts.push({ api: "requestAdapter", outcome: adapter ? "available" : "unavailable" });
      return adapter;
    };
    if (fault === "device-rejected") {
      GPUAdapter.prototype.requestDevice = async function () {
        replay.startup.attempts.push({ api: "requestDevice", outcome: "rejected" });
        throw new Error("VP-34 injected requestDevice rejection");
      };
    }
    window.restoreVp36WebGpu = () => {
      GPU.prototype.requestAdapter = requestAdapter;
      GPUAdapter.prototype.requestDevice = requestDevice;
    };
  }
  localStorage.setItem("studio.viewport.mapGrid", "0");
  const watched = ["apply_command", "set_selection", "undo", "redo", "save_project", "open_project", "close_project"];
  const fetch = window.fetch;
  window.fetch = async function(resource, init) {
    const response = await fetch.call(this, resource, init);
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    const cmd = url.pathname.slice(1);
    if (url.hostname === "ipc.localhost" && watched.includes(cmd) && response.headers.has("Tauri-Response")) {
      replay.calls.push({ cmd, args: JSON.parse(init.body), transport: "fetch", outcome: response.headers.get("Tauri-Response") });
    }
    return response;
  };
  const webview = window.chrome.webview;
  const post = webview.postMessage;
  webview.postMessage = function(message) {
    let ipc;
    if (typeof message === "string") {
      try { ipc = JSON.parse(message); } catch { /* Leave other messages alone. */ }
    }
    if (watched.includes(ipc?.cmd)) {
      const call = { cmd: ipc.cmd, args: ipc.payload, transport: "WebView2" };
      replay.calls.push(call);
      const callbacks = window.__TAURI_INTERNALS__.callbacks;
      for (const [id, outcome] of [[ipc.callback, "ok"], [ipc.error, "error"]]) {
        const callback = callbacks.get(id);
        if (callback) callbacks.set(id, value => {
          call.outcome = outcome;
          if (outcome === "error") call.error = String(value);
          return callback(value);
        });
      }
    }
    return post.call(webview, message);
  };
  new MutationObserver(() => {
    const text = document.querySelector("[data-viewport-backend]")?.textContent;
    if (text && text !== replay.transitions.at(-1)?.text) replay.transitions.push({ text, timeMs: performance.now(),
      canvases: [...document.querySelectorAll(".viewport canvas.viewport-canvas:not([hidden])")].map(canvas => canvas.className) });
  }).observe(document, { subtree: true, childList: true, characterData: true });
  const putImageData = CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData = function(image, ...args) {
    if (this.canvas.classList.contains("viewport-canvas--compatibility")) replay.cpuDraws++;
    return putImageData.call(this, image, ...args);
  };
  for (const type of ["pointerdown", "pointermove", "gotpointercapture", "lostpointercapture", "pointerup", "pointercancel"]) {
    window.addEventListener(type, event => replay.pointer.push({ type, trusted: event.isTrusted, id: event.pointerId,
      target: event.target.className?.baseVal ?? event.target.className, x: event.clientX, y: event.clientY,
      buttons: event.buttons, timeMs: performance.now() }), true);
  }
  const release = Element.prototype.releasePointerCapture;
  Element.prototype.releasePointerCapture = function(pointerId) {
    if (this.classList.contains("world-x-grip")) replay.pointer.push({ type: "releasePointerCapture", id: pointerId,
      stack: new Error().stack, timeMs: performance.now() });
    return release.call(this, pointerId);
  };
}

async function copyFixture(dir, layout) {
  const fixture = manifest[layout];
  const files = [fixture.project, ...fixture.assets.map(asset => asset.path)];
  await Promise.all(files.map(name => copyFile(join(fixtureRoot, name), join(dir, name))));
  return { path: join(dir, fixture.project), fixture, files, cube: fixture.occlusion.above };
}

async function recoveryFixture(dir) {
  const project = await structure(join(root, "samples", "cube-animation.studio3d"));
  const cube = object(project, CUBE_ID);
  assert.ok(cube);
  Object.assign(project, { name: "VP-36 WebGPU recovery", selection: [cube.id] });
  Object.assign(project.scene, { objects: [cube], activeCamera: null });
  project.timeline.tracks = [];
  Object.assign(cube.kind.material, { baseColor: [1, 0, 1], metallic: 0, roughness: 1 });
  Object.assign(project.viewport, { mode: "material", gridVisible: false });
  Object.assign(project.render, { shadows: false, iblIntensity: 0 });
  const path = join(dir, "recovery.studio3d");
  await retain(path, project);
  return { path, fixture: { eye: [0, 5, 8], aim: [0, 0, 0], terrain: [] }, files: [], cube: cube.id };
}

const snapshot = async (cdp, dir, label) => {
  const session = await state(cdp);
  await retain(join(dir, `${label}.json`), { session, camera: await cdp.evaluate(camera), backend: await cdp.evaluate(backend) });
  return session;
};

const transforms = (cdp, offset) => cdp.evaluate(`vp36.calls.slice(${offset}).filter(call => call.args?.command?.type === "setTransform")`);
const mark = cdp => cdp.evaluate("vp36.calls.length");
const cubeTransform = (cdp, id) => state(cdp).then(session => object(session.project, id).transform);
const key = async (cdp, letter, modifiers) => {
  const code = `Key${letter.toUpperCase()}`;
  const params = { key: letter, code, windowsVirtualKeyCode: code.charCodeAt(3), modifiers };
  await cdp.send("Input.dispatchKeyEvent", { ...params, type: "rawKeyDown" });
  await cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
};

async function settled(cdp, status, allowTimeout = status === healthy) {
  const expectedCanvas = `viewport-canvas viewport-canvas--${status === healthy ? "terrain" : "compatibility"}`;
  const expectedContexts = [status === healthy ? "webgpu" : "2d"];
  const ready = `${backend} === ${json(status)} &&
    JSON.stringify([...document.querySelectorAll(".viewport canvas.viewport-canvas:not([hidden])")].map(c => c.className)) === ${json(json([expectedCanvas]))} &&
    JSON.stringify(releaseViewport().live.map(entry => entry.type)) === ${json(json(expectedContexts))}`;
  try {
    await until(cdp, ready);
    await cdp.evaluate(raf);
    await until(cdp, ready);
  } catch (error) {
    // The first WebGPU frame can briefly block WebView2's debugger.
    if (allowTimeout && error.code === "CDP_COMMAND_TIMEOUT" && process.env.FORGE3D_EVIDENCE_STRICT_TIMEOUTS !== "1") {
      return settled(cdp, status, false);
    }
    throw error;
  }
}

async function openAtPose(cdp, entry, path, fixture, status) {
  await cdp.evaluate(`delete ${releaseProbe}`);
  const observed = await observeReleaseViewport(cdp, entry, false);
  const project = await open(cdp, path);
  await fitViewport(cdp);
  await observed();
  await cdp.evaluate(`${releaseProbe}.setPose(${json(fixture.eye)}, ${json(fixture.aim)})`);
  await until(cdp, `${releaseProbe}.frame.dimensions?.cssWidth === 794 && ${json(fixture.eye)}.every((axis, i) => axis === ${camera}.eye[i])`);
  await settled(cdp, status);
  assert.equal((await state(cdp)).project.id, project.id);
  return project;
}

function cameraAt(view, rect) {
  const reference = new PerspectiveCamera(view.fovYDegrees, rect.width / rect.height, view.near, view.far);
  reference.position.fromArray(view.eye);
  reference.up.fromArray(view.up);
  reference.lookAt(new Vector3(...view.aim.orbitTarget));
  reference.updateMatrixWorld();
  return reference;
}

const surfaceRect = `${surface}.getBoundingClientRect().toJSON()`;

function projectPointAt(world, view, rect) {
  const point = new Vector3(...world).project(cameraAt(view, rect));
  return [rect.left + (point.x + 1) * rect.width / 2, rect.top + (1 - point.y) * rect.height / 2];
}

async function projectPoint(cdp, world) {
  const [view, rect] = await cdp.evaluate(`[${camera}, ${surfaceRect}]`);
  return projectPointAt(world, view, rect);
}

async function captureSurface(cdp, dir, label) {
  const canvas = await cdp.evaluate(`${surface}.classList.contains("viewport-canvas--compatibility")
    ? ${surface}.toDataURL("image/png").split(",")[1] : null`);
  const bytes = canvas ? Buffer.from(canvas, "base64") : await cdp.screenshot();
  const file = `${label}.png`;
  await writeFile(join(dir, file), bytes);
  return { file, sha256: sha256(bytes), raster: canvas && decodePng(bytes) };
}

async function frame(cdp, dir, label, { cube = true, subject, translation, captureUi = true, gpuReadback = false } = {}) {
  const world = translation ?? (subject && await cdp.evaluate(`${releaseProbe}.frame.objects.find(o => o.id === ${json(subject)}).translation`));
  const target = world && await projectPoint(cdp, world);
  const raster = await cdp.evaluate(`(async () => {
    const canvas = ${surface};
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const cpu = canvas.classList.contains("viewport-canvas--compatibility");
    let png = cpu ? canvas.toDataURL("image/png").split(",")[1] : null;
    if (${gpuReadback}) {
      const capture = await ${releaseProbe}.terrain.diagnosticRuntime.screenshot();
      png = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(capture instanceof Blob ? capture : new Blob([capture], { type: "image/png" }));
      });
    }
    return { left, top, width, height, png, cpu };
  })()`);
  // Capturing the desktop window can steal an active pointer in WebView2.
  const screenshotFile = captureUi || !raster.png ? `${label}.png` : undefined;
  const screenshot = screenshotFile && await cdp.screenshot();
  if (screenshotFile) await writeFile(join(dir, screenshotFile), screenshot);
  const pixels = raster.png ? Buffer.from(raster.png, "base64") : screenshot;
  const pixelFile = raster.png ? `${label}-canvas.png` : screenshotFile;
  if (raster.png) await writeFile(join(dir, pixelFile), pixels);
  const image = decodePng(pixels);
  const xStart = raster.png ? 0 : Math.ceil(raster.left), yStart = raster.png ? 0 : Math.ceil(raster.top);
  const originX = raster.png ? raster.left : 0, originY = raster.png ? raster.top : 0;
  const xEnd = Math.min(image.width, xStart + raster.width), yEnd = Math.min(image.height, yStart + raster.height);
  const magentaContrast = raster.cpu ? 25 : 15;
  const points = [];
  for (let y = yStart + 44; y < yEnd - 60; y++) for (let x = xStart + 25; x < xEnd - 25; x++) {
    const column = originX + x + .5, row = originY + y + .5;
    // The below-terrain cube can also be visible beside the rotated DEM.
    if (target && Math.max(Math.abs(column - target[0]), Math.abs(row - target[1])) > 32) continue;
    const i = 4 * (y * image.width + x);
    const r = image.data[i], g = image.data[i + 1], b = image.data[i + 2];
    if (r > g + magentaContrast && b > g + magentaContrast) points.push([column, row]);
  }
  if (!cube) assert.equal(points.length, 0, `${label} still shows the hidden cube`);
  else assert.ok(points.length > 10, `${label} is missing the visible cube`);
  const center = points.length ? points.reduce(([x, y], [a, b]) => [x + a / points.length, y + b / points.length], [0, 0]) : null;
  const dist = ([x, y]) => Math.hypot(x - center[0], y - center[1]);
  const click = points.length ? points.reduce((best, point) => dist(point) < dist(best) ? point : best) : null;
  return { screenshot: screenshotFile, pixelsFile: pixelFile, sha256: sha256(pixels), pixels: points.length, center, click };
}

function sameFrame(a, b) {
  if (a.sha256 === b.sha256) return;
  assert.ok(Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) < 1, "Cube centroid moved");
  assert.ok(Math.abs(a.pixels - b.pixels) <= 4 + .01 * b.pixels, "Cube coverage changed");
}

const rowSelected = id => `document.querySelector('[data-object-id="${id}"]')?.getAttribute("aria-selected") === "true"`;
async function select(cdp, point, ids, modifiers = 0) {
  const before = await state(cdp);
  const offset = await mark(cdp);
  const draws = await cdp.evaluate(`${surface}.classList.contains("viewport-canvas--compatibility") ? vp36.cpuDraws : null`);
  const [x, y] = point;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", { type, x, y, modifiers, buttons: type === "mousePressed" ? 1 : 0,
      ...(type !== "mouseMoved" && { button: "left", clickCount: 1 }) });
  }
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.selectionOrder > ${before.selectionOrder} &&
    JSON.stringify(s.project.selection) === ${json(json(ids))})`);
  for (const id of ids) await until(cdp, rowSelected(id));
  const after = await state(cdp);
  assert.equal(after.historyLen, before.historyLen);
  assert.equal(after.revision, before.revision);
  const selections = await cdp.evaluate(`vp36.calls.slice(${offset}).filter(call => call.cmd === "set_selection")`);
  assert.equal(selections.length, 1);
  assert.equal(selections[0].args.expectedRevision, before.revision);
  assert.equal(selections[0].args.sessionId, before.sessionId);
  if (draws === null) await cdp.evaluate(raf);
  else await until(cdp, `vp36.cpuDraws > ${draws}`);
}

async function pickTerrain(cdp, world, id, expectedElevation) {
  const point = await projectPoint(cdp, world);
  const [x, y] = point;
  const cursor = 'document.querySelector(".viewport-readout__cursor dd")?.textContent';
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await until(cdp, `${cursor} === ${json(`${expectedElevation} m`)}`);
  await select(cdp, point, [id]);
  return { id, point, elevation: expectedElevation };
}

async function viewportMode(cdp, mode) {
  await activate(cdp, `[...document.querySelectorAll('[aria-label="Viewport mode"] button')]
    .find(button => button.textContent.trim().toLowerCase() === ${json(mode)})`);
  await until(cdp, `${releaseProbe}.frame.settings.mode === ${json(mode)}`);
  await cdp.evaluate(raf);
}

async function checkTerrain(cdp, dir, fixture, original, layout, status) {
  const code = layout ?? "C";
  const baseline = reference[layout ? "studio-webgl2" : "field-webgl2"].cases[code].modes;
  const results = {};
  for (const mode of ["solid", "material"]) {
    await viewportMode(cdp, mode);
    await settled(cdp, status);
    const [view, rect] = await cdp.evaluate(`[${camera}, ${surfaceRect}]`);
    const { raster, ...image } = await captureSurface(cdp, dir, `terrain-${mode}`);
    const landmarks = baseline[mode].landmarks.map(({ uuid, name, pixel: expected, rawElevation, world }) => {
      const pixel = projectPointAt(world, view, { ...rect, top: 0, left: 0 });
      const errorPx = Math.hypot(pixel[0] - expected[0], pixel[1] - expected[1]);
      assert.ok(errorPx <= 1, `${mode} ${name} projection differs from VP-18 by ${errorPx} px`);
      if (raster) {
        const [x, y] = pixel.map(Math.floor);
        const pixels = Array.from({ length: 25 }, (_, i) => 4 * ((y + Math.floor(i / 5) - 2) * raster.width + x + i % 5 - 2));
        assert.ok(pixels.some(offset => [0, 1, 2].some(channel => raster.data[offset + channel] !== raster.data[channel])),
          `${mode} ${name} is missing from the compatibility frame`);
      }
      return { id: uuid, name, rawElevation, expected, pixel, errorPx };
    });
    const picks = [];
    for (const terrain of fixture.terrain) {
      const peak = terrain.landmarks.find(landmark => landmark.name === "peak");
      picks.push(await pickTerrain(cdp, peak.world, terrain.uuid, peak.rawElevation));
    }
    if (!layout) {
      const below = object(original.project, fixture.occlusion.buried);
      const terrain = fixture.terrain[0];
      picks.push(await pickTerrain(cdp, position(below.transform.translation), terrain.uuid, terrain.datum));
    }
    results[mode] = { image, camera: view, landmarks, picks };
  }
  return results;
}

function cubeCorners(cube) {
  const { translation, rotationDeg, scale } = cube.transform;
  const rotation = new Euler(...position(rotationDeg).map(value => value * Math.PI / 180), "ZYX");
  const half = cube.kind.source.primitive.size / 2;
  const corners = [];
  for (const x of [-half, half]) for (const y of [-half, half]) for (const z of [-half, half]) {
    corners.push(new Vector3(x * scale.x, y * scale.y, z * scale.z).applyEuler(rotation)
      .add(new Vector3(...position(translation))).toArray());
  }
  return corners;
}

async function navigate(cdp, dir, fixture, cube, status) {
  const rect = await cdp.evaluate(surfaceRect);
  const x = rect.left + 50, y = rect.top + 135;
  await select(cdp, [x, y], []);
  const before = await cdp.evaluate(camera);
  const session = await state(cdp);
  const offset = await mark(cdp);
  const mouse = (type, options) => cdp.send("Input.dispatchMouseEvent", { type, x, y, ...options });
  const drag = async (button, buttons, dx, dy) => {
    await mouse("mousePressed", { button, buttons, clickCount: 1 });
    await mouse("mouseMoved", { x: x + dx, y: y + dy, button, buttons });
    await mouse("mouseReleased", { x: x + dx, y: y + dy, button, buttons: 0, clickCount: 1 });
    await cdp.evaluate(raf);
    return cdp.evaluate(camera);
  };
  const orbited = await drag("left", 1, 40, 0);
  assert.notDeepEqual(orbited.eye, before.eye, "Orbit did not move the camera");
  assert.deepEqual(orbited.aim, before.aim, "Orbit moved its pivot");
  const panned = await drag("right", 2, 0, 20);
  assert.notDeepEqual(panned.aim, orbited.aim, "Pan did not move the pivot");
  const distance = ({ eye, aim }) => Math.hypot(...eye.map((value, i) => value - aim.orbitTarget[i]));
  await mouse("mouseWheel", { deltaX: 0, deltaY: -120 });
  await cdp.evaluate(raf);
  const zoomed = await cdp.evaluate(camera);
  assert.ok(distance(zoomed) < distance(panned), "Scrolling up did not zoom in");
  const result = { before, orbited, panned, zoomed };
  if (status !== healthy) {
    await activate(cdp, '[...document.querySelectorAll(".viewport-toolbar button")].find(button => button.textContent === "Fit scene")');
    await cdp.evaluate(raf);
    const fitted = await cdp.evaluate(camera);
    assert.notDeepEqual(fitted, zoomed, "Fit scene did not change the view");
    const corners = [...fixture.terrain.flatMap(terrain => terrain.landmarks.map(landmark => landmark.world)), ...cubeCorners(cube)];
    const points = corners.map(world => projectPointAt(world, fitted, rect));
    for (const [px, py] of points) assert.ok(px > rect.left && px < rect.right && py > rect.top && py < rect.bottom,
      `Fit clipped the scene at ${px}, ${py}`);
    const { raster: _raster, ...image } = await captureSurface(cdp, dir, "fit-scene");
    result.fitted = { camera: fitted, points, image };
  }
  await cdp.evaluate(`${releaseProbe}.setPose(${json(before.eye)}, ${json(before.aim.orbitTarget)})`);
  await settled(cdp, status);
  const restored = await cdp.evaluate(camera);
  assert.deepEqual(restored.eye, before.eye);
  assert.deepEqual(restored.aim, before.aim);
  assert.deepEqual(await state(cdp), session, "Navigation changed the editing session");
  assert.deepEqual(await transforms(cdp, offset), []);
  return { ...result, restored };
}

async function startMove(cdp, id, delta = 32) {
  const before = await state(cdp);
  const start = object(before.project, id).transform;
  const offset = await mark(cdp);
  await activate(cdp, 'document.querySelector(\'button[title="Move (G)"]\')');
  await activate(cdp, 'document.querySelector(\'button[title="World-aligned axes"]\')');
  await until(cdp, `${grip}.getClientRects().length > 0 && getComputedStyle(${grip}).visibility === "visible"`);
  const { view, rect, point } = await cdp.evaluate(`(() => {
    const { left, top, width, height } = ${grip}.getBoundingClientRect();
    return { view: ${camera}, rect: ${surface}.getBoundingClientRect().toJSON(), point: [left + width / 2, top + height / 2] };
  })()`);
  const pivot = new Vector3(...position(start.translation));
  const reference = cameraAt(view, rect);
  const normal = reference.position.clone().sub(pivot).setX(0).normalize();
  const plane = new Plane().setFromNormalAndCoplanarPoint(normal, pivot);
  const ray = new Raycaster();
  const intersectAt = (x, y) => {
    ray.setFromCamera({ x: (x - rect.left) / rect.width * 2 - 1, y: 1 - (y - rect.top) / rect.height * 2 }, reference);
    return ray.ray.intersectPlane(plane, new Vector3()).x;
  };
  const expectedX = pivot.x + intersectAt(point[0] + delta, point[1]) - intersectAt(...point);
  const pointerOffset = await cdp.evaluate("vp36.pointer.length");
  const release = await beginWorldXDrag(cdp, expression => until(cdp, expression), { point, delta });
  const pointerId = await cdp.evaluate("probe.pointer");
  assert.equal(await cdp.evaluate(`${grip}.hasPointerCapture(${pointerId})`), true, "The held drag lost pointer capture");
  assert.deepEqual(await state(cdp), before, "Held transforms changed the committed session");
  assert.deepEqual(await transforms(cdp, offset), []);
  return { before, offset, release, expectedX, pointerOffset, pointerId, held: [point[0] + delta, point[1]] };
}

async function releaseInterrupted(cdp, drag, requireEditorRelease = true) {
  const pointerEvents = `vp36.pointer.slice(${drag.pointerOffset}).filter(p => p.id === ${drag.pointerId})`;
  assert.equal(await cdp.evaluate(`${grip}.hasPointerCapture(${drag.pointerId})`), false);
  if (requireEditorRelease) assert.ok(await cdp.evaluate(`${pointerEvents}.some(p => p.type === "releasePointerCapture")`));
  const [x, y] = drag.held;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + 1, y, button: "left", buttons: 1 });
  assert.ok(await cdp.evaluate(`${pointerEvents}.some(p => p.type === "lostpointercapture" && p.target === "world-x-grip")`));
  await drag.release();
  assert.deepEqual(await transforms(cdp, drag.offset), []);
}

async function finishMove(cdp, id, drag) {
  await drag.release();
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.historyLen > ${drag.before.historyLen})`);
  await cdp.evaluate(raf);
  const after = await state(cdp);
  const expected = structuredClone(drag.before.project);
  const pose = object(after.project, id).transform;
  assert.ok(Math.abs(pose.translation.x - drag.expectedX) < 0.0001, `Expected world X ${drag.expectedX}, got ${pose.translation.x}`);
  object(expected, id).transform.translation.x = pose.translation.x;
  sameProjectContents(after.project, expected);
  const commands = await transforms(cdp, drag.offset);
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].args.command, { type: "setTransform", id, transform: pose });
  assert.equal(commands[0].args.expectedSequence, drag.before.projectSequence);
  assert.equal(commands[0].outcome, "ok");
  assert.equal(after.historyLen, drag.before.historyLen + 1);
  return { pose, expectedX: drag.expectedX, commands, historyBefore: drag.before.historyLen, historyAfter: after.historyLen };
}

async function moveWithPreview(cdp, dir, cube, subject, gpuReadback) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const drag = await startMove(cdp, cube);
    const { y, z } = object(drag.before.project, cube).transform.translation;
    const preview = await frame(cdp, dir, "transform-preview", { subject, captureUi: false, gpuReadback,
      translation: subject ? [drag.expectedX, y, z] : undefined });
    if (await cdp.evaluate(`${grip}.hasPointerCapture(${drag.pointerId})`)) {
      return { drag, preview, completed: await finishMove(cdp, cube, drag) };
    }
    const events = await cdp.evaluate(`vp36.pointer.slice(${drag.pointerOffset}).filter(p => p.id === ${drag.pointerId})`);
    // A native focus change can end the gesture before the synthesized mouse-up.
    assert.ok(events.some(event => event.type === "lostpointercapture" && event.buttons === 0));
    assert.ok(events.every(event => event.type !== "releasePointerCapture" && event.type !== "pointerup"));
    await drag.release();
    assert.deepEqual(await transforms(cdp, drag.offset), []);
    assert.deepEqual(await state(cdp), drag.before);
  }
  throw new Error("WebView2 lost pointer capture before committing the transform preview twice");
}

async function show(cdp, id, visible) {
  await activate(cdp, `document.querySelector('[data-object-id="${id}"] button[title="${visible ? "Show" : "Hide"} object"]')`);
  await until(cdp, `${releaseProbe}.frame.objects.find(o => o.id === ${json(id)})?.visible === ${visible}`);
  await cdp.evaluate(raf);
}

async function save(cdp, path, saveAs) {
  if (saveAs) await cdp.evaluate(`probe.path = ${json(path)}`);
  await menu(cdp, "File", saveAs ? "Save as…" : "Save");
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.path === ${json(path)} && !s.dirty)`);
  const saved = await readSavedProject(path);
  assert.deepEqual(saved, (await state(cdp)).project);
  return saved;
}

async function inspectProtection(cdp, path, copy, id, status, evidence) {
  const before = await state(cdp);
  assert.equal(before.terrainCompatibility.saveRequiresCopy, true);
  await activate(cdp, menuButton("File"));
  assert.equal(await cdp.evaluate(`(${menuItem("Save")}).disabled`), true);
  await activate(cdp, menuButton("File"));
  const errors = evidence.saveProtection = { menuDisabled: true, failures: [] };
  const rejection = async action => {
    await action();
    const alert = 'document.querySelector(".toast--error [aria-label=\'Dismiss error\']")';
    await until(cdp, `document.querySelector(".toast--error")?.textContent.includes(${json(protectionError)})`);
    errors.failures.push(await cdp.evaluate('document.querySelector(".toast--error").innerText'));
    await activate(cdp, alert);
  };
  const saveAs = async target => {
    await cdp.evaluate(`probe.path = ${json(target)}`);
    await menu(cdp, "File", "Save as…");
  };
  await rejection(() => key(cdp, "s", 2));
  await rejection(() => saveAs(path));
  assert.deepEqual(await state(cdp), before);
  await show(cdp, id, false);
  await save(cdp, copy, true);
  assert.equal((await state(cdp)).terrainCompatibility.saveRequiresCopy, false);
  await show(cdp, id, true);
  const saved = await save(cdp, copy, false);
  const alias = `${dirname(path)}${sep}.${sep}${basename(path)}`;
  await rejection(() => saveAs(alias));
  assert.equal((await state(cdp)).path, copy);
  await settled(cdp, status);
  return saved;
}

async function editAndReopen(cdp, dir, entry, data, status, reopenStatus, evidence, layout) {
  const { path, fixture, cube } = data;
  const subject = fixture.terrain.length ? cube : undefined;
  const gpuReadback = status === healthy;
  const capture = (label, visible = true) => frame(cdp, dir, label, { cube: visible, subject, gpuReadback, captureUi: !gpuReadback });
  const original = await snapshot(cdp, dir, "before-fallback-edit");
  await activate(cdp, selectTool);
  if (fixture.terrain.length) evidence.terrain = await checkTerrain(cdp, dir, fixture, original, layout, status);
  else await viewportMode(cdp, "material");
  evidence.navigation = await navigate(cdp, dir, fixture, object(original.project, cube), status);
  const firstFrame = evidence.frames.unselected = await capture("pick-cube");
  await select(cdp, firstFrame.click, [cube]);
  await select(cdp, firstFrame.click, [], 8);
  await select(cdp, firstFrame.click, [cube]);
  const selected = evidence.frames.selected = await capture("cube-selected");
  assert.notEqual(selected.sha256, firstFrame.sha256, "Selecting the cube added no outline");
  await show(cdp, cube, false);
  evidence.frames.hidden = await capture("cube-hidden", false);
  await show(cdp, cube, true);
  if (layout === "A") {
    await show(cdp, fixture.terrain[1].uuid, false);
    await menu(cdp, "View", "Retry WebGPU");
    await settled(cdp, status);
    const west = fixture.terrain[0];
    const peak = west.landmarks.find(landmark => landmark.name === "peak");
    evidence.westWithEastHidden = await pickTerrain(cdp, peak.world, west.uuid, peak.rawElevation);
    const { raster: _raster, ...image } = await captureSurface(cdp, dir, "east-hidden");
    evidence.frames.eastHidden = image;
    await show(cdp, fixture.terrain[1].uuid, true);
    await settled(cdp, status);
    await select(cdp, firstFrame.click, [cube]);
  }
  const before = evidence.frames.before = await capture("before-transform");
  const { drag, preview, completed } = await moveWithPreview(cdp, dir, cube, subject, gpuReadback);
  evidence.frames.preview = preview;
  evidence.completed = completed;
  const edited = await snapshot(cdp, dir, "after-fallback-edit");
  const after = evidence.frames.edited = await capture("transform-committed");
  assert.ok(after.center[0] > before.center[0] + 10);
  sameFrame(evidence.frames.preview, after);
  await key(cdp, "z", 2);
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.canRedo && s.historyLen === ${drag.before.historyLen})`);
  assert.deepEqual(await cubeTransform(cdp, cube), object(drag.before.project, cube).transform);
  assert.deepEqual((await state(cdp)).project.selection, [cube]);
  await cdp.evaluate(raf);
  sameFrame(evidence.frames.undo = await capture("undo"), before);
  await key(cdp, "Z", 10);
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => !s.canRedo && s.historyLen === ${edited.historyLen})`);
  sameProjectContents((await state(cdp)).project, edited.project);
  await cdp.evaluate(raf);
  sameFrame(evidence.frames.redo = await capture("redo"), after);

  const copy = fixture.terrain.length ? join(dirname(path), `${layout ?? "C"}-edited.studio3d`) : path;
  let saved = layout ? await inspectProtection(cdp, path, copy, cube, status, evidence) : await save(cdp, copy, copy !== path);
  sameProjectContents(saved, edited.project);
  const reopenHidden = !layout && copy !== path;
  if (reopenHidden) {
    await show(cdp, cube, false);
    object(saved, cube).visible = false;
    const hidden = await save(cdp, copy, false);
    sameProjectContents(hidden, saved);
    saved = hidden;
    await copyFile(copy, join(dir, "saved-hidden.studio3d"));
  }
  await snapshot(cdp, dir, "saved-session");
  await menu(cdp, "File", "Close project");
  await until(cdp, '!document.querySelector(".viewport")');
  await openAtPose(cdp, entry, copy, fixture, reopenStatus);
  const reopened = await snapshot(cdp, dir, "reopened-session");
  assert.deepEqual(reopened.project, saved);
  assert.notEqual(reopened.sessionId, edited.sessionId);
  assert.equal(reopened.historyLen, 0);
  assert.equal(reopened.dirty, false);
  if (layout) assert.equal(reopened.terrainCompatibility.saveRequiresCopy, true);
  if (reopenHidden) {
    evidence.frames.reopenedHidden = await capture("reopened-hidden", false);
    await show(cdp, cube, true);
    sameProjectContents(await save(cdp, copy, false), edited.project);
  }
  await until(cdp, rowSelected(cube));
  sameFrame(evidence.frames.reopened = await capture("reopened"), after);
  return copy;
}

let releaseFixtures;
const fixturesForReplay = () => releaseFixtures ??= makeReleaseFixtures(root, join(out, "fixtures"));

async function checkSavedTerrainControls(cdp, dir, entry, data, status) {
  const { path, fixture } = data;
  const checkPath = join(dir, "change-dem.studio3d");
  const control = join(dir, "control.tif");
  await Promise.all([copyFile(path, checkPath), copyFile(join(fixtureRoot, "control.tif"), control)]);
  const sourceHash = await hash(checkPath);
  await openAtPose(cdp, entry, checkPath, fixture, status);
  const before = await snapshot(cdp, dir, "before-terrain-controls");
  for (const { uuid, transform } of fixture.terrain) {
    const command = input => invoke(cdp, "apply_command", { command: { id: uuid, ...input }, sessionId: before.sessionId });
    await assert.rejects(command({ type: "duplicateObject", name: null }), /use Change DEM to replace it/);
    await assert.rejects(command({ type: "setTransform", transform: {
      ...transform, translation: { ...transform.translation, x: transform.translation.x + 1 },
    } }), /terrain position is fixed/);
  }
  assert.deepEqual(await state(cdp), before);

  const first = fixture.terrain[0];
  const peak = first.landmarks.find(landmark => landmark.name === "peak");
  await activate(cdp, selectTool);
  await pickTerrain(cdp, peak.world, first.uuid, peak.rawElevation);
  await activate(cdp, 'document.querySelector(\'[aria-label="Properties"] [aria-label="Object"]\')');
  await cdp.evaluate(`probe.path = ${json(control)}`);
  await activate(cdp, '[...document.querySelectorAll("button")].find(button => button.textContent.trim() === "Change DEM…")');
  const previous = before.project.scene.objects.filter(object => object.kind.type === "terrain");
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.project.scene.objects
    .find(o => o.id === ${json(first.uuid)})?.kind.asset !== ${json(previous[0].kind.asset)})`);
  await settled(cdp, status);
  const changed = await snapshot(cdp, dir, "after-change-dem");
  const current = changed.project.scene.objects.filter(object => object.kind.type === "terrain");
  assert.deepEqual(current.map(({ id, transform }) => ({ id, transform })), previous.map(({ id, transform }) => ({ id, transform })));
  assert.deepEqual(current.slice(1), previous.slice(1));
  const asset = changed.project.assets.find(asset => asset.id === current[0].kind.asset);
  assert.equal(asset.path, control);
  assert.equal(await hash(checkPath), sourceHash);
  return { duplicateRejected: true, transformRejected: true, changeDem: { id: current[0].id, asset, sourceHash } };
}

async function idleWebGpu(cdp) {
  await cdp.evaluate(raf);
  const observation = await cdp.evaluate("vp29.observe(60)");
  assert.deepEqual(delta(observation.before, observation.after), noWork);
  return observation;
}

async function loseDevice(cdp, dir, cube, midDrag, recreate, frames) {
  const before = await snapshot(cdp, dir, "before-device-loss");
  const pose = await cdp.evaluate(camera);
  frames.beforeLoss = await frame(cdp, dir, "before-device-loss", { gpuReadback: true, captureUi: false });
  const offset = await mark(cdp);
  const attempts = await cdp.evaluate("vp29.attempts.length");
  const interrupted = midDrag ? await startMove(cdp, cube) : null;
  if (interrupted) {
    frames.interrupted = await frame(cdp, dir, "held-during-device-loss", { gpuReadback: true, captureUi: false });
    assert.ok(frames.interrupted.center[0] > frames.beforeLoss.center[0] + 10);
  }
  const transitions = await cdp.evaluate(`(() => {
    const transition = vp36.transitions.length;
    if (${midDrag} && !${grip}.hasPointerCapture(${interrupted?.pointerId ?? 0})) {
      throw new Error("The test drag must still hold capture when the device is lost");
    }
    if (!${recreate}) vp29.beforeCreate = () => { throw new Error("Device recreation rejected"); };
    vp29.retired = vp29.runtime;
    vp29.device.destroy();
    return transition;
  })()`);
  const status = recreate ? healthy : lossFallback;
  if (recreate) await until(cdp, `vp36.transitions.slice(${transitions}).some(t => t.text.startsWith("Viewport forge3d-web · Recovering WebGPU"))`);
  await settled(cdp, status);
  assert.equal(await cdp.evaluate(`vp29.attempts[${attempts}]?.outcome`), recreate ? "created" : "rejected");
  assert.ok(await cdp.evaluate(`vp36.transitions.slice(${transitions}).some(t => t.text === "Viewport forge3d-web · Recovering WebGPU · DEVICE_LOST")`));
  assert.equal(await cdp.evaluate("vp29.retired.disposed"), true);
  if (interrupted) await releaseInterrupted(cdp, interrupted);
  const restored = await snapshot(cdp, dir, "after-device-loss");
  assert.deepEqual(restored, before);
  assert.deepEqual(await cdp.evaluate(camera), pose);
  const commands = await transforms(cdp, offset);
  assert.deepEqual(commands, []);
  frames.afterLoss = await frame(cdp, dir, recreate ? "webgpu-after-loss" : "fallback-after-loss",
    { gpuReadback: recreate, captureUi: !recreate });
  if (recreate) sameFrame(frames.afterLoss, frames.beforeLoss);
  else assert.ok(Math.abs(frames.afterLoss.center[0] - frames.beforeLoss.center[0]) < 3);
  return commands;
}

async function checkStartupFault(cdp, fault, offset) {
  const expected = fault === "missing" ? [] : fault === "device-rejected"
    ? [{ api: "requestAdapter", outcome: "available" }, { api: "requestDevice", outcome: "rejected" }]
    : [{ api: "requestAdapter", outcome: fault === "adapter-unavailable" ? "unavailable" : "rejected" }];
  if (expected.length) await until(cdp, `vp36.startup.attempts.length >= ${offset + expected.length}`);
  const attempts = await cdp.evaluate(`vp36.startup.attempts.slice(${offset})`);
  assert.equal(await cdp.evaluate("navigator.gpu === undefined"), fault === "missing");
  assert.deepEqual(attempts, expected);
  return attempts;
}

async function chooseCompatibility(cdp) {
  await activate(cdp, menuButton("View"));
  assert.equal(await cdp.evaluate(`[...document.querySelectorAll('[aria-label="Viewport renderer"] [role="menuitemcheckbox"]')]
    .some(item => item.textContent.includes("Use Compatibility editor for fallback"))`), false);
  await activate(cdp, '[...document.querySelectorAll(\'[role="menuitemradio"]\')].find(item => item.textContent.trim() === "Compatibility editor")');
  await until(cdp, 'localStorage.getItem("studio.viewport.renderer") === "compatibility"');
}

async function audit(cdp, trace, usesCompatibility) {
  const audited = await trace();
  assertRetiredEditor(audited);
  assert.equal(await cdp.evaluate("vp36.cpuDraws > 0"), usesCompatibility);
  assert.equal(audited.imports.some(url => url.includes("compatibilityEditor")), usesCompatibility);
  assert.deepEqual(audited.network.filter(({ url }) => url?.startsWith("http") &&
    !["tauri.localhost", "ipc.localhost", "asset.localhost"].includes(new URL(url).hostname)), []);
}

async function lane(name, { layout, loss, fault, empty, explicit = false, control = false, recreate = false } = {}) {
  if (values.case && !values.case.includes(name)) return;
  console.log(`VP-36 ${name}`);
  const dir = join(out, name);
  await mkdir(dir);
  const evidence = report.cases[name] = { frames: {} };
  const data = empty ? { path: join(dir, "empty.studio3d"), fixture: manifest.C, files: [] }
    : loss ? await recoveryFixture(dir) : await copyFixture(dir, layout ?? "C");
  if (empty) await copyFile((await fixturesForReplay()).empty, data.path);
  const { path, fixture, files, cube } = data;
  const fingerprints = async folder => Object.fromEntries(await Promise.all(files.map(async file => [file, await hash(join(folder, file))])));
  const originalHashes = await fingerprints(fixtureRoot);
  assert.deepEqual(await fingerprints(dir), originalHashes);
  if (files.length) assert.deepEqual(originalHashes, Object.fromEntries([[fixture.project, fixture.sourceSha256],
    ...fixture.assets.map(asset => [asset.path, asset.sha256])]));
  const status = loss ? lossFallback : layout === "A" ? compatibility("Multiple visible terrains")
    : layout === "B" ? compatibility("Terrain transform") : explicit ? explicitStatus : control ? healthy : startupStatus[fault];
  const rejectedStatus = loss ? retryRejected : startupStatus[fault] ?? status;

  await desktopRelease({ root, out: dir, report: evidence, values, role: "candidate",
    async beforeReload(cdp) {
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${observeSession})(${json(fault ?? null)}); ${loss ? `window.vp29 = (${gpuTrace})();` : ""}`,
      });
    },
  }, async (cdp, { entry, trace }) => {
    try {
      assert.equal(await cdp.evaluate("vp36.hadGpu"), true);
      if (loss) await cdp.evaluate("vp29.ready");
      const emptyHash = empty && await hash(path);
      await openAtPose(cdp, entry, path, fixture, loss || explicit ? healthy : status);
      if (fault) evidence.startup = { coldOpen: await checkStartupFault(cdp, fault, 0) };
      if (empty) {
        const view = await snapshot(cdp, dir, "opened-empty");
        assert.deepEqual(view.project.scene.objects, []);
        assert.deepEqual(view.project.selection, []);
        assert.equal(await cdp.evaluate('document.querySelectorAll("[data-object-id]").length'), 0);
        const { raster, ...image } = await captureSurface(cdp, dir, "empty");
        assert.ok(raster.data.every((value, i) => value === raster.data[i % 4]), "Empty scene drew an object or terrain mark");
        evidence.frames.empty = image;
        const retryOffset = await cdp.evaluate("vp36.startup.attempts.length");
        await menu(cdp, "View", "Retry WebGPU");
        await settled(cdp, status);
        evidence.startup.rejectedRetry = await checkStartupFault(cdp, fault, retryOffset);
        assert.deepEqual(await state(cdp), view);
        await cdp.evaluate("restoreVp36WebGpu()");
        await menu(cdp, "View", "Retry WebGPU");
        await settled(cdp, healthy);
        assert.deepEqual(await snapshot(cdp, dir, "retried-empty"), view);
        await menu(cdp, "File", "Close project");
        await until(cdp, '!document.querySelector(".viewport")');
        assert.equal(await hash(path), emptyHash);
        evidence.sourceSha256 = emptyHash;
        await audit(cdp, trace, true);
        evidence.passed = true;
        return;
      }
      if (explicit) {
        const before = await snapshot(cdp, dir, "healthy-before-override");
        const pose = await cdp.evaluate(camera);
        const { raster: _raster, ...image } = await captureSurface(cdp, dir, "healthy-before-override");
        evidence.frames.beforeOverride = image;
        await chooseCompatibility(cdp);
        await settled(cdp, status);
        assert.equal(await cdp.evaluate("!!navigator.gpu"), true);
        assert.deepEqual(await state(cdp), before);
        assert.deepEqual(await cdp.evaluate(camera), pose);
      }
      await snapshot(cdp, dir, "opened-source");
      if (loss) {
        evidence.committedBeforeLoss = await finishMove(cdp, cube, await startMove(cdp, cube));
        evidence.idleBeforeLoss = await idleWebGpu(cdp);
        evidence.lossCommands = await loseDevice(cdp, dir, cube, loss === "mid-drag", recreate, evidence.frames);
        assert.deepEqual(await cdp.evaluate("vp29.attempts.map(a => a.outcome)"), ["created", recreate ? "created" : "rejected"]);
        if (recreate) {
          evidence.idleAfterRecreation = await idleWebGpu(cdp);
          await audit(cdp, trace, false);
          evidence.passed = true;
          return;
        }
      }

      if (layout === "B") {
        await menu(cdp, "View", "Retry WebGPU");
        await settled(cdp, status);
      }
      const reopenAttempt = fault && await cdp.evaluate("vp36.startup.attempts.length");
      const copy = await editAndReopen(cdp, dir, entry, data, status, loss ? retryRejected : status, evidence, layout);
      if (fault) evidence.startup.reopen = await checkStartupFault(cdp, fault, reopenAttempt);
      const before = await snapshot(cdp, dir, "before-retry");
      const pose = await cdp.evaluate(camera);
      const subject = fixture.terrain.length ? cube : undefined;
      let beforeSuccessfulRetry = before;
      let edited = evidence.frames.reopened;
      if (fault || layout || loss) {
        const retryOffset = await mark(cdp);
        const retryAttempt = fault && await cdp.evaluate("vp36.startup.attempts.length");
        const retryDrag = loss === "mid-drag" ? await startMove(cdp, cube) : null;
        if (retryDrag) evidence.frames.retryPreview = await frame(cdp, dir, "preview-before-retry", { captureUi: false });
        await menu(cdp, "View", "Retry WebGPU");
        if (loss) await until(cdp, 'vp29.attempts.length === 4 && vp29.attempts.at(-1).outcome === "rejected"');
        if (fault) evidence.startup.rejectedRetry = await checkStartupFault(cdp, fault, retryAttempt);
        await settled(cdp, rejectedStatus);
        // The WebView can also release capture as the View menu takes focus.
        if (retryDrag) await releaseInterrupted(cdp, retryDrag, false);
        assert.deepEqual(await snapshot(cdp, dir, "after-held-retry"), before);
        assert.deepEqual(await cdp.evaluate(camera), pose);
        assert.deepEqual(evidence.rejectedRetryCommands = await transforms(cdp, retryOffset), []);
        sameFrame(evidence.frames.heldRetry = await frame(cdp, dir, "held-retry", { subject }), evidence.frames.reopened);
      }
      if (fault || loss) {
        // Use the replacement with the fault still active, then carry this
        // newly committed edit and its undo history into WebGPU.
        await activate(cdp, selectTool);
        await select(cdp, evidence.frames.heldRetry.click, [], 8);
        await select(cdp, evidence.frames.heldRetry.click, [cube]);
        // Move C's cube away from the summit so it stays visible in both renderers.
        const distance = fixture.terrain.length ? -20 : 32;
        evidence.editAfterRejection = await finishMove(cdp, cube, await startMove(cdp, cube, distance));
        const saved = await save(cdp, copy, false);
        beforeSuccessfulRetry = await snapshot(cdp, dir, "before-successful-retry");
        assert.deepEqual(beforeSuccessfulRetry.project, saved);
        assert.deepEqual(await cdp.evaluate(camera), pose);
        assert.equal(beforeSuccessfulRetry.canUndo, true);
        edited = evidence.frames.editedAfterRejection = await frame(cdp, dir, "edited-after-rejection", { subject });
        assert.ok(Math.sign(distance) * (edited.center[0] - evidence.frames.heldRetry.center[0]) > 10);
        await cdp.evaluate(loss ? "delete vp29.beforeCreate" : "restoreVp36WebGpu()");
      }
      if (!layout) {
        const successfulRetryOffset = await mark(cdp);
        await menu(cdp, "View", "Retry WebGPU");
        await settled(cdp, healthy);
        assert.deepEqual(await snapshot(cdp, dir, "after-successful-retry"), beforeSuccessfulRetry);
        assert.deepEqual(await cdp.evaluate(camera), pose);
        assert.ok(await cdp.evaluate(`${releaseProbe}.terrain.diagnosticSubmission.selectionBoxes.includes(${json(cube)})`));
        assert.deepEqual(await cdp.evaluate(`${releaseProbe}.terrain.displayedObject(${releaseProbe}.frame, ${json(cube)})?.object.translation`),
          position(object(beforeSuccessfulRetry.project, cube).transform.translation));
        const rendered = evidence.frames.successfulRetry = await frame(cdp, dir, "successful-retry", { subject,
          gpuReadback: control, captureUi: !control });
        assert.ok(Math.hypot(rendered.center[0] - edited.center[0], rendered.center[1] - edited.center[1]) < 3);
        assert.deepEqual(evidence.successfulRetryCommands = await transforms(cdp, successfulRetryOffset), []);
        if (loss) assert.deepEqual(await cdp.evaluate("vp29.attempts.map(a => a.outcome)"),
          ["created", "rejected", "rejected", "rejected", "created"]);
      }
      assert.deepEqual(await readSavedProject(copy), beforeSuccessfulRetry.project);
      evidence.savedSha256 = await hash(copy);
      if (loss) {
        evidence.resumedDrag = await finishMove(cdp, cube, await startMove(cdp, cube));
        await snapshot(cdp, dir, "after-resumed-drag");
        evidence.frames.resumedDrag = await frame(cdp, dir, "after-resumed-drag");
        evidence.idleAfterRetry = await idleWebGpu(cdp);
        assert.equal(await hash(copy), evidence.savedSha256);
      }
      if (layout) evidence.terrainControls = await checkSavedTerrainControls(cdp, dir, entry, data, status);
      evidence.sourceHashes = { before: originalHashes, after: await fingerprints(dir), repositoryAfter: await fingerprints(fixtureRoot) };
      assert.deepEqual(evidence.sourceHashes.after, originalHashes);
      assert.deepEqual(evidence.sourceHashes.repositoryAfter, originalHashes);

      await audit(cdp, trace, !control);
      evidence.passed = true;
    } finally {
      const replay = await cdp.evaluate(`({ ...vp36, attempts: window.vp29?.attempts, gpuCounts: window.vp29?.counts() })`);
      await retain(join(dir, "commands-and-transitions.json"), replay);
      evidence.transitions = replay.transitions;
      evidence.commandCounts = Object.fromEntries([...new Set(replay.calls.map(call => call.args?.command?.type ?? call.cmd))]
        .map(type => [type, replay.calls.filter(call => (call.args?.command?.type ?? call.cmd) === type).length]));
      if (loss) evidence.attempts = replay.attempts;
    }
  });
}

async function nativeOutput(cdp, dir, route, log) {
  const image = 'document.querySelector(".viewport-rendered img")';
  const start = await cdp.evaluate("releaseRenderCalls.length");
  await viewportMode(cdp, "rendered");
  await until(cdp, `${backend} === "Viewport native · Rendered mode" && ${image}?.naturalWidth === 480 &&
    ${image}?.naturalHeight === 360 && !${image}.classList.contains("is-updating")`);
  const preview = await renderCall(cdp, start, "render_frame");
  assert.equal(preview.response.renderPath, "mapscene");
  const previewPath = join(dir, `${route}-preview.png`);
  await writeFile(previewPath, Buffer.from(await cdp.evaluate(`${image}.src.split(",")[1]`), "base64"));
  const stillPath = join(dir, `${route}-still.png`);
  await cdp.evaluate(`probe.path = ${json(stillPath)}`);
  await activate(cdp, 'document.querySelector(".button--render")');
  const still = await renderCall(cdp, start, "render_still");
  assert.equal(still.response.renderPath, "mapscene");
  assert.deepEqual(still.args.view, preview.args.view);
  const sequence = join(dir, `${route}-sequence`);
  await mkdir(sequence);
  await activate(cdp, animationTab);
  await cdp.evaluate(`probe.path = ${json(sequence)}`);
  await activate(cdp, '[...document.querySelectorAll("button")].find(button => button.textContent.trim() === "Export frames…")');
  const frames = [];
  for (const index of [0, 1]) {
    const frame = await renderCall(cdp, start, "render_animation_frame", index);
    assert.equal(frame.response.evaluatedFrame, index);
    frames.push(frame);
  }
  // The animation IPC returns the evaluated frame and path. The existing
  // VP-31 trace records the renderer used by the native engine for that path.
  const records = async path => (await readFile(path, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const requests = await records(log);
  const responses = await records(`${log}.responses`);
  const keyedRenders = frames.map(({ args, response: published }) => {
    const destination = resolve(args.output);
    const request = requests.findLast(item => {
      if (!item.output) return false;
      const output = resolve(item.output);
      const staging = dirname(output);
      return dirname(staging) === dirname(destination) && basename(output) === basename(destination) &&
        /^\.forge-export-[\da-f-]{36}$/i.test(basename(staging));
    });
    assert.ok(request, `No same-directory staged engine request recorded for ${args.output}`);
    assert.equal(resolve(published.path), destination);
    const response = responses.findLast(item => item.id === request.id);
    assert.equal(response?.renderPath, "mapscene");
    return { camera: request.camera, response };
  });
  assert.notDeepEqual(keyedRenders[0].camera, keyedRenders[1].camera);
  const files = [previewPath, stillPath, ...frames.map(frame => frame.args.output)];
  return { calls: { preview, still, frames }, keyedRenders, hashes: await Promise.all(files.map(hash)) };
}

async function nativeLane(name) {
  if (values.case && !values.case.includes(name)) return;
  console.log(`VP-36 ${name}`);
  const dir = join(out, name);
  await mkdir(dir);
  const evidence = report.cases[name] = {};
  const variants = await nativeVariants({ fixtures: await fixturesForReplay(), out });
  const project = await structure(variants.mixed);
  for (const asset of project.assets) {
    const filename = basename(asset.path);
    await copyFile(asset.path, join(dir, filename));
    asset.path = filename;
  }
  const path = join(dir, "mixed-native.studio3d");
  await retain(path, project);
  const sourceSha256 = await hash(path);
  const log = process.env.VP31_RENDER_LOG = join(dir, "native-requests.jsonl");
  process.env.WGPU_BACKEND = process.env.WGPU_BACKENDS = "vulkan";
  process.env.PYTHONPATH = [join(root, "scripts", "vp30-33"), process.env.PYTHONPATH].filter(Boolean).join(delimiter);
  await desktopRelease({ root, out: dir, report: evidence, values, role: "candidate",
    beforeReload: cdp => cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${observeSession})(null)` }),
  }, async (cdp, { entry, trace }) => {
    evidence.engine = await invoke(cdp, "forge3d_probe", { force: false });
    const observed = await observeReleaseViewport(cdp, entry, false);
    await open(cdp, path);
    await fitViewport(cdp, 480, 360);
    await observed();
    await settled(cdp, healthy);
    const cameraView = 'document.querySelector(\'button[title^="Camera view"]\')';
    if (await cdp.evaluate(`${cameraView}.getAttribute("aria-pressed") === "false"`)) await activate(cdp, cameraView);
    await cdp.evaluate(raf);
    evidence.auto = await nativeOutput(cdp, dir, "auto", log);
    assert.equal(await hash(path), sourceSha256);
    await viewportMode(cdp, "material");
    await settled(cdp, healthy);
    await chooseCompatibility(cdp);
    await settled(cdp, explicitStatus);
    evidence.compatibility = await nativeOutput(cdp, dir, "compatibility", log);
    assert.deepEqual(evidence.compatibility.hashes, evidence.auto.hashes);
    assert.equal(await hash(path), sourceSha256);
    evidence.sourceSha256 = sourceSha256;
    await viewportMode(cdp, "material");
    await settled(cdp, explicitStatus);
    await audit(cdp, trace, true);
    evidence.transitions = await cdp.evaluate("vp36.transitions");
    evidence.passed = true;
  });
}

const matrix = [["blocked-C", { fault: "missing" }],
  ...["adapter-unavailable", "adapter-rejected", "device-rejected"].map(fault => [`${fault}-C`, { fault }]),
  ["explicit-C", { explicit: true }], ["healthy-C", { control: true }],
  ["loss-idle", { loss: "idle" }], ["loss-mid-drag", { loss: "mid-drag" }],
  ["recreate-idle", { loss: "idle", recreate: true }], ["recreate-mid-drag", { loss: "mid-drag", recreate: true }],
  ["saved-A", { layout: "A" }], ["saved-B", { layout: "B" }],
  ...Object.keys(startupStatus).map(fault => [`${fault}-empty`, { fault, empty: true }]), ["native-output", null]];

export async function runFallbackMatrix(replay = "vp36") {
  report.replay = replay;
  const cases = matrix.filter(([name]) => replay === "vp18" ? ["saved-A", "saved-B", "healthy-C"].includes(name)
    : replay === "vp29" ? /^(loss|recreate)-/.test(name) : true);
  assert.ok(cases.some(([name]) => !values.case || values.case.includes(name)), `Unknown ${replay} case: ${values.case}`);
  console.log(`${replay.toUpperCase()} evidence`, out);
  for (const [name, options] of cases) {
    try { if (options) await lane(name, options); else await nativeLane(name); }
    catch (error) {
      const result = report.cases[name] ??= {};
      result.passed = false;
      result.failure = [error.stack ?? String(error), error.cause?.message].filter(Boolean).join("\n");
      console.error(result.failure);
    }
    await retain(join(out, "results.json"), report);
  }
  report.passed = Object.values(report.cases).every(result => result.passed);
  await retain(join(out, "results.json"), report);
  assert.ok(report.passed, `${replay.toUpperCase()} replay failed. See ${join(out, "results.json")}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runFallbackMatrix();
