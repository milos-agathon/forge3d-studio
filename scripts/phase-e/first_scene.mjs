// Time from launch to usable controls, and from choosing a starter to a view that answers a drag.
//
// usage: node scripts/phase-e/first_scene.mjs --exe <shell.exe> --out <dir> --scene swiss|bryce --tier eco|high
//          [--renderer forge3d-web|compatibility] [--runs 10] [--presses 0,5,30]
//
// Cold launches each get a new profile that holds only the two settings under
// test: no WebView, code or GPU shader cache. Warm launches
// reuse one profile. The graphics driver keeps its own cache in both cases.
// The starter is clicked as soon as its card is enabled. Terrain counts as
// visible once a patch of the canvas, captured from the compositor, shows it.
// A trusted mouse drag then runs until the same patch changes. --presses adds
// launches that press 0, 5 and 30 s after the app reports the terrain ready.
import { checkRenderer, dragAnswered, firstTerrainMark, recordCapture, terrainReadyInOrder } from "../p02/renderer-evidence.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { colours, difference, pixels, showsTerrain, terrainClip } from "./terrain_pixels.mjs";
import { launchStudio } from "../vp03/desktop.mjs";

const { values } = parseArgs({ options: { exe: { type: "string" }, out: { type: "string" }, scene: { type: "string" },
  tier: { type: "string" }, renderer: { type: "string", default: "forge3d-web" }, runs: { type: "string", default: "10" },
  presses: { type: "string", default: "" }, "cold-only": { type: "boolean", default: false },
  // Diagnostic settings copied into every profile, as key=value pairs separated by commas.
  storage: { type: "string", default: "" } } });
assert.ok(values.exe && values.out && ["swiss", "bryce"].includes(values.scene) && ["eco", "high"].includes(values.tier) &&
  ["forge3d-web", "compatibility"].includes(values.renderer), "Usage: see the header");
const exe = resolve(values.exe), out = resolve(values.out), runs = Number(values.runs);
const presses = values.presses ? values.presses.split(",").map(Number) : [];
const limits = { cold: { controlsMs: 3000, sceneMs: 5000 }, warm: { controlsMs: 1500, sceneMs: 2000 } };
await mkdir(out, { recursive: false });
const now = () => performance.timeOrigin + performance.now();
const agent = id => `document.querySelector(${JSON.stringify(`[data-agent-id="${id}"]`)})`;
const canvas = `document.querySelector(".viewport-canvas${values.renderer === "compatibility" ? "--compatibility" : "--terrain"}")`;

async function launch(dir, webview, profile, act) {
  await mkdir(dir, { recursive: true });
  await mkdir(profile, { recursive: true });
  const spawned = now();
  const app = await launchStudio({ shell: exe, root: dirname(exe), endpoint: new URL("http://127.0.0.1:0"), dir: join(dir, "user"),
    webviewProfile: webview, blocked: true, packaged: true, deviceScaleFactor: null, env: { FORGE3D_STUDIO_PROFILE_DIR: profile } });
  try { return await act(app.cdp, spawned); }
  finally { await app.close(); }
}

async function measure(cdp, spawned, dir, pressAfter) {
  const row = { attachedMs: now() - spawned };
  await cdp.evaluate(`(() => {
    window.__tasks = [];
    new PerformanceObserver(list => window.__tasks.push(...list.getEntries().map(e => [e.startTime,e.duration])))
      .observe({ type: "longtask", buffered: true });
    window.__frames = [];
    new PerformanceObserver(list => window.__frames.push(...list.getEntries().map(e => e.toJSON())))
      .observe({ type: "long-animation-frame", buffered: true });
    // For older builds, adapterKey reads info at adapter resolution and
    // compilePipelines creates the first module at device resolution.
    const info = Object.getOwnPropertyDescriptor(GPUAdapter.prototype, "info");
    Object.defineProperty(GPUAdapter.prototype, "info", { ...info, get() {
      window.__adapterAt ??= performance.now();
      return info.get.call(this);
    } });
    const module = GPUDevice.prototype.createShaderModule;
    GPUDevice.prototype.createShaderModule = function (...args) {
      window.__deviceAt ??= performance.now();
      return module.apply(this, args);
    };
    addEventListener("click", () => window.__clicked ??= performance.now(), true);
  })()`);
  const until = async (expression, ms) => {
    for (const end = now() + ms; ; await delay(8)) {
      const value = await cdp.evaluate(expression);
      if (value) return value;
      if (now() > end) throw Error(`Timed out waiting for ${expression.slice(0, 200)}`);
    }
  };
  const times = {};
  const step = name => times[name] = now();
  const settings = await cdp.evaluate(`[localStorage.getItem("studio.performance.tier"), localStorage.getItem("studio.viewport.renderer")]`);
  assert.deepEqual(settings, [values.tier, values.renderer]);
  step("settings");
  await cdp.evaluate(`(() => { window.forge3dTraceViewportFrames = true; const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function (b) { window.__queue = this; return submit.call(this, b); };
    // Sample the queue at first present. The original gpuDoneMs probe
    // below measures the tail after the drag and ready signal.
    const mark = performance.mark.bind(performance);
    performance.mark = (name, options) => {
      const entry = mark(name, options);
      if (name === "forge3d:load:first-present" && window.__queue && !window.__firstFence) {
        window.__firstFence = window.__queue.onSubmittedWorkDone().then(() => performance.now() - entry.startTime);
      }
      return entry;
    };
    window.__ready = null; window.__longest = 0; let last = performance.now();
    const tick = t => { window.__longest = Math.max(window.__longest, t - last); last = t;
      // The person reads this status. "Starting WebGPU" ends when terrain is presented.
      if (!window.__ready && document.querySelector('.viewport[data-terrain-ready="true"]') &&
        /available|compatibility/i.test(document.querySelector("[data-viewport-backend]")?.textContent ?? "")) window.__ready = performance.timeOrigin + performance.now();
      requestAnimationFrame(tick); }; requestAnimationFrame(tick); })()`);
  step("trace");
  const mouse = (type, x, y, buttons) => cdp.send("Input.dispatchMouseEvent", { type, x, y, buttons, button: type === "mouseMoved" && !buttons ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  await cdp.send("Page.bringToFront"); // Windows takes the capture from a window in the background.
  step("front");
  const card = agent(`preset-${values.scene}`);
  // Two animation frames after the card is enabled, the controls are on screen.
  const usable = await until(`(async () => { const menu = ${agent("menu.file")}, card = ${card};
    if (!menu || menu.disabled || !card || card.disabled) return null;
    const seen = window.__usable ??= performance.timeOrigin + performance.now();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const box = card.getBoundingClientRect();
    return { seen, painted: performance.timeOrigin + performance.now(), x: box.x + box.width / 2, y: box.y + box.height / 2,
      origin: performance.timeOrigin }; })()`, 90_000);
  step("waitReturned");
  row.pageMs = usable.origin - spawned;
  row.controlsMs = usable.painted - spawned;
  const selected = now();
  // A hover acknowledgement can wait for the next compositor frame.
  // Send both events in order without waiting for a round trip.
  await Promise.all([
    mouse("mousePressed", usable.x, usable.y, 1).then(() => step("press")),
    mouse("mouseReleased", usable.x, usable.y, 0).then(() => step("release")),
  ]);
  // Milliseconds since the page started.
  row.page = await cdp.evaluate(`(() => { const n = performance.getEntriesByType("navigation")[0], r = Math.round;
    return { html: r(n.responseEnd), parsed: r(n.domInteractive), loaded: r(n.loadEventEnd), seen: r(window.__usable - performance.timeOrigin), painted: r(${usable.painted} - performance.timeOrigin),
      paint: performance.getEntriesByType("paint").map(e => [e.name, r(e.startTime)]),
      files: performance.getEntriesByType("resource").map(e => [e.name.split("/").pop().slice(0, 40), r(e.startTime), r(e.responseEnd)]) }; })()`);
  step("page");
  row.steps = Object.fromEntries(Object.entries(times).map(([k, t]) => [k, t - usable.painted]));
  const box = await until(`(() => { const b = document.querySelector(".viewport")?.getBoundingClientRect(); return b && b.width > 200 ? { x: b.x, y: b.y, w: b.width, h: b.height } : null; })()`, 90_000);
  const clip = terrainClip({ x: box.x, y: box.y, width: box.w, height: box.h });
  const patch = async phase => {
    const from = now(), { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip, optimizeForSpeed: true });
    const view = { from, at: now(), base64: data, ...pixels(data) };
    const terrain = showsTerrain(view, values.renderer);
    recordCapture(row, phase, from - selected, terrain);
    return { ...view, terrain };
  };
  // Score the same viewport patch inside full-window diagnostic captures too.
  async function saveCapture(phase) {
    const from = now(), { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(dir, phase + ".png"), Buffer.from(data, "base64"));
    const full = pixels(data);
    const scale = full.width / await cdp.evaluate("window.innerWidth");
    const x = Math.round(clip.x * scale), y = Math.round(clip.y * scale);
    const width = Math.round(clip.width * scale), height = Math.round(clip.height * scale);
    assert.ok(x >= 0 && y >= 0 && x + width <= full.width && y + height <= full.height);
    const { channels } = full;
    const patch = Buffer.alloc(width * height * channels);
    for (let i = 0; i < height; i++) {
      const start = ((y + i) * full.width + x) * channels;
      full.data.copy(patch, i * width * channels, start, start + width * channels);
    }
    recordCapture(row, phase, from - selected, showsTerrain({data: patch, width, height, channels}, values.renderer));
  }
  let view;
  for (row.samples = 1; ; row.samples++) {
    view = await patch("initial");
    if (view.terrain) break;
    // Keep what a ready viewport without terrain looked like.
    if (!row.blankAfterReady && await cdp.evaluate(`window.__ready && performance.timeOrigin + performance.now() - window.__ready > 1500`)) {
      row.blankAfterReady = { atMs: now() - selected, colours: colours(view) };
      await saveCapture("blank-after-ready");
    }
    if (now() - selected > 90_000) { await writeFile(join(dir, "blank.png"), Buffer.from(view.base64, "base64")); throw Error("No terrain became visible"); }
  }
  row.selectedEpochMs = selected;
  row.paintToClickMs = selected - usable.painted;
  row.paintToEventMs = await cdp.evaluate(`performance.timeOrigin + window.__clicked - ${usable.painted}`);
  row.lateClick = row.paintToClickMs > 50 || !(row.paintToEventMs <= 50);
  row.visibleMs = view.at - selected;
  row.colours = colours(view);
  if (pressAfter !== undefined) {
    const ready = await until("window.__ready", 90_000);
    await delay(Math.max(0, ready + pressAfter * 1000 - now()));
    view = await patch("press");
    row.visibleAtPress = view.terrain;
  }
  // Drag until the captured patch changes. Terrain that merely finishes loading
  // also changes it, so the app must first present the view for a new camera.
  // A capture during a press ends the drag, so each capture waits for that frame.
  const x = box.x + box.w * .5, y = box.y + box.h * .62;
  const marks = name => `performance.getEntriesByName("forge3d:viewport:${name}")`;
  const shown = `(() => { const n = ${marks("navigation")}.slice(window.__from)[2]?.startTime; return n !== undefined && performance.getEntries().some(e => e.name.startsWith("forge3d:viewport:frame:") && e.startTime > n); })()`;
  const pressed = now();
  let moved, steps = 0;
  for (;;) {
    await mouse("mouseMoved", x, y, 0);
    await cdp.evaluate(`window.__from = ${marks("navigation")}.length`);
    await mouse("mousePressed", x, y, 1);
    for (const end = now() + 5000; now() < end && !await cdp.evaluate(shown);) { steps++; moved ??= now(); await mouse("mouseMoved", x + steps * 6 % 240, y + steps * 2 % 60, 1); }
    const turned = await cdp.evaluate(shown), next = await patch("drag");
    await mouse("mouseReleased", x + steps * 6 % 240, y + steps * 2 % 60, 0);
    row.change = difference(view, next);
    if (dragAnswered(turned, row.change, next.terrain)) {
      row.visibleAtResponse = next.terrain;
      row.interactiveMs = next.at - selected;
      row.responseMs = next.at - moved;
      row.fromPressMs = next.at - pressed;
      break;
    }
    row.presses = (row.presses ?? 1) + 1;
    if (now() - pressed > 60_000) {
      await saveCapture("no-change");
      throw Error(`The drag never changed the view: pixel change ${row.change}, new camera shown ${turned}, steps ${steps}`);
    }
  }
  row.readyMs = await until("window.__ready", 90_000) - selected;
  row.warmup = await cdp.evaluate(`performance.getEntriesByType("mark").filter(e => e.name.startsWith("forge3d:warmup:")).slice(0, 2).map(e => [e.name.slice(15), Math.round(performance.timeOrigin + e.startTime - ${selected})])`);
  // Stage marks and per-pipeline compile times, in ms since the starter was chosen (P01 breakdown).
  row.stages = await cdp.evaluate(`performance.getEntries().filter(e => /^forge3d:(warmup|load):/.test(e.name)).map(e => [e.name.slice(8),
    Math.round(performance.timeOrigin + e.startTime - ${selected}), Math.round(e.duration), e.detail ?? null])`);
  row.ipc = await cdp.evaluate(`performance.getEntriesByType("resource").filter(e => performance.timeOrigin + e.startTime >= ${selected})
    .map(e => [e.name.split("/").pop().slice(0, 40), Math.round(performance.timeOrigin + e.startTime - ${selected}), Math.round(e.duration)])`);
  row.gpuDoneMs = values.renderer === "compatibility" ? null : await cdp.evaluate(`(async () => { const t = performance.now(); await window.__queue?.onSubmittedWorkDone(); return performance.now() - t; })()`);
  const offset = usable.origin - selected;
  const trace = await cdp.evaluate(`({ tasks: __tasks, frames: __frames, adapter: window.__adapterAt, device: window.__deviceAt })`);
  row.longTasks = trace.tasks.map(([start, duration]) => [Math.round(start + offset), duration]);
  row.longFrames = trace.frames;
  const stage = name => row.stages.find(([key]) => key === name)?.[1];
  row.adapterMs = stage("warmup:adapter") ?? (trace.adapter == null ? null : Math.round(trace.adapter + offset));
  row.deviceMs = stage("warmup:device") ?? (trace.device == null ? null : Math.round(trace.device + offset));
  row.firstPresentMs = values.renderer === "compatibility"
    ? await cdp.evaluate(`(() => { const frame = ${marks("frame:compatibility")}[0];
        return frame ? Math.round(performance.timeOrigin + frame.startTime - ${selected}) : null; })()`)
    : stage("load:first-present") ?? null;
  const backend = values.renderer === "compatibility" ? "compatibility" : "webgpu";
  row.presentations = await cdp.evaluate(`${marks("frame:" + backend)}.filter(e => e.startTime >= window.__clicked)
    .map(e => ({ name: e.name, at: performance.timeOrigin + e.startTime - ${selected}, detail: e.detail }))`);
  row.firstTerrainMs = firstTerrainMark(row.presentations, backend);
  row.firstFrameGpuDoneMs = await cdp.evaluate("window.__firstFence ?? null");
  row.longestFrameMs = await cdp.evaluate("window.__longest");
  row.status = await cdp.evaluate(`document.querySelector("[data-viewport-backend]")?.textContent?.trim()`);
  row.compatibilityFrames = await cdp.evaluate(`${marks("frame:compatibility")}.length`);
  checkRenderer(row, values.renderer);
  await saveCapture("after-drag");
  row.earlyReadyMs = Math.max(0, (row.lastBlankMs ?? 0) - row.readyMs);
  return row;
}

const result = { exe, exeSha256: createHash("sha256").update(await readFile(exe)).digest("hex"), scene: values.scene, tier: values.tier,
  renderer: values.renderer, runs, limits, startedUtc: new Date().toISOString(), policy: "The NVIDIA driver cache is not cleared.", cold: [], warm: [], presses: [], failures: [] };
const save = () => writeFile(join(out, "first-scene.json"), JSON.stringify(result, null, 1) + "\n");
const attempt = async (list, name, webview, profile, pressAfter) => {
  const dir = join(out, name), startedUtc = new Date().toISOString();
  try {
    const row = { name, startedUtc, pressAfter, ...await launch(dir, webview, profile, (cdp, spawned) => measure(cdp, spawned, dir, pressAfter)) };
    list.push(row);
    console.log(`${name} lag ${Math.round(row.paintToClickMs)} event ${Math.round(row.paintToEventMs)}${row.lateClick ? " LATE" : ""} controls ${Math.round(row.controlsMs)} visible ${Math.round(row.visibleMs)} interactive ${Math.round(row.interactiveMs)} response ${Math.round(row.responseMs)} ready ${Math.round(row.readyMs)}`);
  } catch (error) {
    list.push({ name, startedUtc, pressAfter, failed: true });
    result.failures.push({ name, error: String(error.stack ?? error).slice(0, 1500) });
    console.log(`${name} FAILED ${String(error).slice(0, 200)}`);
  }
  await save();
};

// New profiles receive only the stored settings of this one.
const seed = join(out, "seed");
await launch(seed, join(seed, "webview"), join(seed, "profile"), async cdp => {
  for (const end = now() + 60_000; !await cdp.evaluate(`!!${agent("menu.file")}`); await delay(50)) assert.ok(now() < end, "The seed launch failed");
  await cdp.evaluate(`localStorage.setItem("studio.performance.tier", "${values.tier}"); localStorage.setItem("studio.viewport.renderer", "${values.renderer}")`);
  for (const pair of values.storage ? values.storage.split(",") : []) {
    const [key, value] = pair.split("=");
    await cdp.evaluate(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`);
  }
  await delay(3000);
});
await delay(3000); // The WebView writes its last files after the window has closed.
const copy = async name => {
  const to = join(out, name), settings = "webview/EBWebView/Default/Local Storage";
  await cp(join(seed, settings), join(to, settings), { recursive: true });
  return to;
};
const rank = (rows, field, p) => { const sorted = rows.map(row => row[field]).sort((a, b) => a - b); return sorted[Math.ceil(sorted.length * p) - 1]; };
function summarize(kinds) {
  return Object.fromEntries(kinds.map(kind => {
    const rows = result[kind].filter(row => !row.failed && !row.lateClick);
    const stats = Object.fromEntries(["paintToClickMs", "pageMs", "controlsMs", "visibleMs", "interactiveMs", "responseMs", "earlyReadyMs"].map(field =>
      [field, rows.length ? { p50: rank(rows, field, .5), p95: rank(rows, field, .95), worst: rank(rows, field, 1) } : null]));
    return [kind, { attempted: result[kind].length, lateClicks: result[kind].filter(row => row.lateClick).map(row => row.name), measured: rows.length, ...stats,
      passed: rows.length === runs && stats.controlsMs.p95 <= limits[kind].controlsMs && stats.interactiveMs.p95 <= limits[kind].sceneMs && rows.every(terrainReadyInOrder) }];
  }));
}
for (let i = 0; i < runs; i++) {
  const to = await copy(`cold-${i}`);
  await attempt(result.cold, `cold-${i}`, join(to, "webview"), join(to, "profile"));
  await rm(join(to, "webview"), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
}
if (values["cold-only"]) {
  result.summary = summarize(["cold"]);
  result.finishedUtc = new Date().toISOString();
  await save();
  console.log(JSON.stringify(result.summary));
  process.exit(result.summary.cold.passed ? 0 : 1);
}
const warm = await copy("warm-prime");
await attempt(result.primed = [], "warm-prime", join(warm, "webview"), join(warm, "profile"));
for (let i = 0; i < runs; i++) await attempt(result.warm, `warm-${i}`, join(warm, "webview"), join(warm, "profile"));
for (const seconds of presses) await attempt(result.presses, `press-${seconds}s`, join(warm, "webview"), join(warm, "profile"), seconds);

result.summary = summarize(["cold", "warm"]);
result.summary.readinessFailures = [...result.cold, ...result.primed, ...result.warm, ...result.presses]
  .filter(row => !terrainReadyInOrder(row)).map(row => row.name);
result.finishedUtc = new Date().toISOString();
await save();
console.log(JSON.stringify(result.summary));
process.exitCode = result.summary.cold.passed && result.summary.warm.passed && !result.summary.readinessFailures.length ? 0 : 1;
