// P04: memory across repeated scene open/close cycles in one packaged Studio.
//
// usage: node scripts/phase-e/memory_cycles.mjs --exe <shell.exe> --out <dir>
//          [--cycles 100] [--tier eco|high] [--renderer forge3d-web|compatibility]
//          [--scenes swiss,bryce] [--entry <index-*.js>] [--census 10]
//
// Every Studio process is sampled once a second from before launch until all
// have exited. Each cycle opens a starter through File > New, waits until the
// terrain is ready and the GPU queue is idle, closes it through File > Close,
// and lets the app settle. --entry serves a locally built entry bundle in
// place of the packaged one (diagnostics only; the receipt records it).
// --census N counts the page's live GPU objects at idle after every Nth cycle.
// The count forces a garbage collection, so a run with it separates retained
// objects from ones still waiting for collection. It is not the release test.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { launchStudio } from "../vp03/desktop.mjs";
import { invoke } from "../vp30-33/page.mjs";
import { nvidiaState, watchProcessTree } from "./e05_host.mjs";
import { cycleGrowth } from "./stats.mjs";

const { values } = parseArgs({ options: {
  exe: { type: "string" }, out: { type: "string" }, cycles: { type: "string", default: "100" },
  tier: { type: "string", default: "eco" }, renderer: { type: "string", default: "forge3d-web" },
  scenes: { type: "string", default: "swiss,bryce" }, entry: { type: "string" },
  "settle-ms": { type: "string", default: "3000" }, census: { type: "string", default: "0" },
} });
assert.ok(values.exe && values.out, "Usage: node scripts/phase-e/memory_cycles.mjs --exe <shell.exe> --out <dir>");
const exe = resolve(values.exe), out = resolve(values.out);
const cycles = Number(values.cycles), settleMs = Number(values["settle-ms"]), censusEvery = Number(values.census);
assert.ok(Number.isSafeInteger(censusEvery) && censusEvery >= 0);
assert.ok(Number.isSafeInteger(cycles) && cycles >= 1 && Number.isSafeInteger(settleMs) && settleMs >= 1000);
assert.ok(["eco", "high"].includes(values.tier) && ["forge3d-web", "compatibility"].includes(values.renderer));
const scenes = values.scenes.split(",");
const ceilings = { privateBytes: values.tier === "eco" ? 1_500_000_000 : 2_500_000_000, gpuCommittedBytes: 1_500_000_000 };
await mkdir(out, { recursive: false });
const sha = async path => createHash("sha256").update(await readFile(path)).digest("hex");
const writeJson = (name, value) => writeFile(join(out, name), JSON.stringify(value, null, 2) + "\n");
const receipt = { startedUtc: new Date().toISOString(), exe, exeSha256: await sha(exe), entry: values.entry ?? null,
  entrySha256: values.entry ? await sha(values.entry) : null, cycles, tier: values.tier, renderer: values.renderer, scenes,
  settleMs, censusEvery, ceilings, nvidiaBefore: nvidiaState(), cycleRecords: [], errors: [] };

const pageHook = `(() => {
  window.forge3dTraceViewportFrames = true;
  if (!globalThis.GPUQueue) return;
  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (buffers) { window.__cycleQueue = this; return submit.call(this, buffers); };
})();`;
const agent = id => `document.querySelector(${JSON.stringify(`[data-agent-id="${id}"]`)})`;
const backend = `(document.querySelector("[data-viewport-backend]")?.textContent?.trim() ?? "")`;
const viewportReady = (renderer, kind) => `(() => {
  const text = ${backend};
  return text.startsWith(${JSON.stringify(`Viewport ${renderer}`)}) && !/Loading|Preparing|Starting|Waiting|unavailable/i.test(text) &&
    !!document.querySelector('.viewport[data-terrain-ready="true"]') &&
    performance.getEntriesByName(${JSON.stringify(`forge3d:viewport:frame:${kind}`)}).length > 0;
})()`;

async function until(cdp, expression, timeoutMs = 75_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await cdp.evaluate(expression)) return;
    await delay(80);
  } while (Date.now() < deadline);
  throw Error(`Timed out after ${timeoutMs} ms waiting for ${expression.slice(0, 300)}`);
}

const gpuTypes = ["GPUDevice", "GPUTexture", "GPUBuffer", "GPUShaderModule", "GPURenderPipeline", "GPUComputePipeline", "GPUBindGroup", "GPUCanvasContext"];
async function liveObjects(cdp) {
  const counts = {};
  for (const type of gpuTypes) {
    const { result: prototype } = await cdp.send("Runtime.evaluate", { expression: `globalThis.${type}?.prototype`, objectGroup: "census" });
    if (!prototype.objectId) { counts[type] = null; continue; }
    const { objects } = await cdp.send("Runtime.queryObjects", { prototypeObjectId: prototype.objectId, objectGroup: "census" });
    const { result } = await cdp.send("Runtime.callFunctionOn", { objectId: objects.objectId, functionDeclaration: "function() { return this.length; }", returnByValue: true });
    counts[type] = result.value;
  }
  await cdp.send("Runtime.releaseObjectGroup", { objectGroup: "census" });
  const { usedSize, totalSize } = await cdp.send("Runtime.getHeapUsage");
  return { ...counts, jsHeapUsed: usedSize, jsHeapTotal: totalSize };
}

const allocation = watchProcessTree({ stopFile: join(out, "sampler.stop") });
let app;
try {
  // Record at least one sample before launch.
  for (let i = 0; i < 300 && allocation.samples.length === 0; i++) await delay(100);
  // The shell requires an existing absolute profile directory.
  const studioProfile = join(out, "studio-profile");
  await mkdir(studioProfile);
  app = await launchStudio({ shell: exe, root: dirname(exe), endpoint: new URL("http://127.0.0.1:0"), dir: join(out, "user"),
    webviewProfile: join(out, "webview-profile"), blocked: true, packaged: true, deviceScaleFactor: null,
    env: { FORGE3D_STUDIO_PROFILE_DIR: studioProfile } });
  const { cdp } = app;
  receipt.pid = app.pid;
  await cdp.send("Page.enable");
  if (values.entry) {
    const code = await readFile(values.entry);
    cdp.on("Fetch.requestPaused", async event => {
      await cdp.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, body: code.toString("base64"),
        responseHeaders: [{ name: "Content-Type", value: "text/javascript; charset=utf-8" }, { name: "Cache-Control", value: "no-store" }] })
        .catch(error => receipt.errors.push(String(error)));
    });
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/assets/index-*.js", resourceType: "Script", requestStage: "Request" }] });
  }
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: pageHook, runImmediately: true });
  await until(cdp, "!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector('.menu__button')");
  await cdp.evaluate(`localStorage.setItem("studio.performance.tier", ${JSON.stringify(values.tier)});
    localStorage.setItem("studio.viewport.renderer", ${JSON.stringify(values.renderer)}); localStorage.setItem("studio.viewport.mapGrid", "0")`);
  await cdp.send("Page.reload");
  await until(cdp, `document.querySelector(".app")?.dataset.profile === ${JSON.stringify(values.tier)} && !!${agent("menu.file")}`);
  const presets = await invoke(cdp, "scene_presets", { availabilityOnly: true });
  const ids = Object.fromEntries(scenes.map(scene => {
    const preset = presets.find(row => row.available && row.id.includes(scene) && !row.id.includes("land"));
    assert.ok(preset, `Starter ${scene} unavailable`);
    return [scene, preset.id];
  }));
  receipt.presets = ids;
  const kind = values.renderer === "forge3d-web" ? "webgpu" : "compatibility";
  const click = async id => { await until(cdp, `!!${agent(id)} && !${agent(id)}.disabled`); await cdp.evaluate(`${agent(id)}.click()`); };
  for (let index = 0; index < cycles; index++) {
    const scene = scenes[index % scenes.length];
    const record = { index, scene, openedAt: Date.now() };
    receipt.cycleRecords.push(record);
    await cdp.evaluate(`performance.clearMarks(${JSON.stringify(`forge3d:viewport:frame:${kind}`)})`);
    await click("menu.file");
    await click("file.new");
    await click(`new.preset.${ids[scene]}`);
    await until(cdp, viewportReady(values.renderer, kind), 120_000);
    record.readyAt = Date.now();
    record.gpuWaitMs = await cdp.evaluate(`(async () => { const q = window.__cycleQueue, t = performance.now();
      if (q) await q.onSubmittedWorkDone(); return q ? performance.now() - t : null; })()`);
    record.settledOpenAt = Date.now();
    await delay(1000);
    await click("menu.file");
    await click("file.close");
    // A starter edited by its recipe can ask to save; discard it.
    await delay(250);
    if (await cdp.evaluate(`!!${agent("dirty.discard")}`)) await click("dirty.discard");
    await until(cdp, `!document.querySelector('.viewport[data-terrain-ready="true"]')`, 30_000);
    record.closedAt = Date.now();
    await delay(settleMs);
    record.idleAt = Date.now();
    if (censusEvery && index % censusEvery === censusEvery - 1) {
      // The page hook's own reference would otherwise keep the last queue alive.
      await cdp.evaluate("window.__cycleQueue = undefined");
      record.census = await liveObjects(cdp);
      await delay(2000);
      record.censusAt = Date.now();
      console.log(`[census] ${index + 1} ${JSON.stringify(record.census)}`);
    }
    if (index % 10 === 9) {
      await writeJson("progress.json", { ...receipt, samples: allocation.samples.length });
      console.log(`[cycles] ${index + 1}/${cycles}`);
    }
  }
} catch (error) {
  receipt.errors.push(String(error.stack ?? error));
} finally {
  await app?.close().catch(error => receipt.errors.push(String(error)));
  await allocation.close();
}

const total = (sample, field) => field === "privateBytes"
  ? sample.processes.reduce((sum, row) => sum + Number(row.privateBytes), 0)
  : sample.gpu.reduce((sum, row) => sum + Number(row.committed), 0);
const samples = allocation.samples;
const running = samples.filter(sample => sample.processes?.length);
const gaps = samples.slice(1).map((sample, i) => sample.timeMs - samples[i].timeMs);
const settled = receipt.cycleRecords.filter(record => record.idleAt).map(record => {
  const sample = samples.filter(s => s.timeMs >= record.closedAt + 1000 && s.timeMs <= record.idleAt && s.processes?.length).at(-1);
  return sample ? { index: record.index, timeMs: sample.timeMs, privateBytes: total(sample, "privateBytes"), gpuCommittedBytes: total(sample, "gpuCommittedBytes") }
    : { index: record.index, privateBytes: null, gpuCommittedBytes: null };
});
const peak = field => running.length ? Math.max(...running.map(sample => total(sample, field))) : null;
const final = allocation.final();
const result = {
  ...receipt, finishedUtc: new Date().toISOString(), nvidiaAfter: nvidiaState(),
  sampler: { samples: samples.length, errors: allocation.errors, maximumGapMs: gaps.length ? Math.max(...gaps) : null,
    phases: Object.fromEntries(["prelaunch", "running", "teardown"].map(p => [p, samples.filter(s => s.phase === p).length])) },
  peaks: { privateBytes: peak("privateBytes"), gpuCommittedBytes: peak("gpuCommittedBytes") },
  ceilingViolations: running.filter(s => total(s, "privateBytes") > ceilings.privateBytes || total(s, "gpuCommittedBytes") > ceilings.gpuCommittedBytes).length,
  shutdown: { complete: final !== null && final.residual.length === 0, residual: final?.residual ?? null },
  settled, growth: cycleGrowth(settled),
};
result.passed = result.errors.length === 0 && result.cycleRecords.length === cycles && result.cycleRecords.every(r => r.idleAt) &&
  result.sampler.maximumGapMs !== null && result.sampler.maximumGapMs <= 3000 && result.ceilingViolations === 0 &&
  result.shutdown.complete && result.growth.sufficient && result.growth.privateBytes?.withinLimit && result.growth.gpuCommittedBytes?.withinLimit;
await writeJson("memory-cycles.json", result);
await writeJson("process-samples.json", { samples, errors: allocation.errors, final });
console.log(JSON.stringify({ passed: result.passed, cycles: result.cycleRecords.length, peaks: result.peaks, growth: result.growth,
  shutdown: result.shutdown, maximumGapMs: result.sampler.maximumGapMs, errors: result.errors.map(e => e.slice(0, 300)) }));
process.exitCode = result.passed ? 0 : 1;
