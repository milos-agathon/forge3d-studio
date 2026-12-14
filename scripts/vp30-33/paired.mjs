import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { CUBE_ID, FIELD_REVISION, TERRAIN_ID } from "../vp01/fixture.mjs";
import { sha256 } from "../vp03/identity.mjs";
import { until } from "../viewport-desktop.mjs";
import { retain, structure } from "./fixtures.mjs";
import { activate, backend, fitViewport, invoke, open, raf, screenshot } from "./page.mjs";
import { desktopRelease, observeReleaseViewport, releaseProbe } from "./release.mjs";

const historicalBryce = "db0def9dcd45ee4df492b9d570eae93389942a22ab689e5fd8653feefee94297";
export const animationTab = `document.querySelector('[aria-label="Properties"] [role="tab"]#props-tab-animation, [aria-label="Properties"] [role="tab"][aria-label="Animation"]')`;
const fieldView = releaseProbe + ".runtime";
const submitted = releaseProbe + ".terrain.submitted";
const defaultEye = [9.5, 7, 11], defaultAim = [3.487943814610962, 3.0763422790092587, 4.038671785339008];
const eyes = {
  default: defaultEye,
  "low-oblique": [10.45933614627547, 4.74947643860874, 11.010064117003516],
  "near-nadir": [3.487943814610962, 13.07022290061458, 4.38845760709518],
};

const call = (cdp, fn, ...args) => cdp.evaluate(`(${fn})(${args.map(arg => JSON.stringify(arg)).join(",")})`);
const png = async (path, data) => {
  const bytes = typeof data === "string" ? Buffer.from(data, "base64") : await readFile(path);
  if (typeof data === "string") await writeFile(path, bytes);
  return sha256(bytes);
};

export async function nativeVariants({ fixtures, out, nativeScratch, report }) {
  const bryce = await structure(fixtures.bryce);
  bryce.name = "Bryce Canyon";
  Object.assign(bryce.render, { width: 960, height: 600 });
  if (nativeScratch) {
    report.bryceAssetInputs = [];
    for (const asset of bryce.assets) {
      const source = asset.path;
      const destination = join(nativeScratch, basename(source));
      const expected = sha256(await readFile(source));
      await copyFile(source, destination);
      assert.equal(sha256(await readFile(destination)), expected);
      asset.path = destination;
      report.bryceAssetInputs.push({ source, destination, sha256: expected });
    }
  }
  const stock = join(out, "fixtures", "bryce-960.studio3d");
  await retain(stock, bryce);
  const mixed = await structure(fixtures.mixed);
  // Field's native mesh pass uses a fixed 45-degree lens. Keep the effective
  // mesh and terrain lenses matched while changing the authored camera position.
  const camera = structuredClone(bryce.scene.objects.find(object => object.id === bryce.scene.activeCamera));
  camera.transform.translation = { x: 4, y: 7, z: 12 };
  camera.transform.rotationDeg = { x: -26, y: 18, z: 0 };
  mixed.scene.objects = mixed.scene.objects.filter(object => object.id !== CUBE_ID && object.kind.type !== "camera");
  const imported = mixed.scene.objects.find(object => object.id === fixtures.meshId);
  // Both native compositors accept whole imported scenes.
  imported.kind.source.node = null;
  imported.transform.translation = { x: 1.5, y: 4, z: 2 };
  imported.transform.scale = { x: .9, y: .9, z: .9 };
  // Compare a common line layer. The live mixed fixture separately exercises labels and category styling.
  mixed.cartography = mixed.cartography.filter(layer => layer.type !== "labels");
  delete mixed.cartography.find(layer => layer.id === fixtures.lineId).legendField;
  mixed.scene.objects.push(camera);
  mixed.scene.activeCamera = camera.id;
  mixed.render = { ...mixed.render, width: 480, height: 360, environment: null, shadows: false, sunVisibility: false };
  Object.assign(mixed.timeline, { length: 1, currentFrame: 0 });
  mixed.timeline.tracks = [{ objectId: camera.id, channels: [
    { channel: "translationX", keys: [{ frame: 0, value: 4, interpolation: "linear" }, { frame: 1, value: 1, interpolation: "linear" }] },
  ] }];
  const variants = { bryce: stock };
  for (const [name, object, line] of [["mixed", true, true], ["without-mesh", false, true], ["without-vector", true, false]]) {
    const project = structuredClone(mixed);
    project.name = name;
    if (!object) project.scene.objects.find(entry => entry.id === fixtures.meshId).visible = false;
    if (!line) for (const layer of project.cartography) if (layer.type === "vector" || layer.type === "labels") layer.visible = false;
    const path = join(out, "fixtures", `${name}-native.studio3d`);
    await retain(path, project);
    variants[name] = path;
  }
  return variants;
}

export async function runNative(options) {
  const { out, root, report, values } = options;
  const candidateOnly = values["candidate-only"];
  const scratch = process.env.FORGE3D_EVIDENCE_SCRATCH;
  const nativeScratch = scratch && await mkdtemp(join(scratch, "vp32-"));
  const variants = await nativeVariants({ ...options, nativeScratch });
  if (!candidateOnly) report.field = FIELD_REVISION;
  const python = process.env.FORGE3D_STUDIO_PYTHON ?? "python";
  report.engine = JSON.parse(execFileSync(python, ["-c", "import forge3d,forge3d._forge3d as native,hashlib,json,pathlib,sys; p=pathlib.Path(native.__file__); print(json.dumps({'python':sys.executable,'version':forge3d.__version__,'module':forge3d.__file__,'native':str(p),'nativeSha256':hashlib.sha256(p.read_bytes()).hexdigest()}))"], { encoding: "utf8" }));
  // Both the candidate replay and the paired control record the exact wheel
  // archive and the native module that this interpreter actually imports.
  const wheel = process.env.FORGE3D_VERIFY_WHEEL;
  assert.ok(wheel, candidateOnly
    ? "Pass the exact verified candidate wheel for the native candidate replay"
    : "Pass the exact pinned control wheel for the paired Field replay");
  report.engine.wheelSha256 = sha256(await readFile(wheel));
  process.env.FORGE3D_STUDIO_PYTHON = report.engine.python;
  process.env.WGPU_BACKEND = process.env.WGPU_BACKENDS = "vulkan";
  process.env.PYTHONPATH = [join(root, "scripts", "vp30-33"), process.env.PYTHONPATH].filter(Boolean).join(delimiter);
  for (const role of candidateOnly ? ["candidate"] : ["field", "candidate"]) {
    const logName = `${role}-native-requests.jsonl`;
    const retainedLog = join(out, logName);
    const log = join(nativeScratch || out, logName);
    const lane = report.cases[role] = {};
    const replay = desktopRelease({ ...options, role, env: { VP31_RENDER_LOG: log } }, async cdp => {
      lane.device = await invoke(cdp, "forge3d_probe", { force: false });
      if (!lane.device?.available) {
        lane.device = await invoke(cdp, "forge3d_probe", { force: true });
      }
      assert.equal(lane.device.packageVersion, report.engine.version);
      assert.equal(lane.device.available, true);
      assert.equal(lane.device.software, false);
      if (role === "candidate") {
        // The Studio shell under test must load the same archive in both modes.
        assert.equal(lane.device.identity?.wheelSha256, report.engine.wheelSha256);
      }
      if (candidateOnly) {
        assert.equal(lane.device.identity?.c07NativeMatch, true);
        assert.equal(lane.device.adapterProfile, "forge3d.adapter.v1/candidate-mapscene-frame");
      }
      const dirs = join(out, role);
      for (const [name, path] of Object.entries(variants)) {
        const project = await open(cdp, path);
        const { width, height } = project.render;
        const result = lane[name] = { calls: {}, hashes: {} };
        const prefix = join(dirs, name);
        if (name === "bryce") {
          if (process.env.FORGE3D_VP32_WARMUP === "1") {
            const start = Date.now();
            const warmup = await invoke(cdp, "render_frame", { width: 320, height: 240, quality: "preview", view: null });
            assert.equal(warmup.renderPath, "mapscene");
            result.warmup = { width: 320, height: 240, elapsedMs: Date.now() - start,
              sha256: await png(prefix + "-warmup.png", warmup.png) };
          }
          const pinned = await invoke(cdp, "render_frame", { width, height, quality: "preview", view: null });
          assert.equal(pinned.renderPath, "mapscene");
          result.historicalSha256 = await png(prefix + "-historical.png", pinned.png);
        }
        const start = await cdp.evaluate("releaseRenderCalls.length");
        const rawStart = (await records(log)).length;
        await fitViewport(cdp, width, height);
        const camera = 'document.querySelector(\'button[title^="Camera view"]\')';
        if (await cdp.evaluate(`${camera}.getAttribute("aria-pressed") === "false"`)) await activate(cdp, camera);
        // Let the viewport publish the active camera before the Rendered entry point captures it.
        await cdp.evaluate(raf);
        await activate(cdp, `[...document.querySelectorAll('[aria-label="Viewport mode"] button')].find(button => button.textContent.trim() === "Rendered")`);
        const image = `document.querySelector('.viewport-rendered img')`;
        const imageReady = `${image}?.naturalWidth === ${width} && ${image}?.naturalHeight === ${height} && !${image}.classList.contains("is-updating")`;
        const preview = await renderCall(cdp, start, "render_frame");
        await until(cdp, imageReady);
        assert.ok(preview.args.view && Number.isFinite(preview.args.view.radius), "Rendered preview did not send the viewport camera");
        assert.equal(preview.response.renderPath, "mapscene");
        result.calls.preview = preview;
        result.hashes.preview = await png(prefix + "-preview.png", await cdp.evaluate(`${image}.src.split(',')[1]`));
        await screenshot(cdp, dirs, `${name}-rendered-ui`);

        const stillPath = prefix + "-still.png";
        await cdp.evaluate(`probe.path = ${JSON.stringify(stillPath)}`);
        await activate(cdp, `document.querySelector(".button--render")`);
        const still = await renderCall(cdp, start, "render_still");
        assert.equal(still.response.renderPath, "mapscene");
        result.previewStillViewError = compareCameras(still.args.view, preview.args.view);
        result.calls.still = still;
        result.hashes.still = await png(stillPath);
        if (name === "mixed") {
          const sequence = join(dirs, "sequence");
          await mkdir(sequence);
          await activate(cdp, animationTab);
          await cdp.evaluate(`probe.path = ${JSON.stringify(sequence)}`);
          await activate(cdp, `[...document.querySelectorAll("button")].find(button => button.textContent.trim() === "Export frames…")`);
          for (const frame of [0, 1]) {
            const call = await renderCall(cdp, start, "render_animation_frame", frame);
            assert.equal(call.response.evaluatedFrame, frame);
            result.calls["key-" + frame] = call;
            result.hashes["key-" + frame] = await png(call.args.output);
          }
        }
        await renderMode(cdp, project.viewport.mode === "material" ? "Material" : "Solid");
        const requests = (await records(log)).slice(rawStart);
        const responses = await records(log + ".responses");
        result.requests = Object.fromEntries(Object.entries(result.calls).map(([kind, { args }]) => {
          const output = args.path ?? args.output;
          const entry = requests.findLast(item => {
            if (!output) return !item.output;
            if (!item.output) return false;
            const recorded = resolve(item.output);
            const destination = resolve(output);
            if (recorded === destination) return true;
            const staging = dirname(recorded);
            return dirname(staging) === dirname(destination) && basename(recorded) === basename(destination) &&
              /^\.forge-export-[\da-f-]{36}$/i.test(basename(staging));
          });
          assert.ok(entry, `Missing ${role} ${name} ${kind} request`);
          assert.equal(responses.findLast(item => item.id === entry.id)?.renderPath,
            "mapscene", `${role} ${name} ${kind} native response`);
          const { id, camera, output: _output, cartography, quality, meshes,
            _qualificationRequestNs: _timing, ...settings } = entry;
          const { mode: qualityMode, ...comparableQuality } = quality ?? {};
          if (role === "candidate" && qualityMode !== undefined) {
            assert.equal(qualityMode, kind === "preview" ? "preview" : "final", `${role} ${name} ${kind} quality.mode`);
          }
          return [kind, { camera: { rollDeg: 0, ...camera }, ...settings,
            ...(quality ? { quality: comparableQuality } : {}),
            ...(meshes ? { meshes: meshes.map(({ name: _meshName, objectId: _objectId, ...mesh }) => mesh) } : {}),
            cartography: cartography?.map(({ id: _layerId, ...layer }) => layer) }];
        }));
      }
    });
    try { await replay; }
    finally {
      if (log !== retainedLog) {
        for (const suffix of ["", ".responses", ".stacks"]) await copyFile(log + suffix, retainedLog + suffix).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    }
  }
  const { field, candidate } = report.cases;
  report.historicalBryce = { expected: historicalBryce, actual: candidate.bryce.historicalSha256,
    applies: report.engine.version === "1.49.0" && /RTX 3070/.test(candidate.device.adapter) && /vulkan/i.test(candidate.device.backend) };
  report.cameraParity = {};
  for (const name of Object.keys(variants)) {
    if (field) {
      assert.deepEqual(candidate[name].hashes, field[name].hashes, name + " native image parity");
      report.cameraParity[name] = {};
      for (const [kind, { camera, ...settings }] of Object.entries(candidate[name].requests)) {
        const { camera: reference, ...referenceSettings } = field[name].requests[kind];
        assert.deepEqual(settings, referenceSettings, `${name} ${kind} native render settings parity`);
        report.cameraParity[name][kind] = compareCameras(camera, reference);
      }
    }
    const { preview, still } = candidate[name].requests;
    candidate[name].previewStillCameraError = compareCameras(preview.camera, still.camera);
    for (const setting of ["width", "height", "exposure", "zScale", "sun"])
      assert.deepEqual(preview[setting], still[setting]);
  }
  if (field) for (const key of ["packageVersion", "adapter", "backend"]) assert.equal(candidate.device[key], field.device[key]);
  assert.notEqual(candidate.mixed.hashes["key-0"], candidate.mixed.hashes["key-1"], "Distinct keys must render distinct images");
  assert.notDeepEqual(candidate.mixed.requests["key-0"].camera, candidate.mixed.requests["key-1"].camera);
  for (const kind of ["preview", "still"]) {
    assert.notEqual(candidate.mixed.hashes[kind], candidate["without-mesh"].hashes[kind], `The imported mesh must affect the ${kind}`);
    assert.notEqual(candidate.mixed.hashes[kind], candidate["without-vector"].hashes[kind], `The vector layer must affect the ${kind}`);
  }
  if (report.historicalBryce.applies) {
    assert.equal(report.historicalBryce.actual, historicalBryce);
    if (field) assert.equal(field.bryce.historicalSha256, historicalBryce);
  }
}

function compareCameras(actual, expected) {
  const { target, ...lens } = actual;
  const { target: refTarget, ...refLens } = expected;
  assert.deepEqual(Object.keys(lens).sort(), Object.keys(refLens).sort());
  assert.equal(target.length, refTarget.length);
  // MapScene receives Float32 camera uniforms. Bound the raw arithmetic
  // difference too so a bad handoff cannot pass solely by rounding.
  return Math.max(...[...Object.keys(lens).map(key => [lens[key], refLens[key]]),
    ...target.map((value, i) => [value, refTarget[i]])].map(([value, reference]) => {
    assert.equal(Math.fround(value), Math.fround(reference), "Native camera uniforms differ");
    const difference = Math.abs(value - reference);
    assert.ok(difference <= 8 * Number.EPSILON * Math.max(1, Math.abs(reference)), "Camera conversion differs beyond float arithmetic");
    return difference;
  }));
}

const renderMode = (cdp, name) => activate(cdp,
  `[...document.querySelectorAll('[aria-label="Viewport mode"] button')].find(button => button.textContent.trim() === ${JSON.stringify(name)})`);

export async function renderCall(cdp, start, command, frame) {
  const found = `releaseRenderCalls.slice(${start}).find(call => call.command === ${JSON.stringify(command)}${
    frame === undefined ? "" : ` && call.args.frame === ${frame}`})`;
  await until(cdp, `!!(${found})?.response || !!(${found})?.error`);
  const call = await cdp.evaluate(found);
  assert.ok(call.response, `${command}: ${call.error}`);
  return call;
}

async function records(path) {
  try { return (await readFile(path, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

function setCamera(field, eye, aim) {
  if (!field) { vpReleaseViewport.setPose(eye, aim); return; }
  const r = vpReleaseViewport.runtime;
  r.orbit.target.fromArray(aim);
  r.camera.position.fromArray(eye);
  r.orbit.update();
  r.needsRender = true;
}

async function orbit(field, eye, aim) {
  const runtime = field ? vpReleaseViewport.runtime : undefined;
  const d = field ? undefined : vpReleaseViewport;
  const canvas = runtime?.renderer.domElement ?? document.querySelector(".viewport-canvas--terrain");
  const width = canvas.width, height = canvas.height;
  let draws = 0, fieldResizes = 0;
  const render = runtime?.renderer.render, resize = runtime?.renderer.setDrawingBufferSize;
  if (runtime) {
    runtime.renderer.render = function(scene, ...args) {
      if (scene === runtime.scene) draws++;
      return render.call(this, scene, ...args);
    };
    runtime.renderer.setDrawingBufferSize = function(...args) { fieldResizes++; return resize.apply(this, args); };
  }
  const setPose = (position, target) => {
    if (runtime) {
      runtime.camera.position.fromArray(position);
      runtime.orbit.target.fromArray(target);
      runtime.orbit.update();
      runtime.needsRender = true;
    } else d.setPose(position, target);
  };
  const radius = Math.hypot(eye[0] - aim[0], eye[2] - aim[2]);
  const angle = Math.atan2(eye[0] - aim[0], eye[2] - aim[2]);
  const sequence = () => d?.terrain.submissions ?? 0;
  const startSequence = sequence(), startResizes = field ? 0 : vpReleaseUploads.resizes;
  const ticks = [];
  try {
    const durationMs = await new Promise(resolve => {
      let start;
      const tick = time => {
        start ??= time;
        const elapsed = time - start;
        if (elapsed >= 10_000) { resolve(elapsed); return; }
        ticks.push(elapsed);
        const phi = angle + elapsed / 10_000 * 2 * Math.PI;
        setPose([aim[0] + radius * Math.sin(phi), eye[1], aim[2] + radius * Math.cos(phi)], aim);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    if (!field) draws = sequence() - startSequence;
    const gl = runtime?.renderer.getContext();
    const gpu = gl?.getExtension("WEBGL_debug_renderer_info");
    const adapter = gpu ? gl.getParameter(gpu.UNMASKED_RENDERER_WEBGL)
      : d?.terrain.diagnosticRuntime.getCapabilities().adapterInfo;
    return { durationMs, draws, ticks, fps: 1000 * draws / durationMs, meanFrameMs: durationMs / draws, adapter,
      size: [width, height], finalSize: [canvas.width, canvas.height], resizes: field ? fieldResizes : vpReleaseUploads.resizes - startResizes,
      window: [innerWidth, innerHeight], dpr: devicePixelRatio, eye, aim };
  } finally {
    if (runtime) {
      runtime.renderer.render = render;
      runtime.renderer.setDrawingBufferSize = resize;
    }
    setPose(eye, aim);
  }
}

async function fieldTerrainMask(terrainId) {
  const { runtime: r, RenderTarget, MeshBasicMaterial } = vpReleaseViewport;
  const { renderer, camera } = r;
  const mesh = r.objects.get(terrainId)?.children.find(child => child.userData.elevation);
  if (!mesh) throw Error("Missing Field DEM geometry");
  const { width, height } = renderer.domElement;
  const target = new RenderTarget(width, height);
  const scene = new r.scene.constructor();
  const material = new MeshBasicMaterial({ color: 0xffffff });
  const isolated = new mesh.constructor(mesh.geometry, material);
  mesh.updateWorldMatrix(true, false);
  isolated.matrixAutoUpdate = false;
  isolated.matrix.copy(mesh.matrixWorld);
  scene.add(isolated);
  const clear = renderer.getClearColor(material.color.clone()), alpha = renderer.getClearAlpha();
  const bytes = new Uint8Array(width * height * 4);
  try {
    renderer.setClearColor(0, 0);
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, bytes);
  } finally {
    renderer.setRenderTarget(null);
    renderer.setClearColor(clear, alpha);
    material.dispose();
    target.dispose();
  }
  const mask = Uint8Array.from({ length: width * height }, (_, i) =>
    Number(bytes[4 * ((height - 1 - Math.floor(i / width)) * width + i % width) + 3] > 0));
  const positions = mesh.geometry.attributes.position;
  const n = Math.sqrt(positions.count);
  let peak = 0;
  for (let i = 1; i < positions.count; i++) if (positions.getY(i) > positions.getY(peak)) peak = i;
  const landmarks = [0, n - 1, n * (n - 1), n * n - 1, peak].map(index => {
    const p = new camera.position.constructor().fromBufferAttribute(positions, index).applyMatrix4(mesh.matrixWorld).project(camera);
    return { index, pixel: [(p.x + 1) * width / 2, (1 - p.y) * height / 2] };
  });
  let binary = "";
  for (let i = 0; i < mask.length; i += 32768) binary += String.fromCharCode(...mask.subarray(i, i + 32768));
  return { mask: btoa(binary), size: { width, height }, landmarks, count: mask.reduce((a, b) => a + b, 0) };
}

async function readScenePixels() {
  const rgba = await vpReleaseViewport.terrain.diagnosticRuntime.readRgba();
  let binary = "";
  for (let i = 0; i < rgba.length; i += 32768) binary += String.fromCharCode(...rgba.subarray(i, i + 32768));
  return btoa(binary);
}

async function observeReleaseUploads() {
  const { Forge3DRuntime } = await import("/forge3d-web/index.js");
  const { Forge3DRuntime: Native } = await import("/forge3d-web/forge3d_web.js");
  const observed = window.vpReleaseUploads = { resizes: 0 };
  const cameras = new WeakMap(), terrains = new WeakMap();
  const setCamera = Native.prototype.setCamera, setTerrain = Native.prototype.setTerrain, render = Native.prototype.render;
  const resize = Forge3DRuntime.prototype.resize;
  Native.prototype.setCamera = function(camera) {
    setCamera.call(this, camera);
    cameras.set(this, camera);
  };
  Native.prototype.setTerrain = function(terrain) {
    setTerrain.call(this, terrain);
    terrains.set(this, { ...terrain, heights: Float32Array.from(terrain.heights) });
  };
  Native.prototype.render = function() {
    const drawn = render.call(this);
    if (drawn) Object.assign(observed, { camera: cameras.get(this), terrain: terrains.get(this) });
    return drawn;
  };
  Forge3DRuntime.prototype.resize = function(size) {
    const result = resize.call(this, size);
    if (window.vpReleaseViewport?.terrain.owns(this)) observed.resizes++;
    return result;
  };
}

async function candidateTerrainMask(terrainId) {
  const { terrain } = vpReleaseViewport;
  const web = terrain.diagnosticRuntime;
  const { terrain: input, camera: cameraInput } = vpReleaseUploads;
  const preview = terrain.submitted.source.terrains.get(terrainId).preview;
  const heights = await web.readTerrainHeights();
  const heightOrigin = preview.minElevation - input.domain[0];
  if (heights.length !== preview.heights.length || heights.some((value, i) =>
    value !== input.heights[i] || value !== Math.fround(preview.heights[i] - heightOrigin)))
    throw Error("Accepted, uploaded and GPU-read-back heights differ");
  const { Camera } = await import("/forge3d-web/index.js");
  const camera = Camera.fromInput(cameraInput);
  const size = { width: web.width, height: web.height };
  const n = preview.resolution;
  const [low, high] = (input.material.clamp?.heightRange ?? input.domain).map(Math.fround);
  const peak = heights.reduce((best, value, i) => value > heights[best] ? i : best, 0);
  const landmarks = [0, n - 1, n * (n - 1), n * n - 1, peak].map(index => {
    const [row, col] = [Math.floor(index / n), index % n];
    const sample = [(col - (input.width - 1) / 2) * input.spacing[0],
      (Math.max(low, Math.min(high, heights[index])) - Math.fround(input.domain[0])) * input.exaggeration,
      (row - (input.height - 1) / 2) * input.spacing[1]];
    const pixel = camera.worldToScreen(sample, size);
    return { index, pixel: [pixel.x, pixel.y] };
  });
  const rgba = await web.readRgba();
  const mask = Uint8Array.from({ length: rgba.length / 4 }, (_, i) => Number(rgba[i * 4 + 3] > 0));
  let bytes = "";
  for (let i = 0; i < mask.length; i += 32768) bytes += String.fromCharCode(...mask.subarray(i, i + 32768));
  return { size, landmarks, count: mask.reduce((a, b) => a + b, 0), mask: btoa(bytes), camera: cameraInput };
}

function changedPixels(first, second) {
  assert.equal(first.length, second.length);
  let changed = 0;
  for (let i = 0; i < first.length; i += 4) {
    changed += +([0, 1, 2].some(channel => Math.abs(first[i + channel] - second[i + channel]) >= 8));
  }
  return changed;
}

export async function runPerformance(options) {
  const { out, fixtures, report } = options;
  report.field = FIELD_REVISION;
  report.hardware = execFileSync("nvidia-smi", ["--query-gpu=name,driver_version,display_active", "--format=csv,noheader"], { encoding: "utf8" }).trim();
  assert.match(report.hardware, /RTX 3070/);
  report.gpuProcesses = execFileSync("nvidia-smi", [], { encoding: "utf8" });
  const maskProject = await structure(fixtures.orbit);
  assert.ok(maskProject.scene.objects.find(object => object.id === TERRAIN_ID)?.kind.overlay ||
    maskProject.cartography?.some(layer => layer.type === "imagery" && layer.visible), "VP-33 requires visible reference imagery");
  maskProject.name = "Bryce terrain silhouette";
  // An absent layer list lets the loader migrate the legacy terrain overlay.
  if (maskProject.cartography) maskProject.cartography = maskProject.cartography.filter(layer => layer.type === "imagery");
  maskProject.scene.objects = maskProject.scene.objects.filter(object => object.id === TERRAIN_ID);
  maskProject.scene.activeCamera = null;
  const maskPath = join(out, "fixtures", "orbit-mask.studio3d");
  await retain(maskPath, maskProject);
  for (const role of ["field", "candidate"]) {
    const field = role === "field";
    const lane = report.cases[role] = { poses: {} };
    const fieldPath = process.env.FORGE3D_E03_FIELD_PYTHONPATH;
    const fieldWheel = process.env.FORGE3D_E03_FIELD_VERIFY_WHEEL;
    const env = field && fieldPath && fieldWheel
      ? { PYTHONPATH: fieldPath, FORGE3D_VERIFY_WHEEL: fieldWheel } : undefined;
    await desktopRelease({ ...options, role, env, traceAssets: true }, async (cdp, { entry }) => {
      const observed = await observeReleaseViewport(cdp, entry, field);
      await cdp.evaluate('localStorage.setItem("studio.viewport.mapGrid", "0")');
      const fit = field ? `${fieldView}.renderer.domElement.width === 794` : `${submitted}?.width === 794`;
      const ready = field ? `!!${fieldView}.objects.get("${TERRAIN_ID}")?.children.find(c => c.userData.elevation)`
        : `${backend}?.includes("WebGPU available") && !!${submitted}?.terrain && !!vpReleaseUploads.camera &&
          ${submitted}.projectGeneration === ${releaseProbe}.frame.projectGeneration`;
      if (!field) await call(cdp, observeReleaseUploads);
      await open(cdp, fixtures.orbit);
      await fitViewport(cdp);
      await observed();
      const imagery = `${releaseProbe}.terrain.diagnosticAppearance?.drape`;
      const imageryReady = `${fit} && (${ready})${field ? "" : ` && ${imagery}?.settled`}`;
      const waitForReadiness = async stage => {
        try { await until(cdp, imageryReady); }
        catch (error) {
          lane.readinessFailure = { stage, observed: await cdp.evaluate(`({
            viewportMatches: !!(${fit}),
            rendererReady: !!(${ready}),
            backend: ${backend}?.trim(),
            ${field ? "" : `backingWidth: ${submitted}?.width,
              terrainSubmitted: !!${submitted}?.terrain,
              cameraPublished: !!window.vpReleaseUploads?.camera,
              submittedGeneration: ${submitted}?.projectGeneration,
              activeGeneration: ${releaseProbe}.frame?.projectGeneration,
              imagery: ${imagery},
              assetLoads: window.releaseViewport?.().assetLoads?.slice(-8),`}
          })`).catch(readError => ({ probeError: String(readError) })) };
          throw error;
        }
      };
      await waitForReadiness("orbit");
      if (!field) lane.imageryBeforeOrbit = await cdp.evaluate(imagery);
      await call(cdp, setCamera, field, defaultEye, defaultAim);
      await cdp.evaluate(raf);
      lane.orbit = await call(cdp, orbit, field, defaultEye, defaultAim);
      assert.deepEqual(lane.orbit.size, [794, 727]);
      assert.deepEqual(lane.orbit.finalSize, lane.orbit.size);
      assert.equal(lane.orbit.resizes, 0);
      await open(cdp, maskPath);
      await waitForReadiness("terrain mask");
      if (!field) lane.imageryBeforeMasks = await cdp.evaluate(imagery);
      if (field) await cdp.evaluate(`(() => {
        const renderer = ${fieldView}.renderer, original = renderer.setDrawingBufferSize;
        window.vpReleaseFieldResizes = 0;
        renderer.setDrawingBufferSize = function(...args) {
          window.vpReleaseFieldResizes++;
          return original.apply(this, args);
        };
      })()`);
      const before = field ? 0 : await cdp.evaluate("vpReleaseUploads.resizes");
      for (const [pose, eye] of Object.entries(eyes)) {
        await call(cdp, setCamera, field, eye, defaultAim);
        await cdp.evaluate(raf);
        const image = await screenshot(cdp, join(out, role), pose);
        const result = await call(cdp, field ? fieldTerrainMask : candidateTerrainMask, TERRAIN_ID);
        const { mask, ...metrics } = result;
        const path = join(out, role, `${pose}.mask`);
        await writeFile(path, Buffer.from(mask, "base64"));
        lane.poses[pose] = { ...metrics, mask: path, screenshotSha256: image.sha256 };
      }
      lane.fixedSizeResizes = field ? await cdp.evaluate("vpReleaseFieldResizes") : await cdp.evaluate("vpReleaseUploads.resizes") - before;
      if (!field) {
        await open(cdp, fixtures.shadowed);
        await until(cdp, `${ready} && ${releaseProbe}.frame.settings.sunShadows`);
        lane.lowSun = await call(cdp, orbit, false, defaultEye, defaultAim);
        await open(cdp, fixtures.mixed);
        await until(cdp, `${ready} && ${submitted}?.visibleIds.includes(${JSON.stringify(CUBE_ID)})`);
        const eye = [0, 5, 9.5], aim = [0, 1, 0];
        await call(cdp, setCamera, false, eye, aim);
        await until(cdp, '[...document.querySelectorAll(".cartography-label")].some(el => el.style.display !== "none" && !!el.textContent)');
        const mixed = await screenshot(cdp, join(out, role), "mixed-coverage");
        let cube = 0;
        for (let i = 0; i < mixed.data.length; i += 4) {
          const [r, g, b] = [mixed.data[i], mixed.data[i + 1], mixed.data[i + 2]];
          cube += +(r > g + 25 && b > g + 25);
        }
        const labels = await cdp.evaluate('[...document.querySelectorAll(".cartography-label")].filter(el => el.style.display !== "none").map(el => ({ text: el.textContent, rect: el.getBoundingClientRect().toJSON() }))');
        lane.mixedCoverage = { cubePixels: cube, labels, sha256: mixed.sha256 };
        lane.mixed = await call(cdp, orbit, false, eye, aim);
        await cdp.evaluate(raf);
        await cdp.evaluate(`[...document.querySelectorAll(".cartography-label")].forEach(el => { el.style.visibility = "hidden"; })`);
        const hiddenLabels = await screenshot(cdp, join(out, role), "mixed-labels-hidden");
        await cdp.evaluate(`[...document.querySelectorAll(".cartography-label")].forEach(el => { el.style.visibility = ""; })`);
        const visibleLabels = await screenshot(cdp, join(out, role), "mixed-labels-visible");
        lane.mixedCoverage.labelPixels = changedPixels(visibleLabels.data, hiddenLabels.data);

        await activate(cdp, `[...document.querySelectorAll('[aria-label="Workspace"] [role="tab"]')].find(tab => tab.textContent.trim() === "Cartography")`);
        await fitViewport(cdp);
        await call(cdp, setCamera, false, eye, aim);
        await cdp.evaluate(raf);
        const lineEvidence = Buffer.from(await call(cdp, readScenePixels), "base64");
        const eyeButton = `document.querySelector('[data-layer-id="${fixtures.lineId}"] .layerrow__eye')`;
        await activate(cdp, eyeButton);
        await until(cdp, `${eyeButton}?.title === "Show this layer"`);
        await cdp.evaluate(raf);
        const noLine = Buffer.from(await call(cdp, readScenePixels), "base64");
        lane.mixedCoverage.linePixels = changedPixels(lineEvidence, noLine);
        await writeFile(join(out, role, "mixed-with-line.rgba"), lineEvidence);
        await writeFile(join(out, role, "mixed-without-line.rgba"), noLine);
        assert.ok(cube > 10 && lane.mixedCoverage.linePixels > 10 && lane.mixedCoverage.labelPixels > 10 && labels.length > 0,
          "Mixed viewport is missing cube, line, or label coverage");
      }
    });
  }
  const { field, candidate } = report.cases;
  report.pair = { frameTimeRatio: candidate.orbit.meanFrameMs / field.orbit.meanFrameMs, poses: {} };
  for (const pose of Object.keys(eyes)) {
    const a = field.poses[pose], b = candidate.poses[pose];
    assert.deepEqual(a.size, b.size);
    const [maskA, maskB] = await Promise.all([readFile(a.mask), readFile(b.mask)]);
    assert.ok(a.count > 0 && b.count > 0);
    let intersection = 0, union = 0;
    for (let i = 0; i < maskA.length; i++) { intersection += maskA[i] & maskB[i]; union += maskA[i] | maskB[i]; }
    const errors = a.landmarks.map(({ index, pixel }, i) => {
      assert.equal(b.landmarks[i].index, index);
      return Math.hypot(pixel[0] - b.landmarks[i].pixel[0], pixel[1] - b.landmarks[i].pixel[1]);
    });
    report.pair.poses[pose] = { iou: intersection / union, maxLandmarkError: Math.max(...errors), coverage: [a.count, b.count], errors };
  }
  assert.equal(candidate.fixedSizeResizes, 0);
  assert.equal(field.fixedSizeResizes, 0);
  for (const [pose, measured] of Object.entries(report.pair.poses)) {
    assert.ok(measured.iou >= .995 && measured.maxLandmarkError <= 1, pose + " silhouette and landmark parity");
  }
  assert.ok(candidate.orbit.fps >= 55 && report.pair.frameTimeRatio <= 1.10, "The paired Bryce orbit missed the release budget");
}
