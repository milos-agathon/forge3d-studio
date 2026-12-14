import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { launchStudio } from "../vp03/desktop.mjs";
import { nativeSourceHash, sha256 } from "../vp03/identity.mjs";
import { gltfFixture } from "../vp13/fixture.mjs";
import { activate, attachTrace, cubePick, fitViewport, invoke } from "../vp30-33/page.mjs";
import { until } from "../viewport-desktop.mjs";
import { terrainProjectionLandmarks } from "./e03_registration.mjs";

const poses = [0, 1];
const viewportSelector = ".viewport canvas.viewport-canvas:not([hidden])";
const viewport = `document.querySelector(${JSON.stringify(viewportSelector)})`;
const candidateWheelSha = "56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb";
const casePresets = { swiss: "swiss", bryce: "bryce", fuji: "fuji-labels",
  asymmetry: "fuji-labels", luxembourg: "luxembourg-rail" };
const variants = [
  ["high-webgpu", "high", "forge3d-web"], ["eco-webgpu", "eco", "forge3d-web"],
  ["high-compat", "high", "compatibility"], ["eco-compat", "eco", "compatibility"],
];
const thresholds = { sameRendererRgbMae: 2, silhouetteIou: 0.995, landmarkErrorPx: 1 };
const legendSwatches = [[230, 159, 0], [86, 180, 233], [0, 158, 115],
  [0, 114, 178], [213, 94, 0], [240, 228, 66]];

const json = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const load = path => readFile(path, "utf8").then(JSON.parse);
const digest = path => readFile(path).then(sha256);

function panoramaWitness(image) {
  const y = Math.floor(image.height * 0.21);
  const sample = fraction => {
    const offset = (y * image.width + Math.floor(image.width * fraction)) * 4;
    return [...image.data.subarray(offset, offset + 3)];
  };
  const left = sample(0.15), right = sample(0.75);
  assert.ok(left[2] > left[0] && right[0] > right[2],
    `The asymmetric panorama must show the blue lobe to the left and the warm lobe to the right (${left} / ${right})`);
  return { left, right };
}

function importedLandmark(image) {
  let count = 0, xSum = 0, ySum = 0;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    const [red, green, blue] = image.data.subarray(offset, offset + 3);
    if (green <= red + 30 || green <= blue + 30) continue;
    const pixel = offset / 4;
    count++;
    xSum += pixel % image.width;
    ySum += Math.floor(pixel / image.width);
  }
  assert.ok(count >= 32, "The green Fuji GLB landmark must contribute visible pixels");
  return { count, center: [xSum / count, ySum / count] };
}

async function closeProject(cdp) {
  const session = await invoke(cdp, "project_state");
  if (session) await invoke(cdp, "close_project", { withSessionId: true, expectedSession: session.sessionId,
    expectedSequence: session.projectSequence, decision: { kind: "discard", target: { action: "close" } } });
}

async function launch(exe, log, env, profile, tier, renderer, run) {
  await mkdir(dirname(log), { recursive: true });
  await mkdir(profile, { recursive: true });
  const app = await launchStudio({ shell: exe, root: dirname(exe),
    endpoint: new URL("http://127.0.0.1:0"), dir: log, packaged: true, blocked: true,
    env: { ...env, FORGE3D_STUDIO_PROFILE_DIR: profile } });
  const { cdp } = app;
  const ready = '!!document.querySelector(".menu__button")';
  try {
    await until(cdp, ready);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await attachTrace(cdp, { packaged: true, traceAssets: true });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      runImmediately: true, source: "window.forge3dTraceViewportFrames = true;",
    });
    await cdp.evaluate(`(() => {
      localStorage.setItem("studio.performance.tier", ${JSON.stringify(tier)});
      localStorage.setItem("studio.viewport.renderer", ${JSON.stringify(renderer)});
      localStorage.setItem("studio.viewport.mapGrid", "0");
    })()`);
    await cdp.send("Page.reload", { ignoreCache: true });
    await until(cdp, ready + " && window.forge3dTraceViewportFrames === true");
    return await run(cdp);
  } finally { await app.close(); }
}

async function addAsset(project, path, kind) {
  const id = randomUUID();
  project.assets.push({ id, path, kind, name: basename(path), byteSize: (await stat(path)).size });
  return id;
}

async function keyCamera(cdp, session, camera, label) {
  const { x, y, z } = camera.transform.translation;
  const delta = Math.max(0.5, Math.hypot(x, y, z) * 0.02);
  const edited = await invoke(cdp, "apply_command", { sessionId: session.sessionId,
    expectedSequence: session.projectSequence, command: { type: "setChannelKeys", id: camera.id,
      channels: [{ channel: "translationX", keys: poses.map((frame, i) =>
        ({ frame, value: x + i * delta, interpolation: "linear" })) }] } });
  assert.ok(edited?.state?.project.timeline.tracks.some(track => track.object === camera.id ||
    JSON.stringify(track).includes(camera.id)), `${label} camera keys did not commit`);
  return edited.state;
}

async function prepareProjects(cdp, root, dir, caseFilter) {
  await mkdir(dir, { recursive: true });
  const abc = join(dir, "abc");
  await mkdir(abc);
  const abcSource = join(root, "docs/vp18-fixtures");
  for (const name of ["A.studio3d", "B.studio3d", "C.studio3d", "control.tif", "east.tif", "west.tif", "survey.geojson"]) {
    await copyFile(join(abcSource, name), join(abc, name));
  }
  const glb = join(dir, "fuji-landmark.glb");
  await writeFile(glb, gltfFixture({ surface: "rear" }));
  const hdr = join(dir, "asymmetric-cardinal.hdr");
  const radiance = Buffer.alloc(64 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) {
    radiance.set([x < 32 ? 225 : 40, y < 16 ? 185 : 60, x < 32 ? 45 : 230, 129], (y * 64 + x) * 4);
  }
  await writeFile(hdr, Buffer.concat([Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 32 +X 64\n"), radiance]));
  const paths = { A: join(abc, "A.studio3d"), B: join(abc, "B.studio3d") };
  for (const [label, preset] of Object.entries({ C: null, ...casePresets })) {
    if (caseFilter && caseFilter !== label) continue;
    const saved = join(dir, label + ".studio3d");
    const session = preset ? await invoke(cdp, "new_project", { name: "E03 " + label, preset })
      : await invoke(cdp, "open_project", { path: join(abc, "C.studio3d") });
    const camera = session.project.scene.objects.find(object => object.kind.type === "camera");
    assert.ok(camera, `${label} is missing the reference camera`);
    await keyCamera(cdp, session, camera, label);
    const { x, y, z } = camera.transform.translation;
    await invoke(cdp, "save_project", { path: saved, sessionId: session.sessionId });
    await closeProject(cdp);
    const project = await load(saved);
    for (const asset of project.assets) asset.path = resolve(dirname(saved), asset.path);
    Object.assign(project.render, { width: label === "luxembourg" ? 512 : 320, height: label === "luxembourg" ? 512 : 240 });
    project.viewport.mode = "material";
    if (label === "fuji") {
      const asset = await addAsset(project, glb, "glb");
      const scale = Math.max(1, Math.hypot(x, y, z) * 0.03);
      project.scene.objects.push({ id: randomUUID(), name: "Fuji GLB landmark", parent: null, visible: true, locked: false,
        transform: { translation: { x: 0, y: scale * 2, z: 0 }, rotationDeg: { x: 0, y: 0, z: 0 },
          scale: { x: scale, y: scale, z: scale } },
        kind: { type: "mesh", source: { type: "gltf", asset, node: null },
          material: { baseColor: [1, 0, 1], metallic: 0, roughness: 1 } } });
    }
    if (label === "fuji" || label === "asymmetry") {
      project.render.environment = await addAsset(project, hdr, "hdr");
      Object.assign(project.render, { sky: true, environmentBackgroundIntensity: 1 });
    }
    if (label === "luxembourg") {
      const vector = project.cartography.find(layer => layer.type === "vector");
      assert.ok(vector, "Luxembourg requires its pinned rail vector");
      Object.assign(vector, { legendField: "usage" });
      const plate = project.cartography.find(layer => layer.type === "plate");
      if (plate) Object.assign(plate, { visible: true, legend: true });
      else project.cartography.push({ id: randomUUID(), name: "Map plate", visible: true, type: "plate",
        title: "Luxembourg Rail", caption: "", northArrow: true, scaleBar: true, legend: true });
    }
    await json(saved, project);
    paths[label] = saved;
  }
  return caseFilter ? { [caseFilter]: paths[caseFilter] } : paths;
}

function mainSilhouette(mask, width) {
  const remaining = Uint8Array.from(mask);
  let largest = [];
  for (let start = 0; start < mask.length; start++) {
    if (!remaining[start]) continue;
    const component = [start];
    remaining[start] = 0;
    function visit(index) {
      if (!remaining[index]) return;
      remaining[index] = 0;
      component.push(index);
    }
    for (const index of component) {
      if (index % width > 0) visit(index - 1);
      if (index % width < width - 1) visit(index + 1);
      visit(index - width);
      visit(index + width);
    }
    if (component.length > largest.length) largest = component;
  }
  const silhouette = Buffer.alloc(mask.length);
  for (const index of largest) silhouette[index] = 1;
  return silhouette;
}

export function measureViewportPixels(image, backdrop, singleTerrain = false) {
  const { width, height, data } = image;
  if (backdrop) assert.deepEqual([backdrop.width, backdrop.height], [width, height]);
  const foreground = Buffer.alloc(width * height);
  const samples = [];
  const background = [0, width - 1, (height - 1) * width, height * width - 1]
    .map(pixel => [...data.subarray(4 * pixel, 4 * pixel + 3)]);
  const landmarks = { left: null, right: null, top: null, bottom: null };
  for (let y = 8; y < height - 8; y++) for (let x = 8; x < width - 8; x++) {
    const pixel = y * width + x;
    const [r, g, b] = [data[4 * pixel], data[4 * pixel + 1], data[4 * pixel + 2]];
    const distance = (a, c, d) => Math.abs(r - a) + Math.abs(g - c) + Math.abs(b - d);
    if (backdrop ? distance(backdrop.data[4 * pixel], backdrop.data[4 * pixel + 1], backdrop.data[4 * pixel + 2]) < 48
      : background.some(colour => distance(...colour) < 48)) continue;
    foreground[pixel] = 1;
    if (r > g + 35 && b > g + 35) samples.push([x, y]);
  }
  const mask = singleTerrain ? mainSilhouette(foreground, width) : foreground;
  for (let y = 8; y < height - 8; y++) for (let x = 8; x < width - 8; x++) {
    if (!mask[y * width + x]) continue;
    if (!landmarks.left || x < landmarks.left[0]) landmarks.left = [x, y];
    if (!landmarks.right || x > landmarks.right[0]) landmarks.right = [x, y];
    if (!landmarks.top || y < landmarks.top[1]) landmarks.top = [x, y];
    if (!landmarks.bottom || y > landmarks.bottom[1]) landmarks.bottom = [x, y];
  }
  const maskPixels = mask.reduce((a, b) => a + b, 0);
  assert.ok(maskPixels > 128, "Viewport has no measurable foreground");
  return { mask, maskPixels, landmarks, samples };
}

function viewportAssets(project) {
  const expected = [];
  function add(command, assetId, fields = {}) {
    const asset = project.assets.find(item => item.id === assetId);
    assert.ok(asset, `Missing ${command} input ${assetId}`);
    expected.push({ command, path: asset.path, ...fields });
  }
  for (const { kind, visible } of project.scene.objects) {
    if (!visible) continue;
    if (kind.type === "terrain") add("terrain_preview", kind.asset);
    if (kind.type === "mesh" && kind.source.type === "gltf") add("read_mesh_file", kind.source.asset);
  }
  if (project.render.environment) add("read_hdr", project.render.environment);
  const cartography = project.cartography ?? [];
  for (const layer of cartography.filter(item => item.visible)) {
    if (layer.type === "imagery") add("raster_preview", layer.asset);
    if (layer.type === "vector") add("vector_geometry", layer.asset, { labelField: "", legendField: layer.legendField?.trim() ?? "" });
    if (layer.type === "labels") add("vector_geometry", cartography.find(item => item.id === layer.source)?.asset,
      { labelField: layer.field ?? "" });
  }
  return expected;
}

function acceptedViewport(capture, renderer, after, assets, requireLabels) {
  const canvas = document.querySelector(capture);
  const status = document.querySelector("[data-viewport-backend]")?.textContent ?? "";
  const error = canvas?.closest(".viewport")?.querySelector(".viewport-problem")?.textContent;
  if (error) throw Error(error);
  if (!canvas || !status.startsWith("Viewport " + renderer) || /starting|loading|preparing|waiting|unavailable/i.test(status)) return null;
  const normalPath = value => String(value).replaceAll("\\", "/").toLowerCase();
  const observed = window.releaseViewport().assetLoads;
  const loaded = assets.map(expected => observed.findLast(load => load.success && load.command === expected.command &&
    normalPath(load.path) === normalPath(expected.path) &&
    (expected.labelField === undefined || load.labelField === expected.labelField) &&
    (expected.legendField === undefined || (load.legendField ?? "") === expected.legendField)));
  if (loaded.some(load => !load)) return null;
  const labelNodes = [...canvas.closest(".viewport").querySelectorAll(".cartography-label--feature")];
  const labels = labelNodes.map(label => label.textContent);
  if (requireLabels && !labels.length) return null;
  const since = Math.max(after, ...loaded.map(load => load.completed));
  const kind = renderer === "compatibility" ? "compatibility" : "webgpu";
  const frames = performance.getEntriesByName("forge3d:viewport:frame:" + kind);
  if (!frames.some(frame => frame.startTime >= since)) return null;
  return { loaded, labels, visibleLabelCount: labelNodes.filter(label => label.getClientRects().length).length,
    frameAt: frames.at(-1).startTime };
}

// CDP captures this fixture at device scale 1. Snap the canvas origin to
// the composited pixel grid before applying the one-pixel interior crop.
// Rounding the crop outward can discard an extra row at fractional edges.
export function viewportClip({ x, y, width, height }) {
  return { x: Math.round(x) + 1, y: Math.round(y) + 1, width: Math.floor(width - 2), height: Math.floor(height - 2) };
}

async function captureViewport(cdp, dir, name, renderer, after, project) {
  const kind = renderer === "compatibility" ? "compatibility" : "webgpu";
  const assets = viewportAssets(project);
  const requireLabels = renderer !== "compatibility" && project.cartography?.some(layer => layer.visible && layer.type === "labels");
  const accepted = `(${acceptedViewport})(${JSON.stringify(viewportSelector)}, ${JSON.stringify(renderer)}, ${after},
    ${JSON.stringify(assets)}, ${!!requireLabels})`;
  try { await until(cdp, accepted); }
  catch (error) {
    const observed = await cdp.evaluate(`(() => ({ assetLoads: window.releaseViewport?.().assetLoads ?? [],
      backend: document.querySelector("[data-viewport-backend]")?.textContent,
      problem: document.querySelector(".viewport-problem")?.textContent,
      frames: performance.getEntriesByName(${JSON.stringify("forge3d:viewport:frame:" + kind)}).map(frame => frame.startTime)
    }))()`).catch(() => null);
    await json(join(dir, name + "-readiness-failure.json"), { assets, requireLabels: !!requireLabels, after, observed });
    throw error;
  }
  const readiness = await cdp.evaluate(accepted);
  assert.ok(readiness, "The viewport changed while preparing a capture");
  const geometry = await cdp.evaluate(`(() => {
    const canvas = ${viewport};
    const { x, y, width, height } = canvas.getBoundingClientRect();
    return { bounds: { x, y, width, height }, dpr: window.devicePixelRatio,
      backing: [canvas.width, canvas.height], owner: canvas.className,
      submissions: performance.getEntriesByName(${JSON.stringify("forge3d:viewport:frame:" + kind)}).length,
      backend: document.querySelector("[data-viewport-backend]").textContent.trim() };
  })()`);
  assert.equal(geometry.dpr, 1, "The parity capture requires one device pixel per CSS pixel");
  assert.deepEqual([geometry.bounds.width, geometry.bounds.height], [640, 480]);
  const view = { ...geometry, ...viewportClip(geometry.bounds) };
  const { x, y, width, height } = view;
  assert.equal(view.owner.includes("--compatibility"), kind === "compatibility");
  const clip = { x, y, width, height };
  const png = await cdp.screenshot(clip);
  const path = join(dir, name + ".png");
  await writeFile(path, png);
  await cdp.evaluate(`(() => {
    const canvas = ${viewport};
    const chrome = [...canvas.closest(".viewport").children].filter(element => !element.contains(canvas));
    window.restoreParityChrome = chrome.map(element => [element, element.style.getPropertyValue("opacity"),
      element.style.getPropertyPriority("opacity")]);
    for (const element of chrome) element.style.setProperty("opacity", "0", "important");
  })()`);
  const scenePath = join(dir, name + "-scene.png");
  let sceneSha256;
  try {
    const scenePng = await cdp.screenshot(clip);
    sceneSha256 = sha256(scenePng);
    await writeFile(scenePath, scenePng);
  } finally {
    await cdp.evaluate(`(() => {
      for (const [element, opacity, priority] of window.restoreParityChrome) element.style.setProperty("opacity", opacity, priority);
      delete window.restoreParityChrome;
    })()`);
  }
  const singleTerrain = project.scene.objects.filter(object => object.visible && object.kind.type === "terrain").length === 1;
  return { path, sha256: sha256(png), scenePath, sceneSha256, view, readiness, singleTerrain };
}

async function recordViewportMask(capture, backdrop) {
  const image = decodePng(await readFile(capture.scenePath));
  assert.deepEqual([image.width, image.height], [capture.view.width, capture.view.height]);
  const background = backdrop && decodePng(await readFile(backdrop.scenePath));
  const { mask, maskPixels, landmarks, samples } = measureViewportPixels(image, background, capture.singleTerrain);
  const maskPath = capture.scenePath.replace(/-scene\.png$/, ".mask");
  await writeFile(maskPath, mask);
  Object.assign(capture, { maskPath, maskPixels, landmarks, magentaPixels: samples.length, backdrop });
}

async function selectSceneCamera(cdp) {
  const control = 'document.querySelector(\'button[title^="Camera view"]\')';
  await until(cdp, `!!${control} && !${control}.disabled`);
  if (await cdp.evaluate(`${control}.getAttribute("aria-pressed") === "true"`)) return 0;
  const after = await cdp.evaluate("performance.now()");
  await activate(cdp, control);
  await until(cdp, `${control}.getAttribute("aria-pressed") === "true"`);
  return after;
}

async function captureProjectViews(cdp, dir, prefix, renderer, state, protectedSource = false) {
  if (!protectedSource) {
    const evaluated = await invoke(cdp, "set_playhead", { sessionId: state.sessionId, frame: poses[0] });
    assert.equal(evaluated.frame, poses[0]);
  }
  await cdp.send("Page.reload", { ignoreCache: true });
  await fitViewport(cdp, 640, 480);
  let after = protectedSource ? 0 : await selectSceneCamera(cdp);
  const views = {}, cameraPoses = {};
  for (const frame of protectedSource ? [0] : poses) {
    if (frame !== poses[0]) {
      const animation = 'document.querySelector(\'[data-agent-id="tab-animation"]\')';
      const slider = 'document.querySelector(\'input[aria-label="Playhead"]\')';
      if (!await cdp.evaluate(`!!${slider}`)) await activate(cdp, animation);
      await until(cdp, `!!${slider} && !${slider}.disabled && ${slider}.valueAsNumber === ${poses[0]}`);
      await cdp.evaluate(`${slider}.focus()`);
      after = await cdp.evaluate("performance.now()");
      for (const type of ["keyDown", "keyUp"]) {
        await cdp.send("Input.dispatchKeyEvent", { type, key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
      }
      await until(cdp, `!!${slider} && ${slider}.valueAsNumber === ${frame}`);
    }
    if (!protectedSource) {
      const observed = await invoke(cdp, "project_state");
      assert.equal(observed.sessionId, state.sessionId);
      assert.equal(observed.project.timeline.currentFrame, frame);
      const { scene } = observed.project;
      const camera = scene.objects.find(object => object.id === scene.activeCamera);
      assert.equal(camera?.kind.type, "camera");
      cameraPoses[frame] = { id: camera.id, transform: camera.transform, lens: camera.kind };
    }
    views[frame] = await captureViewport(cdp, dir, `${prefix}-${frame}`, renderer, after, state.project);
  }
  return { views, cameraPoses };
}

async function checkLegend(path) {
  const { data, width, height } = decodePng(await readFile(path));
  const counts = legendSwatches.map(([r, g, b], index) => {
    let matches = 0;
    const y = 72 + 60 * index;
    for (let row = y - 4; row < Math.min(y + 18, height); row++) for (let col = 0; col < Math.min(60, width); col++) {
      const i = 4 * (row * width + col);
      if (Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b) < 40) matches++;
    }
    return matches;
  });
  assert.ok(counts.every(count => count >= 30), "Six Luxembourg legend swatches must appear in order");
  return counts;
}

const readTrace = async path => (await readFile(path, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);

async function publishedImages(dir, receipt, sessionId) {
  assert.equal(receipt.sessionId, sessionId);
  const expected = receipt.expectedFiles.map(path => basename(path)).sort();
  assert.ok(expected.length > 0);
  assert.deepEqual(receipt.publishedFiles.map(path => basename(path)).sort(), expected);
  const images = {};
  for (const name of expected) {
    const path = join(dir, name);
    assert.ok((await stat(path)).size > 0, `Missing or empty published file ${name}`);
    if (/\.(png|exr)$/i.test(name)) images[name] = await digest(path);
  }
  return images;
}

async function nativeOutputs(cdp, dir, project, engine, trace) {
  const { width, height } = project.project.render;
  const guard = { sessionId: project.sessionId, expectedSequence: project.projectSequence,
    expectedEngineFingerprint: engine.identity?.fingerprint };
  const stillPath = join(dir, "still.png");
  const still = await invoke(cdp, "render_still", { ...guard, path: stillPath, view: null });
  assert.equal(still.renderPath, "mapscene");
  assert.deepEqual([still.width, still.height], [width, height]);
  const reply = await invoke(cdp, "render_frame", { width, height, view: null, quality: "preview" });
  assert.equal(reply.renderPath, "mapscene");
  const preview = Buffer.from(reply.png, "base64");
  const highImage = decodePng(preview);
  assert.deepEqual([highImage.width, highImage.height], [width, height]);
  const panorama = project.project.render.environment ? panoramaWitness(highImage) : null;
  const previewPath = join(dir, "preview.png");
  await writeFile(previewPath, preview);
  const low = await invoke(cdp, "render_frame", { width: width / 2, height: height / 2, view: null, quality: "preview" });
  assert.equal(low.renderPath, "mapscene");
  const lowPreview = Buffer.from(low.png, "base64");
  const lowImage = decodePng(lowPreview);
  assert.deepEqual([lowImage.width, lowImage.height], [width / 2, height / 2]);
  await writeFile(join(dir, "preview-low.png"), lowPreview);
  const files = { still: await digest(stillPath), preview: sha256(preview),
    stillImages: await publishedImages(dir, still.receipt, project.sessionId) };
  const sidecar = await load(join(dir, "still.json"));
  assert.equal(sidecar.sessionId, project.sessionId);
  const keyed = [];
  for (const frame of poses) {
    const output = join(dir, `key-${frame}.png`);
    const result = await invoke(cdp, "render_animation_frame", { ...guard, frame, width, height, output, quality: "final" });
    assert.equal(result.evaluatedFrame, frame);
    assert.ok(result.outputFiles.some(path => resolve(path) === resolve(output)), "Keyed frame did not publish its requested PNG");
    const request = (await readTrace(trace)).findLast(row => row.output && basename(row.output) === basename(output) &&
      resolve(dirname(dirname(row.output))) === resolve(dir) &&
      /^\.forge-export-[\da-f-]{36}$/i.test(basename(dirname(row.output))));
    assert.ok(request, "Expected the keyed frame in the native staging trace");
    const reply = (await readTrace(trace + ".responses")).findLast(row => row.id === request.id);
    assert.equal(reply?.renderPath, "mapscene");
    files[`key-${frame}`] = await digest(output);
    files[`key-${frame}-images`] = await publishedImages(dir, result.receipt, project.sessionId);
    keyed.push({ frame, receipt: result.receipt, nativeRequest: request, nativeReply: reply, sha256: files[`key-${frame}`] });
  }
  assert.notEqual(files["key-0"], files["key-1"], "Distinct timeline keys must reach native pixels");
  if (project.project.name === "E03 luxembourg") files.plate = await digest(join(dir, "still_plate.png"));
  const entries = await readdir(dir);
  assert.ok(entries.every(file => !file.startsWith(".forge-export-")), "Native output staging leaked");
  return { files, keyed, sidecar, panorama, previewLow: { width: lowImage.width, height: lowImage.height, sha256: sha256(lowPreview) },
    legend: files.plate ? await checkLegend(join(dir, "still_plate.png")) : null };
}

async function compareViewport(reference, candidate, matchedAppearance, profileChanged) {
  const a = decodePng(await readFile(reference.scenePath));
  const b = decodePng(await readFile(candidate.scenePath));
  assert.deepEqual([a.width, a.height], [b.width, b.height]);
  const [maskA, maskB] = await Promise.all([readFile(reference.maskPath), readFile(candidate.maskPath)]);
  assert.equal(maskA.length, a.width * a.height);
  assert.equal(maskB.length, b.width * b.height);
  let intersection = 0, union = 0, error = 0, adjacentBoundarySamples = 0;
  const adjacent = (mask, i) => mask[i - a.width] || mask[i + a.width] ||
    (i % a.width > 0 && mask[i - 1]) || (i % a.width < a.width - 1 && mask[i + 1]);
  for (let i = 0; i < maskA.length; i++) {
    union += maskA[i] | maskB[i];
    intersection += maskA[i] & maskB[i];
    if (!(maskA[i] | maskB[i])) continue;
    if (!matchedAppearance && maskA[i] !== maskB[i] && adjacent(maskA[i] ? maskB : maskA, i)) adjacentBoundarySamples++;
    for (let channel = 0; channel < 3; channel++) error += Math.abs(a.data[4 * i + channel] - b.data[4 * i + channel]);
  }
  const extremeEdgeErrorPx = Math.max(...Object.keys(reference.landmarks).map(key => {
    const axis = key === "top" || key === "bottom" ? 1 : 0;
    return Math.abs(reference.landmarks[key][axis] - candidate.landmarks[key][axis]);
  }));
  // HDRI fixtures use an image-subtracted mask with separate feature landmarks.
  const compareTerrainProjection = profileChanged && reference.singleTerrain && candidate.singleTerrain &&
    !reference.backdrop && !candidate.backdrop;
  let landmarkErrorPx = extremeEdgeErrorPx;
  if (compareTerrainProjection) {
    const projectionA = terrainProjectionLandmarks(maskA, a.width, a.height);
    const projectionB = terrainProjectionLandmarks(maskB, b.width, b.height);
    landmarkErrorPx = Math.max(...projectionA.map((value, axis) => Math.abs(value - projectionB[axis])));
  }
  const silhouetteIou = intersection / union;
  const registeredSilhouetteIou = (intersection + adjacentBoundarySamples) / union;
  const rgbMae = error / (3 * union);
  return { reference: reference.scenePath, candidate: candidate.scenePath, matchedAppearance, silhouetteIou,
    registeredSilhouetteIou, adjacentBoundarySamples, landmarkErrorPx, extremeEdgeErrorPx,
    landmarkMethod: compareTerrainProjection ? "terrain-projection" : "silhouette-extrema", rgbMae,
    passed: registeredSilhouetteIou >= thresholds.silhouetteIou && landmarkErrorPx <= thresholds.landmarkErrorPx &&
      (!matchedAppearance || rgbMae <= thresholds.sameRendererRgbMae) };
}

async function replayScene(cdp, label, path, dir, renderer, engine, trace, replayNative) {
  const originalSha = await digest(path);
  const state = await invoke(cdp, "open_project", { path });
  const protectedSource = label === "A" || label === "B";
  assert.equal(!!state.terrainCompatibility?.saveRequiresCopy, protectedSource);
  const frames = protectedSource ? [0] : poses;
  const { views: output, cameraPoses } = await captureProjectViews(cdp, dir, "viewport-frame",
    protectedSource ? "compatibility" : renderer, state, protectedSource);
  for (const frame of frames) {
    if (state.project.render.environment) {
      const pixels = decodePng(await readFile(output[frame].scenePath));
      output[frame].panorama = panoramaWitness(pixels);
      if (label === "fuji") output[frame].importedLandmark = importedLandmark(pixels);
    } else await recordViewportMask(output[frame]);
  }
  const actions = {};
  if (protectedSource) {
    const refusal = await invoke(cdp, "save_project", { path, sessionId: state.sessionId }).then(() => null, String);
    assert.match(refusal ?? "", /Use Save As to preserve the original file/i);
    assert.equal(await digest(path), originalSha);
    const copy = join(dir, `${label}-copy.studio3d`);
    await invoke(cdp, "save_project", { path: copy, sessionId: state.sessionId });
    const copySha = await digest(copy);
    await closeProject(cdp);
    const reopened = await invoke(cdp, "open_project", { path: copy });
    assert.deepEqual(reopened.project.scene.objects.map(item => item.id), state.project.scene.objects.map(item => item.id));
    assert.equal(await digest(path), originalSha);
    actions.protection = { refusal, originalSha, copy, copySha };
    // A and B have no authored tracks. Use the same native test size and
    // camera-key procedure as C on the reopened copy, in memory only. The
    // protected saved layout must still select the Compatibility editor.
    assert.equal(reopened.terrainCompatibility?.saveRequiresCopy, true);
    const resized = await invoke(cdp, "apply_command", { sessionId: reopened.sessionId,
      expectedSequence: reopened.projectSequence, command: { type: "setRenderSettings",
        render: { ...reopened.project.render, width: 320, height: 240 } } });
    const scene = resized.state.project.scene;
    const camera = scene.objects.find(o => o.id === scene.activeCamera);
    assert.equal(camera?.kind.type, "camera");
    const keyed = await keyCamera(cdp, resized.state, camera, label);
    assert.deepEqual(keyed.project.scene.objects, reopened.project.scene.objects);
    actions.nativeSetup = { camera: camera.id, tracks: keyed.project.timeline.tracks, render: keyed.project.render };
    actions.native = await nativeOutputs(cdp, dir, keyed, engine, trace);
    assert.equal(await digest(path), originalSha);
    assert.equal(await digest(copy), copySha);
  } else {
    assert.notDeepEqual(cameraPoses[0].transform, cameraPoses[1].transform, "The authored keys must move the scene camera");
    assert.notEqual(output[0].sceneSha256, output[1].sceneSha256, "The keyed camera changes must reach viewport pixels");
    await invoke(cdp, "set_playhead", { sessionId: state.sessionId, frame: 0 });
    if (label === "C") {
      const pickable = state.project.scene.objects.find(item => item.kind.type === "mesh" && item.visible &&
        item.kind.material?.baseColor?.[0] > 0.8 && item.kind.material?.baseColor?.[2] > 0.8);
      assert.ok(pickable, "C fixture has no visible magenta landmark");
      await cdp.send("Page.reload", { ignoreCache: true });
      await fitViewport(cdp, 640, 480);
      const camera = 'document.querySelector(\'button[title^="Camera view"]\')';
      await until(cdp, `!!${camera}`);
      if (await cdp.evaluate(`${camera}.getAttribute("aria-pressed") === "true"`)) await activate(cdp, camera);
      const { view, path: pixels } = await captureViewport(cdp, dir, "viewport-pick", renderer, 0, state.project);
      const before = await invoke(cdp, "project_state");
      const result = await cubePick(cdp, { ...decodePng(await readFile(pixels)), origin: [view.x, view.y] }, pickable.id);
      const after = await invoke(cdp, "project_state");
      assert.deepEqual(after.project.selection, [pickable.id]);
      assert.equal(after.historyLen, before.historyLen);
      assert.equal(after.revision, before.revision);
      actions.selection = { ...result, objectId: pickable.id };
    }
    let retained;
    try { retained = await replayNative?.(path, state.project); }
    catch (error) { actions.nativeReplayError = String(error.message); }
    if (retained) Object.assign(actions, retained);
    else actions.native = await nativeOutputs(cdp, dir, await invoke(cdp, "project_state"), engine, trace);
    assert.equal(await digest(path), originalSha, "Rendering modified the source project");
    if (!retained && (label === "fuji" || label === "asymmetry")) {
      await closeProject(cdp);
      const negative = await load(path);
      for (const asset of negative.assets) asset.path = resolve(dirname(path), asset.path);
      if (label === "fuji") {
        const mesh = negative.scene.objects.find(item => item.name === "Fuji GLB landmark" && item.kind.source?.type === "gltf");
        assert.ok(mesh && negative.assets.some(asset => asset.id === mesh.kind.source.asset && asset.kind === "glb"));
        mesh.visible = false;
      } else {
        assert.ok(negative.assets.some(asset => asset.id === negative.render.environment && asset.kind === "hdr") && negative.render.sky);
        negative.render.environment = null;
      }
      const control = join(dir, "without-feature.studio3d");
      await json(control, negative);
      await invoke(cdp, "open_project", { path: control });
      const reply = await invoke(cdp, "render_frame", { quality: "preview",
        width: negative.render.width, height: negative.render.height, view: null });
      assert.equal(reply.renderPath, "mapscene");
      const bytes = Buffer.from(reply.png, "base64");
      const controlSha = sha256(bytes);
      await writeFile(join(dir, "without-feature.png"), bytes);
      assert.notEqual(controlSha, actions.native.files.preview, `${label} asset must affect actual native output`);
      actions.featureControl = { controlSha, featureSha: actions.native.files.preview };
    }
    if (state.project.render.environment) {
      await closeProject(cdp);
      const backdropProject = await load(path);
      for (const asset of backdropProject.assets) asset.path = resolve(dirname(path), asset.path);
      for (const object of backdropProject.scene.objects) {
        if (object.kind.type !== "camera" && object.kind.type !== "light") object.visible = false;
      }
      backdropProject.cartography = [];
      const backdropPath = join(dir, "backdrop.studio3d");
      await json(backdropPath, backdropProject);
      const backdropState = await invoke(cdp, "open_project", { path: backdropPath });
      const backdropViews = await captureProjectViews(cdp, dir, "backdrop-frame", renderer, backdropState);
      assert.deepEqual(backdropViews.cameraPoses, cameraPoses);
      for (const frame of frames) {
        const backdrop = backdropViews.views[frame];
        backdrop.panorama = panoramaWitness(decodePng(await readFile(backdrop.scenePath)));
        await recordViewportMask(output[frame], backdrop);
      }
    }
    if (label === "C") {
      const save = join(dir, "C-reopened.studio3d");
      await invoke(cdp, "save_project", { path: save, sessionId: state.sessionId });
      const sha256 = await digest(save);
      await closeProject(cdp);
      const reopened = await invoke(cdp, "open_project", { path: save });
      assert.deepEqual(reopened.project.scene.objects.map(item => item.id), state.project.scene.objects.map(item => item.id));
      actions.save = { file: save, sha256 };
    }
  }
  return { path, originalSha, renderObjects: state.project.scene.objects.map(item => item.id),
    renderCamera: state.project.scene.activeCamera, renderSettings: state.project.render,
    viewport: output, cameraPoses, ...actions };
}

export async function runViewportMatrix({ root, dir, releases, provenance, assets, env, caseFilter, variantFilter, fixtureDir, replayNative }) {
  const result = { thresholds, releases: {}, comparisons: [], errors: [], passed: false };
  assert.ok(!caseFilter || ["A", "B", "C", ...Object.keys(casePresets)].includes(caseFilter));
  assert.ok(!variantFilter || variants.some(([name]) => name === variantFilter));
  const sceneNames = caseFilter ? [caseFilter] : ["A", "B", "C", ...Object.keys(casePresets)];
  await mkdir(dir, { recursive: false });
  await json(join(dir, "preregistered.json"), { thresholds, scenes: sceneNames, fixtureDir,
    protectedNative: "Reopen the protected Save As copy, add camera keys in memory and render at 320 by 240 and 160 by 120. Verify both files after rendering.",
    variants: variants.filter(([name]) => !variantFilter || variantFilter === name),
    editions: Object.keys(releases), nativePreviewDimensions: { default: { normal: [320, 240], lower: [160, 120] },
      luxembourg: { normal: [512, 512], lower: [256, 256] } },
    poses, mask: "Scene compositor interior excluding viewport controls and labels. Foreground differs by at least 48 RGB L1 units from the corner colours or the corresponding pixel of the scene's separately captured HDRI backdrop. Single-terrain cases compare the largest connected foreground. Cross-mode sampling can agree with an orthogonally adjacent pixel within the one-pixel registration tolerance. Report unadjusted silhouette IoU as well. The VP-33 procedures retain their exact mask comparator.",
    rgb: "The 2-unit error limit applies to matched renderer and profile inputs. Other mode pairs retain RGB error and compare geometry under the same landmark and silhouette limits.",
    comparisons: "Compare renderers within each profile, compare High and Eco within each renderer, and compare the editions at each matching setting. Compare native outputs across the entire matrix. For the combined comparison from Offline High WebGPU, retain the same silhouette limit and sum the landmark tolerances when both rendering settings change.",
    terrainProfileLandmarks: "For a single terrain silhouette over a constant background, measure the outermost coordinate supported by three consecutive foreground pixels along each edge across quality profiles. Retain the full silhouette and its outermost pixels separately. Same-profile comparisons and HDRI fixtures use the outermost pixels.",
    featureLandmarks: "The asymmetric HDRI's blue and warm lobes must reach the left and right sky samples. The green Fuji GLB's visible centroid must be within one pixel per axis." });
  const expectedNative = await nativeSourceHash(root);
  const profile = edition => join(dir, "profiles", edition);
  const offline = releases.Offline;
  const standardPaths = new Map();
  for (const [asset, pinned] of assets) {
    const bundled = join(dirname(offline), asset);
    assert.equal(await digest(bundled), pinned.sha256);
    const cached = join(profile("Standard"), "starter-data", "v1", pinned.sha256, asset);
    await mkdir(dirname(cached), { recursive: true });
    await copyFile(bundled, cached);
    assert.equal(await digest(cached), pinned.sha256);
    standardPaths.set(basename(asset), cached);
  }
  const verify = async (cdp, edition) => {
    const shell = await invoke(cdp, "shell_info");
    const engine = await invoke(cdp, "forge3d_probe", { force: false });
    assert.equal(shell.nativeSourceSha256, expectedNative);
    assert.equal(await digest(releases[edition]), provenance.shellSha256);
    assert.equal(engine.readiness, "verified");
    assert.equal(engine.software, false);
    assert.equal(engine.identity?.wheelSha256, candidateWheelSha);
    return engine;
  };
  const fixtures = fixtureDir ?? join(dir, "fixtures");
  const paths = fixtureDir ? Object.fromEntries(sceneNames.map(name => [name, join(fixtures,
    ...(name === "A" || name === "B" ? ["abc"] : []), name + ".studio3d")])) : await launch(offline,
    join(dir, "logs", "prepare"), env, profile("Offline"), "high", "compatibility",
    async cdp => { await verify(cdp, "Offline"); return prepareProjects(cdp, root, fixtures, caseFilter); });
  const referenceDir = join(dir, "fixtures", "standard");
  await mkdir(referenceDir, { recursive: true });
  const standard = {};
  for (const [label, path] of Object.entries(paths)) {
    if (!sceneNames.includes(label)) continue;
    const project = await load(path);
    for (const asset of project.assets) {
      asset.path = standardPaths.get(basename(asset.path)) ?? resolve(dirname(path), asset.path);
    }
    standard[label] = join(referenceDir, label + ".studio3d");
    await json(standard[label], project);
  }
  for (const [edition, exe] of Object.entries(releases)) {
    result.releases[edition] = {};
    for (const [name, tier, renderer] of variants) {
      if (variantFilter && name !== variantFilter) continue;
      const laneDir = join(dir, edition, name);
      const lane = result.releases[edition][name] = { tier, renderer, scenes: {} };
      await mkdir(laneDir, { recursive: true });
      const trace = join(laneDir, "native-requests.jsonl");
      const laneEnv = { ...env, VP31_RENDER_LOG: trace,
        PYTHONPATH: [join(root, "scripts", "vp30-33"), env.PYTHONPATH].join(delimiter) };
      console.log(`[E03] ${edition} ${name}`);
      try {
        await launch(exe, join(dir, "logs", edition, name), laneEnv, profile(edition), tier, renderer, async cdp => {
          lane.engine = await verify(cdp, edition);
          assert.equal(await cdp.evaluate('document.querySelector(".app")?.dataset.profile'), tier);
          for (const [label, path] of Object.entries(edition === "Standard" ? standard : paths)) {
            if (!sceneNames.includes(label)) continue;
            const sceneDir = join(laneDir, label);
            await mkdir(sceneDir, { recursive: true });
            try {
              const retained = replayNative && ((file, project) => replayNative(edition, name, label, file, project));
              lane.scenes[label] = await replayScene(cdp, label, path, sceneDir, renderer, lane.engine, trace, retained);
            }
            catch (error) {
              const rendererStatus = await Promise.race([invoke(cdp, "render_status").catch(() => null),
                delay(3000, null, { ref: false })]);
              result.errors.push({ edition, name, label, code: error.code, error: String(error.stack ?? error), rendererStatus });
            }
            finally { await closeProject(cdp); }
            await json(join(dir, "matrix-progress.json"), result);
          }
        });
      } catch (error) {
        result.errors.push({ edition, name, code: error.code, error: String(error.stack ?? error) });
      }
    }
  }
  await evaluateViewportMatrix(result, { caseFilter, variantFilter });
  await json(join(dir, "parity-matrix.json"), result);
  return result;
}

export async function evaluateViewportMatrix(result, { caseFilter, variantFilter } = {}) {
  result.thresholds = thresholds;
  result.terrainProfileLandmarks = "Three consecutive foreground pixels along each measured edge over a constant background";
  result.comparisons = [];
  const baselineName = variantFilter ?? "high-webgpu";
  const baselineLane = result.releases.Offline[baselineName];
  const baseline = baselineLane.scenes;
  for (const [edition, lanes] of Object.entries(result.releases)) for (const [name, lane] of Object.entries(lanes)) {
    for (const [label, scene] of Object.entries(lane.scenes)) {
      const reference = baseline[label];
      if (!reference) continue;
      const sceneIdentity = JSON.stringify(scene.renderObjects) === JSON.stringify(reference.renderObjects) &&
        scene.renderCamera === reference.renderCamera && JSON.stringify(scene.renderSettings) === JSON.stringify(reference.renderSettings) &&
        JSON.stringify(scene.cameraPoses) === JSON.stringify(reference.cameraPoses);
      const files = scene.native?.files;
      const nativeBytewise = ["still", "preview", "key-0", "key-1"].every(
        key => /^[0-9a-f]{64}$/.test(files?.[key])) && files["key-0"] !== files["key-1"] &&
        JSON.stringify(files) === JSON.stringify(reference.native?.files) &&
        JSON.stringify(scene.nativeSetup) === JSON.stringify(reference.nativeSetup);
      const low = scene.native?.previewLow;
      const lowPreviewBytewise = /^[0-9a-f]{64}$/.test(low?.sha256) && low.width > 0 && low.height > 0 &&
        JSON.stringify(low) === JSON.stringify(reference.native?.previewLow);
      const protectedSource = label === "A" || label === "B";
      const compareFrames = async (peer, matchedAppearance, profileChanged = false) => {
        if (!peer) return [];
        return Promise.all(Object.entries(scene.viewport).map(async ([frame, candidate]) => {
          const previous = peer.viewport[frame];
          const view = await compareViewport(previous, candidate, matchedAppearance, profileChanged);
          if (label === "fuji") {
            const a = previous.importedLandmark.center, b = candidate.importedLandmark.center;
            view.meshLandmarkErrorPx = Math.max(...a.map((value, axis) => Math.abs(value - b[axis])));
            view.passed &&= view.meshLandmarkErrorPx <= thresholds.landmarkErrorPx;
          }
          return view;
        }));
      };
      const compareRenderer = !variantFilter && lane.renderer === "compatibility";
      const compareProfile = !variantFilter && lane.tier === "eco";
      const compareEdition = edition === "Standard";
      const bothSettingsChanged = !protectedSource && lane.tier !== baselineLane.tier && lane.renderer !== baselineLane.renderer;
      const combinedViews = await compareFrames(reference,
        lane.tier === baselineLane.tier && (protectedSource || lane.renderer === baselineLane.renderer),
        lane.tier !== baselineLane.tier);
      const expectedFrames = protectedSource ? [0] : poses;
      const combinedPassed = combinedViews.length === expectedFrames.length &&
        expectedFrames.every(frame => scene.viewport[frame] && reference.viewport[frame]) &&
        combinedViews.every(view => bothSettingsChanged
          ? view.registeredSilhouetteIou >= thresholds.silhouetteIou &&
            Math.max(view.landmarkErrorPx, view.meshLandmarkErrorPx ?? 0) <= 2 * thresholds.landmarkErrorPx
          : view.passed);
      const rendererViews = compareRenderer
        ? await compareFrames(lanes[name.replace("-compat", "-webgpu")]?.scenes[label], protectedSource) : [];
      const profileViews = compareProfile
        ? await compareFrames(lanes[name.replace("eco-", "high-")]?.scenes[label], false, true) : [];
      const editionViews = compareEdition ? await compareFrames(result.releases.Offline[name]?.scenes[label], true) : [];
      const passed = views => views.length === combinedViews.length && views.every(view => view.passed);
      result.comparisons.push({ edition, name, label, sceneIdentity, nativeBytewise, lowPreviewBytewise,
        rendererViews, profileViews, editionViews, combinedViews, combinedPassed,
        passed: sceneIdentity && nativeBytewise && lowPreviewBytewise && combinedPassed &&
          (!compareRenderer || passed(rendererViews)) && (!compareProfile || passed(profileViews)) &&
          (!compareEdition || passed(editionViews)) });
    }
  }
  const sceneCount = caseFilter ? 1 : 3 + Object.keys(casePresets).length;
  result.scopePassed = !result.errors.length && result.comparisons.length ===
    sceneCount * (variantFilter ? 1 : variants.length) * Object.keys(result.releases).length &&
    result.comparisons.every(item => item.passed);
  result.passed = !caseFilter && !variantFilter && result.scopePassed;
  return result;
}
