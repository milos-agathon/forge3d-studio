import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng } from "../node_modules/@forge3d/web/dist/png-decode.js";
import "./prepare-viewport-runtime.mjs";
import { CUBE_ID, verifyProvenance } from "./vp01/fixture.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { desktop, until } from "./viewport-desktop.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), "studio-vp28-"));
await mkdir(out, { recursive: true });
console.log("VP-28 evidence", out);
const metrics = { width: 1440, height: 832 };
const scales = [1, 1.25, 1.5, 1.75];
const report = { base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  runtime: (await verifyProvenance()).commit, scaleOverrides: [], scales: [] };

const project = JSON.parse(await readFile(join(root, "samples", "cube-animation.studio3d"), "utf8"));
const marker = project.scene.objects.find(object => object.id === CUBE_ID);
project.name = "VP-28 marker";
marker.name = "Magenta marker";
marker.kind.source.primitive = { type: "plane", size: .3 };
Object.assign(marker.kind.material, { baseColor: [1, 0, 1], metallic: 0, roughness: 1 });
marker.transform.translation = { x: 2.83, y: 0, z: 1.67 };
for (const object of project.scene.objects) object.visible = object === marker;
project.timeline.tracks = [];
Object.assign(project.viewport, { mode: "material", gridVisible: false });
Object.assign(project.render, { shadows: false, iblIntensity: 0 });
const path = join(out, "marker.studio3d");
await writeFile(path, JSON.stringify(project, null, 2));

function gpuTrace() {
  const trace = { submits: 0, resizes: [], creates: [], healthChecks: 0 };
  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (...args) {
    if (this === trace.queue) trace.submits++;
    return submit.apply(this, args);
  };
  trace.ready = import("/forge3d-web/index.js").then(({ Forge3DRuntime }) => {
    const create = Forge3DRuntime.create;
    Forge3DRuntime.create = async function (canvas, options) {
      const runtime = await create.call(this, canvas, options);
      if (canvas.classList?.contains("viewport-canvas--terrain")) {
        trace.runtime = runtime;
        trace.device = canvas.getContext("webgpu").getConfiguration().device;
        trace.queue = trace.device.queue;
        const { width, height, devicePixelRatio } = options;
        trace.creates.push({ width, height, devicePixelRatio });
      }
      return runtime;
    };
    const resize = Forge3DRuntime.prototype.resize;
    Forge3DRuntime.prototype.resize = function (size) {
      if (this === trace.runtime) trace.resizes.push({ ...size });
      return resize.call(this, size);
    };
    const getCapabilities = Forge3DRuntime.prototype.getCapabilities;
    Forge3DRuntime.prototype.getCapabilities = function () {
      if (this === trace.runtime) trace.healthChecks++;
      return getCapabilities.call(this);
    };
  });
  trace.counts = () => ({ submits: trace.submits, resizes: trace.resizes.length, healthChecks: trace.healthChecks });
  trace.observe = async ticks => {
    const before = trace.counts();
    const start = performance.now();
    for (let i = 0; i < ticks; i++) await new Promise(requestAnimationFrame);
    return { ticks, elapsedMs: performance.now() - start, before, after: trace.counts() };
  };
  return trace;
}

function geometry() {
  const { terrainViewport, frame } = forge3dViewportDiagnostics();
  const canvas = document.querySelector(".viewport-canvas--terrain");
  const { width, height, sequence } = terrainViewport.diagnosticSubmission;
  return { dpr: devicePixelRatio, rect: canvas.getBoundingClientRect().toJSON(),
    layout: canvas.parentElement.getBoundingClientRect().toJSON(), css: [frame.dimensions.cssWidth, frame.dimensions.cssHeight],
    buffer: [width, height], canvasBuffer: [canvas.width, canvas.height], runtimeBuffer: [vp28.runtime.width, vp28.runtime.height],
    sequence, eye: frame.camera.eye };
}

function handleOrigin() {
  const handle = document.querySelector(".world-x-handle");
  // The handle rotates about the left edge of its shaft, at the object pivot.
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;left:0;top:50%;width:0;height:0;pointer-events:none";
  handle.append(probe);
  const { x, y } = probe.getBoundingClientRect();
  probe.remove();
  return [x, y];
}

async function captureMarker(cdp, name, { dpr, layout }) {
  const bytes = await cdp.screenshot();
  await writeFile(join(out, `${name}.png`), bytes);
  const { data, width, height } = decodePng(bytes);
  assert.deepEqual([width, height], [metrics.width, metrics.height].map(size => Math.round(size * dpr)), "physical screenshot size");
  let xSum = 0, ySum = 0, pixels = 0;
  for (let y = Math.ceil(layout.top * dpr); y < Math.floor(layout.bottom * dpr); y++) {
    for (let x = Math.ceil(layout.left * dpr); x < Math.floor(layout.right * dpr); x++) {
      const offset = (y * width + x) * 4;
      const r = data[offset], g = data[offset + 1], b = data[offset + 2];
      if (r > g + 32 && b > g + 32) {
        xSum += x + .5;
        ySum += y + .5;
        pixels++;
      }
    }
  }
  assert.ok(pixels > 25, `Magenta marker missing in ${name}`);
  const physical = [xSum / pixels, ySum / pixels];
  const client = physical.map(n => n / dpr);
  assert.ok(Math.hypot(client[0] - layout.left - layout.width / 2, client[1] - layout.top - layout.height / 2) > 100);
  return { pixels, physical, client };
}

const diagnostic = "forge3dViewportDiagnostics()";
const submission = `${diagnostic}.terrainViewport.diagnosticSubmission`;
const selected = `document.querySelector('[data-object-id="${CUBE_ID}"]')?.getAttribute("aria-selected") === "true"`;
const badge = `document.querySelector("[data-viewport-backend]")?.textContent`;
const delta = (before, after) => Object.fromEntries(Object.keys(before).map(key => [key, after[key] - before[key]]));
const noWork = { submits: 0, resizes: 0, healthChecks: 0 };

async function run(cdp) {
  const ev = expression => cdp.evaluate(expression);
  const wait = expression => until(cdp, expression);
  const counts = () => ev("vp28.counts()");
  const measure = () => ev(`(${geometry})()`);
  const submittedSize = (width, height) => `${submission}?.width === ${width} && ${submission}.height === ${height}`;
  const observe = ticks => ev(`vp28.observe(${ticks})`);
  async function settle() {
    for (let i = 0; i < 30; i++) {
      const { before, after } = await observe(12);
      if (Object.keys(noWork).every(key => before[key] === after[key])) return;
    }
    throw Error("Viewport did not settle");
  }
  async function idle(ticks) {
    const observation = await observe(ticks);
    observation.counts = delta(observation.before, observation.after);
    assert.deepEqual(observation.counts, noWork, `Work during ${ticks} idle observation ticks`);
    return observation;
  }
  const nextFrame = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))";
  await wait(`window.forge3dViewportDiagnostics?.().frame.objects.some(object => object.id === "${CUBE_ID}")`);
  await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
    Object.assign(document.querySelector(".viewport").style,
      { boxSizing: "content-box", flex: "none", width: "793.375px", height: "511.25px" });
    ${diagnostic}.setOrbitPose([0, 10, 0], [0, 0, 0]);`);
  await wait(`${badge}?.includes("WebGPU available") && !${diagnostic}.runtime && ${submission}?.visibleIds.includes("${CUBE_ID}")`);
  report.contexts = await ev(`__vp01Contexts.filter(call => call.requested.includes("webgl") || call.result === "GPUCanvasContext")
    .map(({ requested, result, denied, canvas }) => ({ requested, result, denied, canvas }))`);
  assert.ok(report.contexts.some(call => call.requested === "webgl2" && call.denied));
  assert.ok(report.contexts.some(call => call.result === "GPUCanvasContext"));
  assert.ok(report.contexts.filter(call => call.requested.includes("webgl")).every(call => call.denied && call.result === null));
  let originalLayout;
  for (const dpr of scales) {
    const previous = await counts();
    await cdp.send("Emulation.setDeviceMetricsOverride", { ...metrics, deviceScaleFactor: dpr, mobile: false });
    const measuredDpr = await ev("devicePixelRatio");
    report.scaleOverrides.push({ requestedDpr: dpr, measuredDpr });
    assert.equal(measuredDpr, dpr, "WebView2 DPR override");
    const expected = [793, 511].map(size => Math.floor(size * dpr));
    await wait(submittedSize(...expected));
    await settle();
    const row = { ...await measure(), requestedDpr: dpr, scaleChange: delta(previous, await counts()) };
    report.scales.push(row);
    assert.equal(row.dpr, dpr);
    assert.deepEqual(row.css, [793, 511]);
    assert.deepEqual(row.buffer, expected);
    assert.deepEqual(row.canvasBuffer, expected);
    assert.deepEqual(row.runtimeBuffer, expected);
    originalLayout ??= row.layout;
    assert.deepEqual(row.layout, originalLayout, "The DPR change must leave the host rectangle fixed");
    if (dpr !== 1) {
      assert.equal(row.scaleChange.resizes, 1);
      assert.ok(row.scaleChange.submits > 0);
    }

    if (await ev(selected)) {
      await cdp.click([row.layout.left + 30, row.layout.top + 60]);
      await wait(`!(${selected})`);
      await settle();
    }
    row.marker = await captureMarker(cdp, `dpr-${dpr}`, row);
    await cdp.click(row.marker.client);
    await wait(`${diagnostic}.lastPick?.hit?.id === "${CUBE_ID}" && ${selected}`);
    row.pick = await ev(`${diagnostic}.lastPick`);
    await ev(`document.querySelector('button[title="Move (G)"]').click()`);
    await wait(`!document.querySelector('button[title="World-aligned axes"]').disabled`);
    await ev(`document.querySelector('button[title="World-aligned axes"]').click()`);
    await wait(`document.querySelector(".world-x-handle").hidden === false`);
    await settle();
    row.anchor = { client: await ev(`(${handleOrigin})()`) };
    row.anchor.physical = row.anchor.client.map(n => n * dpr);
    row.anchor.error = Math.hypot(...row.anchor.physical.map((coordinate, i) => coordinate - row.marker.physical[i]));
    assert.ok(row.anchor.error <= 1, `At DPR ${dpr}, marker and DOM anchor differ by ${row.anchor.error} physical px`);
    row.idle = await idle(601);
    console.log(`DPR ${dpr}, ${expected.join(" × ")}, anchor error ${row.anchor.error.toFixed(3)} px, idle 0 submits / 0 resizes`);
  }

  const before = await counts();
  await ev(`document.querySelector(".viewport").style.width = "817.375px"`);
  const expected = [817, 511].map(size => Math.floor(size * scales.at(-1)));
  await wait(submittedSize(...expected));
  await settle();
  const resized = await measure();
  report.hostResize = { ...resized, counts: delta(before, await counts()), calls: await ev(`vp28.resizes.slice(${before.resizes})`) };
  assert.deepEqual(report.hostResize.calls, [{ width: expected[0], height: expected[1], devicePixelRatio: 1 }]);
  assert.ok(report.hostResize.counts.submits > 0);

  await cdp.click([resized.layout.left + 30, resized.layout.top + 60]);
  await wait(`!(${selected})`);
  await settle();
  const beforeWheel = await measure();
  const wheelStart = await counts();
  const wheelBefore = await captureMarker(cdp, "wheel-before", beforeWheel);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: resized.layout.left + 150, y: resized.layout.top + 150,
    deltaX: 0, deltaY: -120 });
  await wait(`${submission}.sequence > ${beforeWheel.sequence}`);
  await settle();
  const afterWheel = await measure();
  const wheelAfter = await captureMarker(cdp, "wheel-after", afterWheel);
  report.wheel = { before: { ...beforeWheel, marker: wheelBefore }, after: { ...afterWheel, marker: wheelAfter },
    counts: delta(wheelStart, await counts()) };
  assert.ok(report.wheel.counts.submits > 0);
  assert.equal(report.wheel.counts.resizes, 0);
  assert.ok(Math.hypot(...wheelAfter.physical.map((coordinate, i) => coordinate - wheelBefore.physical[i])) > 2);
  report.wheel.idle = await idle(601);

  const beforeHealth = await counts();
  assert.equal(await ev(`${diagnostic}.terrainViewport.lost()`), false);
  await ev(nextFrame);
  report.healthCheck = delta(beforeHealth, await counts());
  assert.deepEqual(report.healthCheck, { ...noWork, healthChecks: 1 });
  const beforeLoss = await counts();
  await ev("vp28.device.destroy()");
  await wait(`${badge}?.includes("DEVICE_LOST") && document.querySelector(".viewport-canvas--terrain").hidden`);
  report.deviceLoss = { backend: await ev(badge), counts: delta(beforeLoss, await counts()) };
  assert.equal(report.deviceLoss.counts.submits, 0);
  assert.equal(report.deviceLoss.counts.resizes, 0);

  report.runtimeCalls = await ev("({ creates: vp28.creates, resizes: vp28.resizes })");
  for (const call of [...report.runtimeCalls.creates, ...report.runtimeCalls.resizes]) {
    assert.ok(Number.isInteger(call.width) && Number.isInteger(call.height) && call.devicePixelRatio === 1);
  }
}

try {
  await desktop({ root, out, role: "candidate", values: {}, report, metrics, direct: true,
    candidatePlugins: [{ name: "vp28-observe-viewport", transform(code, id) {
      if (id.endsWith("/src/main.tsx")) return "await window.vp28.ready;\n" + code;
    } }],
    observeCandidate: cdp => cdp.send("Page.addScriptToEvaluateOnNewDocument", { runImmediately: true,
      source: `(${observeContexts})(true, "document"); window.vp28 = (${gpuTrace})();` }),
    beforeStudio: cdp => cdp.evaluate(`localStorage.setItem("studio.viewport.mapGrid", "0");
      __TAURI_INTERNALS__.invoke("open_project", { path: ${JSON.stringify(path)} })`),
  }, run);
  report.passed = true;
  console.log("VP-28 passed");
} finally {
  await writeFile(join(out, "results.json"), JSON.stringify(report, null, 2) + "\n");
}
