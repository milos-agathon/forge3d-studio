// P02 dense and transparent scene: batch-rebuild causes, frustum crossings, active frame gaps and picks.
// Opens a pickable copy of p2scene/dense.studio3d (41 objects incl. alpha-blended and transmissive glTF boxes) on each renderer and tier.
// Motion: 3 s orbit drag, 12 wheel steps in and out (objects leave and re-enter the frustum), 2 s fly each way.
// Rebuild census (WebGPU only, frame tracing on): every object-batch rebuild with its causes; frustum-only must be 0.
// Picks: at 3 camera poses, each pick target (a distinct saturated hue) is found in a compositor capture and
// clicked at its pixel nearest the hue centroid; the session selection must be exactly that object.
// Launcher also switches from the first dense presentation to Bryce in an isolated profile.
// usage: node scripts/p02/dense.mjs --exe <shell> --out <dir> --scene <dense.studio3d> [--only <regex>] [--variant reload|launcher]
import { checkDenseRenderer } from "./renderer-evidence.mjs";
import { denseFixture } from "./dense-fixture.mjs";
import { mkdir, writeFile } from "node:fs/promises"; import { dirname, join, resolve } from "node:path"; import { parseArgs } from "node:util"; import { setTimeout as delay } from "node:timers/promises";
import { launchStudio } from "../vp03/desktop.mjs";
import { pixels } from "../phase-e/terrain_pixels.mjs";
const { values } = parseArgs({ options: { exe: { type: "string" }, out: { type: "string" }, scene: { type: "string" },
  only: { type: "string", default: "." }, variant: { type: "string", default: "reload" } } });
const { variant } = values;
if (!["reload", "launcher"].includes(variant)) throw Error("Expected --variant reload or launcher");
const exe = resolve(values.exe), out = resolve(values.out), all = []; await mkdir(out, { recursive: true });
const { scene, targets } = await denseFixture(resolve(values.scene), join(out, "fixture"));
const hueOf = ([r, g, b]) => { const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min; if (!d) return [0, 0, max];
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4; return [(h * 60 + 360) % 360, d / max, max]; };
// Reject overlapping ±12° windows, including the background glTF sets.
const distance = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const usable = targets.map(t => ({ ...t, hue: hueOf(t.baseColor)[0] }));
for (const t of usable) {
  if ([30, 215].some(h => distance(h, t.hue) < 24) ||
      usable.some(other => other !== t && distance(other.hue, t.hue) < 24)) {
    throw Error("Ambiguous pick hue for " + t.id);
  }
}
for (const kind of ["opaque", "alpha-blended", "transmissive"]) {
  if (!usable.some(t => t.material === kind)) throw Error("Missing pick target: " + kind);
}
// Run in the document so there is no CDP polling round trip between the first
// visible surface and File > New. The freshly opened fixture has no edits.
async function switchProject() {
  const deadline = performance.now() + 60000;
  const wait = async read => {
    while (performance.now() < deadline) {
      const value = await read();
      if (value) return value;
      await new Promise(requestAnimationFrame);
    }
    throw Error("Project switch timed out at " + read);
  };
  const press = async id => {
    const button = await wait(() => document.querySelector('[data-agent-id="' + id + '"]:enabled'));
    const time = performance.now();
    button.click();
    return time;
  };
  const presents = () => performance.getEntriesByName("forge3d:display:present", "mark");
  const first = await wait(() => presents()[0]);
  await press("menu.file");
  await press("file.new");
  const callbacks = [];
  let callback;
  const tick = () => {
    callbacks.push(performance.now());
    if (performance.now() < deadline) callback = requestAnimationFrame(tick);
  };
  callback = requestAnimationFrame(tick);
  const clickedAt = await press("new.preset.bryce");
  const [sessionId, { label, appearedMs, shownMs }] = await Promise.all([
    wait(async () => {
      const state = await window.__TAURI_INTERNALS__.invoke("project_state");
      return Number.isInteger(state?.sessionId) && state.sessionId !== first.detail.session && state.sessionId;
    }),
    (async () => {
      const label = await wait(() => document.querySelector(".viewport")?.innerText.match(/ELEVATION SOURCE[^\n]*bryce[^\n]*/i)?.[0]);
      const appearedMs = performance.now() - clickedAt;
      // Preserve the cancellation suite's two paint opportunities independently of IPC.
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return { label, appearedMs, shownMs: performance.now() - clickedAt };
    })(),
  ]);
  const next = await wait(() => presents().find(e => e.startTime >= clickedAt &&
    e.detail.session === sessionId && e.detail.terrainGrids?.length));
  cancelAnimationFrame(callback);
  // Clip both ends to the switch interval, including a stall before the first
  // callback or after the last callback. Keep these diagnostics out of the gates.
  const times = [clickedAt, ...callbacks.filter(t => t > clickedAt && t < next.startTime), next.startTime];
  const animationGapsMs = times.slice(1).map((t, i) => t - times[i]);
  const frames = presents().filter(e => e.startTime <= next.startTime).map(({ startTime, detail }) =>
    ({ startTime, session: detail.session, backend: detail.backend, terrain: !!detail.terrainGrids?.length }));
  const state = await window.__TAURI_INTERNALS__.invoke("project_state");
  if (state.sessionId !== next.detail.session) throw Error("Presented the wrong replacement session");
  const worstGapMs = Math.max(...frames.slice(1).map((f, i) => f.startTime - frames[i].startTime));
  const retireTimeout = performance.getEntriesByName("forge3d:warmup:retire-timeout").at(-1);
  return { clickedAt, sessionId, animationGapsMs, worstAnimationGapMs: Math.max(...animationGapsMs),
    switchAfterMs: clickedAt - first.startTime, frames, worstGapMs,
    label, appearedMs, shownMs, terrainMs: next.startTime - clickedAt, runningAtTimeout: retireTimeout?.detail.running ?? 0 };
}

// Take one ordered snapshot. WebView2's toJSON omits User Timing detail,
// including the retirement count and pipeline labels.
function deviceEvidence() {
  const entries = performance.getEntries();
  const lifecycle = ["forge3d:load:runtime-request", "forge3d:warmup:adopted", "forge3d:load:runtime-created"];
  return {
    origin: performance.timeOrigin,
    warmup: entries.filter(e => e.name.startsWith("forge3d:warmup:")).map(e => ({ ...e.toJSON(), detail: e.detail })),
    runtime: entries.filter(e => e.entryType === "mark" && lifecycle.includes(e.name)).map(e => e.toJSON()),
  };
}

async function runDocument(row, dir, renderer, tier, switching) {
  const { id } = row;
  await mkdir(join(dir, "profile"), { recursive: true });
  const app = await launchStudio({ shell: exe, root: dirname(exe), endpoint: new URL("http://127.0.0.1:0"), dir: join(dir, "user"), webviewProfile: join(dir, "webview"), blocked: true, packaged: true, deviceScaleFactor: null, env: { FORGE3D_STUDIO_PROFILE_DIR: join(dir, "profile") } });
  const { cdp } = app, ev = e => cdp.evaluate(e);
  const until = async (e, ms = 60000) => { for (const end = Date.now() + ms; ; await delay(20)) { const v = await ev(e); if (v) return v; if (Date.now() > end) throw Error("timeout " + e.slice(0, 160)); } };
  const mouse = (type, x, y, o = {}) => cdp.send("Input.dispatchMouseEvent", { type, x, y, ...o });
  const key = (k, type, code, vk) => cdp.send("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk });
  let origin;
  const capture = async () => {
    Object.assign(row, await ev(`(${deviceEvidence.toString()})()`));
    if (origin !== undefined && origin !== row.origin) throw Error("Reload during launcher run");
  };
  try {
    await cdp.send("Page.enable"); await until(`!!document.querySelector('[data-agent-id="menu.file"]')`);
    await ev(`localStorage.setItem("studio.performance.tier","${tier}");localStorage.setItem("studio.viewport.renderer","${renderer}")`);
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.forge3dTraceViewportFrames = true; window.forge3dTracePresentation = true; window.__gaps = []; let last = performance.now();
      const tick = t => { if (t - last > 100) __gaps.push([Math.round(last), Math.round(t - last)]); last = t; requestAnimationFrame(tick); }; requestAnimationFrame(tick);
      window.__m = []; if (window.GPUDevice) { const S = (o, n, tag) => { const f = o[n]; o[n] = function (...a) { const t = performance.now(); const r = f.apply(this, a); __m.push([tag, Math.round(t), a[0]?.label]); return r; }; };
        S(GPUDevice.prototype, "createRenderPipeline", "sync-render"); S(GPUDevice.prototype, "createComputePipeline", "sync-compute");
        const A = (o, n, tag) => { const f = o[n]; o[n] = function (...a) { const t = performance.now(); const p = f.apply(this, a); p.then(() => __m.push([tag, Math.round(t), a[0]?.label, Math.round(performance.now() - t)])); return p; }; };
        A(GPUDevice.prototype, "createRenderPipelineAsync", "async-render"); A(GPUBuffer.prototype, "mapAsync", "map"); }` });
    if (variant === "reload") {
      row.opened = await ev(`__TAURI_INTERNALS__.invoke("open_project", { path: ${JSON.stringify(scene)} }).then(s => s?.project?.scene?.objects?.length ?? null, e => "error: " + e)`);
    }
    // Apply the profile and tracing. For launcher runs this document still
    // has no project. Open via Studio's own transition and keep it mounted.
    await cdp.send("Page.reload"); await delay(500); await cdp.send("Page.bringToFront");
    if (variant === "launcher") {
      const control = name => `document.querySelector('[data-agent-id="${name}"]')`;
      await until(`!!window.__gaps && !!${control("start.command")}`);
      origin = await ev("performance.timeOrigin");
      await ev(`${control("start.command")}.click()`);
      await until(`document.activeElement === ${control("command-forge-input")}`);
      await cdp.send("Input.insertText", { text: `open "${scene}"` });
      await until(`${control("command.run")}?.disabled === false`);
      await ev(`${control("command.run")}.click()`);
      const status = await until(`!${control("command-forge-input")}?.readOnly && ${control("command-result")}?.dataset.status`);
      if (status !== "applied" || origin !== await ev("performance.timeOrigin")) throw Error("Launcher open failed: " + status);
      await ev(`${control("command.close")}.click()`);
      if (switching) {
        Object.assign(row, await ev(`(${switchProject.toString()})()`));
        await capture();
        console.log(id, "switch", row.switchAfterMs, "ms after first frame, worst gap", row.worstGapMs, "ms");
        return;
      }
      row.opened = await ev('__TAURI_INTERNALS__.invoke("project_state").then(s => s.project.scene.objects.length)');
    }
    await until(`/available|compatibility/i.test(document.querySelector("[data-viewport-backend]")?.textContent ?? "") && !/Preparing|Loading|Starting/.test(document.querySelector("[data-viewport-backend]")?.textContent ?? "")`, 90000);
    await delay(3000);
    row.status = await ev(`document.querySelector("[data-viewport-backend]")?.textContent`);
    const r = await ev(`(() => { const r = document.querySelector(".viewport canvas.viewport-canvas:not([hidden])").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    const census = async (name, act) => {
      const n = await ev(`({ e: performance.getEntries().length, g: __gaps.length, t: performance.now() })`);
      await act(); await delay(600);
      row.phases[name] = await ev(`(() => { const e = performance.getEntries().slice(${n.e});
        const rebuilds = e.filter(m => m.name === "forge3d:viewport:batch-rebuild").map(m => m.detail);
        const count = k => rebuilds.filter(d => d[k]).length;
        const frames = e.filter(m => m.name.startsWith("forge3d:viewport:frame:")).map(m => m.startTime);
        const intervals = frames.slice(1).map((t, i) => t - frames[i]);
        return { rebuilds: rebuilds.length, frustumOnly: count("frustumOnly"), content: count("content"), faces: count("faces"), raster: count("raster"), order: count("order"), sun: count("sun"),
          crossings: e.filter(m => m.name === "forge3d:viewport:frustum-crossing").reduce((s, m) => s + m.detail, 0),
          crossingFrames: e.filter(m => m.name === "forge3d:viewport:frustum-crossing").length, frames: frames.length,
          over500: intervals.filter(v => v > 500).length, worstFrameMs: Math.round(Math.max(0, ...intervals)),
          rafGapsOver500: __gaps.slice(${n.g}).filter(g => g[1] > 500).length }; })()`);
    };
    const pickPass = async pose => {
      // A click on a camera still decelerating can legitimately be cancelled.
      // Keep that wait outside the motion census and outside the click deadline.
      // Time the first click, including any wait for pick pipelines. Never retry a miss.
      const settled = await until('(() => { const last = performance.getEntriesByName("forge3d:display:present").at(-1); return last && performance.now()-last.startTime >= 450 && { revision: last.detail.revision, time: last.startTime }; })()', 10000);
      for (const t of usable) {
        const { data: png } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: r.x, y: r.y, width: r.w, height: r.h, scale: 1 } });
        const bytes = Buffer.from(png, "base64");
        if (t === usable[0]) await writeFile(join(dir, pose + ".png"), bytes);
        await writeFile(join(dir, `pick-${row.picks.length + 1}.png`), bytes);
        const img = pixels(png), list = [];
        for (let y = 60; y <= img.height - 100; y += 2) for (let x = 2; x < img.width - 2; x += 2) {
          if (x > img.width - 120 && y < 120) continue; // Axis gizmo.
          const i = (y * img.width + x) * img.channels;
          const [h, s, v] = hueOf([img.data[i], img.data[i + 1], img.data[i + 2]]);
          // Tone mapping leaves the lit cyan target near 25% saturation.
          if (s >= .20 && v >= 50 && distance(h, t.hue) < 12) list.push([x, y]);
        }
        if (list.length < 30) throw Error(`${pose}: no usable pixel for ${t.material} ${t.id} (${list.length} samples)`);
        const mx = list.reduce((s, p) => s + p[0], 0) / list.length, my = list.reduce((s, p) => s + p[1], 0) / list.length;
        const [px, py] = list.reduce((b, p) => Math.hypot(p[0] - mx, p[1] - my) < Math.hypot(b[0] - mx, b[1] - my) ? p : b);
        const selections = await ev('performance.getEntriesByName("forge3d:display:pick").length');
        const before = await ev(`__TAURI_INTERNALS__.invoke("project_state").then(s => JSON.stringify(s.project.selection))`);
        const clickedAt = await ev("performance.now()");
        await mouse("mouseMoved", r.x + px, r.y + py); await mouse("mousePressed", r.x + px, r.y + py, { button: "left", buttons: 1, clickCount: 1 });
        await mouse("mouseReleased", r.x + px, r.y + py, { button: "left", buttons: 0, clickCount: 1 });
        let selection = null;
        let answeredMs = null;
        for (const end = Date.now() + 10000; Date.now() < end; await delay(40)) {
          selection = await ev(`__TAURI_INTERNALS__.invoke("project_state").then(s => s.project.selection)`);
          if ((JSON.stringify(selection) !== before || JSON.stringify(selection) === JSON.stringify([t.id])) && await ev(`performance.getEntriesByName("forge3d:display:pick").length > ${selections}`)) { answeredMs = Math.ceil(await ev("performance.now()") - clickedAt); break; }
        }
        const fresh = await ev(`performance.getEntriesByName("forge3d:display:pick")[${selections}]?.detail?.object`);
        const ok = fresh === t.id && answeredMs !== null && answeredMs <= 10000 && selection?.length === 1 && selection[0] === t.id;
        const changes = await ev('performance.getEntriesByName("forge3d:display:present").filter(e => e.startTime > ' + settled.time + ').map(e => [e.startTime,e.detail.revision])');
        row.picks.push({ pose, settled, changes, clickedAt, answeredMs, target: t.id, material: t.material, hue: t.hue, pixel: [px, py], pixels: list.length, selection, fresh, ok });
        await mouse("mouseMoved", 4, 4); await delay(150);
      }
    };
    await pickPass("initial");
    await census("orbit", async () => { await mouse("mouseMoved", cx, cy); await mouse("mousePressed", cx, cy, { button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 180; i++) { await mouse("mouseMoved", cx + 160 * Math.sin(i / 30), cy + 40 * Math.sin(i / 45), { button: "left", buttons: 1 }); await delay(16); }
      await mouse("mouseReleased", cx, cy, { button: "left", buttons: 0, clickCount: 1 }); });
    await pickPass("after-orbit");
    await census("zoom", async () => { for (let i = 0; i < 24; i++) { await mouse("mouseWheel", cx + (i < 12 ? 120 : -120), cy, { deltaX: 0, deltaY: i < 12 ? -120 : 120 }); await delay(120); } });
    await pickPass("after-zoom");
    const fly = `document.querySelector('button[title^="Fly camera"]')`; await ev(`${fly}.click()`); await until(`${fly}.getAttribute("aria-pressed") === "true"`); await ev("document.activeElement?.blur()");
    await census("fly", async () => { for (const [k, c, vk] of [["w", "KeyW", 87], ["s", "KeyS", 83]]) { await key(k, "keyDown", c, vk); await delay(2000); await key(k, "keyUp", c, vk); } });
    await writeFile(join(dir, "after-fly.png"), Buffer.from((await cdp.send("Page.captureScreenshot", {format:"png", clip:{x:r.x,y:r.y,width:r.w,height:r.h,scale:1}})).data, "base64"));
    await ev(`${fly}.click()`);
    row.presentation = await ev('performance.getEntriesByType("mark").filter(e => e.name.startsWith("forge3d:display:")).map(e => [e.name.slice(16),e.startTime,e.detail?.revision])');
    row.gpu = await ev(`__m`); row.gaps = await ev(`__gaps`); row.pickMarks = await ev(`performance.getEntriesByName("forge3d:display:pick").length`);
    row.compatibilityFrames = await ev('performance.getEntriesByName("forge3d:viewport:frame:compatibility").length');
    await capture();
    const phases = Object.values(row.phases);
    row.summary = { rebuilds: phases.reduce((s, p) => s + p.rebuilds, 0), frustumOnly: phases.reduce((s, p) => s + p.frustumOnly, 0), crossings: phases.reduce((s, p) => s + p.crossings, 0),
      over500: phases.reduce((s, p) => s + p.over500 + p.rafGapsOver500, 0), picks: `${row.picks.filter(p => p.ok).length}/${row.picks.length}` };
    console.log(id, row.opened, JSON.stringify(row.summary), JSON.stringify(row.phases));
    checkDenseRenderer(row);
  } catch (error) { row.error = String(error.stack ?? error).slice(0, 1500); console.log(id, "ERROR", row.error.slice(0, 300)); }
  finally {
    if (!row.warmup) await capture().catch(() => {});
    await app.close();
  }
}

for (const renderer of ["forge3d-web", "compatibility"]) for (const tier of ["eco", "high"]) {
  const id = `dense-${tier}-${renderer}`; if (!new RegExp(values.only).test(id)) continue;
  const row = { id, variant, picks: [], phases: {} };
  all.push(row);
  const dir = join(out, id);
  // A project switch intentionally creates another runtime. Isolate it from
  // the single-runtime document used for all 15 picks and motion phases.
  if (variant === "launcher") {
    row.projectSwitch = { id };
    await runDocument(row.projectSwitch, join(dir, "switch"), renderer, tier, true);
  }
  await runDocument(row, dir, renderer, tier, false);
  await writeFile(join(out, "dense.json"), JSON.stringify(all, null, 1));
}

if (!all.length || all.some(row => row.error || row.opened !== 41 || row.picks.length !== 3 * usable.length || row.picks.some(p => !p.ok) || row.summary.over500 || row.summary.frustumOnly || !row.phases.fly.frames)) process.exitCode = 1;
