import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { arch, freemem, release, totalmem, version } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { launchStudio } from "../vp03/desktop.mjs";
import { until } from "../viewport-desktop.mjs";
import { invoke } from "../vp30-33/page.mjs";
import { qualifyAccessibility } from "./e05_a11y.mjs";
import { nvidiaState, referenceHardwareMatches, watchProcessTree, windows } from "./e05_host.mjs";
import { applicationMemory, evaluateClaim, evidenceSummary, interruptionReason, motionEvidence, nearestRankPercentile, rendererIntervals, summarizeIntervals } from "./stats.mjs";

const { values } = parseArgs({
  options: {
    exe: { type: "string" },
    out: { type: "string" },
    "run-seconds": { type: "string", default: "30" },
    "runs-per-lane": { type: "string", default: "5" },
    "start-samples": { type: "string", default: "10" },
    "accessibility-only": { type: "boolean", default: false },
    "motion-lane": { type: "string" },
    "reader-evidence": { type: "string" },
  },
});
assert.ok(values.exe && values.out, "Usage: node scripts/phase-e/e05_perf_a11y.mjs --exe <packaged-exe> --out <dir>");

const exe = resolve(values.exe);
const out = resolve(values.out);
const runSeconds = Number(values["run-seconds"]);
const runsPerLane = Number(values["runs-per-lane"]);
const startSamples = Number(values["start-samples"]);
assert.ok([runSeconds, runsPerLane, startSamples].every(value => Number.isSafeInteger(value) && value >= 1));
const fullSample = !values["accessibility-only"] && !values["motion-lane"] &&
  runSeconds >= 30 && runsPerLane >= 5 && startSamples >= 10;

await mkdir(out, { recursive: true });
const evidence = await mkdtemp(join(out, "e05-"));
const writeJson = (name, value) => writeFile(join(evidence, name), JSON.stringify(value, null, 2) + "\n");
const exeSha256 = createHash("sha256").update(await readFile(exe)).digest("hex");
const candidateWheelSha256 = "56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb";
const supportScope = {
  frozenAtUtc: new Date().toISOString(),
  exeSha256,
  candidateWheelSha256,
  target: "rtx3070-reference",
  heldOutsideReferenceScope: [
    { id: "other-hardware", status: "withheld", reason: "Release qualification is limited to the reference configuration" },
    { id: "improvement", status: "withheld", reason: "Historical performance baseline required" },
  ],
  ceilings: {
    warmCommandAckP95Ms: 50,
    activeEcoFrameIntervalP95Ms: 33.3,
    highProcessPrivateBytesMax: 2_500_000_000,
    ecoProcessPrivateBytesMax: 1_500_000_000,
    appGpuAllocationBytesMax: 1_500_000_000,
    minTextContrastRatio: 4.5,
    minIndicatorContrastRatio: 3,
  },
  processMemoryScope: "Peak sampled Windows private bytes of Studio and its child processes from one Win32_Process snapshot.",
  gpuAllocationScope: "Peak sampled sum of WDDM GPU Process Memory TotalCommitted, across Studio and its child processes. Shared resources can be charged to more than one process.",
  sampling: {
    starts: "Fresh Studio and WebView2 profiles for cold launches, reused profiles after a priming launch for warm launches",
    startupWatchdogMs: Number(process.env.FORGE3D_STUDIO_QA_STARTUP_TIMEOUT_MS ?? 120_000),
    frames: "Intervals between successful viewport frame submissions. These timestamps measure Studio renderer cadence.",
    idleWakes: "Executed callbacks of the Studio viewport scheduler while the pointer is outside the viewport",
    memory: "Scene preparation, warm-up, and all measured motion takes",
    interruptions: "Repeat a hidden sample or an active sample with a recorded window blur. Retain all raw traces and memory peaks. Never retry based on timing or frame counts.",
    interruptionLimitPerLane: 3,
    privateAndGpuAllocationSamplePeriodMs: 1000,
    maximumAllocationSampleGapMs: 3000,
    runSeconds, runsPerLane, startSamples,
    fullSample,
    motionLane: values["motion-lane"] ?? "all",
  },
};
await writeJson("support-scope.json", supportScope);

function probe(operation) {
  try { return { value: operation(), error: null }; }
  catch (error) { return { value: null, error: String(error.message) }; }
}

const inventory = windowsInventory();
function windowsInventory() {
  return {
    timestampUtc: new Date().toISOString(),
    os: `${version()} (${release()}, ${arch()})`,
    totalRamBytes: totalmem(),
    availableRamBytes: freemem(),
    powerPlan: probe(() => execFileSync("powercfg", ["/getactivescheme"], { encoding: "utf8", windowsHide: true }).trim()),
    nvidia: nvidiaState(),
    windows: probe(() => windows("Inventory")),
  };
}
await writeJson("host-inventory.json", inventory);

const summary = {
  requirement: "E05",
  evidence,
  supportScope,
  hostInventory: inventory,
  starts: null,
  warmCommandAcknowledgements: {},
  motionAndFrameRuns: {},
  accessibility: null,
  errors: [],
  passed: false,
};

const ready = "!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector('.menu__button')";
const canvasSelector = '.viewport canvas.viewport-canvas:not([hidden])';
const canvas = `document.querySelector(${JSON.stringify(canvasSelector)})`;
const profileKey = "studio.performance.tier";
const rendererKey = "studio.viewport.renderer";
const tracePrefix = "forge3d:viewport:";
const presetsToQualify = { swiss: "swiss", bryce: "bryce" };
const laneSpecs = Object.keys(presetsToQualify).flatMap(scene =>
  ["eco", "high"].flatMap(tier => ["webgpu", "compatibility"].flatMap(renderer =>
    ["active", "idle"].map(motion => ({ scene, tier, renderer, motion, id: [scene, tier, renderer, motion].join("-") })),
  )));

// The app marks scheduler wakes and confirmed submissions even in a packaged
// build when enabled here. Preserve the real GPU calls and independently
// observe how many made it to GPUQueue.submit during each captured take.
const selectedLanes = laneSpecs.filter(spec => !values["motion-lane"] || spec.id === values["motion-lane"]);
assert.ok(selectedLanes.length, "Unknown motion lane");

// Wait for each scene's real terrain and imagery IPC before warming the
// renderer. On Windows packaged Tauri can select either transport. Observe
// completion only, forwarding requests and responses without alteration.
function observePreparation() {
  const wanted = new Set(["terrain_preview", "raster_preview"]);
  const trace = window.e05GpuTrace;
  trace.assets = [];
  trace.events = [];
  for (const kind of ["blur", "focus", "visibilitychange", "pointercancel", "lostpointercapture", "pointerup", "resize"]) {
    window.addEventListener(kind, event => {
      if ((kind === "blur" || kind === "focus") && event.target !== window) return;
      trace.events.push({ kind, at: performance.now(), visible: !document.hidden, focused: document.hasFocus() });
    }, true);
  }
  const begin = (command, transport) => {
    const entry = { command, transport, started: performance.now() };
    trace.assets.push(entry);
    return success => Object.assign(entry, { success, completed: performance.now() });
  };
  const fetch = window.fetch;
  window.fetch = async function (resource, ...args) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    const command = url.pathname.slice(1);
    if (url.hostname !== "ipc.localhost" || !wanted.has(command)) return fetch.call(this, resource, ...args);
    const end = begin(command, "fetch");
    try {
      const response = await fetch.call(this, resource, ...args);
      end(response.headers.get("Tauri-Response") === "ok");
      return response;
    } catch (error) { end(false); throw error; }
  };
  const webview = window.chrome?.webview;
  if (!webview) return;
  const post = webview.postMessage;
  webview.postMessage = function (message, ...args) {
    let ipc;
    if (typeof message === "string" && /terrain_preview|raster_preview/.test(message)) {
      try { ipc = JSON.parse(message); } catch { /* unrelated transport */ }
    }
    if (wanted.has(ipc?.cmd)) {
      const end = begin(ipc.cmd, "WebView2");
      const callbacks = window.__TAURI_INTERNALS__.callbacks;
      for (const [id, ok] of [[ipc.callback, true], [ipc.error, false]]) {
        const callback = callbacks.get(id);
        if (callback) callbacks.set(id, value => { end(ok); return callback(value); });
      }
    }
    return post.call(this, message, ...args);
  };
}
const traceSource = `(() => {
  window.forge3dTraceViewportFrames = true;
  const trace = window.e05GpuTrace = { queueHook: false, submissions: null };
  (${observePreparation.toString()})();
  if (!globalThis.GPUQueue) return;
  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (buffers) {
    const result = submit.call(this, buffers);
    // Submission is not completion: keep the queue so a lane can wait for it.
    trace.queue = this;
    if (trace.submissions !== null) trace.submissions.push(performance.now());
    return result;
  };
  trace.queueHook = true;
})();`;

async function openApp(lane, { profileName = lane, webviewName = lane, nativeDpr = false } = {}) {
  const studioProfile = join(evidence, `${profileName}-profile`);
  const webviewProfile = join(evidence, `${webviewName}-webview`);
  await mkdir(studioProfile, { recursive: true });
  return launchStudio({
    shell: exe, root: dirname(exe), endpoint: new URL("http://127.0.0.1:0"),
    dir: join(evidence, lane), webviewProfile, blocked: true, packaged: true,
    deviceScaleFactor: nativeDpr ? null : 1,
    env: { FORGE3D_STUDIO_PROFILE_DIR: studioProfile },
  });
}

async function starts() {
  const coldMs = [], warmMs = [];
  async function measure(lane, profileName) {
    const t0 = performance.now();
    const app = await openApp(lane, { profileName, webviewName: profileName });
    try {
      await until(app.cdp, ready);
      assert.equal(await invoke(app.cdp, "project_state"), null);
      return performance.now() - t0;
    } finally { await app.close(); }
  }
  for (let i = 0; i < startSamples; i++) coldMs.push(await measure(`cold-${i}`, `cold-${i}`));
  await measure("warm-priming", "warm");
  for (let i = 0; i < startSamples; i++) warmMs.push(await measure(`warm-${i}`, "warm"));
  return {
    coldMs, cold: summarizeIntervals(coldMs, { dropThresholdMs: 5000 }),
    warmMs, warm: summarizeIntervals(warmMs, { dropThresholdMs: 3000 }),
  };
}

async function discardClose(cdp) {
  const cur = await invoke(cdp, "project_state");
  if (!cur) return;
  await invoke(cdp, "close_project", {
    withSessionId: true, expectedSession: cur.sessionId, expectedSequence: cur.projectSequence,
    decision: { kind: "discard", target: { action: "close" } },
  });
  assert.equal(await invoke(cdp, "project_state"), null);
}

async function applyMeasurements(cdp, presets, hardwareMeasured) {
  for (const [scene, preset] of Object.entries(presets)) {
    const session = await invoke(cdp, "new_project", { name: `E05 Ack ${scene}`, preset });
    try {
      const samples = await cdp.evaluate(`(async () => {
        let current = ${JSON.stringify(session)};
        const samples = [];
        for (let i = 0; i < 40; i++) {
          const exposure = (80 + (i % 10) * 5) / 100;
          const t0 = performance.now();
          const reply = await __TAURI_INTERNALS__.invoke("apply_command", {
            command: { type: "setRenderSettings", render: { ...current.project.render, exposure } },
            sessionId: current.sessionId, expectedSequence: current.projectSequence,
          });
          const elapsedMs = performance.now() - t0;
          if (!reply?.applied || reply.state.projectSequence <= current.projectSequence ||
              Math.abs(reply.state.project.render.exposure - exposure) > 1e-6) {
            throw Error("Render settings edit did not commit");
          }
          current = reply.state;
          if (i >= 10) samples.push(elapsedMs);
        }
        return samples;
      })()`);
      summary.warmCommandAcknowledgements[scene] = {
        scene, preset, warmupCount: 10, samples,
        stats: summarizeIntervals(samples, { dropThresholdMs: 50 }),
        claim: evaluateClaim({
          measured: nearestRankPercentile(samples, 95), ceiling: supportScope.ceilings.warmCommandAckP95Ms,
          label: `${scene} warm in-memory command acknowledgement p95`, hardwareMeasured: hardwareMeasured && fullSample,
          missingReason: "Reference host or full sample count has not qualified",
        }),
      };
    } finally { await discardClose(cdp); }
  }
}

async function openPreset(cdp, preset, spec) {
  const renderer = spec.renderer === "webgpu" ? "forge3d-web" : "compatibility";
  await cdp.evaluate(`(() => {
    localStorage.setItem(${JSON.stringify(profileKey)}, ${JSON.stringify(spec.tier)});
    localStorage.setItem(${JSON.stringify(rendererKey)}, ${JSON.stringify(renderer)});
    localStorage.setItem("studio.viewport.mapGrid", "0");
  })()`);
  const state = await invoke(cdp, "new_project", { name: `E05 ${spec.id}`, preset });
  const required = ["terrain_preview"];
  // Only the WebGPU material pass prepares an imagery drape. Solid starters
  // can have imagery in the project without requesting any raster texture.
  if (spec.renderer === "webgpu" && state.project.viewport?.mode === "material" &&
      state.project.cartography?.some(l => l.type === "imagery" && l.visible)) required.push("raster_preview");
  await cdp.send("Page.reload");
  await until(cdp, `(() => {
    const backend = document.querySelector("[data-viewport-backend]")?.textContent?.trim() ?? "";
    const assets = window.e05GpuTrace?.assets ?? [];
    return ${JSON.stringify(required)}.every(command => assets.some(a => a.success && a.command === command)) &&
      assets.every(a => a.completed && performance.now() - a.completed >= 1250) &&
      backend.startsWith(${JSON.stringify(`Viewport ${renderer}`)}) &&
      !/Loading|Preparing|Starting|Waiting|unavailable/i.test(backend) &&
      document.querySelector(".app")?.dataset.profile === ${JSON.stringify(spec.tier)} &&
      !!document.querySelector('.viewport[data-terrain-ready="true"]') &&
      !!${canvas} && performance.getEntriesByName(${JSON.stringify(`${tracePrefix}frame:${spec.renderer}`)}).length > 0;
  })()`);
  return cdp.evaluate(`({
    assets: window.e05GpuTrace.assets,
    backend: document.querySelector("[data-viewport-backend]").textContent.trim(),
    tier: document.querySelector(".app").dataset.profile,
    dpr: devicePixelRatio,
    screen: [screen.width, screen.height], viewport: [innerWidth, innerHeight],
    canvas: [(${canvas}).width, (${canvas}).height],
  })`);
}

const startTrace = `(() => {
  for (const mark of performance.getEntriesByType("mark")) {
    if (mark.name.startsWith(${JSON.stringify(tracePrefix)})) performance.clearMarks(mark.name);
  }
  window.e05GpuTrace.submissions = [];
  return { atMs: performance.now(), originMs: performance.timeOrigin };
})()`;

async function driveOrbit(cdp, durationMs, trace = false) {
  await cdp.send("Page.bringToFront");
  const position = await cdp.evaluate(`(() => {
    const surface = ${canvas};
    const rect = surface.getBoundingClientRect();
    if (document.hidden || !rect.width || !rect.height) throw Error("Viewport is hidden or empty before motion");
    window.e05GpuTrace.orbitPointer = null;
    document.addEventListener("pointerdown", event => {
      window.e05GpuTrace.orbitPointer = { id: event.pointerId, type: event.pointerType };
    }, { once: true, capture: true });
    return [rect.left + rect.width * 0.5, rect.top + rect.height * 0.5];
  })()`);
  const [cx, cy] = position;
  const send = (type, x, y, extra) => cdp.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
  await send("mouseMoved", cx, cy);
  await send("mousePressed", cx, cy, { button: "left", buttons: 1, clickCount: 1 });
  let motion;
  try {
    // Keep the native pointer press and release. Pace moves inside WebView2 so
    // DevTools round trips cannot bunch the input at the end of the sample.
    motion = await cdp.evaluate(`(async () => {
      const pointer = window.e05GpuTrace.orbitPointer;
      if (!pointer) throw Error("The viewport did not receive the pointer press");
      const surface = ${canvas};
      const start = ${trace ? startTrace : "null"};
      const began = start?.atMs ?? performance.now();
      let x = ${cx}, y = ${cy}, inputs = 0;
      const moveTimes = [];
      await new Promise(resolve => {
        function move() {
          const elapsed = performance.now() - began;
          if (elapsed >= ${durationMs}) { resolve(); return; }
          const phase = elapsed / 750;
          x = ${cx} + 45 * Math.sin(phase);
          y = ${cy} + 14 * Math.sin(phase * 2);
          moveTimes.push(elapsed);
          surface.dispatchEvent(new PointerEvent("pointermove", {
            bubbles: true, cancelable: true, pointerId: pointer.id, pointerType: pointer.type,
            isPrimary: true, buttons: 1, button: -1, clientX: x, clientY: y,
          }));
          inputs++;
          requestAnimationFrame(move);
        }
        requestAnimationFrame(move);
      });
      return { inputs, moveTimes, x, y, start, end: performance.now() };
    })()`);
  } finally {
    await send("mouseReleased", motion?.x ?? cx, motion?.y ?? cy, { button: "left", buttons: 0, clickCount: 1 });
    await send("mouseMoved", 2, 2);
  }
  return motion;
}

async function frameTake(cdp, active, durationMs) {
  const motion = active ? await driveOrbit(cdp, durationMs, true) : null;
  const start = motion?.start ?? await cdp.evaluate(startTrace);
  if (!motion) await delay(durationMs);
  return cdp.evaluate(`(() => {
    const start = ${JSON.stringify(start)};
    const end = ${motion?.end ?? "performance.now()"};
    const trace = window.e05GpuTrace;
    const marks = performance.getEntriesByType("mark").filter(mark =>
      mark.name.startsWith(${JSON.stringify(tracePrefix)}) && mark.startTime >= start.atMs && mark.startTime <= end)
      .map(mark => ({ kind: mark.name.slice(${tracePrefix.length}), atMs: mark.startTime - start.atMs }));
    const submissions = trace.queueHook
      ? trace.submissions.filter(at => at >= start.atMs && at <= end).map(at => at - start.atMs)
      : null;
    trace.submissions = null;
    const events = trace.events.filter(event => event.at >= start.atMs && event.at <= end);
    return { events, assets: trace.assets, beginEpochMs: start.originMs + start.atMs, endEpochMs: start.originMs + end, elapsedMs: end - start.atMs,
      submittedQueueAtMs: submissions, marks, inputs: ${motion?.inputs ?? 0} };
  })()`).then(run => ({ ...run, moveTimes: motion?.moveTimes ?? [] }));
}

// Scene loading leaves GPU work queued for many seconds after WebGPU reports
// ready. Wait for it once so the warm-up measures the app, not the load.
async function settleGpu(cdp, spec) {
  if (spec.renderer !== "webgpu") return null;
  return cdp.evaluate(`(async () => {
    const queue = window.e05GpuTrace.queue, readyAtMs = performance.now();
    if (!queue) throw Error("No WebGPU submission was seen before warm-up");
    await queue.onSubmittedWorkDone();
    return { readyAtMs, waitMs: performance.now() - readyAtMs };
  })()`);
}

const warmUpMs = 2500;

async function motionLane(app, spec, preset, allocation, hardwareMeasured) {
  const { cdp } = app;
  const preparationStart = await cdp.evaluate("performance.timeOrigin + performance.now()");
  const observed = await openPreset(cdp, preset, spec).catch(async error => {
    const state = await cdp.evaluate(`({
      assets: window.e05GpuTrace?.assets,
      backend: document.querySelector("[data-viewport-backend]")?.textContent,
      ready: document.querySelector(".viewport")?.dataset.terrainReady,
      tier: document.querySelector(".app")?.dataset.profile
    })`).catch(() => null);
    await writeJson(`incomplete-load-${spec.id}.json`, { spec, state, error: String(error) });
    throw error;
  });
  const active = spec.motion === "active";
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
  const gpuSettled = await settleGpu(cdp, spec);
  // Warm-up and timed takes use the same sampler and the same interval rule.
  const sample = durationMs => frameTake(cdp, active, durationMs);
  const warmUp = active ? await sample(warmUpMs) : null;
  const warmUpEvidence = warmUp && motionEvidence(warmUp, spec.renderer);
  // A warm-up that stalls is a frozen app, not preparation.
  const warmUpSmooth = !active || warmUpEvidence.sufficient;
  if (warmUp) await writeJson(`warmup-${spec.id}.json`, { ...warmUp, evidence: warmUpEvidence });
  await delay(1200);
  const preparationEnd = await cdp.evaluate("performance.timeOrigin + performance.now()");
  const preparation = applicationMemory(allocation.samples, preparationStart, preparationEnd,
    supportScope.sampling.maximumAllocationSampleGapMs);
  const { samples: preparationSamples, ...preparationMemory } = preparation;
  const preparationMotion = { gpuSettled, warmUp: warmUpEvidence && evidenceSummary(warmUpEvidence), warmUpSmooth };
  await writeJson(`preparation-${spec.id}.json`, { preparationStart, preparationEnd, ...preparationMotion, memorySamples: preparationSamples });
  if (!warmUpSmooth) console.warn(`[E05] ${spec.id} warm-up stalled: ${JSON.stringify(preparationMotion.warmUp)}`);
  const nvidiaBefore = nvidiaState();
  const intervals = [];
  const runs = [];
  const interrupted = [];
  while (runs.length < runsPerLane) {
    const run = await sample(runSeconds * 1000);
    const interruption = interruptionReason(run.events, active);
    // Let the sampler flush a record started near the end of the take.
    await delay(400);
    const memory = applicationMemory(allocation.samples, run.beginEpochMs, run.endEpochMs,
      supportScope.sampling.maximumAllocationSampleGapMs);
    const frames = rendererIntervals(run.marks, spec.renderer);
    const wakes = run.marks.filter(mark => mark.kind === "wake").length;
    const navigationWakes = run.marks.filter(mark => mark.kind === "navigation").length;
    const otherFrames = run.marks.filter(mark => mark.kind.startsWith("frame:") && mark.kind !== `frame:${spec.renderer}`).length;
    const submissionCount = run.submittedQueueAtMs?.length ?? null;
    const frameCount = frames.frameTimes.length;
    const evidence = active ? motionEvidence(run, spec.renderer) : null;
    const activeCoverage = !active || (navigationWakes > 1 && evidence.sufficient);
    // Active statistics include the intervals from the take start to the
    // first frame and from the last frame to the take end.
    const takeIntervals = active ? evidence.framesIntervals ?? [] : frames.intervals;
    const submissionEvidence = spec.renderer === "webgpu" ? submissionCount >= frameCount :
      submissionCount === null || submissionCount === 0;
    const sufficient = !interruption && run.elapsedMs >= runSeconds * 1000 && otherFrames === 0 && activeCoverage && submissionEvidence;
    const trace = interruption ? `interrupted-${spec.id}-${interrupted.length + 1}.json` : `frame-${spec.id}-${runs.length + 1}.json`;
    await writeJson(trace, { ...run, memorySamples: memory.samples });
    const { samples: _samples, ...memorySummary } = memory;
    const record = {
      interruption,
      trace, elapsedMs: run.elapsedMs, inputs: run.inputs, wakes, navigationWakes, frameCount, otherFrames,
      queueSubmissionCount: submissionCount, idleWakes: active ? null : wakes, activeCoverage, sufficient,
      evidence: evidence && evidenceSummary(evidence),
      stats: takeIntervals.length ? summarizeIntervals(takeIntervals) : null,
      memory: memorySummary,
    };
    if (interruption) {
      interrupted.push(record);
      console.warn(`[E05] ${spec.id} interrupted by ${interruption}, retained ${trace}`);
      if (interrupted.length > supportScope.sampling.interruptionLimitPerLane) break;
      await delay(1500);
      continue;
    }
    intervals.push(...takeIntervals);
    runs.push(record);
  }
  const sufficient = warmUpSmooth && runs.length === runsPerLane && runs.every(run => run.sufficient);
  const memoryPhases = [preparationMemory, ...runs.concat(interrupted).map(run => run.memory)];
  const peak = (field, coverage) => memoryPhases.every(phase => phase[coverage])
    ? Math.max(...memoryPhases.map(phase => phase[field])) : null;
  const peakPrivateBytes = peak("privatePeakBytes", "privateCoverage");
  const peakGpuAllocationBytes = peak("gpuCommittedPeakBytes", "gpuCoverage");
  const ceiling = spec.tier === "eco" ? supportScope.ceilings.ecoProcessPrivateBytesMax :
    supportScope.ceilings.highProcessPrivateBytesMax;
  const claims = {
    processMemory: evaluateClaim({
      measured: peakPrivateBytes, ceiling, label: `${spec.id} process tree private bytes`,
      hardwareMeasured: hardwareMeasured && fullSample,
      missingReason: "Incomplete private memory coverage, sample count or reference host match",
    }),
    gpuAllocation: evaluateClaim({
      measured: peakGpuAllocationBytes, ceiling: supportScope.ceilings.appGpuAllocationBytesMax,
      label: `${spec.id} application WDDM GPU committed bytes`, hardwareMeasured: hardwareMeasured && fullSample,
      missingReason: "Incomplete GPU allocation coverage, sample count or reference host match",
    }),
  };
  if (spec.tier === "eco" && active) {
    claims.activeEcoP95 = evaluateClaim({
      measured: sufficient && intervals.length ? nearestRankPercentile(intervals, 95) : null,
      ceiling: supportScope.ceilings.activeEcoFrameIntervalP95Ms, label: `${spec.id} successful viewport frame interval p95`,
      hardwareMeasured: hardwareMeasured && fullSample,
      missingReason: "Incomplete renderer frame evidence, sample count or reference host match",
    });
  }
  return {
    ...spec, preset, observed, sufficient, preparationMemory, preparationMotion, nvidiaBefore, nvidiaAfter: nvidiaState(),
    stats: intervals.length ? summarizeIntervals(intervals) : null,
    peakPrivateBytes, peakGpuAllocationBytes, claims, runs, interrupted,
  };
}

async function measurePerformance() {
  console.log(`[E05] Capturing ${startSamples} cold and ${startSamples} warm starts`);
  summary.starts = await starts();
  // Sample every Studio process from before launch until all have exited.
  const allocation = watchProcessTree({ stopFile: join(evidence, "allocation-sampler.stop") });
  let app;
  try {
    app = await openApp("performance");
    const { cdp } = app;
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: traceSource, runImmediately: true });
    await cdp.send("Page.bringToFront");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(cdp, ready);
    const studioEngine = await invoke(cdp, "forge3d_probe", { force: true });
    summary.engine = {
      packageVersion: studioEngine.packageVersion, readiness: studioEngine.readiness, adapter: studioEngine.adapter,
      backend: studioEngine.backend, software: studioEngine.software,
      profile: studioEngine.adapterProfile, identity: studioEngine.identity,
    };
    assert.equal(studioEngine.identity?.wheelSha256, candidateWheelSha256, "E05 requires the verified C07 candidate wheel");
    assert.equal(studioEngine.readiness, "verified");
    assert.equal(studioEngine.identity?.c07NativeMatch, true);
    const browserAdapter = await cdp.evaluate(`(async () => {
      const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
      const info = adapter?.info;
      return info ? { vendor: info.vendor, device: info.device, description: info.description, fallback: info.isFallbackAdapter } : null;
    })()`);
    summary.browserAdapter = browserAdapter;
    const hardwareMeasured = referenceHardwareMatches(inventory, summary.engine, browserAdapter);
    summary.referenceHardwareMeasured = hardwareMeasured;
    const rows = await invoke(cdp, "scene_presets", { availabilityOnly: true });
    const presets = Object.fromEntries(Object.entries(presetsToQualify).map(([name, match]) => {
      const preset = rows.find(row => row.available && row.id.includes(match) && !row.id.includes("land"));
      assert.ok(preset, `Offline ${name} starter unavailable`);
      return [name, preset.id];
    }));
    await applyMeasurements(cdp, presets, hardwareMeasured);
    for (const spec of selectedLanes) {
      console.log(`[E05] Capturing ${spec.id}: ${runsPerLane} takes × ${runSeconds} s`);
      try {
        summary.motionAndFrameRuns[spec.id] = await motionLane(app, spec, presets[spec.scene], allocation, hardwareMeasured);
      } catch (error) {
        summary.motionAndFrameRuns[spec.id] = { ...spec, sufficient: false, error: String(error.stack ?? error) };
      } finally { await discardClose(cdp); }
    }
  } finally {
    await app?.close();
    await allocation.close();
    const final = allocation.final();
    summary.processLifetime = {
      samples: allocation.samples.length, errors: allocation.errors,
      phases: Object.fromEntries(["prelaunch", "running", "teardown"].map(phase =>
        [phase, allocation.samples.filter(sample => sample.phase === phase).length])),
      shutdownComplete: final !== null && final.residual.length === 0, residual: final?.residual ?? null,
    };
    await writeJson("allocation-sampler.json", { samples: allocation.samples, errors: allocation.errors, final });
  }
}

if (!values["accessibility-only"]) {
  try { await measurePerformance(); }
  catch (error) { summary.errors.push({ lane: "performance", error: String(error.stack ?? error) }); }
}
await writeJson("performance-progress.json", summary);
console.log("[E05] Checking accessibility, recovery, picks and DPI changes");
try {
  summary.accessibility = await qualifyAccessibility({
    openApp, evidence, ceilings: supportScope.ceilings,
    readerEvidence: values["reader-evidence"], exeSha256, writeJson,
  });
} catch (error) {
  summary.errors.push({ lane: "accessibility", error: String(error.stack ?? error) });
}

const qualified = claim => claim?.status === "qualified";
summary.passed = Boolean(fullSample && summary.referenceHardwareMeasured && summary.errors.length === 0 &&
  summary.starts?.coldMs.length >= 10 && summary.starts?.warmMs.length >= 10 &&
  Object.keys(presetsToQualify).every(scene => qualified(summary.warmCommandAcknowledgements[scene]?.claim)) &&
  laneSpecs.every(spec => {
    const lane = summary.motionAndFrameRuns[spec.id];
    return lane?.sufficient && lane.runs.length >= 5 &&
      lane.runs.every(run => run.elapsedMs >= 30_000) && Object.values(lane.claims).every(qualified);
  }) && summary.accessibility?.passed);

await writeJson("e05-summary.json", summary);
await writeFile(join(out, "e05-summary.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(`[E05] passed=${summary.passed}. Evidence: ${evidence}`);
process.exitCode = summary.passed ? 0 : 1;
