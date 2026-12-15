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
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { inflateSync } from "node:zlib";
import { launchStudio } from "../vp03/desktop.mjs";

const { values } = parseArgs({ options: { exe: { type: "string" }, out: { type: "string" }, scene: { type: "string" },
  tier: { type: "string" }, renderer: { type: "string", default: "forge3d-web" }, runs: { type: "string", default: "10" },
  presses: { type: "string", default: "" } } });
assert.ok(values.exe && values.out && ["swiss", "bryce"].includes(values.scene) && ["eco", "high"].includes(values.tier) &&
  ["forge3d-web", "compatibility"].includes(values.renderer), "Usage: see the header");
const exe = resolve(values.exe), out = resolve(values.out), runs = Number(values.runs);
const presses = values.presses ? values.presses.split(",").map(Number) : [];
const limits = { cold: { controlsMs: 3000, sceneMs: 5000 }, warm: { controlsMs: 1500, sceneMs: 2000 } };
await mkdir(out, { recursive: false });
const now = () => performance.timeOrigin + performance.now();
const agent = id => `document.querySelector(${JSON.stringify(`[data-agent-id="${id}"]`)})`;
const canvas = `document.querySelector(".viewport-canvas${values.renderer === "compatibility" ? "--compatibility" : "--terrain"}")`;

/** Decodes the 8-bit RGB or RGBA PNG that Page.captureScreenshot returns. */
function pixels(base64) {
  const png = Buffer.from(base64, "base64"), parts = [];
  let width = 0, height = 0, channels = 0;
  for (let at = 8; at < png.length;) {
    const size = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8), body = png.subarray(at + 8, at + 8 + size);
    if (type === "IHDR") {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); channels = body[9] === 6 ? 4 : 3;
      assert.ok(body[8] === 8 && [2, 6].includes(body[9]) && body[12] === 0, "Unexpected PNG layout");
    } else if (type === "IDAT") parts.push(body);
    at += size + 12;
  }
  const raw = inflateSync(Buffer.concat(parts)), stride = width * channels, data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[y * stride + x - channels] : 0, b = y ? data[(y - 1) * stride + x] : 0;
      const c = x >= channels && y ? data[(y - 1) * stride + x - channels] : 0, p = a + b - c;
      const near = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      data[y * stride + x] = raw[y * (stride + 1) + 1 + x] + [0, a, b, (a + b) >> 1, near][filter];
    }
  }
  return { width, height, channels, data };
}
/** Colours in a patch and the share of the commonest one. */
function colours({ data, channels }) {
  const seen = new Map();
  for (let i = 0; i < data.length; i += channels) {
    const key = data[i] >> 2 << 12 | data[i + 1] >> 2 << 6 | data[i + 2] >> 2;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return { count: seen.size, common: Math.max(...seen.values()) * channels / data.length };
}
/** A lit surface has many colours and none covers most of it. The empty canvas,
 * the sky and a message over them have one that does. Compatibility shades
 * whole facets, so it shows fewer colours. */
function showsTerrain(view) {
  const { count, common } = colours(view);
  return common < .6 && count >= (values.renderer === "compatibility" ? 25 : 150);
}
function difference(a, b) {
  if (a.data.length !== b.data.length) return 255;
  let sum = 0;
  for (let i = 0; i < a.data.length; i++) sum += Math.abs(a.data[i] - b.data[i]);
  return sum / a.data.length;
}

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
  const until = async (expression, ms) => {
    for (const end = now() + ms; ; await delay(8)) {
      const value = await cdp.evaluate(expression);
      if (value) return value;
      if (now() > end) throw Error(`Timed out waiting for ${expression.slice(0, 200)}`);
    }
  };
  const card = agent(`preset-${values.scene}`);
  // Two animation frames after the card is enabled, the controls are on screen.
  const usable = await until(`(async () => { const menu = ${agent("menu.file")}, card = ${card};
    if (!menu || menu.disabled || !card || card.disabled) return null;
    const seen = window.__usable ??= performance.timeOrigin + performance.now();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const box = card.getBoundingClientRect();
    return { seen, painted: performance.timeOrigin + performance.now(), x: box.x + box.width / 2, y: box.y + box.height / 2,
      origin: performance.timeOrigin }; })()`, 90_000);
  row.pageMs = usable.origin - spawned;
  row.controlsMs = usable.painted - spawned;
  // Milliseconds since the page started.
  row.page = await cdp.evaluate(`(() => { const n = performance.getEntriesByType("navigation")[0], r = Math.round;
    return { html: r(n.responseEnd), parsed: r(n.domInteractive), loaded: r(n.loadEventEnd), seen: r(window.__usable - performance.timeOrigin), painted: r(${usable.painted} - performance.timeOrigin),
      paint: performance.getEntriesByType("paint").map(e => [e.name, r(e.startTime)]),
      files: performance.getEntriesByType("resource").map(e => [e.name.split("/").pop().slice(0, 40), r(e.startTime), r(e.responseEnd)]) }; })()`);
  const settings = await cdp.evaluate(`[localStorage.getItem("studio.performance.tier"), localStorage.getItem("studio.viewport.renderer")]`);
  assert.deepEqual(settings, [values.tier, values.renderer]);
  await cdp.evaluate(`(() => { window.forge3dTraceViewportFrames = true; const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function (b) { window.__queue = this; return submit.call(this, b); };
    window.__ready = null; window.__longest = 0; let last = performance.now();
    const tick = t => { window.__longest = Math.max(window.__longest, t - last); last = t;
      // The person reads this status. "Starting WebGPU" ends when terrain is presented.
      if (!window.__ready && document.querySelector('.viewport[data-terrain-ready="true"]') &&
        /available|compatibility/i.test(document.querySelector("[data-viewport-backend]")?.textContent ?? "")) window.__ready = performance.timeOrigin + performance.now();
      requestAnimationFrame(tick); }; requestAnimationFrame(tick); })()`);
  const mouse = (type, x, y, buttons) => cdp.send("Input.dispatchMouseEvent", { type, x, y, buttons, button: type === "mouseMoved" && !buttons ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  await cdp.send("Page.bringToFront"); // Windows takes the capture from a window in the background.
  await mouse("mouseMoved", usable.x, usable.y, 0);
  const selected = now();
  await mouse("mousePressed", usable.x, usable.y, 1);
  await mouse("mouseReleased", usable.x, usable.y, 0);
  const box = await until(`(() => { const b = document.querySelector(".viewport")?.getBoundingClientRect(); return b && b.width > 200 ? { x: b.x, y: b.y, w: b.width, h: b.height } : null; })()`, 90_000);
  const clip = { x: Math.round(box.x + box.w * .5 - 80), y: Math.round(box.y + box.h * .5 - 50), width: 160, height: 100, scale: 1 };
  const patch = async () => {
    const from = now(), { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip, optimizeForSpeed: true });
    return { from, at: now(), base64: data, ...pixels(data) };
  };
  let view, lastBlank = 0;
  for (row.samples = 1; ; row.samples++) {
    view = await patch();
    if (showsTerrain(view)) break;
    lastBlank = view.from;
    // Keep what a ready viewport without terrain looked like.
    if (!row.blankAfterReady && await cdp.evaluate(`window.__ready && performance.timeOrigin + performance.now() - window.__ready > 1500`)) {
      row.blankAfterReady = { atMs: now() - selected, colours: colours(view) };
      await writeFile(join(dir, "blank-after-ready.png"), Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    }
    if (now() - selected > 90_000) { await writeFile(join(dir, "blank.png"), Buffer.from(view.base64, "base64")); throw Error("No terrain became visible"); }
  }
  row.visibleMs = view.at - selected;
  row.colours = colours(view);
  if (pressAfter !== undefined) {
    const ready = await until("window.__ready", 90_000);
    await delay(Math.max(0, ready + pressAfter * 1000 - now()));
    view = await patch();
    row.visibleAtPress = showsTerrain(view);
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
    const turned = await cdp.evaluate(shown), next = await patch();
    await mouse("mouseReleased", x + steps * 6 % 240, y + steps * 2 % 60, 0);
    row.change = difference(view, next);
    if (turned && row.change >= 4) { row.interactiveMs = next.at - selected; row.responseMs = next.at - moved; row.fromPressMs = next.at - pressed; break; }
    row.presses = (row.presses ?? 1) + 1;
    if (now() - pressed > 60_000) {
      await writeFile(join(dir, "no-change.png"), Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
      throw Error(`The drag never changed the view: pixel change ${row.change}, new camera shown ${turned}, steps ${steps}`);
    }
  }
  row.readyMs = await until("window.__ready", 90_000) - selected;
  row.warmup = await cdp.evaluate(`performance.getEntriesByType("mark").filter(e => e.name.startsWith("forge3d:warmup:")).slice(0, 2).map(e => [e.name.slice(15), Math.round(performance.timeOrigin + e.startTime - ${selected})])`);
  // A capture that began after the ready state and shows no terrain is an early
  // ready indication. One that began before it proves nothing.
  row.earlyReadyMs = Math.max(0, lastBlank - selected - row.readyMs);
  row.gpuDoneMs = values.renderer === "compatibility" ? null : await cdp.evaluate(`(async () => { const t = performance.now(); await window.__queue?.onSubmittedWorkDone(); return performance.now() - t; })()`);
  row.longestFrameMs = await cdp.evaluate("window.__longest");
  row.status = await cdp.evaluate(`document.querySelector("[data-viewport-backend]")?.textContent?.trim()`);
  assert.ok(row.status.startsWith(`Viewport ${values.renderer === "compatibility" ? "compatibility" : "forge3d-web"}`), row.status);
  await writeFile(join(dir, "after-drag.png"), Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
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
    console.log(`${name} controls ${Math.round(row.controlsMs)} visible ${Math.round(row.visibleMs)} interactive ${Math.round(row.interactiveMs)} response ${Math.round(row.responseMs)} ready ${Math.round(row.readyMs)}`);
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
  await delay(3000);
});
await delay(3000); // The WebView writes its last files after the window has closed.
const copy = async name => {
  const to = join(out, name), settings = "webview/EBWebView/Default/Local Storage";
  await cp(join(seed, settings), join(to, settings), { recursive: true });
  return to;
};
for (let i = 0; i < runs; i++) {
  const to = await copy(`cold-${i}`);
  await attempt(result.cold, `cold-${i}`, join(to, "webview"), join(to, "profile"));
  await rm(join(to, "webview"), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
}
const warm = await copy("warm-prime");
await attempt(result.primed = [], "warm-prime", join(warm, "webview"), join(warm, "profile"));
for (let i = 0; i < runs; i++) await attempt(result.warm, `warm-${i}`, join(warm, "webview"), join(warm, "profile"));
for (const seconds of presses) await attempt(result.presses, `press-${seconds}s`, join(warm, "webview"), join(warm, "profile"), seconds);

const rank = (rows, field, p) => { const sorted = rows.map(row => row[field]).sort((a, b) => a - b); return sorted[Math.ceil(sorted.length * p) - 1]; };
result.summary = Object.fromEntries(["cold", "warm"].map(kind => {
  const rows = result[kind].filter(row => !row.failed);
  const stats = Object.fromEntries(["pageMs", "controlsMs", "visibleMs", "interactiveMs", "responseMs", "earlyReadyMs"].map(field =>
    [field, rows.length ? { p50: rank(rows, field, .5), p95: rank(rows, field, .95), worst: rank(rows, field, 1) } : null]));
  return [kind, { attempted: result[kind].length, measured: rows.length, ...stats,
    passed: rows.length === runs && stats.controlsMs.p95 <= limits[kind].controlsMs && stats.interactiveMs.p95 <= limits[kind].sceneMs && stats.earlyReadyMs.worst === 0 }];
}));
result.finishedUtc = new Date().toISOString();
await save();
console.log(JSON.stringify(result.summary));
process.exitCode = result.summary.cold.passed && result.summary.warm.passed ? 0 : 1;
