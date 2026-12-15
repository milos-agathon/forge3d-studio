// Refused GPU allocations around the preview's admission limit, on two dense starters.
//
// usage: node scripts/phase-e/allocation_faults.mjs --exe <shell.exe> --out <dir> [--tier eco|high]
//          [--scenes swiss-landcover,luxembourg-rail]
//
// Each scene is drawn below, at and above the size its memory budget admits.
// At each size the next full-size render target is refused once. The preview
// must come back smaller, then at full size after View > Retry WebGPU, with the
// project unchanged and the refused device collected. Four refusals in a row
// must end in an explicit message that the same command clears.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { launchStudio } from "../vp03/desktop.mjs";
import { invoke } from "../vp30-33/page.mjs";
import { watchProcessTree } from "./e05_host.mjs";

const { values } = parseArgs({ options: { exe: { type: "string" }, out: { type: "string" },
  tier: { type: "string", default: "eco" }, scenes: { type: "string", default: "swiss-landcover,luxembourg-rail" } } });
assert.ok(values.exe && values.out && ["eco", "high"].includes(values.tier),
  "Usage: node scripts/phase-e/allocation_faults.mjs --exe <shell.exe> --out <dir> [--tier eco|high]");
const exe = resolve(values.exe), out = resolve(values.out), scenes = values.scenes.split(",");
const ceilings = { privateBytes: values.tier === "eco" ? 1_500_000_000 : 2_500_000_000, gpuCommittedBytes: 1_500_000_000 };
await mkdir(out, { recursive: false });

const hook = `(() => {
  window.forge3dTraceViewportFrames = true; window.forge3dTraceAllocations = true;
  const faults = window.__faults = { refuse: 0, log: [], devices: [], errors: [] };
  addEventListener("error", e => faults.errors.push(String(e.error?.stack ?? e.message)));
  addEventListener("unhandledrejection", e => faults.errors.push(String(e.reason?.stack ?? e.reason)));
  const create = GPUDevice.prototype.createTexture;
  GPUDevice.prototype.createTexture = function (d) {
    const w = d.size.width ?? d.size[0], h = d.size.height ?? d.size[1] ?? 1;
    if (faults.refuse > 0 && w * h >= 4000 && w !== h * 2 && (d.usage & GPUTextureUsage.RENDER_ATTACHMENT) && (d.mipLevelCount ?? 1) === 1 && !/shadow/i.test(d.label ?? "")) {
      faults.refuse--; faults.log.push({ at: performance.now(), w, h, label: d.label ?? "", format: d.format });
      faults.devices.push(new WeakRef(this));
      throw new RangeError("Allocation refused by the P04 fault test");
    }
    return create.call(this, d);
  };
})();`;
const agent = id => `document.querySelector(${JSON.stringify(`[data-agent-id="${id}"]`)})`;
const status = `(document.querySelector("[data-viewport-backend]")?.textContent?.trim() ?? "")`;
const canvas = `document.querySelector(".viewport-canvas--terrain")`;
const record = { exe, exeSha256: createHash("sha256").update(await readFile(exe)).digest("hex"), tier: values.tier,
  startedUtc: new Date().toISOString(), scenes: [], errors: [] };
const sampler = watchProcessTree({ stopFile: join(out, "sampler.stop") });
let app;
try {
  // The sampler follows processes that start after its first reading.
  for (const end = Date.now() + 30_000; !sampler.samples.length; await delay(100)) assert.ok(Date.now() < end, "The sampler did not start");
  await mkdir(join(out, "studio-profile"));
  app = await launchStudio({ shell: exe, root: dirname(exe), endpoint: new URL("http://127.0.0.1:0"), dir: join(out, "user"),
    webviewProfile: join(out, "webview-profile"), blocked: true, packaged: true, deviceScaleFactor: null,
    env: { FORGE3D_STUDIO_PROFILE_DIR: join(out, "studio-profile") } });
  const { cdp } = app;
  const until = async (expression, ms = 45_000) => {
    for (const end = Date.now() + ms; !await cdp.evaluate(expression); await delay(60))
      if (Date.now() > end) throw Error(`Timed out waiting for ${expression.slice(0, 240)} · ${await cdp.evaluate(status)}`);
  };
  const click = async id => { await until(`!!${agent(id)} && !${agent(id)}.disabled`); await cdp.evaluate(`${agent(id)}.click()`); };
  const retry = async () => { await click("menu.view"); await click("view.retry-webgpu"); };
  const raster = async () => JSON.parse(await cdp.evaluate(`JSON.stringify({ width: ${canvas}.width, height: ${canvas}.height })`));
  const area = size => size.width * size.height;
  const settled = async () => {
    await until(`/^Viewport forge3d-web/.test(${status}) && !/Loading|Preparing|Starting|Waiting|Retrying|Recovering|unavailable|failed/i.test(${status}) &&
      !!document.querySelector('.viewport[data-terrain-ready="true"]') && !${canvas}.hidden`);
    for (let last, same = 0; same < 5; await delay(200)) {
      const now = JSON.stringify(await raster());
      same = now === last ? same + 1 : 0; last = now;
    }
    return raster();
  };
  const resize = (width, height, deviceScaleFactor) =>
    cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
  const project = async () => JSON.stringify((await invoke(cdp, "project_state")).project);
  const collect = async () => { for (let i = 0; i < 4; i++) { await cdp.send("HeapProfiler.collectGarbage"); await delay(400); } };
  const devices = async () => {
    const { result } = await cdp.send("Runtime.evaluate", { expression: "GPUDevice.prototype", objectGroup: "p04" });
    const { objects } = await cdp.send("Runtime.queryObjects", { prototypeObjectId: result.objectId, objectGroup: "p04" });
    const count = await cdp.send("Runtime.callFunctionOn", { objectId: objects.objectId, functionDeclaration: "function() { return this.length; }", returnByValue: true });
    await cdp.send("Runtime.releaseObjectGroup", { objectGroup: "p04" });
    return count.result.value;
  };

  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: hook });
  await until(`!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector(".menu__button")`);
  await cdp.evaluate(`localStorage.setItem("studio.performance.tier", "${values.tier}"); localStorage.setItem("studio.viewport.renderer", "forge3d-web")`);
  await cdp.send("Page.reload");
  await until(`!!window.__faults && document.querySelector(".app")?.dataset.profile === "${values.tier}"`);
  for (const scene of scenes) {
    const row = { scene, sizes: [] };
    record.scenes.push(row);
    await resize(1100, 760, 1);
    for (const id of ["menu.file", "file.new", `new.preset.${scene}`]) await click(id);
    await settled();
    const saved = await project();
    // The viewport's share of these windows is below, close to and well above
    // what each tier admits. The measured raster says which one applies.
    const windows = values.tier === "eco" ? [[1100, 760, 1], [1330, 900, 1], [3840, 2160, 1]]
      : [[1100, 760, 1], [1920, 1200, 1], [3840, 2160, 2]];
    for (const [position, [width, height, dpr]] of windows.entries()) {
      const step = { position: ["below", "at", "above"][position], window: [width, height, dpr] };
      row.sizes.push(step);
      await resize(width, height, dpr);
      step.full = await settled();
      step.status = await cdp.evaluate(status);
      // A fresh runtime allocates its targets again at the same size.
      const refusedAt = await cdp.evaluate("performance.now()");
      await cdp.evaluate("__faults.refuse = 1");
      await resize(width - 16, height - 16, dpr);
      await until("__faults.refuse === 0");
      step.reduced = await settled();
      // A refusal while the frame is being resized halves the preview. One
      // during a draw replaces the device at the size that was already admitted.
      step.recoveries = await cdp.evaluate(`performance.getEntriesByName("forge3d:allocation:webgpu-recovery").filter(e => e.startTime > ${refusedAt}).map(e => e.detail.phase)`);
      step.response = area(step.reduced) <= area(step.full) / 2 * 1.02 ? "reduced" : "device replaced";
      assert.ok(step.recoveries.length === 1 && area(step.reduced) <= area(step.full) * 1.02 && (step.response === "reduced" || step.recoveries[0] === "device"),
        `${scene} ${step.position}: ${JSON.stringify(step)} is not a recovery`);
      assert.equal(await project(), saved, "The project changed after a refusal");
      await resize(width, height, dpr);
      await settled();
      await retry();
      for (const end = Date.now() + 60_000; ; await delay(200)) {
        step.recovered = await settled();
        // A preview that was already limited may come back larger.
        if (area(step.recovered) >= area(step.full)) break;
        assert.ok(Date.now() < end, `${scene} ${step.position}: ${JSON.stringify(step)} did not return to full size`);
      }
      assert.equal(await project(), saved, "The project changed after recovery");
      await collect();
      step.refusedDeviceReachable = await cdp.evaluate("__faults.devices.some(device => device.deref())");
      assert.equal(step.refusedDeviceReachable, false, "A refused device is still reachable");
      console.log(`[p04] ${scene} ${step.position} full ${step.full.width}x${step.full.height} ${step.response} ${step.reduced.width}x${step.reduced.height} recovered`);
    }
    await resize(1330, 900, 1);
    const full = await settled();
    await cdp.evaluate("__faults.refuse = 99");
    await resize(1314, 884, 1);
    await until(`/failed|memory|budget/i.test(${status}) || /compatibility/i.test(${status})`);
    await delay(3000);
    row.exhausted = { status: await cdp.evaluate(status), message: await cdp.evaluate("document.querySelector('.viewport')?.innerText.slice(0, 600)"),
      refusals: 99 - await cdp.evaluate("__faults.refuse") };
    assert.equal(await project(), saved, "The project changed after repeated refusals");
    await cdp.evaluate("__faults.refuse = 0");
    await resize(1330, 900, 1);
    await retry();
    await delay(500);
    const again = await settled();
    // Earlier resizing can leave a limited preview larger than a new one. Retry
    // must give at least what this window gave when the scene first reached it.
    const fresh = row.sizes[1].full;
    row.restored = { before: full, fresh, after: again };
    if (area(again) < Math.min(area(full), area(fresh))) record.errors.push(`${scene}: after repeated refusals Retry gave ${area(again)} pixels instead of ${area(fresh)}`);
    await writeFile(join(out, `${scene}.png`), Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    await click("menu.file"); await click("file.close"); await delay(400);
    if (await cdp.evaluate(`!!${agent("dirty.discard")}`)) await click("dirty.discard");
    await until(`!document.querySelector('.viewport[data-terrain-ready="true"]')`);
    await delay(2500); await collect();
    // One device may wait for the next project. None may belong to this one.
    row.devicesAfterClose = await devices();
    assert.ok(row.devicesAfterClose <= 1, `${row.devicesAfterClose} devices remain after closing`);
    console.log(`[p04] ${scene} exhausted · ${row.exhausted.status} · ${row.exhausted.refusals} refusals, devices ${row.devicesAfterClose}`);
  }
} catch (error) {
  record.errors.push(String(error.stack ?? error));
} finally {
  record.faults = await app?.cdp.evaluate(`JSON.parse(JSON.stringify({ log: __faults.log, errors: __faults.errors, left: __faults.refuse, status: ${status},
    allocations: performance.getEntriesByType("mark").filter(e => /alloc|webgpu-/.test(e.name)).map(e => [e.name, Math.round(e.startTime), e.detail]).slice(-40) }))`).catch(error => ({ errors: [String(error)] }));
  if (record.faults?.errors.length) record.errors.push(...record.faults.errors);
  await app?.close().catch(error => record.errors.push(String(error)));
  await sampler.close();
}
const running = sampler.samples.filter(sample => sample.processes?.length);
const sum = (rows, field) => rows.reduce((total, row) => total + Number(row[field]), 0);
const gaps = sampler.samples.slice(1).map((sample, i) => sample.timeMs - sampler.samples[i].timeMs);
record.peaks = { privateBytes: Math.max(...running.map(s => sum(s.processes, "privateBytes"))),
  gpuCommittedBytes: Math.max(...running.map(s => sum(s.gpu, "committed"))) };
record.sampler = { samples: sampler.samples.length, running: running.length, errors: sampler.errors, maximumGapMs: Math.max(...gaps) };
record.residual = sampler.final()?.residual ?? null;
record.recovered = !record.errors.length && record.scenes.length === scenes.length && record.scenes.every(row => row.restored && row.devicesAfterClose <= 1);
record.passed = !record.errors.length && running.length >= 30 && !sampler.errors.length && record.sampler.maximumGapMs <= 3000 && record.residual?.length === 0 &&
  record.recovered && record.peaks.privateBytes <= ceilings.privateBytes && record.peaks.gpuCommittedBytes <= ceilings.gpuCommittedBytes;
await writeFile(join(out, "allocation-faults.json"), JSON.stringify(record, null, 2) + "\n");
await writeFile(join(out, "process-samples.json"), JSON.stringify(sampler.samples));
console.log(JSON.stringify({ passed: record.passed, recovered: record.recovered, peaks: record.peaks, sampler: record.sampler, errors: record.errors.map(e => e.slice(0, 500)) }));
process.exitCode = record.passed ? 0 : 1;
