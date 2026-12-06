import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { encodePng } from "@forge3d/web";
import "./prepare-viewport-runtime.mjs";
import { desktop, until } from "./viewport-desktop.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { readFrame } from "./vp05/page.mjs";
import { gltfFixture } from "./vp13/fixture.mjs";
import { variant } from "./vp13/transmission-cases.mjs";
import { projectWebGpu } from "./vp18/page.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: { out: { type: "string" }, shell: { type: "string" } } });
const scratch = join(root, ".preview");
await mkdir(scratch, { recursive: true });
const out = values.out ? resolve(values.out) : await mkdtemp(join(scratch, "vp27-evidence-"));
await mkdir(out, { recursive: true });
const profiles = await mkdtemp(join(scratch, "vp27-webviews-"));
const python = process.env.FORGE3D_STUDIO_PYTHON ?? execFileSync("python", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
process.env.FORGE3D_STUDIO_PYTHON = python;
process.env.PYTHONDONTWRITEBYTECODE = "1";
const json = JSON.stringify;
const report = { base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  fixtures: {}, cycles: [], relinks: [], frames: {}, errors: [] };
console.log("VP-27 evidence", out);

const uuid = number => `27000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const projectId = uuid(1), meshId = uuid(2), lateMeshId = uuid(3), demAId = uuid(4), demBId = uuid(5);
const meshAssetId = uuid(6), lateMeshAssetId = uuid(7), demAssetId = uuid(8), imageryAssetId = uuid(9);
const imageryLayerId = uuid(10), hdrAssetId = uuid(11), graticuleId = uuid(12);
const paths = Object.fromEntries(["a.tif", "b.tif", "a.glb", "a-late.glb", "b.glb", "b-relinked.glb",
  "b.png", "b-relinked.png", "a.hdr", "b.hdr", "a.studio3d", "b.studio3d"].map(file => [file, join(out, file)]));
const [width, height] = [720, 520];
const aEye = [0, 3.2, 8.7], aAim = [0, 1.4, 0];
const bEye = [2.4, 6.2, 9.6], bAim = [0, .6, 0];
const meshCentre = [-1.4, 1.85, .3];
const imageColours = { baseline: [204, 74, 28], path: [42, 171, 49], samePath: [44, 75, 204] };
const meshColours = { baseline: [.14, .75, .21, 1], path: [.85, .12, .72, 1], samePath: [.95, .62, .08, 1] };

function meshBytes(name, colour, offset) {
  return variant(gltfFixture({ surface: "rear" }), (doc, blob) => {
    const material = doc.materials[0];
    material.name = name;
    material.extensions = { KHR_materials_unlit: {} };
    doc.extensionsUsed = ["KHR_materials_unlit"];
    material.pbrMetallicRoughness.baseColorFactor = colour;
    const position = doc.accessors[0];
    for (const point of [position.min, position.max]) point[0] += offset;
    if (offset) {
      const view = doc.bufferViews[position.bufferView];
      for (let i = 0; i < position.count; i++) {
        const index = (view.byteOffset ?? 0) + i * 12;
        blob.writeFloatLE(blob.readFloatLE(index) + offset, index);
      }
    }
  });
}

function panorama(colour) {
  const [width, height] = [32, 16];
  return Buffer.concat([Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`),
    Buffer.from(Array.from({ length: width * height }, () => [...colour, 128]).flat())]);
}

async function fixtures() {
  const imageScript = `from PIL import Image
import sys, json
Image.new("RGB", (192, 192), tuple(json.loads(sys.argv[2]))).save(sys.argv[1], compress_level=0)`;
  const writeImage = (path, colour) => execFileSync(python, ["-c", imageScript, path, json(colour)]);
  execFileSync(python, ["-c", `
import sys, numpy as np, rasterio
from rasterio.transform import from_origin
y, x = np.indices((64, 64))
for i, path in enumerate(sys.argv[1:]):
    height = (120 + 220*i + (32 - 10*i)*np.exp(-((x-(16+21*i))**2+(y-18)**2)/240)
              + (0.25 + .16*i)*y).astype('float32')
    with rasterio.open(path, 'w', driver='GTiff', width=64, height=64, count=1, dtype=height.dtype,
                       crs='EPSG:4326', transform=from_origin(-114.68, 46.32, .003, .003)) as dst:
        dst.write(height, 1)
`, paths["a.tif"], paths["b.tif"]]);
  writeImage(paths["b.png"], imageColours.baseline);
  writeImage(paths["b-relinked.png"], imageColours.path);
  const pathMesh = meshBytes("B-LINK", meshColours.path, .12);
  const sameMesh = meshBytes("B-SAME", meshColours.samePath, .26);
  assert.equal(sameMesh.length, pathMesh.length, "same-path GLBs must have identical byte sizes");
  await Promise.all([
    writeFile(paths["a.glb"], gltfFixture({ surface: "mask" })),
    writeFile(paths["a-late.glb"], meshBytes("A-LATE", [.91, .11, .11, 1], .45)),
    writeFile(paths["b.glb"], meshBytes("B-BASE", meshColours.baseline, 0)),
    writeFile(paths["b-relinked.glb"], pathMesh),
    writeFile(paths["a.hdr"], panorama([171, 41, 31])),
    writeFile(paths["b.hdr"], panorama([29, 86, 155])),
  ]);
  const sample = JSON.parse(await readFile(join(root, "samples", "bryce-terrain.studio3d"), "utf8"));
  const cubeSample = JSON.parse(await readFile(join(root, "samples", "cube-animation.studio3d"), "utf8"));
  const asset = async (id, kind, file) => {
    const path = paths[file], bytes = await readFile(path);
    report.fixtures[file] = { sha256: sha256(bytes), byteSize: bytes.length };
    return { id, kind, path, name: file, byteSize: bytes.length };
  };
  report.fixtures["b-relinked.glb"] = { initial: sha256(pathMesh), replacement: sha256(sameMesh) };
  report.fixtures["b-relinked.png"] = { initial: sha256(await readFile(paths["b-relinked.png"])) };
  for (const name of ["a", "b"]) {
    const project = structuredClone(sample);
    const a = name === "a";
    const terrain = project.scene.objects.find(object => object.kind.type === "terrain");
    const sun = project.scene.objects.find(object => object.kind.type === "light");
    const mesh = structuredClone(cubeSample.scene.objects.find(object => object.kind.type === "mesh"));
    Object.assign(terrain, { id: a ? demAId : demBId, name: a ? "A terrain" : "B terrain" });
    Object.assign(terrain.kind, { asset: demAssetId, zScale: 25, dimensions: [64, 64],
      worldSpanXz: [.192, .192], worldOriginXz: [-114.584, -46.224], elevationRange: a ? [120, 166] : [340, 387] });
    delete terrain.kind.overlay;
    sun.transform.translation = { x: 2, y: 7, z: 3 };
    sun.kind.intensity = 3;
    Object.assign(mesh, { id: meshId, name: a ? "A pick target" : "B mesh" });
    const [x, y, z] = meshCentre;
    mesh.transform.translation = { x, y, z };
    mesh.kind.source = { type: "gltf", asset: meshAssetId, node: "Face" };
    const meshLate = structuredClone(mesh);
    Object.assign(meshLate, { id: lateMeshId, name: "A delayed mesh" });
    meshLate.kind.source.asset = lateMeshAssetId;
    meshLate.transform.translation.x = 2.4;
    const [dem, glb, hdr] = await Promise.all([
      asset(demAssetId, "dem", name + ".tif"), asset(meshAssetId, "glb", name + ".glb"),
      asset(hdrAssetId, "hdr", name + ".hdr"),
    ]);
    const assets = [dem, glb, hdr];
    if (a) assets.push(await asset(lateMeshAssetId, "glb", "a-late.glb"));
    else assets.push(await asset(imageryAssetId, "orthophoto", "b.png"));
    Object.assign(project, { id: projectId, name: a ? "VP-27 A" : "VP-27 B", assets,
      selection: a ? [] : [terrain.id], viewport: { mode: "material", gridVisible: false, hillshade: false },
      cartography: a ? [] : [
        { id: imageryLayerId, name: "B imagery", type: "imagery", asset: imageryAssetId, visible: true,
          opacity: 1, preserveColors: true, despeckle: false },
        { id: graticuleId, name: "B grid", type: "graticule", visible: true, intervalDeg: .1, labels: false,
          colour: [.92, .91, .84, 1], widthPx: 1.5 },
      ] });
    Object.assign(project.scene, { objects: a ? [terrain, mesh, meshLate, sun] : [terrain, mesh, sun], activeCamera: null });
    Object.assign(project.render, { environment: hdrAssetId, iblIntensity: 0, environmentBackgroundIntensity: 1,
      exposure: 1.2, shadows: false, sunVisibility: false });
    await writeFile(paths[name + ".studio3d"], json(project, null, 2));
  }
  return async () => {
    const path = paths["b-relinked.png"];
    const size = (await stat(path)).size;
    writeImage(path, imageColours.samePath);
    assert.equal((await stat(path)).size, size, "same-path rasters must have identical byte sizes");
    report.fixtures["b-relinked.png"].replacement = sha256(await readFile(path));
    await writeFile(paths["b-relinked.glb"], sameMesh);
  };
}

// Observe real Tauri replies and hold them at delivery, as in VP-20/21.
function observePage() {
  const probe = window.vp27 = { trace: [], uploads: [], disposedUploads: [], holds: new Map(), picks: [],
    runtimes: [], nativeSubscriptions: new Set(), liveRuntimes: new Map(), nextId: 0 };
  probe.log = (type, details = {}) => {
    const entry = { type, order: ++probe.nextId, ...details };
    probe.trace.push(entry);
    return entry;
  };
  probe.defer = (tag, command, path, failure = false) => {
    const key = command + "\0" + path;
    if (probe.holds.has(key)) throw Error(`Already holding ${command} ${path}`);
    const { promise, resolve } = Promise.withResolvers();
    probe.holds.set(key, { tag, promise, resolve, failure });
  };
  const fetch = window.fetch;
  window.fetch = async function (resource, init) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.hostname !== "ipc.localhost" || init?.method !== "POST") return fetch.apply(this, arguments);
    const command = decodeURIComponent(url.pathname.slice(1));
    if (command === "plugin:dialog|open" && probe.dialogPath) {
      const path = probe.dialogPath;
      delete probe.dialogPath;
      probe.log("dialog", { path });
      return new Response(JSON.stringify(path), { headers: { "Content-Type": "application/json", "Tauri-Response": "ok" } });
    }
    const args = JSON.parse(init.body);
    const key = command + "\0" + args.path;
    const hold = probe.holds.get(key);
    const observed = ["terrain_preview", "read_mesh_file", "read_hdr", "raster_preview", "graticule_geometry",
      "open_project", "save_project", "set_selection"].includes(command);
    const row = observed && probe.log("ipc", { command, path: args.path, tag: hold?.tag, ids: args.ids });
    if (hold) {
      // The next read for this same path belongs to the new revision.
      probe.holds.delete(key);
      probe.holds.set(hold.tag, hold);
    }
    const response = await fetch.apply(this, arguments);
    if (row) row.nativeOk = response.headers.get("Tauri-Response") === "ok";
    if (hold) {
      probe.log("reply-held", { tag: hold.tag });
      await hold.promise;
      probe.holds.delete(hold.tag);
      probe.log("reply-delivered", { tag: hold.tag, ok: hold.failure ? false : row.nativeOk });
      if (hold.failure) return new Response(JSON.stringify("VP-27 retired " + command), {
        headers: { "Content-Type": "application/json", "Tauri-Response": "error" },
      });
    }
    return response;
  };
  const postMessage = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (request, ...options) {
    const hold = probe.mip;
    if (hold && request?.kind === "drape-mip") {
      const width = Math.max(1, Math.floor(request.image.width / 2 ** request.level));
      if (width !== hold.oldWidth) {
        hold.width = width;
        void hold.promise.then(() => postMessage.call(this, request, ...options));
        return;
      }
    }
    return postMessage.call(this, request, ...options);
  };

  const subscriptions = new Map(), listeners = new WeakMap(), targets = new WeakMap();
  const observedTarget = target => target === window || target === document ||
    (target instanceof Element && target.closest(".viewport"));
  const eventKey = (target, type, listener, options, adding) => {
    if (!listener || typeof listener !== "function" && typeof listener !== "object") return;
    if (adding && observedTarget(target)) {
      if (!targets.has(target)) targets.set(target, ++probe.nextId);
      if (!listeners.has(listener)) listeners.set(listener, ++probe.nextId);
    }
    const targetId = targets.get(target), listenerId = listeners.get(listener);
    if (targetId && listenerId) return `${targetId}:${type}:${listenerId}:${!!(typeof options === "boolean" ? options : options?.capture)}`;
  };
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    add.call(this, type, listener, options);
    const key = eventKey(this, type, listener, options, true);
    if (key && !options?.once && !options?.signal) subscriptions.set(key, new WeakRef(this));
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    remove.call(this, type, listener, options);
    subscriptions.delete(eventKey(this, type, listener, options, false));
  };
  const observers = new Set(), observed = new WeakMap();
  const observe = ResizeObserver.prototype.observe, disconnect = ResizeObserver.prototype.disconnect;
  ResizeObserver.prototype.observe = function (target, options) {
    observe.call(this, target, options);
    if (target.matches(".viewport") && !observed.has(this)) {
      const id = ++probe.nextId;
      observed.set(this, id);
      observers.add(id);
    }
  };
  ResizeObserver.prototype.disconnect = function () {
    observers.delete(observed.get(this));
    observed.delete(this);
    disconnect.call(this);
  };
  probe.domSubscriptions = () => ({
    events: [...subscriptions.values()].filter(ref => !!ref.deref()).length, resizeObservers: observers.size,
  });
}

async function observeGpu() {
  const { Forge3DRuntime } = await import("/forge3d-web/index.js");
  const { Forge3DRuntime: NativeRuntime } = await import("/forge3d-web/forge3d_web.js");
  const probe = window.vp27;
  const resources = [], objects = new WeakMap(), runtimeIds = new WeakMap();
  for (const [kind, prototype] of [["buffer", GPUBuffer.prototype], ["texture", GPUTexture.prototype]]) {
    const method = kind === "buffer" ? "createBuffer" : "createTexture";
    const create = GPUDevice.prototype[method], destroy = prototype.destroy;
    GPUDevice.prototype[method] = function (descriptor) {
      const value = create.call(this, descriptor);
      const entry = { kind, label: descriptor.label, ref: new WeakRef(value), destroyed: false };
      resources.push(entry);
      objects.set(value, entry);
      return value;
    };
    prototype.destroy = function () {
      const entry = objects.get(this);
      if (entry) entry.destroyed = true;
      return destroy.call(this);
    };
  }
  probe.gpuResources = () => {
    const live = resources.filter(entry => !entry.destroyed && entry.ref.deref());
    return { buffers: live.filter(entry => entry.kind === "buffer").length,
      textures: live.filter(entry => entry.kind === "texture").length };
  };
  const register = NativeRuntime.prototype.registerDeviceLostCallback;
  NativeRuntime.prototype.registerDeviceLostCallback = function (listener) {
    const unregister = register.call(this, listener);
    const id = probe.log("subscribe-device-loss").order;
    probe.nativeSubscriptions.add(id);
    return () => {
      probe.nativeSubscriptions.delete(id);
      probe.log("unsubscribe-device-loss", { subscription: id });
      return unregister();
    };
  };
  const create = Forge3DRuntime.create, dispose = Forge3DRuntime.prototype.dispose;
  Forge3DRuntime.create = async function (...args) {
    const runtime = await create.apply(this, args);
    const id = probe.runtimes.length + 1;
    const row = probe.log("runtime-created", { runtime: id, generation: window.forge3dViewportDiagnostics?.().frame.projectGeneration });
    probe.runtimes.push(row);
    probe.liveRuntimes.set(id, new WeakRef(runtime));
    runtimeIds.set(runtime, id);
    return runtime;
  };
  Forge3DRuntime.prototype.dispose = function () {
    const id = runtimeIds.get(this);
    if (probe.liveRuntimes.delete(id)) probe.log("runtime-disposed", { runtime: id });
    return dispose.call(this);
  };
  const overlayUpdates = new WeakSet();
  for (const method of ["setTerrain", "setTerrainOverlays", "setMaterials", "setScatterBatches", "setVectorLayers", "setIbl",
    "setCamera", "setLighting", "setPostFx", "setShadows", "resize"]) {
    const original = Forge3DRuntime.prototype[method];
    Forge3DRuntime.prototype[method] = function (input, ...args) {
      const d = window.forge3dViewportDiagnostics?.();
      const runtime = runtimeIds.get(this);
      const info = { method, runtime, generation: d?.frame.projectGeneration };
      if (this.disposed) probe.disposedUploads.push(probe.log("disposed-upload", info));
      // The pinned overlay setter can delegate to setTerrain. Record that
      // fallback in the trace and count the enclosing appearance update once.
      if (method === "setTerrain" && overlayUpdates.has(this)) {
        probe.log("terrain-overlay-fallback", info);
        return original.call(this, input, ...args);
      }
      if (method === "setTerrainOverlays") overlayUpdates.add(this);
      let result;
      try { result = original.call(this, input, ...args); }
      finally { if (method === "setTerrainOverlays") overlayUpdates.delete(this); }
      const image = (method === "setTerrain" ? input.overlays : method === "setTerrainOverlays" ? input : undefined)
        ?.layers?.find(layer => layer.name === "Imagery")?.image;
      const materials = method === "setMaterials" ? input.materials.map(slot => slot.material.id) : undefined;
      const layers = method === "setVectorLayers" && input ? (input.snapshot?.() ?? input).layers.map(layer => layer.name) : undefined;
      if (method === "setTerrain" || image || materials || layers) {
        probe.uploads.push(probe.log("upload", { ...info, image: image && { width: image.width, rgb: Array.from(image.data.slice(0, 3)) },
          materials, layers, domain: method === "setTerrain" ? [...input.domain] : undefined }));
      }
      return result;
    };
  }
  const read = Forge3DRuntime.prototype.readRgba;
  Forge3DRuntime.prototype.readRgba = async function () {
    const rgba = await read.call(this);
    if (probe.pickGate) probe.pickGate.readbacks++;
    return rgba;
  };
  probe.activeRuntimeId = () => [...probe.liveRuntimes].find(([, ref]) => {
    const runtime = ref.deref();
    return runtime && window.forge3dViewportDiagnostics?.().terrainViewport.owns(runtime);
  })?.[0];
}

function action(method, ...args) {
  const view = document.querySelector(".app");
  let fiber = view[Object.keys(view).find(key => key.startsWith("__reactFiber"))];
  for (; fiber; fiber = fiber.return) {
    const sessions = [fiber.memoizedProps?.value, fiber.alternate?.memoizedProps?.value].filter(value => value?.actions?.[method]);
    if (sessions.length) {
      const latest = sessions.sort((a, b) => (b.state?.sessionId ?? 0) - (a.state?.sessionId ?? 0) ||
        (b.state?.snapshotSequence ?? 0) - (a.state?.snapshotSequence ?? 0))[0];
      return latest.actions[method](...args);
    }
  }
  throw Error("Studio session is unavailable");
}

function holdPick(tag) {
  const host = forge3dViewportDiagnostics().terrainViewport;
  const pick = host.pick;
  const { promise, resolve } = Promise.withResolvers();
  const gate = vp27.pickGate = { tag, readbacks: 0, resolve };
  host.pick = async function (frame, pixel) {
    host.pick = pick;
    const result = await pick.call(this, frame, pixel);
    const row = vp27.log("pick-held", { tag, pixel, hit: result?.hit ?? null, generation: frame.projectGeneration,
      readbacks: gate.readbacks });
    vp27.picks.push(row);
    await promise;
    delete vp27.pickGate;
    vp27.log("pick-delivered", { tag, generation: frame.projectGeneration });
    return result;
  };
}

async function state() {
  const d = forge3dViewportDiagnostics();
  const h = d.terrainViewport, s = h.diagnosticSubmission, capture = h.diagnosticRuntime;
  const { project } = await __TAURI_INTERNALS__.invoke("project_state");
  return {
    project: project.name, projectId: project.id, generation: d.frame.projectGeneration,
    ids: { objects: project.scene.objects.map(object => object.id), assets: project.assets.map(asset => asset.id),
      layers: project.cartography.map(layer => layer.id), visible: s?.visibleIds, selection: project.selection },
    frame: s?.sequence, runtime: vp27.activeRuntimeId(), camera: d.frame.camera, gpuCamera: s?.camera, terrain: s?.terrain,
    mesh: s?.objects.find(object => object.kind === "mesh"), image: h.diagnosticAppearance?.drape,
    backdrop: h.diagnosticAppearance?.backgroundEnvironmentRevision,
    backend: document.querySelector("[data-viewport-backend]")?.textContent.trim(),
    problem: document.querySelector(".viewport-problem")?.textContent ?? null,
    lastPick: d.lastPick,
    counts: { runtimes: vp27.liveRuntimes.size, nativeDeviceSubscriptions: vp27.nativeSubscriptions.size,
      ...vp27.domSubscriptions(), ...vp27.gpuResources(),
      runtimeBytes: capture?.getMemoryReport().currentBytes, runtimeAllocations: capture?.getMemoryReport().allocationCount,
      contexts: [...document.querySelectorAll(".viewport canvas")].filter(canvas =>
        canvas.classList.contains("viewport-canvas--terrain") || canvas.classList.contains("viewport-canvas--environment"))
        .filter(canvas => !!canvas.getContext("webgpu")?.getConfiguration()).length },
  };
}

const d = "window.forge3dViewportDiagnostics?.()";
const h = d + "?.terrainViewport";
const s = h + "?.diagnosticSubmission";
const raf = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
const backend = 'document.querySelector("[data-viewport-backend]")?.textContent';

async function replay(cdp, replaceSamePath) {
  const ev = expression => cdp.evaluate(expression);
  const call = (fn, ...args) => ev(`(${fn})(${args.map(arg => json(arg)).join(",")})`);
  const wait = expr => until(cdp, expr);
  const view = () => call(state);
  const open = async name => {
    const generation = await ev(`${d}?.frame.projectGeneration ?? -1`);
    const path = paths[name + ".studio3d"];
    await ev(`vp27.dialogPath = ${json(path)}`);
    await call(action, "openProject");
    const request = await ev('vp27.trace.findLast(event => event.command === "open_project")');
    assert.ok(request?.nativeOk && request.path === path, await ev("document.body.innerText.slice(-700)"));
    await wait(`${d}?.frame.projectGeneration > ${generation}`);
  };
  const pose = async (eye, aim) => {
    const sequence = await ev(`${s}?.sequence ?? 0`);
    await ev(`${d}.setOrbitPose(${json(eye)}, ${json(aim)})`);
    await wait(`${s}?.sequence > ${sequence}`);
  };
  const materialName = `${s}?.objects.find(object => object.id === ${json(meshId)})?.draws[0]?.material`;
  const drape = h + "?.diagnosticAppearance?.drape";
  const readyB = (name = "B-BASE", rgb = imageColours.baseline) => `${s}?.terrain?.objectId === ${json(demBId)}
    && devicePixelRatio === 1 && ${s}.width === ${width} && ${s}.height === ${height} ${name ? `&& ${materialName} === ${json(name)}` : ""}
    && ${drape}?.settled && ${h}.diagnosticAppearance?.backgroundEnvironmentRevision
    && vp27.uploads.some(u => u.runtime === vp27.activeRuntimeId() && u.layers?.includes(${json(graticuleId)}))
    && JSON.stringify(vp27.uploads.findLast(u => u.runtime === vp27.activeRuntimeId() && u.image)?.image.rgb) === ${json(json(rgb))}
    && ${backend}?.includes("WebGPU available") && !document.querySelector(".viewport-problem")`;
  const capture = async tag => {
    const rgba = Buffer.from(await call(readFrame, false), "base64");
    assert.equal(rgba.length, width * height * 4);
    const row = { rgba: sha256(rgba), colouredPixels: rgba.filter((value, i) => i % 4 === 3 && value > 0).length };
    assert.ok(row.colouredPixels > 2000, "capture must have a drawn surface");
    if (tag) {
      const pixels = await encodePng(width, height, rgba);
      await writeFile(join(out, tag + ".png"), Buffer.from(await pixels.arrayBuffer()));
      report.frames[tag] = row;
    }
    return row;
  };
  const count = async () => {
    await ev(raf);
    await cdp.send("HeapProfiler.collectGarbage");
    await ev(raf);
    await cdp.send("HeapProfiler.collectGarbage");
    return (await view()).counts;
  };
  const arm = (tag, command, path, failure = false) =>
    ev(`vp27.defer(${[tag, command, path, failure].map(value => json(value)).join(",")})`);
  const reply = (type, tag) => `vp27.trace.some(event => event.type === ${json(type)} && event.tag === ${json(tag)})`;
  const release = async tags => {
    await ev(`${json(tags)}.forEach(tag => vp27.holds.get(tag).resolve())`);
    await wait(tags.map(tag => reply("reply-delivered", tag)).join(" && "));
    await ev(raf);
  };
  const stable = ({ counts, ...current }) => current;

  await cdp.send("Runtime.enable");
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails }) => report.errors.push(exceptionDetails.exception?.description ?? exceptionDetails.text));
  await wait('!!document.querySelector(".app")');
  console.log("VP-27 Studio shell ready");
  await ev(`(${observeContexts})(true, "document"); (${observePage})();
    localStorage.setItem("studio.viewport.mapGrid", "0"); localStorage.setItem("studio.viewport.renderer", "auto");`);
  await call(observeGpu);
  // Give every runtime the same initial framebuffer. The pin first charges
  // depth to its memory ledger on resize.
  await ev(`(() => {
    const style = document.createElement("style");
    style.textContent = ".viewport { box-sizing: content-box; flex: none; width: ${width}px; height: ${height}px } " +
      ".viewport > :not(.viewport-canvas, .viewport-terrain-surface) { visibility: hidden }";
    document.head.append(style);
  })()`);
  await open("b");
  await wait('!!document.querySelector(".viewport")');
  await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click()`);
  await pose(bEye, bAim);
  await wait(readyB());
  const baseline = await view();
  const baselinePixels = await capture("b-baseline");
  const baselineCounts = await count();
  report.baseline = { ...baseline, counts: baselineCounts, pixels: baselinePixels };
  console.log("VP-27 B baseline", json(baselineCounts));
  assert.equal(baselineCounts.runtimes, 1);
  assert.equal(baselineCounts.nativeDeviceSubscriptions, 1);
  assert.ok(baselineCounts.buffers > 0 && baselineCounts.textures > 0 && baselineCounts.events > 0);
  assert.deepEqual(baseline.ids.selection, [demBId]);
  assert.equal(await ev(`!${d}.runtime && __vp01Contexts.some(c => c.requested === "webgl2") &&
    __vp01Contexts.filter(c => c.requested.includes("webgl")).every(c => c.result === null)`), true);

  for (let i = 1; i <= 3; i++) {
    const terrain = `terrain-${i}`, mesh = `mesh-${i}`, hdr = `hdr-${i}`, pick = `pick-${i}`;
    await arm(terrain, "terrain_preview", paths["a.tif"], i === 2);
    await arm(mesh, "read_mesh_file", paths["a-late.glb"], i === 3);
    await arm(hdr, "read_hdr", paths["a.hdr"], i === 2);
    await open("a");
    await pose(aEye, aAim);
    await wait([terrain, mesh, hdr].map(tag => reply("reply-held", tag)).join(" && ") +
      ` && ${s}?.visibleIds.includes(${json(meshId)}) && !${s}.terrain && ${materialName} === "Mask"`);
    const a = await view();
    const aPixels = await capture(i === 1 ? "a-pending" : undefined);
    assert.notEqual(aPixels.rgba, baselinePixels.rgba);
    // The right side of the masked glTF card passes alpha cutoff. Dispatch
    // a real click and intercept the resolved result after its GPU probes.
    const [pixel] = await call(projectWebGpu, [[meshCentre[0] + .42, meshCentre[1], meshCentre[2]]]);
    const client = await ev(`{const rect = document.querySelector(".viewport-canvas--terrain").getBoundingClientRect();
      [rect.left + ${pixel[0] + .5} * rect.width / ${width}, rect.top + ${pixel[1] + .5} * rect.height / ${height}];}`);
    await call(holdPick, pick);
    await cdp.click(client);
    await wait(reply("pick-held", pick));
    const hit = await ev("vp27.picks.at(-1)");
    assert.equal(hit.hit?.id, meshId);
    assert.equal(hit.generation, a.generation);
    assert.ok(hit.readbacks > 0, "masked pick must have completed a GPU readback");

    await open("b");
    await pose(bEye, bAim);
    await wait(readyB());
    const before = await view();
    const beforePixels = await capture();
    assert.equal(before.projectId, a.projectId);
    assert.ok(before.generation > a.generation);
    assert.notEqual(before.runtime, a.runtime);
    assert.deepEqual(before.ids, baseline.ids);
    assert.equal(beforePixels.rgba, baselinePixels.rgba);
    assert.ok(await ev(`vp27.trace.some(e => e.type === "runtime-disposed" && e.runtime === ${a.runtime})`));
    await ev(`vp27.log("B-drawn", { cycle: ${i}, generation: ${before.generation}, runtime: ${before.runtime}, frame: ${before.frame} })`);
    await release([terrain, mesh, hdr]);
    await ev("vp27.pickGate.resolve()");
    await wait(reply("pick-delivered", pick));
    await ev(raf);
    const after = await view();
    const afterPixels = await capture();
    const counts = await count();
    report.cycles.push({ a: { generation: a.generation, runtime: a.runtime, visible: a.ids.visible, pixels: aPixels, hit },
      before: stable(before), after: stable(after), pixels: afterPixels, counts });
    assert.deepEqual(stable(after), stable(before), "late replies must leave B's submission, status, pose and selection intact");
    assert.deepEqual(afterPixels, beforePixels);
    assert.deepEqual(counts, baselineCounts, "B must return to the original live resource and subscription counts");
    console.log(`VP-27 A → B ${i} passed`);
  }

  const relink = async (id, path) => {
    const previous = await ev(`${d}.frame.assetRevisions.get(${json(id)})`);
    await ev(`vp27.dialogPath = ${json(path)}`);
    await call(action, "relinkAsset", id);
    await wait(`${d}.frame.assetRevisions.get(${json(id)}) !== ${json(previous)}`);
    const revision = await ev(`${d}.frame.assetRevisions.get(${json(id)})`);
    assert.equal(JSON.parse(revision)[0], id);
    assert.equal(JSON.parse(revision)[3], JSON.parse(previous)[3] + 1);
    return { previous: JSON.parse(previous), revision: JSON.parse(revision) };
  };
  const start = () => ev("vp27.uploads.length");
  const checkOnce = async (from, type, expected) => {
    const uploads = await ev(`vp27.uploads.slice(${from}).filter(u =>
      ${type === "image" ? `JSON.stringify(u.image?.rgb) === ${json(json(expected))}` : `u.materials?.includes(${json(expected)})`})`);
    assert.equal(uploads.length, 1, `one ${type} upload for ${expected}`);
    return uploads[0];
  };
  let from = await start();
  const imagePath = await relink(imageryAssetId, paths["b-relinked.png"]);
  await wait(readyB("B-BASE", imageColours.path));
  const pathImage = await capture("b-relinked-imagery");
  assert.notEqual(pathImage.rgba, baselinePixels.rgba);
  report.relinks.push({ kind: "imagery", ...imagePath, upload: await checkOnce(from, "image", imageColours.path), pixels: pathImage });

  from = await start();
  const glbPath = await relink(meshAssetId, paths["b-relinked.glb"]);
  await wait(readyB("B-LINK", imageColours.path));
  const pathGlb = await capture("b-relinked-mesh");
  assert.notEqual(pathGlb.rgba, pathImage.rgba);
  report.relinks.push({ kind: "mesh", ...glbPath, upload: await checkOnce(from, "mesh", "B-LINK"), pixels: pathGlb });

  // Hold a refresh of the current bytes, then replace them with exactly the
  // same path and size. The more recent relink owns both resulting uploads.
  await arm("old-raster", "raster_preview", paths["b-relinked.png"]);
  await arm("old-glb", "read_mesh_file", paths["b-relinked.glb"]);
  await relink(imageryAssetId, paths["b-relinked.png"]);
  await relink(meshAssetId, paths["b-relinked.glb"]);
  await wait(reply("reply-held", "old-raster") + " && " + reply("reply-held", "old-glb"));
  await replaceSamePath();
  from = await start();
  const sameImage = await relink(imageryAssetId, paths["b-relinked.png"]);
  await wait(readyB(null, imageColours.samePath));
  report.relinks.push({ kind: "imagery same path", ...sameImage, upload: await checkOnce(from, "image", imageColours.samePath) });
  const sameGlb = await relink(meshAssetId, paths["b-relinked.glb"]);
  await wait(readyB("B-SAME", imageColours.samePath));
  const same = await view(), samePixels = await capture("b-same-path");
  await release(["old-raster", "old-glb"]);
  assert.deepEqual(stable(await view()), stable(same));
  assert.deepEqual(await capture(), samePixels);
  assert.notEqual(samePixels.rgba, pathGlb.rgba);
  for (const { previous, revision } of [sameImage, sameGlb]) assert.deepEqual(previous.slice(0, 3), revision.slice(0, 3));
  report.relinks.push({ kind: "mesh same path", ...sameGlb, upload: await checkOnce(from, "mesh", "B-SAME"), pixels: samePixels });
  assert.deepEqual(same.ids, baseline.ids);
  await call(action, "saveProject");
  report.saved = JSON.parse(await readFile(paths["b.studio3d"], "utf8")).assets;

  await open("a");
  await open("b");
  await pose(bEye, bAim);
  await wait(readyB("B-SAME", imageColours.samePath));
  const reopened = await view();
  assert.ok(reopened.generation > same.generation);
  assert.deepEqual(reopened.ids, baseline.ids);
  assert.deepEqual(await capture(), samePixels);

  const mipWidth = reopened.image.width;
  await ev(`{const { promise, resolve } = Promise.withResolvers(); vp27.mip = { promise, resolve, oldWidth: ${mipWidth} };}`);
  await pose(bEye.map((v, i) => bAim[i] + (v - bAim[i]) * 2.5), bAim);
  await wait(`vp27.mip.width && ${drape}?.settled === false`);
  const pendingMip = await ev(`${h}.diagnosticRuntime.getTerrainOverlayReport()`);
  assert.equal(pendingMip.width, mipWidth);
  await ev("vp27.mip.resolve()");
  await wait(`${drape}?.settled && ${drape}.width === vp27.mip.width`);
  report.mip = { old: mipWidth, pending: pendingMip.width, new: await ev("vp27.mip.width") };
  await ev("delete vp27.mip");
  await pose(bEye, bAim);
  await wait(readyB("B-SAME", imageColours.samePath));
  assert.deepEqual(await capture("b-final"), samePixels);
  report.final = { ...await view(), counts: await count() };
  report.contexts = await ev("__vp01Contexts");
  assert.ok(report.contexts.every(context => !context.requested.includes("webgl") || context.result === null));
  assert.equal(await ev('vp27.trace.filter(event => event.command === "set_selection").length'), 0);
  assert.deepEqual(await ev("vp27.disposedUploads"), []);
  assert.deepEqual(report.errors, []);
}

try {
  const replaceSamePath = await fixtures();
  await desktop({ root, out: profiles, values, report, role: "candidate", direct: true, metrics: null }, async cdp => {
    try { await replay(cdp, replaceSamePath); }
    finally {
      report.trace = await cdp.evaluate("vp27.trace").catch(() => undefined);
      report.disposedUploads = await cdp.evaluate("vp27.disposedUploads").catch(() => undefined);
      report.last = await cdp.evaluate(`(${state})()`).catch(() => undefined);
    }
  });
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack ?? String(error);
  throw error;
} finally {
  await writeFile(join(out, "results.json"), json(report, null, 2) + "\n");
}
console.log("VP-27 passed", out);
