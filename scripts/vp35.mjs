import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { arch, release, version } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Euler, PerspectiveCamera, Vector3 } from "three";
import { decodePng } from "../node_modules/@forge3d/web/dist/png-decode.js";
import { sha256 } from "./vp03/identity.mjs";
import { until } from "./viewport-desktop.mjs";
import { makeReleaseFixtures, retain, structure } from "./vp30-33/fixtures.mjs";
import { activate, backend, fitViewport, invoke, menu, open, raf, saveReopen, state } from "./vp30-33/page.mjs";
import { desktopRelease, observeReleaseViewport, releaseProbe } from "./vp30-33/release.mjs";
import { inventoryGpu } from "./rev3/gpu-inventory.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: {
  shell: { type: "string" }, out: { type: "string" }, case: { type: "string", multiple: true },
} });
assert.ok(values.shell && values.out, "Usage: node scripts/vp35.mjs --shell <release exe> --out <new evidence directory> [--case <name>]");
const out = resolve(values.out);
await mkdir(out);
const fixtures = await makeReleaseFixtures(root, join(out, "fixtures"));
const manifest = await structure(join(root, "docs", "vp18-fixtures", "manifest.json"));
const gpuProviders = inventoryGpu();
const report = { base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  host: { os: version(), build: release(), arch: arch(),
    gpu: gpuProviders.nvidia.details ??
      (gpuProviders.windows.adapters.map(adapter => `${adapter.Name}, ${adapter.DriverVersion}`).join("\n") || "unavailable"),
    gpuProviders },
  cases: {} };

// Keep the signed C fixture for the healthy control. On a working copy, two
// small cubes mark the surveyed northwest corner and summit from above.
const markers = manifest.C.terrain[0].landmarks.filter(item => item.name === "NW" || item.name === "peak").map((landmark, i) => ({
  name: landmark.name, id: `8618a000-0000-4000-8000-0000000000a${i + 1}`,
  world: [landmark.world[0], landmark.world[1] + 0.65, landmark.world[2]],
  colour: i === 0 ? [0, 1, 0] : [1, 1, 0],
}));
const landmarkProject = await structure(fixtures.compatibility.C);
landmarkProject.name = "VP-35 Control DEM with landmarks";
landmarkProject.viewport.mode = "material";
landmarkProject.scene.objects.push(...markers.map(({ id, name, world: [x, y, z], colour }) => ({
  id, name, parent: null, visible: true, locked: false,
  transform: { translation: { x, y, z }, rotationDeg: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
  kind: { type: "mesh", source: { type: "primitive", primitive: { type: "cube", size: 0.32 } },
    material: { baseColor: colour, roughness: 1, metallic: 0, texture: null } },
})));
const landmarkFixture = join(dirname(fixtures.compatibility.C), "C-landmarks.studio3d");
await retain(landmarkFixture, landmarkProject);
report.landmarks = markers;

function instrument(fault, optIn, migrated) {
  if (optIn) localStorage.setItem("studio.viewport.compatibilityFallback", "1");
  if (migrated) localStorage.setItem("studio.viewport.renderer", "three");
  localStorage.setItem("studio.viewport.mapGrid", "0");
  const contexts = [], writes = [], requests = [];
  window.vp35 = { contexts, writes, requests, hadGpu: !!navigator.gpu };
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function(name, ...args) {
    const active = getContext.call(this, name, ...args);
    if (this.classList.contains("viewport-canvas")) contexts.push({ name,
      className: this.className, context: active?.constructor.name ?? null });
    return active;
  };
  const putImageData = CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData = function(image, ...args) {
    if (this.canvas.classList.contains("viewport-canvas--compatibility")) writes.push({
      width: image.width, height: image.height, at: performance.now(),
    });
    return putImageData.call(this, image, ...args);
  };
  if (fault === "missing") {
    Object.defineProperty(navigator, "gpu", { configurable: true, value: undefined });
  } else if (navigator.gpu && fault === "adapter") {
    navigator.gpu.requestAdapter = async () => { requests.push("adapter rejected"); return null; };
  } else if (navigator.gpu && fault === "device") {
    const adapter = GPU.prototype.requestAdapter;
    GPU.prototype.requestAdapter = async function(...args) {
      requests.push("adapter requested");
      return adapter.apply(this, args);
    };
    GPUAdapter.prototype.requestDevice = async () => {
      requests.push("device rejected");
      throw new Error("VP-35 injected device rejection");
    };
  }
}

const SELECT_CPU = 'document.querySelector(".viewport-canvas--compatibility:not([hidden])")';
const failureStatus = {
  missing: "WebGPU unavailable",
  adapter: "WebGPU startup failed · No compatible WebGPU adapter is available",
  device: "WebGPU startup failed · Device request failed",
};
const compatibilityStatus = reason => `Viewport compatibility editor · ${reason}`;
const waitBackend = (cdp, status) => until(cdp, `${backend} === ${JSON.stringify(status)}`);
const viewportMode = async (cdp, label) => {
  await activate(cdp,
    `[...document.querySelectorAll('[aria-label="Viewport mode"] button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`);
  await until(cdp, `${releaseProbe}.frame.settings.mode === ${JSON.stringify(label.toLowerCase())}`);
};
const pose = (cdp, eye, aim) => cdp.evaluate(`${releaseProbe}.setPose(${JSON.stringify(eye)}, ${JSON.stringify(aim)})`);
const frame = cdp => cdp.evaluate(`${releaseProbe}.frame`);
const gridReady = (cdp, ids) => until(cdp, `${JSON.stringify(ids)}.every(id => ${releaseProbe}.frame.terrains.has(id))`);
const objectShown = (cdp, id, visible) => until(cdp,
  `${releaseProbe}.frame.objects.find(object => object.id === ${JSON.stringify(id)})?.visible === ${visible}`);
const visibility = (cdp, id, show) => activate(cdp, `document.querySelector('[data-object-id="${id}"] button[title="${show ? "Show" : "Hide"} object"]')`);

async function pixels(cdp, dir, name) {
  const png = await cdp.evaluate(`${SELECT_CPU}.toDataURL("image/png").split(",")[1]`);
  const bytes = Buffer.from(png, "base64");
  if (name) {
    await writeFile(join(dir, `${name}.png`), bytes);
    await writeFile(join(dir, `${name}-ui.png`), await cdp.screenshot());
  }
  return decodePng(bytes);
}

const magenta = (r, g, b) => r > g + 35 && b > g + 35;
const lime = (r, g, b) => g > r + 45 && g > b + 45;
const yellow = (r, g, b) => r > b + 45 && g > b + 45 && Math.abs(r - g) < 40;
function mask(image, matches, center, radius = 30) {
  let count = 0, x = 0, y = 0;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    if (!matches(image.data[offset], image.data[offset + 1], image.data[offset + 2])) continue;
    const col = (offset / 4) % image.width + 0.5;
    const row = Math.floor(offset / 4 / image.width) + 0.5;
    if (center && (Math.abs(col - center[0]) > radius || Math.abs(row - center[1]) > radius)) continue;
    count++;
    x += col;
    y += row;
  }
  return { count, center: count ? [x / count, y / count] : null };
}
function samePixels(a, b) {
  let different = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) different++;
  }
  return different;
}

function projected(world, snapshot, image) {
  const view = snapshot.camera;
  const reference = new PerspectiveCamera(view.fovYDegrees, image.width / image.height, view.near, view.far);
  reference.position.fromArray(view.eye);
  reference.up.fromArray(view.up);
  reference.lookAt(new Vector3(...view.aim.orbitTarget));
  reference.updateMatrixWorld();
  const point = new Vector3(...world).project(reference);
  return [image.width * (1 + point.x) / 2, image.height * (1 - point.y) / 2];
}

function cubeRegion(object, snapshot, image) {
  const { translation, rotationDeg, scale } = object.transform;
  const world = [translation.x, translation.y, translation.z];
  const center = projected(world, snapshot, image);
  const rotation = new Euler(...[rotationDeg.x, rotationDeg.y, rotationDeg.z].map(deg => deg * Math.PI / 180), "ZYX");
  const half = object.kind.source.primitive.size / 2;
  let radius = 0;
  for (const x of [-half, half]) for (const y of [-half, half]) for (const z of [-half, half]) {
    const corner = new Vector3(x * scale.x, y * scale.y, z * scale.z).applyEuler(rotation).add(new Vector3(...world));
    const pixel = projected(corner.toArray(), snapshot, image);
    radius = Math.max(radius, ...pixel.map((coordinate, axis) => Math.abs(coordinate - center[axis])));
  }
  return { center, radius: radius + 1 };
}

function verifyLandmarks(image, snapshot) {
  return markers.map((marker, index) => {
    const actual = mask(image, index === 0 ? lime : yellow);
    const expected = projected(marker.world, snapshot, image);
    assert.ok(actual.count >= 4, `Missing ${marker.name} marker at ${expected}`);
    const errorPx = Math.hypot(actual.center[0] - expected[0], actual.center[1] - expected[1]);
    assert.ok(errorPx <= 2, `${marker.name} center error was ${errorPx} px`);
    return { name: marker.name, expected, ...actual, errorPx };
  });
}

async function navigate(cdp, dir, result) {
  const rect = await cdp.evaluate(`${SELECT_CPU}.getBoundingClientRect().toJSON()`);
  const x = rect.left + 42, y = rect.bottom - 97;
  const input = (type, options) => cdp.send("Input.dispatchMouseEvent", { type, ...options });
  const drag = async (button, buttons, dx, dy) => {
    await input("mousePressed", { x, y, button, buttons, clickCount: 1 });
    await input("mouseMoved", { x: x + dx, y: y + dy, button, buttons });
    await input("mouseReleased", { x: x + dx, y: y + dy, button, buttons: 0, clickCount: 1 });
    await cdp.evaluate(raf);
  };
  const before = (await frame(cdp)).camera;
  await drag("left", 1, 40, 0);
  const orbited = (await frame(cdp)).camera;
  assert.notDeepEqual(orbited.eye, before.eye);
  assert.deepEqual(orbited.aim, before.aim);
  await drag("right", 2, 0, 20);
  const panned = (await frame(cdp)).camera;
  assert.notDeepEqual(panned.aim, orbited.aim);
  const distance = ({ eye, aim }) => Math.hypot(...eye.map((value, i) => value - aim.orbitTarget[i]));
  await input("mouseWheel", { x, y, deltaX: 0, deltaY: -120 });
  await cdp.evaluate(raf);
  const zoomed = (await frame(cdp)).camera;
  assert.ok(distance(zoomed) < distance(panned));
  result.navigation = { before, orbited, panned, zoomed };
  await activate(cdp, '[...document.querySelectorAll(".viewport-toolbar button")].find(button => button.textContent === "Fit scene")');
  await cdp.evaluate(raf);
  const fitted = await frame(cdp);
  const fitImage = await pixels(cdp, dir, "landmarks-fit");
  result.fitted = { camera: fitted.camera, landmarks: verifyLandmarks(fitImage, fitted) };
  for (const landmark of manifest.C.terrain[0].landmarks) {
    const [x, y] = projected(landmark.world, fitted, fitImage);
    assert.ok(x > 0 && x < fitImage.width && y > 0 && y < fitImage.height, `Fit clipped ${landmark.name}`);
  }
}

async function audit(cdp, trace, result, kind, fault) {
  result.status = await cdp.evaluate(backend);
  result.context = await cdp.evaluate("vp35");
  result.trace = await trace();
  const { contexts, writes, requests, hadGpu } = result.context;
  assert.ok(hadGpu, "Fault injection must run on the reference WebGPU host");
  assert.deepEqual(result.trace.errors, []);
  assert.deepEqual(result.trace.uncaught, []);
  const external = result.trace.network.filter(({ url }) => url?.startsWith("http") &&
    !["ipc.localhost", "asset.localhost", "tauri.localhost"].includes(new URL(url).hostname));
  assert.deepEqual(external, [], "Offline project access used a network resource");
  const imports = result.trace.imports;
  if (kind === "compatibility") {
    const entry = imports.find(url => url.includes("compatibilityEditor"));
    assert.ok(entry);
    result.compatibilityModules = await cdp.evaluate(String.raw`(async () => {
      const read = async url => (await fetch(url)).text();
      const dependencies = code => [...code.matchAll(/\bfrom["']([^"']+)["']/g)].map(match => match[1]);
      const entry = ${JSON.stringify(entry)};
      const imports = dependencies(await read(entry));
      const shared = imports.map(path => new URL(path, entry).href);
      return { entry, shared, transitive: (await Promise.all(shared.map(read))).flatMap(dependencies) };
    })()`);
    assert.equal(result.compatibilityModules.shared.length, 1);
    assert.match(result.compatibilityModules.shared[0], /viewport-shared-/);
    assert.deepEqual(result.compatibilityModules.transitive, []);
    assert.deepEqual(imports.filter(url => /threeEditor|three.module|OrbitControls|TransformControls/i.test(url)), []);
    assert.ok(writes.length, "No Canvas 2D pixels were presented");
    assert.deepEqual(result.trace.live.map(({ type, canvas }) => [type, canvas]),
      [["2d", "viewport-canvas viewport-canvas--compatibility"]]);
    assert.deepEqual(contexts.filter(call => call.name === "2d").map(call => [call.className, call.name]),
      [["viewport-canvas viewport-canvas--compatibility", "2d"]]);
    assert.deepEqual(contexts.filter(call => call.name.includes("webgl")), []);
    assert.deepEqual(result.trace.canvases.filter(canvas => !canvas.hidden).map(canvas => canvas.name),
      ["viewport-canvas viewport-canvas--compatibility"]);
  }
  if (kind === "webgpu") {
    assert.deepEqual(result.trace.live.map(context => context.type), ["webgpu"]);
    assert.deepEqual(imports.filter(url => /compatibilityEditor|threeEditor/i.test(url)), []);
  }
  const expectedRequests = fault === "adapter" ? ["adapter rejected"]
    : fault === "device" ? ["adapter requested", "device rejected"] : [];
  assert.deepEqual(requests, expectedRequests);
}

async function lane(name, path, { fault, layout, kind = "compatibility", explicit = false, landmarks = false, migrated = false } = {}) {
  if (values.case && !values.case.includes(name)) return;
  const dir = join(out, name);
  await mkdir(dir);
  const result = report.cases[name] = {};
  console.log(`VP-35 ${name}`);
  const inputBytes = await readFile(path);
  if (layout) assert.equal(sha256(inputBytes), manifest[layout].sourceSha256);
  await desktopRelease({ root, out: dir, report: result, values, role: "candidate",
    beforeReload: cdp => cdp.send("Page.addScriptToEvaluateOnNewDocument",
      { source: `(${instrument})(${JSON.stringify(fault ?? null)}, ${!migrated && !explicit}, ${migrated})` }),
  }, async (cdp, { entry, trace }) => {
    const observed = await observeReleaseViewport(cdp, entry, false);
    if (explicit) {
      await activate(cdp, '[...document.querySelectorAll(".menu__button")].find(button => button.textContent.trim() === "View")');
      await activate(cdp, '[...document.querySelectorAll("[role=menuitemradio]")].find(button => button.textContent.trim() === "Compatibility editor")');
    }
    const project = await open(cdp, path);
    await fitViewport(cdp);
    await observed();
    const reason = fault ? failureStatus[fault] : layout === "A" ? "Multiple visible terrains"
      : layout === "B" ? "Terrain transform" : "View menu override";
    const expected = kind === "webgpu" ? "Viewport forge3d-web · WebGPU available" : compatibilityStatus(reason);
    await waitBackend(cdp, expected);
    if (migrated) {
      assert.equal(await cdp.evaluate('localStorage.getItem("studio.viewport.renderer")'), "compatibility");
      result.migratedPreference = true;
    }
    const terrains = project.scene.objects.filter(object => object.kind.type === "terrain").map(object => object.id);
    await gridReady(cdp, terrains);
    if (kind !== "compatibility") {
      await writeFile(join(dir, "control-ui.png"), await cdp.screenshot());
    } else if (!terrains.length) {
      const empty = await pixels(cdp, dir, "empty");
      assert.equal((await frame(cdp)).objects.length, 0);
      assert.equal(mask(empty, (r, g, b) => r !== 20 || g !== 24 || b !== 27).count, 0);
    } else {
      const map = manifest[layout ?? "C"];
      await pose(cdp, ...(!name.startsWith("local-") ? [map.eye, map.aim] : [[0, 5, 9.5], [0, 1, 0]]));
      await viewportMode(cdp, "Material");
      await cdp.evaluate(raf);
      await waitBackend(cdp, expected);
      const material = await pixels(cdp, dir, "material");
      const above = name.startsWith("local-") ? project.scene.objects.find(object => object.name === "Cube").id : map.occlusion.above;
      const { center, radius } = cubeRegion(project.scene.objects.find(object => object.id === above), await frame(cdp), material);
      const visiblePixels = mask(material, magenta, center, radius).count;
      assert.ok(visiblePixels > 10, "The upper cube did not draw");
      await visibility(cdp, above, false);
      await objectShown(cdp, above, false);
      await cdp.evaluate(raf);
      const hidden = await pixels(cdp, dir, "model-hidden");
      assert.equal(mask(hidden, magenta, center, radius).count, 0, "The hidden upper cube survived");
      assert.equal(samePixels(hidden, material), visiblePixels, "Hiding the upper cube changed other pixels");
      if (!layout && !name.startsWith("local-")) {
        assert.equal(mask(hidden, magenta).count, 0, "The lower cube leaked through the C terrain");
      }
      await visibility(cdp, above, true);
      await objectShown(cdp, above, true);
      await cdp.evaluate(raf);
      assert.equal(samePixels(await pixels(cdp, dir, "model-restored"), material), 0);
      result.modelPixels = visiblePixels;
      if (name === "local-assets") {
        const mesh = project.scene.objects.find(object => object.name === "Local GLB").id;
        const ochre = mask(material, (r, g, b) => r > g + 25 && g > b + 20);
        const sky = mask(material, (r, g, b) => b > g + 25 && g > r + 10);
        assert.ok(ochre.count > 200 && sky.count > 200, "The local raster drape or HDR backdrop did not appear");
        await visibility(cdp, mesh, false);
        await objectShown(cdp, mesh, false);
        await cdp.evaluate(raf);
        const withoutMesh = await pixels(cdp, dir, "glb-hidden");
        const glbMaskPixels = samePixels(withoutMesh, material);
        assert.ok(glbMaskPixels > 20, "The local GLB contributed no pixels");
        result.localAssets = { drape: ochre.count, backdrop: sky.count, glbMaskPixels };
      }
      if (landmarks) {
        result.landmarks = verifyLandmarks(material, await frame(cdp));
        await navigate(cdp, dir, result);
        await pose(cdp, map.eye, map.aim);
      }
      if (layout) {
        const notice = `document.querySelector('[data-terrain-compatibility]')`;
        assert.match(await cdp.evaluate(`${notice}.textContent`), /open(s)? in compatibility mode\. Use Save As to preserve the original file\./);
        if (layout === "A") {
          await visibility(cdp, terrains[1], false);
          await objectShown(cdp, terrains[1], false);
          await menu(cdp, "View", "Retry WebGPU");
          await waitBackend(cdp, expected);
          await cdp.evaluate(raf);
          assert.ok(samePixels(await pixels(cdp, dir, "east-hidden"), material) > 1000);
          await visibility(cdp, terrains[1], true);
          await gridReady(cdp, terrains);
        }
        await viewportMode(cdp, "Solid");
        await cdp.evaluate(raf);
        await pixels(cdp, dir, "solid");
        const prior = await state(cdp);
        await assert.rejects(invoke(cdp, "save_project", { sessionId: prior.sessionId }), /Save As/);
        const copyPath = join(dir, `${layout}-vp35-copy.studio3d`);
        const saved = await saveReopen(cdp, copyPath, true);
        assert.deepEqual(saved.scene.objects, prior.project.scene.objects);
        assert.deepEqual(saved.cartography, prior.project.cartography);
        assert.equal((await state(cdp)).terrainCompatibility.saveRequiresCopy, true);
        await waitBackend(cdp, expected);
        await menu(cdp, "View", "Retry WebGPU");
        await waitBackend(cdp, expected);
        result.protected = true;
      }
    }
    await audit(cdp, trace, result, kind, fault);
    result.inputSha256 = sha256(inputBytes);
    assert.equal(sha256(await readFile(path)), result.inputSha256);
  });
}

try {
  for (const fault of ["missing", "adapter", "device"]) {
    await lane(`${fault}-empty`, fixtures.empty, { fault });
    await lane(`${fault}-terrain`, fault === "missing" ? landmarkFixture : fixtures.compatibility.C,
      { fault, landmarks: fault === "missing" });
  }
  await lane("saved-A", fixtures.compatibility.A, { layout: "A" });
  await lane("saved-B", fixtures.compatibility.B, { layout: "B" });
  await lane("explicit-C", fixtures.compatibility.C, { explicit: true });
  await lane("local-assets", fixtures.offline, { fault: "missing" });
  await lane("healthy-C", fixtures.compatibility.C, { kind: "webgpu" });
  await lane("legacy-A", fixtures.compatibility.A, { layout: "A", migrated: true });
  assert.ok(Object.keys(report.cases).length, `Unknown VP-35 case: ${values.case}`);
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack;
  throw error;
} finally {
  await retain(join(out, "results.json"), report);
}
