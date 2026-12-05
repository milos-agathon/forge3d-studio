import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decodePng, encodePng } from "@forge3d/web";
import "./prepare-viewport-runtime.mjs";
import { desktop, fieldCheckout, until } from "./viewport-desktop.mjs";
import { CUBE_ID, FIELD_REVISION, TERRAIN_ID, verifyProvenance } from "./vp01/fixture.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { readFrame } from "./vp05/page.mjs";
import { projectWebGpu, setPose } from "./vp18/page.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: {
  out: { type: "string" }, field: { type: "string" }, shell: { type: "string" }, "field-shell": { type: "string" },
  "engine-pythonpath": { type: "string" },
} });
const field = fieldCheckout(root, values.field);
const scratch = join(root, ".preview");
await mkdir(scratch, { recursive: true });
const out = values.out ? resolve(values.out) : await mkdtemp(join(scratch, "vp21-evidence-"));
if (values.out) await mkdir(out);
const profiles = await mkdtemp(join(scratch, "vp21-webviews-"));
console.log("VP-21 evidence", out);

const python = process.env.FORGE3D_STUDIO_PYTHON ?? execFileSync("python", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
process.env.FORGE3D_STUDIO_PYTHON = python;
process.env.PYTHONDONTWRITEBYTECODE = "1";
if (values["engine-pythonpath"]) process.env.PYTHONPATH = resolve(values["engine-pythonpath"]);
const json = JSON.stringify;
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const report = { base: git("rev-parse", "HEAD"), field: FIELD_REVISION, vendoredRuntime: await verifyProvenance(),
  engineVersion: execFileSync(python, ["-c", "import forge3d; print(forge3d.__version__)"], { encoding: "utf8" }).trim(),
  fixtures: {}, frames: {}, maskedDeltas: {}, landmarks: {}, errors: [], offline: { blocked: [], externalWebSockets: [] } };

const size = [704, 512], resized = [580, 440], aim = [0, 0.9, 0];
const headings = [[0, 2.45, 8.6], [3.15, 2.45, 7.999]];
const exposure = 1.17, alternateExposure = 0.72;
const hdrId = "21000000-0000-4000-8000-000000000001";
const sphereId = "21000000-0000-4000-8000-000000000002";
const projectId = "21000000-0000-4000-8000-000000000003";
const neutral = { material: [20, 24, 27], solid: [14, 17, 19] };
const clayCentre = [-1.22, 0.79, 0.36], sphereCentre = [1.32, 0.9, 0.36];
const activeHdr = join(out, "environment.hdr");

function radiance(replacement) {
  const width = 256, height = 128;
  const data = Buffer.alloc(width * height * 4);
  const greenLamp = [.225, .448, .014, .023, [.04, 1.7, .07]];
  const lamps = replacement
    ? [[.27, .38, .08, .11, [.2, .35, 3.5]], [.87, .21, .075, .13, [.06, .48, 3.4]]]
    : [greenLamp, [.66, .32, .13, .12, [3.7, .91, .05]], [.45, .26, .08, .11, [.17, .24, .93]]];
  for (let y = 0; y < height; y++) {
    const v = (y + .5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + .5) / width;
      const rgb = replacement ? [.095, .19, .37 - .2 * v] : [.34 - .23 * v, .12 - .05 * v, .09];
      for (const [cx, cy, sx, sy, color] of lamps) {
        const du = Math.min(Math.abs(u - cx), 1 - Math.abs(u - cx));
        const weight = Math.exp(-.5 * ((du / sx) ** 2 + ((v - cy) / sy) ** 2));
        for (let c = 0; c < 3; c++) rgb[c] += color[c] * weight;
      }
      const exponent = Math.floor(Math.log2(Math.max(...rgb))) + 1;
      const offset = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) data[offset + c] = Math.floor(rgb[c] * 2 ** (8 - exponent));
      data[offset + 3] = exponent + 128;
    }
  }
  return Buffer.concat([Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`), data]);
}

const primary = radiance(false), replacement = radiance(true);
assert.equal(primary.length, replacement.length);
for (const [name, bytes] of [["asymmetric.hdr", primary], ["replacement.hdr", replacement]]) {
  await writeFile(join(out, name), bytes);
  report.fixtures[name] = sha256(bytes);
}
await writeFile(activeHdr, primary);
const dem = join(out, "clay-dem.tif");
execFileSync(python, ["-c", `
import sys, numpy as np, rasterio
from rasterio.transform import from_origin
y, x = np.indices((64, 64))
z = (100 + 22*np.exp(-((x-15)**2+(y-18)**2)/330) + 10*np.exp(-((x-52)**2+(y-33)**2)/180)).astype('float32')
with rasterio.open(sys.argv[1], 'w', driver='GTiff', width=64, height=64, count=1, dtype=z.dtype,
                   crs='EPSG:32612', transform=from_origin(400000, 4100640, 10, 10)) as dst:
    dst.write(z, 1)
`, dem]);
const project = await readJson(join(root, "samples", "bryce-terrain.studio3d"));
const terrain = project.scene.objects.find(object => object.id === TERRAIN_ID);
const demAsset = project.assets.find(asset => asset.id === terrain.kind.asset);
const demBytes = await readFile(dem);
report.fixtures["clay-dem.tif"] = sha256(demBytes);
Object.assign(demAsset, { path: dem, name: "clay-dem.tif", byteSize: demBytes.length });
Object.assign(terrain.kind, { dimensions: [64, 64], worldSpanXz: [640, 640], worldOriginXz: [400320, -4100320],
  elevationRange: [100, 123], zScale: 1 });
delete terrain.kind.overlay;
terrain.transform.scale = { x: .57, y: .57, z: .57 };
const sun = project.scene.objects.find(object => object.kind.type === "light");
sun.transform.translation = { x: 50, y: 80, z: 50 };
sun.kind.intensity = .55;
const sample = await readJson(join(root, "samples", "cube-animation.studio3d"));
const clay = sample.scene.objects.find(object => object.id === CUBE_ID);
const sphere = structuredClone(clay);
const xyz = ([x, y, z]) => ({ x, y, z });
clay.name = "Rough clay";
clay.transform.translation = xyz(clayCentre);
clay.kind.source.primitive.size = 1.48;
Object.assign(clay.kind.material, { baseColor: [.35, .29, .24], roughness: .88, metallic: 0 });
Object.assign(sphere, { id: sphereId, name: "Reflective sphere" });
sphere.transform.translation = xyz(sphereCentre);
sphere.kind.source.primitive = { type: "sphere", radius: .79 };
Object.assign(sphere.kind.material, { baseColor: [.88, .91, .94], roughness: .12, metallic: 1 });
Object.assign(project, { id: projectId, name: "VP-21 Environment", selection: [], cartography: [],
  assets: [demAsset, { id: hdrId, name: "environment.hdr", kind: "hdr", path: activeHdr, byteSize: primary.length }],
  viewport: { mode: "material", gridVisible: false, hillshade: false } });
Object.assign(project.scene, { objects: [terrain, clay, sphere, sun], activeCamera: null });
Object.assign(project.render, { environment: null, iblIntensity: 1, environmentBackgroundIntensity: 1,
  exposure, width: 640, height: 360, shadows: false, sunVisibility: false });
const fixture = join(out, "lighting.studio3d");
const projectBytes = json(project, null, 2);
await writeFile(fixture, projectBytes);
report.fixtures["lighting.studio3d"] = sha256(projectBytes);

// All browser requests stay on the development origin or Tauri's IPC/asset protocols.
async function offline(cdp) {
  const local = new URL(cdp.page.url);
  const external = raw => {
    const url = new URL(raw);
    return /^(https?|wss?):$/.test(url.protocol) && url.host !== local.host &&
      !["http://ipc.localhost", "http://asset.localhost"].includes(url.origin);
  };
  report.offline.origin = local.origin;
  await cdp.send("Network.enable");
  cdp.on("Network.webSocketCreated", ({ url }) => { if (external(url)) report.offline.externalWebSockets.push(url); });
  cdp.on("Fetch.requestPaused", ({ requestId, request: { url } }) => {
    const blocked = external(url);
    if (blocked) report.offline.blocked.push(url);
    const respond = blocked
      ? cdp.send("Fetch.failRequest", { requestId, errorReason: "InternetDisconnected" })
      : cdp.send("Fetch.continueRequest", { requestId });
    void respond.catch(error => {
      // Reload cancels outstanding requests and retires their interception IDs.
      if (!error.message.includes("Invalid InterceptionId")) report.errors.push({ role: "candidate network", error: error.message });
    });
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
}

function observePage() {
  const trace = window.vp21 = { hdr: [], decodedHdr: [], ibl: [], fromLinear: [], submitted: 0, native: {} };
  const fetch = window.fetch;
  window.fetch = async function (resource, init) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    const command = url.hostname === "ipc.localhost" && decodeURIComponent(url.pathname.slice(1));
    if (command === "plugin:dialog|open" || command === "plugin:dialog|save") {
      return new Response(JSON.stringify(trace.dialogPath), {
        headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
      });
    }
    const read = command === "read_hdr" ? { path: JSON.parse(init.body).path, delivered: false } : null;
    if (read) trace.hdr.push(read);
    const held = read && trace.holdNextHdr;
    if (held) trace.holdNextHdr = false;
    const response = await fetch.apply(this, arguments);
    if (read) {
      read.ok = response.headers.get("Tauri-Response") === "ok";
      if (held) await new Promise(resolve => { trace.releaseHdr = resolve; read.held = true; });
      read.delivered = true;
    }
    if (command === "render_frame" || command === "render_still") {
      const body = await response.clone().json();
      trace.native[command] = { ok: response.headers.get("Tauri-Response") === "ok",
        width: body?.width, height: body?.height, path: body?.path, renderPath: body?.renderPath,
        error: typeof body === "string" ? body : undefined };
    }
    return response;
  };
}

async function observeGpu() {
  const { Forge3DRuntime, ImageBasedLighting } = await import("/forge3d-web/index.js");
  const render = Forge3DRuntime.prototype.render;
  Forge3DRuntime.prototype.render = function () {
    const submitted = render.apply(this, arguments);
    if (submitted && window.forge3dViewportDiagnostics?.().terrainViewport.owns(this)) vp21.submitted++;
    return submitted;
  };
  const setIbl = Forge3DRuntime.prototype.setIbl;
  Forge3DRuntime.prototype.setIbl = function (ibl) {
    setIbl.call(this, ibl);
    vp21.ibl.push(ibl && { intensity: ibl.intensity, source: ibl.source.sourceHash });
  };
  const fromLinear = ImageBasedLighting.fromLinear;
  ImageBasedLighting.fromLinear = function (image, options) {
    vp21.fromLinear.push([image.width, image.height]);
    if (image.width === 256 && image.height === 128) vp21.decodedHdr.push(new WeakRef(image.data.buffer));
    return fromLinear.call(this, image, options);
  };
}

async function action(method, ...args) {
  const viewport = document.querySelector(".viewport");
  let fiber = viewport[Object.keys(viewport).find(key => key.startsWith("__reactFiber"))];
  for (; fiber; fiber = fiber.return) {
    const session = fiber.memoizedProps?.value;
    if (session?.state?.project && session.actions?.[method]) return session.actions[method](...args);
  }
  throw Error("Studio session actions unavailable");
}

async function editControl(label, value) {
  const input = [...document.querySelectorAll("label.field")].find(node => node.querySelector(".field-label")?.textContent === label)?.querySelector("input");
  if (!input || input.disabled) throw Error("Unavailable control " + label);
  if (input.type === "number") input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(value));
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise(requestAnimationFrame);
  if (input.type === "number") input.blur();
  else input.dispatchEvent(new KeyboardEvent("keyup", { key: "End", bubbles: true }));
}

function clip() {
  const viewport = document.querySelector(".viewport");
  const rect = viewport.getBoundingClientRect();
  return { x: rect.x + viewport.clientLeft, y: rect.y + viewport.clientTop, width: viewport.clientWidth, height: viewport.clientHeight };
}

const captures = new Map();
let nativeFailure;
const raf = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
const sessionState = '__TAURI_INTERNALS__.invoke("project_state")';
const d = "forge3dViewportDiagnostics()";
const host = d + ".terrainViewport";
const submitted = host + ".diagnosticSubmission";
const appearance = host + ".diagnosticAppearance";
const backend = 'document.querySelector("[data-viewport-backend]")?.textContent.trim()';

async function replay(cdp, role) {
  const gpu = role === "candidate", reference = role === "field";
  const ev = expression => cdp.evaluate(expression);
  const call = (fn, ...args) => ev(`(${fn})(${args.map(arg => json(arg)).join(",")})`);
  const wait = expression => until(cdp, expression);
  const runtime = reference ? "window.__vp01FieldDiagnostics?.().runtime" : `window.forge3dViewportDiagnostics?.().runtime`;
  const canvas = gpu ? 'document.querySelector(".viewport-canvas--terrain")' : `${runtime}?.renderer.domElement`;
  await cdp.send("Runtime.enable");
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails }) => report.errors.push({
    role, error: exceptionDetails.exception?.description ?? exceptionDetails.text,
  }));
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${observePage})()
    ${gpu ? `;(${observeContexts})(true, "document")` : ""}` });
  const opened = await ev(`localStorage.setItem("studio.viewport.mapGrid", "0");
    localStorage.setItem("studio.viewport.renderer", ${json(role === "editor" ? "three" : "auto")});
    __TAURI_INTERNALS__.invoke("open_project", { path: ${json(fixture)} })`);
  assert.equal(opened.project.id, projectId);
  await ev("window.vp21Leaving = true");
  await cdp.send("Page.reload", { ignoreCache: true });
  await wait("!window.vp21Leaving && !!document.querySelector('.viewport') && !!window.vp21");
  await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
    const style = document.createElement('style');
    style.textContent = '.viewport > :not(.viewport-canvas, .viewport-terrain-surface, .viewport-rendered) { visibility: hidden }';
    document.head.append(style);
    document.querySelector('[role="tab"][aria-label="Lighting"]').click()`);
  await wait(`!!${canvas}`);
  if (gpu) await call(observeGpu);

  let width, height, pose, mode = "material", currentIbl = 1, currentBackground = 1, currentExposure = exposure;
  let environmentId = null, minSequence = 0, revision;
  const seq = () => gpu ? ev(`${submitted}?.sequence ?? 0`) : 0;
  const framebuffer = () => `${canvas}?.width === ${width} && ${canvas}.height === ${height} && !${canvas}.hidden`;
  const settled = async () => {
    await wait(gpu ? `(${framebuffer()}) && (${submitted}?.sequence ?? 0) > ${minSequence}
      && ${submitted}.projectId === ${json(projectId)} && ${submitted}.terrain?.objectId === ${json(TERRAIN_ID)}
      && ${appearance}?.skyIntensity === ${currentIbl}
      && (${appearance}.iblEnvironmentRevision ?? null) === ${currentIbl && environmentId ? json(revision) : "null"}
      && ${appearance}.backgroundIntensity === ${mode === "material" && environmentId && currentBackground > .001 ? currentBackground : 0}
      && (${appearance}.backgroundEnvironmentRevision ?? null) === ${mode === "material" && environmentId && currentBackground > .001 ? json(revision) : "null"}
      && ${d}.frame.settings.mode === ${json(mode)} && ${d}.frame.settings.exposure === ${currentExposure}`
      : `(${framebuffer()}) && !!${runtime}.environmentBackground === ${!!environmentId}
      && ${runtime}.renderer.toneMappingExposure === ${currentExposure}
      && ${runtime}.objects.get(${json(TERRAIN_ID)})?.children.some(mesh => mesh.userData.elevation)`);
    await ev(raf);
  };
  const position = async (eye, dimensions = [width, height]) => {
    pose = eye;
    [width, height] = dimensions;
    minSequence = await seq();
    await ev(`void Object.assign(document.querySelector(".viewport").style,
      { boxSizing: "content-box", flex: "none", width: "${width}px", height: "${height}px" })`);
    await call(setPose, role, eye, aim);
    await settled();
  };
  const getRender = () => ev(sessionState + ".then(s => s.project.render)");
  const renderPatch = async patch => {
    minSequence = await seq();
    const result = await call(action, "apply", { type: "setRenderSettings", render: { ...await getRender(), ...patch } });
    assert.ok(result, "Render settings command was rejected");
  };
  const refreshRevision = async previous => {
    if (!gpu) return;
    const setting = d + ".frame.settings.environmentRevision";
    await wait(environmentId ? `!!${setting} && ${setting} !== ${previous ? json(previous) : "undefined"}` : `!${setting}`);
    revision = await ev(setting);
  };
  const selectHdr = async id => {
    environmentId = id;
    await renderPatch({ environment: id });
    await refreshRevision();
    await settled();
  };
  const clickEnvironment = label => ev(`{
    const section = [...document.querySelectorAll(".inspector-section")]
      .find(node => node.querySelector("h3")?.textContent === "Environment");
    const button = [...section.querySelectorAll("button")].find(node => node.textContent.trim() === ${json(label)});
    button.click();
  }`);
  const changeControl = async (key, label, value, useCommand = false) => {
    if ((await getRender())[key] === value) return;
    minSequence = await seq();
    if (useCommand) await renderPatch({ [key]: value });
    else await call(editControl, label, value);
    await wait(sessionState + `.then(s => s.project.render[${json(key)}] === ${value})`);
  };
  const ibl = async value => {
    await changeControl("iblIntensity", "Environment / IBL intensity", value);
    currentIbl = value;
    await settled();
  };
  const background = async value => {
    await changeControl("environmentBackgroundIntensity", "Background intensity", value, value === .001);
    currentBackground = value;
    await settled();
  };
  const setMode = async next => {
    minSequence = await seq();
    mode = next;
    await ev(`[...document.querySelectorAll('[aria-label="Viewport mode"] button')].find(
      button => button.textContent.trim().toLowerCase() === ${json(next)}).click()`);
    await wait(sessionState + `.then(s => s.project.viewport.mode === ${json(next)})`);
    if (next !== "rendered") await settled();
  };
  const grab = async tag => {
    await settled();
    const [bounds, render, status] = await Promise.all([call(clip), getRender(), reference ? "Field Instrument · three.js" : ev(backend)]);
    const { iblIntensity, environmentBackgroundIntensity, exposure: actualExposure, environment } = render;
    assert.deepEqual([bounds.width, bounds.height], [width, height]);
    assert.deepEqual([iblIntensity, environmentBackgroundIntensity, actualExposure, environment],
      [currentIbl, currentBackground, currentExposure, environmentId]);
    const screenshot = role + "-" + tag + ".png";
    const png = await cdp.screenshot(bounds);
    await writeFile(join(out, screenshot), png);
    const image = decodePng(png);
    assert.deepEqual([image.width, image.height], [width, height]);
    const camera = gpu ? await ev(d + ".frame.camera") : await ev(`({ eye: ${runtime}.camera.position.toArray(),
      aim: { orbitTarget: ${runtime}.orbit.target.toArray() }, fovYDegrees: ${runtime}.camera.fov })`);
    camera.eye.forEach((value, i) => assert.ok(Math.abs(value - pose[i]) < 1e-5, "Camera eye drifted"));
    camera.aim.orbitTarget.forEach((value, i) => assert.ok(Math.abs(value - aim[i]) < 1e-5, "Camera aim drifted"));
    const row = { screenshot, sha256: sha256(png), backend: status, mode, width, height, camera,
      iblIntensity, environmentBackgroundIntensity, exposure: actualExposure, environment };
    if (gpu) {
      const frame = await ev(submitted);
      assert.match(status, /forge3d-web · WebGPU available/);
      assert.ok([CUBE_ID, sphereId, TERRAIN_ID].every(id => frame.visibleIds.includes(id)), "Draw must submit clay, sphere and terrain");
      row.sequence = frame.sequence;
      row.submissionCount = await ev("vp21.submitted");
      assert.ok(row.submissionCount > 0, "The vendored runtime must submit a frame");
      row.appearance = await ev(appearance);
      row.iblSource = await ev("vp21.ibl.at(-1)?.source ?? null");
    } else {
      assert.equal(await ev(runtime + ".renderer.getContext().constructor.name"), "WebGL2RenderingContext");
      if (role === "editor") assert.match(status, /three\.js · View menu override/);
    }
    captures.set(role + "-" + tag, image);
    report.frames[role + "-" + tag] = row;
    return row;
  };

  console.log("VP-21", role);
  await position(headings[0], size);
  if (gpu) {
    const contexts = await ev('__vp01Contexts.filter(call => call.requested.includes("webgl"))');
    assert.ok(contexts.length && contexts.every(call => call.result === null), "WebGL must be disabled from startup");
    assert.equal(await ev("!!" + d + ".runtime"), false);
    report.contexts = contexts;
    report.adapter = await ev(host + ".diagnosticRuntime.getCapabilities()");
    await grab("builtin-before");
  }
  await selectHdr(hdrId);
  const full = await grab("material-full");
  if (role === "editor") return;
  if (gpu) {
    const rgba = Buffer.from(await call(readFrame, false), "base64");
    const centres = await call(projectWebGpu, [clayCentre, sphereCentre, [0, 0, 2.4]]);
    await captureMasks(rgba, width, height, centres);
    await position(headings[0]);
    await grab("material-repeat");
    for (const value of [0, .5, 1]) {
      await ibl(value);
      await grab("material-ibl-" + value);
    }
    for (const value of [0, .001, .5, 1]) {
      await background(value);
      await grab("material-background-" + value);
    }
    await setMode("solid");
    for (const value of [0, .5, 1]) {
      await ibl(value);
      await grab("solid-ibl-" + value);
    }
    await position(headings[0]);
    await grab("solid-repeat");
    await setMode("material");
    assert.equal(await ev("vp21.hdr.length"), 1, "Orbit and slider changes reuse the local HDR");
    assert.equal(await ev("vp21.fromLinear.filter(([w, h]) => w === 256 && h === 128).length"), 1);
  } else {
    await background(.5);
    await grab("material-background-0.5");
    await background(1);
  }
  await position(headings[1]);
  await grab("orbit");
  await position(headings[1], resized);
  await grab("resized");
  currentExposure = alternateExposure;
  await renderPatch({ exposure: currentExposure });
  await grab("alternate-exposure");
  if (!gpu) return;

  currentExposure = exposure;
  await renderPatch({ exposure });
  await position(headings[0], size);
  const relink = async () => {
    minSequence = await seq();
    const previous = revision;
    await ev(`vp21.dialogPath = ${json(activeHdr)}`);
    await call(action, "relinkAsset", hdrId);
    await refreshRevision(previous);
    assert.deepEqual(JSON.parse(revision).slice(0, 3), JSON.parse(previous).slice(0, 3));
    assert.ok(JSON.parse(revision)[3] > JSON.parse(previous)[3], "Same-path relink must advance the asset generation");
  };
  await ev("vp21.holdNextHdr = true");
  await relink();
  await wait("vp21.hdr[1]?.held");
  await writeFile(activeHdr, replacement);
  await relink();
  const changed = await grab("replaced");
  assert.notEqual(changed.appearance.iblEnvironmentRevision, full.appearance.iblEnvironmentRevision);
  assert.notEqual(changed.iblSource, full.iblSource);
  await ev("vp21.releaseHdr()");
  await wait("vp21.hdr[1].delivered");
  await grab("after-stale-response");

  const retainedHdr = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    return ev(`vp21.decodedHdr.flatMap((ref, index) => {
      const pixels = ref.deref();
      return pixels ? [{ index, bytes: pixels.byteLength }] : [];
    })`);
  };
  const beforeReplace = await retainedHdr();
  const replacementPath = join(out, "asymmetric.hdr");
  minSequence = await seq();
  await ev(`vp21.dialogPath = ${json(replacementPath)}`);
  await clickEnvironment("Replace HDRI…");
  await wait(sessionState + `.then(s => s.project.render.environment && s.project.render.environment !== ${json(hdrId)})`);
  environmentId = (await getRender()).environment;
  const importedId = environmentId;
  await refreshRevision(revision);
  const buttonReplaced = await grab("button-replaced");
  assert.notEqual(buttonReplaced.iblSource, changed.iblSource);
  const afterReplace = await retainedHdr();

  minSequence = await seq();
  await clickEnvironment("Remove");
  await wait(sessionState + ".then(s => s.project.render.environment === null)");
  environmentId = null;
  await refreshRevision();
  const cleared = await grab("builtin-after");
  assert.equal(cleared.iblSource, report.frames["candidate-builtin-before"].iblSource);
  const afterRemove = await retainedHdr();
  const assets = await ev(sessionState + ".then(s => s.project.assets.map(asset => asset.id))");
  assert.ok(assets.includes(hdrId) && assets.includes(importedId), "Both HDR assets must still be listed after removal");
  report.decodedHdrLifetime = { beforeReplace, afterReplace, afterRemove, assets };
  const bytes = 256 * 128 * 4 * Float32Array.BYTES_PER_ELEMENT;
  assert.deepEqual({ beforeReplace, afterReplace, afterRemove }, {
    beforeReplace: [{ index: 1, bytes }], afterReplace: [{ index: 2, bytes }], afterRemove: [],
  }, "Replace HDRI… and Remove must release the retired decoded images");

  report.hdrReads = await ev("vp21.hdr");
  report.iblUploads = await ev("vp21.ibl");
  report.linearIblSources = await ev("vp21.fromLinear");
  assert.deepEqual(report.hdrReads.map(read => read.path), [activeHdr, activeHdr, activeHdr, replacementPath]);
  assert.ok(report.hdrReads.every(read => read.ok && read.delivered));
  assert.equal(report.linearIblSources.filter(([w, h]) => w === 256 && h === 128).length, 3);
  checkSweeps();

  try {
    await selectHdr(hdrId);
    assert.equal(await ev("vp21.hdr.length"), 5, "Selecting a retired asset must read it again");
    const afterReselect = await retainedHdr();
    report.decodedHdrLifetime.afterReselect = afterReselect;
    assert.deepEqual(afterReselect, [{ index: 3, bytes }]);
    await setMode("rendered");
    const problem = 'document.querySelector(".viewport-problem")?.textContent';
    await wait(`(/native · Rendered mode/.test(${backend}) && !!document.querySelector(".viewport-rendered img")?.naturalWidth)
      || !!${problem}`);
    report.native = { backend: await ev(backend), problem: await ev(problem), ...await ev("vp21.native") };
    assert.ok(report.native.render_frame?.ok && !report.native.problem, json(report.native));
    await writeFile(join(out, "candidate-native-rendered.png"), await cdp.screenshot(await call(clip)));
    const still = join(out, "candidate-native-export.png");
    await ev(`vp21.dialogPath = ${json(still)}`);
    await call(action, "renderStill");
    await wait("!!vp21.native.render_still");
    const reply = await ev("vp21.native.render_still");
    report.native.render_still = reply;
    assert.ok(reply.ok, json(reply));
    const exported = decodePng(await readFile(still));
    assert.deepEqual([exported.width, exported.height], [640, 360]);
  } catch (error) {
    nativeFailure = error;
    report.nativeFailure = error.message;
    console.log("VP-21 native control", error.message);
  }
}

const masks = new Map();
async function captureMasks(rgba, width, height, centres) {
  assert.equal(rgba.length, width * height * 4);
  const outPixels = new Uint8Array(rgba.length), radius = 3;
  for (let y = radius; y < height - radius; y++) {
    for (let x = radius; x < width - radius; x++) {
      const i = y * width + x, alpha = rgba[4 * i + 3];
      if (alpha !== 0 && alpha !== 255) continue;
      let interior = true;
      for (let dy = -radius; dy <= radius && interior; dy++) {
        for (let dx = -radius; dx <= radius; dx++) interior &&= rgba[4 * (i + dy * width + dx) + 3] === alpha;
      }
      if (!interior) continue;
      const name = alpha === 0 ? "sky" : "opaque";
      (masks.get(name) ?? masks.set(name, []).get(name)).push(i);
      outPixels.set(alpha === 0 ? [0, 110, 255, 255] : [255, 135, 0, 255], i * 4);
    }
  }
  for (const [index, name] of ["clay", "sphere", "terrain"].entries()) {
    const [cx, cy] = centres[index];
    masks.set(name, masks.get("opaque").filter(i => Math.abs(i % width - cx) < 14 && Math.abs(Math.floor(i / width) - cy) < 14));
    assert.ok(masks.get(name).length > 500, name + " needs a stable opaque interior");
  }
  for (const name of ["sky", "opaque"]) assert.ok(masks.get(name).length > width * height * .1);
  report.masks = { erosionPx: radius, objectWindowRadiusPx: 14, objectCentresPx: centres,
    counts: Object.fromEntries([...masks].map(([name, indices]) => [name, indices.length])) };
  await writeFile(join(out, "candidate-coverage-mask.png"), Buffer.from(await (await encodePng(width, height, outPixels)).arrayBuffer()));
}

function delta(a, b, indices) {
  assert.deepEqual([a.width, a.height], [b.width, b.height]);
  const sum = [0, 0, 0], maximum = [0, 0, 0];
  let changed = 0;
  for (const i of indices) {
    let differs = false;
    for (let c = 0; c < 3; c++) {
      const difference = Math.abs(a.data[4 * i + c] - b.data[4 * i + c]);
      sum[c] += difference;
      maximum[c] = Math.max(maximum[c], difference);
      differs ||= difference !== 0;
    }
    if (differs) changed++;
  }
  return { pixels: indices.length, changed, meanAbsRGB: sum.map(v => v / indices.length), maxAbsRGB: maximum };
}

function recordDelta(tag, from, to) {
  const maskStats = Object.fromEntries([...masks].map(([name, indices]) =>
    [name, delta(captures.get("candidate-" + from), captures.get("candidate-" + to), indices)]));
  report.maskedDeltas[tag] = { from, to, ...maskStats };
  return maskStats;
}

function withinNoise(label, measured, noise) {
  assert.ok(measured.maxAbsRGB.every((value, i) => value <= noise.maxAbsRGB[i]) &&
    measured.meanAbsRGB.every((value, i) => value <= noise.meanAbsRGB[i]) &&
    measured.changed <= noise.changed, label + " exceeds repeat-capture noise " + json({ measured, noise }));
}

function changed(label, measured, noise) {
  assert.ok(measured.meanAbsRGB.some((value, i) => value > noise.meanAbsRGB[i] + .25),
    label + " needs a visible change " + json(measured));
}

function flatSky(tag, expected) {
  const { data } = captures.get("candidate-" + tag);
  assert.ok(masks.get("sky").every(i => expected.every((value, c) => value === data[4 * i + c])),
    tag + " must keep the neutral background " + json(expected));
}

function checkSweeps() {
  const materialNoise = recordDelta("materialRepeat", "material-full", "material-repeat");
  const solidNoise = recordDelta("solidRepeat", "solid-ibl-1", "solid-repeat");
  for (const [from, to] of [[0, .5], [.5, 1], [0, 1]]) {
    const materialIbl = recordDelta(`materialIbl ${from}–${to}`, "material-ibl-" + from, "material-ibl-" + to);
    withinNoise("Material IBL sky", materialIbl.sky, materialNoise.sky);
    for (const surface of ["opaque", "clay", "sphere", "terrain"]) changed("Material IBL " + surface, materialIbl[surface], materialNoise[surface]);
    const materialBackground = recordDelta(`materialBackground ${from}–${to}`, "material-background-" + from, "material-background-" + to);
    withinNoise("Material background opaque", materialBackground.opaque, materialNoise.opaque);
    changed("Material background sky", materialBackground.sky, materialNoise.sky);
    const solidIbl = recordDelta(`solidIbl ${from}–${to}`, "solid-ibl-" + from, "solid-ibl-" + to);
    withinNoise("Solid IBL sky", solidIbl.sky, solidNoise.sky);
    for (const surface of ["clay", "sphere", "terrain"]) changed("Solid IBL " + surface, solidIbl[surface], solidNoise[surface]);
  }
  for (const value of [0, .5, 1]) flatSky("solid-ibl-" + value, neutral.solid);
  for (const tag of ["material-background-0", "material-background-0.001", "builtin-before", "builtin-after"]) flatSky(tag, neutral.material);
  const replacementDelta = recordDelta("equal-intensity replacement", "material-full", "replaced");
  for (const mask of ["opaque", "sphere", "sky"]) changed("HDR replacement " + mask, replacementDelta[mask], materialNoise[mask]);
  const stale = recordDelta("stale response", "replaced", "after-stale-response");
  const returned = recordDelta("replace button restores primary HDR", "material-full", "button-replaced");
  const restored = recordDelta("built-in restoration", "builtin-before", "builtin-after");
  for (const mask of ["opaque", "sky"]) {
    withinNoise("Late response " + mask, stale[mask], materialNoise[mask]);
    withinNoise("Replacement with primary HDR " + mask, returned[mask], materialNoise[mask]);
    withinNoise("Restored built-in " + mask, restored[mask], materialNoise[mask]);
  }
}

function checkLandmarks() {
  for (const tag of ["material-full", "material-background-0.5", "orbit", "resized", "alternate-exposure"]) {
    const studio = captures.get("candidate-" + tag), field = captures.get("field-" + tag);
    const sky = Array.from({ length: studio.width * Math.floor(studio.height * .36) }, (_, i) => i);
    const locate = (frame) => {
      let count = 0, weight = 0, x = 0, y = 0;
      for (const i of sky) {
        const [r, g, b] = frame.data.subarray(4 * i, 4 * i + 3);
        const green = g - Math.max(r, b) - 25;
        if (green <= 0) continue;
        count++;
        weight += green;
        x += (i % frame.width + .5) * green;
        y += (Math.floor(i / frame.width) + .5) * green;
      }
      assert.ok(count > 100, tag + " needs the asymmetric green landmark");
      return [x / weight, y / weight];
    };
    const a = locate(studio), b = locate(field);
    const distance = Math.hypot(a[0] - b[0], a[1] - b[1]);
    const skyRgb = delta(studio, field, sky);
    report.landmarks[tag] = { studio: a, field: b, distance, skyRgb };
    assert.ok(distance < 2, tag + " landmark differs from Field " + json({ a, b, distance }));
    assert.ok(skyRgb.meanAbsRGB.every(value => value < 2), tag + " sky exposure differs from Field " + json(skyRgb));
  }
  assert.ok(Math.abs(report.landmarks.orbit.studio[0] - report.landmarks["material-full"].studio[0]) > 50);
}

try {
  await desktop({ root, field, out: profiles, values, report, role: "candidate", direct: true, observeCandidate: offline },
    cdp => replay(cdp, "candidate"));
  await writeFile(activeHdr, primary);
  for (const role of ["field", "editor"]) {
    await desktop({ root, field, out: profiles, values, report, role, direct: true }, cdp => replay(cdp, role));
  }
  checkLandmarks();
  assert.deepEqual(report.offline.externalWebSockets, []);
  assert.deepEqual(report.errors, []);
  if (nativeFailure) throw nativeFailure;
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack;
  throw error;
} finally {
  await writeFile(join(out, "results.json"), json(report, null, 2));
}
