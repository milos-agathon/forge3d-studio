import { runtimeTar } from "./runtime-archive.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import * as THREE from "three";
import { encodePng } from "@forge3d/web";
import { CUBE_ID, runtimeArchivePath, verifyProvenance } from "./vp01/fixture.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { launchStudio } from "./vp03/desktop.mjs";
import { sha256 } from "./vp03/identity.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const [exe, destination] = process.argv.slice(2);
assert.ok(exe && destination, "Usage: node scripts/vp26.mjs <packaged exe> <evidence directory>");
const shell = resolve(exe), out = resolve(destination);
await mkdir(out, { recursive: true });
const profiles = await mkdtemp(join(out, "profiles-"));
const provenance = await verifyProvenance();
const archive = await runtimeArchivePath();
const extracted = await mkdtemp(join(out, "archive-"));
execFileSync(runtimeTar, ["-xf", archive, "-C", extracted, "package/dist"]);
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const report = { studio: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  artifact: provenance, shellSha256: sha256(await readFile(shell)), frames: {}, loaded: {}, errors: [], blocked: [] };
const size = [1200, 800];
const eye = [9.5, 7, 11], aim = [0, 0.8, 0];
const cubePosition = [-3, 1.3, -2.92];
const studioCamera = new THREE.PerspectiveCamera(45, size[0] / size[1], 0.05, 2000);
studioCamera.position.fromArray(eye);
studioCamera.lookAt(...aim);
const xyz = ([x, y, z]) => ({ x, y, z });
const j = JSON.stringify;

const sample = await readJson(join(root, "samples/bryce-terrain.studio3d"));
const sun = sample.scene.objects.find(object => object.kind.type === "light");
sun.transform.rotationDeg = { x: -5, y: -90, z: 0 };
sun.transform.translation = { x: -30, y: 30, z: 0 };
const camera = sample.scene.objects.find(object => object.kind.type === "camera");
const angles = new THREE.Euler().setFromQuaternion(studioCamera.quaternion, "ZYX");
camera.transform.translation = xyz(eye);
camera.transform.rotationDeg = xyz([angles.x, angles.y, angles.z].map(THREE.MathUtils.radToDeg));
Object.assign(camera.kind, { near: studioCamera.near, far: studioCamera.far });
sample.scene.activeCamera = camera.id;
Object.assign(sample, { id: randomUUID(), selection: [], cartography: [],
  viewport: { ...sample.viewport, mode: "solid", gridVisible: false, hillshade: false } });
Object.assign(sample.render, { environment: null, shadows: false, sunVisibility: false,
  shadowTechnique: "pcf", shadowResolution: 4096, sunVisibilityDistance: 4000, sunVisibilitySteps: 48 });
for (const asset of sample.assets) asset.path = resolve(root, "samples", asset.path);
const animation = await readJson(join(root, "samples/cube-animation.studio3d"));
const cube = animation.scene.objects.find(object => object.id === CUBE_ID);
Object.assign(cube, { name: "Raised cube", visible: true });
cube.kind.source.primitive.size = 0.7;
cube.transform.translation = xyz(cubePosition);
const fixture = { bryce: { ...sample }, cube: { ...sample, id: randomUUID(),
  scene: { ...sample.scene, objects: [...sample.scene.objects, cube] } } };
for (const [name, project] of Object.entries(fixture)) {
  await writeFile(join(out, `${name}.studio3d`), j(project, null, 2));
}
report.fixture = { eye, aim, size, cubePosition, cubeSize: cube.kind.source.primitive.size,
  resolution: 96, elevation: 5, azimuth: 270, render: sample.render };

// Observe the exact modules that Studio imports from the embedded frontend.
async function observeGpu() {
  const trace = window.vp26Trace = { sequence: 0, renders: 0, errors: [] };
  const { Forge3DRuntime } = await import("/forge3d-web/index.js");
  const create = Forge3DRuntime.create;
  Forge3DRuntime.create = async function (...args) {
    const runtime = await create.apply(this, args);
    trace.runtime = runtime;
    trace.renders = 0;
    return runtime;
  };
  for (const [method, key] of [["setTerrain", "terrain"], ["setCamera", "camera"], ["setLighting", "lighting"],
    ["setShadows", "maps"], ["setScatterBatches", "scatter"], ["setIbl", "ibl"]]) {
    const original = Forge3DRuntime.prototype[method];
    Forge3DRuntime.prototype[method] = function (packet) {
      const result = original.call(this, packet);
      if (this === trace.runtime) trace[key] = packet;
      return result;
    };
  }
  const render = Forge3DRuntime.prototype.render;
  Forge3DRuntime.prototype.render = function () {
    const rendered = render.call(this);
    if (rendered && this === trace.runtime) { trace.renders++; trace.sequence++; }
    return rendered;
  };
  trace.ready = true;
}

function session() {
  const node = document.querySelector(".viewport");
  let fiber = node[Object.keys(node).find(key => key.startsWith("__reactFiber"))];
  for (; fiber; fiber = fiber.return) {
    const value = fiber.memoizedProps?.value;
    if (value?.actions?.apply) return value;
  }
  throw Error("Missing Studio session provider");
}

let app;
const hashes = new Map(), pending = new Set();
try {
  app = await launchStudio({ shell, endpoint: new URL("http://127.0.0.1:0"), dir: join(profiles, "webgpu"),
    root, blocked: true, packaged: true });
  const { cdp } = app;
  const ev = expression => cdp.evaluate(expression);
  const native = (command, args = {}) => ev(`__TAURI_INTERNALS__.invoke(${j(command)},${j(args)})`);
  const callSession = (method, ...args) => ev(`(${session})().actions[${j(method)}](...${j(args)})`);
  const status = `document.querySelector('[data-viewport-backend]')?.textContent.trim()`;
  const visible = `document.querySelector('.viewport-canvas--terrain')?.hidden === false`;
  const origin = new URL(cdp.page.url).origin;
  report.origin = origin;
  report.flags = app.flags;
  await cdp.send("Page.enable");
  await cdp.send("Page.bringToFront");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable", { maxTotalBufferSize: 64 * 1024 ** 2, maxResourceBufferSize: 16 * 1024 ** 2 });
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails }) => report.errors.push(exceptionDetails.exception?.description ?? exceptionDetails.text));
  cdp.on("Network.responseReceived", ({ requestId, response }) => {
    const url = new URL(response.url);
    if (url.origin === origin && url.pathname.startsWith("/forge3d-web/")) hashes.set(requestId, url.pathname);
  });
  cdp.on("Network.loadingFinished", ({ requestId }) => {
    const path = hashes.get(requestId);
    if (!path) return;
    const work = (async () => {
      const { body, base64Encoded } = await cdp.send("Network.getResponseBody", { requestId });
      const actual = Buffer.from(body, base64Encoded ? "base64" : "utf8");
      const member = "dist/" + path.slice("/forge3d-web/".length);
      const expected = await readFile(join(extracted, "package", member));
      assert.ok(actual.equals(expected), `${path} body differs from the tarball member`);
      if (provenance.artifacts[member]) assert.equal(sha256(actual), provenance.artifacts[member]);
      report.loaded[member] = sha256(actual);
    })().catch(error => report.errors.push(error.message));
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
    const url = new URL(request.url);
    const allowed = url.origin === origin || ["ipc.localhost", "asset.localhost"].includes(url.hostname);
    if (!allowed) report.blocked.push(request.url);
    void (async () => {
      // Start the observer before Studio imports the same packaged runtime.
      if (url.origin === origin && /^\/assets\/index-[^/]+\.js$/.test(url.pathname)) {
        await wait("window.vp26Trace?.ready === true");
      }
      await cdp.send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest",
        allowed ? { requestId } : { requestId, errorReason: "InternetDisconnected" });
    })().catch(error => report.errors.push(error.message));
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1840, height: 1180, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${observeContexts})(true, "document");
    localStorage.setItem("studio.viewport.mapGrid", "0"); localStorage.setItem("studio.viewport.renderer", "auto");
    void (${observeGpu})().catch(error => { window.vp26Trace.errors.push(error.message); });` });

  async function wait(expression) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (await ev(expression)) return;
      await delay(80);
    }
    throw Error(`Timed out waiting for ${expression}\n` + await ev(`JSON.stringify({status:${status},
      trace:window.vp26Trace && { errors:vp26Trace.errors, sequence:vp26Trace.sequence,
        size:[vp26Trace.runtime?.width,vp26Trace.runtime?.height], camera:vp26Trace.camera,
        terrain:vp26Trace.terrain?.width, visibility:vp26Trace.terrain?.sunVisibility,
        sun:vp26Trace.lighting?.lights[0], shadows:vp26Trace.maps?.config },
      viewport:[document.querySelector('.viewport')?.clientWidth,document.querySelector('.viewport')?.clientHeight,devicePixelRatio],
      ui:document.body.innerText.slice(-650)})`));
  }

  async function reload() {
    await ev("window.vp26Leaving = true");
    await cdp.send("Page.reload", { ignoreCache: true });
    await wait("!window.vp26Leaving && !!document.querySelector('.viewport')");
    await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
      const viewport = document.querySelector(".viewport");
      Object.assign(viewport.style, { boxSizing: "content-box", flex: "none", width: "${size[0]}px", height: "${size[1]}px" });
      `);
  }

  async function capture(tag, render, hasCube, after = 0) {
    const cold = tag === "cold-default";
    const fixedPose = cold ? "true" : `vp26Trace.runtime.width === ${size[0]} && vp26Trace.runtime.height === ${size[1]} &&
      vp26Trace.camera?.position.every((value, axis) =>
      Math.abs(value - ${j(eye)}[axis] * (vp26Trace.terrain.width - 1) * vp26Trace.terrain.spacing[0] / 12) < 0.02)`;
    await wait(`(${status})?.includes("forge3d-web · WebGPU available") && ${visible} &&
      (window.vp26Trace?.sequence ?? 0) > ${after} && vp26Trace.terrain?.width === 96 &&
      ${fixedPose} &&
      vp26Trace.maps?.config.enabled === ${render.shadows} && vp26Trace.terrain.sunVisibility?.enabled === ${render.sunVisibility} &&
      vp26Trace.lighting?.lights[0].intensity === ${render.sunIntensity} &&
      !!vp26Trace.scatter?.some(batch => batch.castsShadow) === ${hasCube}`);
    const state = await ev(`(() => {
      const p = vp26Trace, r = p.runtime;
      const t = p.terrain;
      return { status: ${status}, capabilities: r.getCapabilities(), shadow: r.getShadowReport(),
        terrain: { width: t.width, spacing: t.spacing, exaggeration: t.exaggeration,
          visibility: t.sunVisibility, directOnly: t.material.sunVisibilityDirectOnly },
        position: p.camera, light: p.lighting.lights[0], shadows: p.maps, ibl: p.ibl?.intensity ?? 0,
        casters: p.scatter.filter(batch => batch.castsShadow).map(batch => batch.levels[0].mesh.indices.length),
        contexts: window.__vp01Contexts, traceErrors: p.errors, size: [r.width, r.height] };
    })()`);
    assert.equal(state.capabilities.deviceState, "ready");
    assert.equal(state.capabilities.adapterInfo.backend, "browser-web-gpu");
    assert.equal(state.terrain.directOnly, true);
    assert.equal(state.light.castsShadow, render.shadows);
    assert.equal(state.shadow.casterLightId !== null, render.shadows);
    assert.equal(state.shadows.config.filter, render.shadowTechnique);
    if (render.shadows) {
      assert.equal(state.shadow.requestedMapSize, render.shadowResolution);
      assert.equal(state.shadow.effectiveMapSize, render.shadowResolution);
    }
    if (render.sunVisibility) {
      assert.deepEqual(state.terrain.visibility.direction, state.light.direction.map(v => -v || 0));
      assert.equal(state.terrain.visibility.maxDistance, render.sunVisibilityDistance);
      assert.equal(state.terrain.visibility.steps, render.sunVisibilitySteps);
    }
    assert.ok(state.contexts.filter(entry => entry.requested.includes("webgl")).every(entry => entry.result === null));
    assert.deepEqual(state.traceErrors, []);
    if (!cold) assert.deepEqual(state.size, size);
    console.log("Reading", tag, state.size.join(" × "), state.shadow.casterLightId);
    const bytes = Buffer.from(await ev("vp26Trace.runtime.readRgba().then(bytes => bytes.toBase64())"), "base64");
    assert.equal(bytes.length, state.size[0] * state.size[1] * 4);
    const png = Buffer.from(await (await encodePng(...state.size, bytes)).arrayBuffer());
    await writeFile(join(out, `${tag}.png`), png);
    report.frames[tag] = { ...state, sha256: sha256(png) };
    console.log(tag, state.status, state.shadow.casterLightId, state.terrain.visibility.enabled);
  }

  await wait("!!window.__TAURI_INTERNALS__?.invoke");
  await ev(`(${observeContexts})(true, "document")`);
  assert.equal(await ev('document.createElement("canvas").getContext("webgl2") === null && new OffscreenCanvas(2, 2).getContext("webgl") === null'), true);
  // Cold preset creation uses the bundled native Bryce seed and authored defaults.
  const cold = await native("new_project", { name: null, preset: null });
  const coldLight = cold.project.scene.objects.find(object => object.kind.type === "light");
  assert.ok(cold.project.assets.some(asset => asset.kind === "dem" && /Bryce/i.test(asset.path)));
  assert.equal(cold.project.render.shadows, true);
  await reload();
  await capture("cold-default", { ...cold.project.render, sunIntensity: coldLight.kind.intensity }, false);

  for (const [name, project] of Object.entries(fixture)) {
    const hasCube = name === "cube";
    assert.equal((await native("open_project", { path: join(out, `${name}.studio3d`) })).project.id, project.id);
    await reload();
    await ev(`(${session})().setCameraView(true)`);
    let active = await native("project_state");
    for (const [shadows, sunVisibility] of [[false, false], [true, false], [false, true], [true, true]]) {
      const key = `${name}-${Number(shadows)}${Number(sunVisibility)}`;
      const render = { ...active.project.render, shadows, sunVisibility };
      const changed = active.project.render.shadows !== shadows || active.project.render.sunVisibility !== sunVisibility;
      const sequence = changed ? await ev("window.vp26Trace?.sequence ?? 0") : 0;
      if (changed) assert.ok(await callSession("apply", { type: "setRenderSettings", render }));
      await capture(key, { ...render, sunIntensity: sun.kind.intensity }, hasCube, sequence);
      const path = join(out, `${key}.studio3d`);
      await native("save_project", { path });
      const saved = await readJson(path);
      assert.deepEqual([saved.render.shadows, saved.render.sunVisibility, saved.scene.objects.length],
        [shadows, sunVisibility, project.scene.objects.length]);
      active = await native("open_project", { path });
      assert.deepEqual([active.project.render.shadows, active.project.render.sunVisibility], [shadows, sunVisibility]);
      await reload();
      await ev(`(${session})().setCameraView(true)`);
      await capture(`${key}-reopened`, { ...active.project.render, sunIntensity: sun.kind.intensity }, hasCube);
      assert.equal(report.frames[`${key}-reopened`].sha256, report.frames[key].sha256, key);
    }
    for (const enabled of [false, true]) {
      const ambient = structuredClone(project);
      ambient.scene.objects.find(object => object.id === sun.id).kind.intensity = 0;
      Object.assign(ambient.render, { shadows: enabled, sunVisibility: enabled });
      const tag = `${name}-ambient-${Number(enabled)}`;
      const path = join(out, `${tag}.studio3d`);
      await writeFile(path, j(ambient, null, 2));
      await native("open_project", { path });
      await reload();
      await ev(`(${session})().setCameraView(true)`);
      await capture(tag, { ...ambient.render, sunIntensity: 0 }, hasCube);
    }
    assert.equal(report.frames[`${name}-ambient-1`].sha256, report.frames[`${name}-ambient-0`].sha256, name + " IBL");
  }
  const extra = structuredClone(fixture.cube);
  extra.viewport.mode = "material";
  Object.assign(extra.render, { shadows: true, sunVisibility: true, shadowTechnique: "pcss", shadowResolution: 1024 });
  const filterCase = join(out, "cube-pcss.studio3d");
  await writeFile(filterCase, j(extra, null, 2));
  await native("open_project", { path: filterCase });
  await reload();
  await ev(`(${session})().setCameraView(true)`);
  await capture("cube-pcss", { ...extra.render, sunIntensity: sun.kind.intensity }, true);
  await Promise.all(pending);
  for (const name of ["dist/index.js", "dist/forge3d_web.js", "dist/forge3d_web_bg.wasm"]) {
    assert.equal(report.loaded[name], provenance.artifacts[name]);
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack;
  throw error;
} finally {
  await Promise.all(pending);
  await writeFile(join(out, "matrix.json"), j(report, null, 2) + "\n");
  await app?.close();
}
