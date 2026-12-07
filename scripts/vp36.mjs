import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { arch, release, version } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PerspectiveCamera, Plane, Raycaster, Vector3 } from "three";
import { decodePng } from "../node_modules/@forge3d/web/dist/png-decode.js";
import { CUBE_ID } from "./vp01/fixture.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { beginWorldXDrag } from "./vp07-page.mjs";
import { gpuTrace } from "./vp28-trace.mjs";
import { until } from "./viewport-desktop.mjs";
import { retain, structure } from "./vp30-33/fixtures.mjs";
import { activate, backend, fitViewport, menu, open, raf, state } from "./vp30-33/page.mjs";
import { desktopRelease, observeReleaseViewport, releaseProbe } from "./vp30-33/release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: {
  shell: { type: "string" }, out: { type: "string" }, case: { type: "string", multiple: true },
} });
assert.ok(values.shell && values.out, "Usage: node scripts/vp36.mjs --shell <release exe> --out <new evidence directory> [--case <name>]");
const out = resolve(values.out);
await mkdir(out);
const fixtureRoot = join(root, "docs", "vp18-fixtures");
const manifest = await structure(join(fixtureRoot, "manifest.json"));
const report = { base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  host: { os: version(), build: release(), arch: arch(),
    gpu: execFileSync("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"], { encoding: "utf8" }).trim() },
  cases: {} };

const json = JSON.stringify;
const surface = 'document.querySelector(".viewport canvas.viewport-canvas:not([hidden])")';
const grip = 'document.querySelector(".world-x-grip")';
const camera = `${releaseProbe}.frame.camera`;
const healthy = "Viewport forge3d-web · WebGPU available";
const compatibility = reason => `Viewport compatibility editor · ${reason}`;
const blocked = compatibility("WebGPU unavailable");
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
function observeSession(blockGpu) {
  const replay = window.vp36 = { calls: [], transitions: [], pointer: [], cpuDraws: 0, hadGpu: !!navigator.gpu };
  if (blockGpu) Object.defineProperty(navigator, "gpu", { configurable: true, value: undefined });
  localStorage.setItem("studio.viewport.compatibilityFallback", "1");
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

async function settled(cdp, status) {
  await until(cdp, `${backend} === ${json(status)} && !!${surface}`);
  await cdp.evaluate(raf);
  assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll(".viewport canvas.viewport-canvas:not([hidden])")].map(c => c.className)`),
    [`viewport-canvas viewport-canvas--${status === healthy ? "terrain" : "compatibility"}`]);
  const context = (await cdp.evaluate("releaseViewport()")).live.map(entry => entry.type);
  assert.deepEqual(context, status === healthy ? ["webgpu"] : []);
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

async function projectPoint(cdp, world) {
  const [view, rect] = await cdp.evaluate(`[${camera}, ${surface}.getBoundingClientRect().toJSON()]`);
  const point = new Vector3(...world).project(cameraAt(view, rect));
  return [rect.left + (point.x + 1) * rect.width / 2, rect.top + (1 - point.y) * rect.height / 2];
}

async function frame(cdp, dir, label, { cube = true, subject, translation } = {}) {
  const screenshotFile = `${label}.png`;
  const world = translation ?? (subject && await cdp.evaluate(`${releaseProbe}.frame.objects.find(o => o.id === ${json(subject)}).translation`));
  const target = world && await projectPoint(cdp, world);
  const raster = await cdp.evaluate(`(() => {
    const canvas = ${surface};
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const png = canvas.classList.contains("viewport-canvas--compatibility") ? canvas.toDataURL("image/png").split(",")[1] : null;
    return { left, top, width, height, png };
  })()`);
  const screenshot = await cdp.screenshot();
  await writeFile(join(dir, screenshotFile), screenshot);
  const pixels = raster.png ? Buffer.from(raster.png, "base64") : screenshot;
  const pixelFile = raster.png ? `${label}-canvas.png` : screenshotFile;
  if (raster.png) await writeFile(join(dir, pixelFile), pixels);
  const image = decodePng(pixels);
  const xStart = raster.png ? 0 : Math.ceil(raster.left), yStart = raster.png ? 0 : Math.ceil(raster.top);
  const originX = raster.png ? raster.left : 0, originY = raster.png ? raster.top : 0;
  const xEnd = Math.min(image.width, xStart + raster.width), yEnd = Math.min(image.height, yStart + raster.height);
  const magentaContrast = raster.png ? 25 : 15;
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
  const draws = await cdp.evaluate("vp36.cpuDraws");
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
  await until(cdp, `vp36.cpuDraws > ${draws}`);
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

async function startMove(cdp, id) {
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
  const delta = 32;
  const expectedX = pivot.x + intersectAt(point[0] + delta, point[1]) - intersectAt(...point);
  const release = await beginWorldXDrag(cdp, expression => until(cdp, expression), { point, delta });
  assert.equal(await cdp.evaluate(`${grip}.hasPointerCapture(probe.pointer)`), true, "The held drag lost pointer capture");
  assert.deepEqual(await state(cdp), before, "Held transforms changed the committed session");
  assert.deepEqual(await transforms(cdp, offset), []);
  return { before, offset, release, expectedX, held: [point[0] + delta, point[1]] };
}

async function releaseInterrupted(cdp, drag) {
  assert.equal(await cdp.evaluate(`${grip}.hasPointerCapture(probe.pointer)`), false);
  const [x, y] = drag.held;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + 1, y, button: "left", buttons: 1 });
  assert.ok(await cdp.evaluate('vp36.pointer.findLast(p => p.type === "lostpointercapture")?.target === "world-x-grip"'));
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
  const capture = (label, visible = true, translation) => frame(cdp, dir, label, { cube: visible, subject, translation });
  const original = await snapshot(cdp, dir, "before-fallback-edit");
  await activate(cdp, 'document.querySelector(\'button[title="Select (V)"]\')');
  if (fixture.terrain.length) {
    const picks = evidence.terrainPicks = [];
    for (const terrain of fixture.terrain) {
      const peak = terrain.landmarks.find(landmark => landmark.name === "peak");
      picks.push(await pickTerrain(cdp, peak.world, terrain.uuid, peak.rawElevation));
    }
    if (!layout) {
      const below = object(original.project, fixture.occlusion.buried);
      picks.push(await pickTerrain(cdp, position(below.transform.translation), fixture.terrain[0].uuid, 300));
    }
  }
  await activate(cdp, `[...document.querySelectorAll('[aria-label="Viewport mode"] button')].find(b => b.textContent.trim() === "Material")`);
  await until(cdp, `${releaseProbe}.frame.settings.mode === "material"`);
  await cdp.evaluate(raf);
  const background = await cdp.evaluate(`(() => {
    const { left, top } = ${surface}.getBoundingClientRect();
    return [left + 50, top + 135];
  })()`);
  await select(cdp, background, []);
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
    await show(cdp, fixture.terrain[1].uuid, true);
    await settled(cdp, status);
  }
  const before = evidence.frames.before = await capture("before-transform");
  const drag = await startMove(cdp, cube);
  const { y, z } = object(drag.before.project, cube).transform.translation;
  evidence.frames.preview = await capture("transform-preview", true, subject ? [drag.expectedX, y, z] : undefined);
  evidence.completed = await finishMove(cdp, cube, drag);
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
  const saved = layout ? await inspectProtection(cdp, path, copy, cube, status, evidence) : await save(cdp, copy, copy !== path);
  sameProjectContents(saved, edited.project);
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
  await until(cdp, rowSelected(cube));
  sameFrame(evidence.frames.reopened = await capture("reopened"), after);
  return copy;
}

async function lane(name, { layout, loss } = {}) {
  if (values.case && !values.case.includes(name)) return;
  console.log(`VP-36 ${name}`);
  const dir = join(out, name);
  await mkdir(dir);
  const evidence = report.cases[name] = { frames: {} };
  const data = loss ? await recoveryFixture(dir) : await copyFixture(dir, layout ?? "C");
  const { path, fixture, files, cube } = data;
  const fingerprints = async folder => Object.fromEntries(await Promise.all(files.map(async file => [file, await hash(join(folder, file))])));
  const originalHashes = await fingerprints(fixtureRoot);
  assert.deepEqual(await fingerprints(dir), originalHashes);
  if (files.length) assert.deepEqual(originalHashes, Object.fromEntries([[fixture.project, fixture.sourceSha256],
    ...fixture.assets.map(asset => [asset.path, asset.sha256])]));
  const status = loss ? lossFallback : layout === "A" ? compatibility("Multiple visible terrains")
    : layout === "B" ? compatibility("Terrain transform") : blocked;

  await desktopRelease({ root, out: dir, report: evidence, values, role: "candidate",
    async beforeReload(cdp) {
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${observeSession})(${!layout && !loss}); ${loss ? `window.vp29 = (${gpuTrace})();` : ""}`,
      });
    },
  }, async (cdp, { entry, trace }) => {
    try {
      assert.equal(await cdp.evaluate("vp36.hadGpu"), true);
      if (loss) await cdp.evaluate("vp29.ready");
      await openAtPose(cdp, entry, path, fixture, loss ? healthy : status);
      await snapshot(cdp, dir, "opened-source");
      if (loss) {
        evidence.committedBeforeLoss = await finishMove(cdp, cube, await startMove(cdp, cube));
        const before = await snapshot(cdp, dir, "before-device-loss");
        const pose = await cdp.evaluate(camera);
        evidence.frames.beforeLoss = await frame(cdp, dir, "before-device-loss");
        const offset = await mark(cdp);
        const interrupted = loss === "mid-drag" ? await startMove(cdp, cube) : null;
        if (interrupted) {
          evidence.frames.interrupted = await frame(cdp, dir, "held-during-device-loss");
          assert.ok(evidence.frames.interrupted.center[0] > evidence.frames.beforeLoss.center[0] + 10);
          assert.equal(await cdp.evaluate(`${grip}.hasPointerCapture(probe.pointer)`), true);
        }
        await cdp.evaluate(`vp29.beforeCreate = () => { throw new Error("Device recreation rejected"); };
          vp29.retired = vp29.runtime; vp29.device.destroy();`);
        await settled(cdp, status);
        assert.ok(await cdp.evaluate('vp36.transitions.some(t => t.text === "Viewport forge3d-web · Recovering WebGPU · DEVICE_LOST")'));
        assert.deepEqual(await cdp.evaluate("vp29.attempts.map(a => a.outcome)"), ["created", "rejected"]);
        assert.equal(await cdp.evaluate("vp29.retired.disposed"), true);
        if (interrupted) await releaseInterrupted(cdp, interrupted);
        const fallback = await snapshot(cdp, dir, "after-device-loss");
        assert.deepEqual(fallback, before);
        assert.deepEqual(await cdp.evaluate(camera), pose);
        assert.deepEqual(evidence.lossCommands = await transforms(cdp, offset), []);
        evidence.frames.afterLoss = await frame(cdp, dir, "fallback-after-loss");
        assert.ok(Math.abs(evidence.frames.afterLoss.center[0] - evidence.frames.beforeLoss.center[0]) < 3);
      } else if (!layout) {
        assert.equal(await cdp.evaluate("navigator.gpu === undefined"), true);
        assert.deepEqual(await cdp.evaluate('releaseViewport().contexts.filter(c => c.name === "webgpu")'), []);
      }

      const copy = await editAndReopen(cdp, dir, entry, data, status, loss ? retryRejected : status, evidence, layout);
      const before = await snapshot(cdp, dir, "before-retry");
      const pose = await cdp.evaluate(camera);
      const retryOffset = await mark(cdp);
      const retryDrag = loss === "mid-drag" ? await startMove(cdp, cube) : null;
      if (retryDrag) evidence.frames.retryPreview = await frame(cdp, dir, "preview-before-retry");
      await menu(cdp, "View", "Retry WebGPU");
      if (loss) await until(cdp, 'vp29.attempts.length === 4 && vp29.attempts.at(-1).outcome === "rejected"');
      await settled(cdp, loss ? retryRejected : status);
      if (retryDrag) await releaseInterrupted(cdp, retryDrag);
      assert.deepEqual(await snapshot(cdp, dir, "after-held-retry"), before);
      assert.deepEqual(await cdp.evaluate(camera), pose);
      const subject = fixture.terrain.length ? cube : undefined;
      sameFrame(evidence.frames.heldRetry = await frame(cdp, dir, "held-retry", { subject }), evidence.frames.reopened);
      if (!layout) {
        await cdp.evaluate(loss ? "delete vp29.beforeCreate" : "delete navigator.gpu");
        await menu(cdp, "View", "Retry WebGPU");
        await settled(cdp, healthy);
        assert.deepEqual(await snapshot(cdp, dir, "after-successful-retry"), before);
        assert.deepEqual(await cdp.evaluate(camera), pose);
        assert.ok(await cdp.evaluate(`${releaseProbe}.terrain.diagnosticSubmission.selectionBoxes.includes(${json(cube)})`));
        assert.deepEqual(await cdp.evaluate(`${releaseProbe}.terrain.displayedObject(${releaseProbe}.frame, ${json(cube)})?.object.translation`),
          position(object(before.project, cube).transform.translation));
        const rendered = evidence.frames.successfulRetry = await frame(cdp, dir, "successful-retry", { subject });
        assert.ok(Math.hypot(rendered.center[0] - evidence.frames.reopened.center[0], rendered.center[1] - evidence.frames.reopened.center[1]) < 3);
        if (loss) assert.deepEqual(await cdp.evaluate("vp29.attempts.map(a => a.outcome)"),
          ["created", "rejected", "rejected", "rejected", "created"]);
      }
      assert.deepEqual(evidence.retryCommands = await transforms(cdp, retryOffset), []);
      assert.deepEqual(await readSavedProject(copy), before.project);
      evidence.savedSha256 = await hash(copy);
      if (loss) {
        evidence.resumedDrag = await finishMove(cdp, cube, await startMove(cdp, cube));
        await snapshot(cdp, dir, "after-resumed-drag");
        evidence.frames.resumedDrag = await frame(cdp, dir, "after-resumed-drag");
        assert.equal(await hash(copy), evidence.savedSha256);
      }
      evidence.sourceHashes = { before: originalHashes, after: await fingerprints(dir), repositoryAfter: await fingerprints(fixtureRoot) };
      assert.deepEqual(evidence.sourceHashes.after, originalHashes);
      assert.deepEqual(evidence.sourceHashes.repositoryAfter, originalHashes);

      const audited = await trace();
      assert.deepEqual(audited.imports.filter(url => /threeEditor|three\.module|OrbitControls|TransformControls/i.test(url)), []);
      assert.deepEqual(audited.contexts.filter(context => context.name.includes("webgl")), []);
      assert.deepEqual(audited.errors, []);
      assert.deepEqual(audited.uncaught, []);
      assert.ok(await cdp.evaluate("vp36.cpuDraws > 0"));
      assert.deepEqual(audited.network.filter(({ url }) => url?.startsWith("http") &&
        !["tauri.localhost", "ipc.localhost", "asset.localhost"].includes(new URL(url).hostname)), []);
      evidence.passed = true;
    } finally {
      const replay = await cdp.evaluate(`({ ...vp36, attempts: window.vp29?.attempts })`);
      await retain(join(dir, "commands-and-transitions.json"), replay);
      evidence.transitions = replay.transitions;
      evidence.commandCounts = Object.fromEntries([...new Set(replay.calls.map(call => call.args?.command?.type ?? call.cmd))]
        .map(type => [type, replay.calls.filter(call => (call.args?.command?.type ?? call.cmd) === type).length]));
      if (loss) evidence.attempts = replay.attempts;
    }
  });
}

for (const [name, options] of [["blocked-C", {}], ["loss-idle", { loss: "idle" }], ["loss-mid-drag", { loss: "mid-drag" }],
  ["saved-A", { layout: "A" }], ["saved-B", { layout: "B" }]]) {
  try { await lane(name, options); }
  catch (error) {
    report.cases[name].passed = false;
    report.cases[name].failure = error.stack ?? String(error);
    console.error(report.cases[name].failure);
  }
  await retain(join(out, "results.json"), report);
}
assert.ok(Object.keys(report.cases).length, `Unknown VP-36 case: ${values.case}`);
report.passed = Object.values(report.cases).every(result => result.passed);
await retain(join(out, "results.json"), report);
assert.ok(report.passed, `VP-36 replay failed. See ${join(out, "results.json")}`);
