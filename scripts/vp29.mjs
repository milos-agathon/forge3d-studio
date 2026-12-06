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
import { beginWorldXDrag, instrument } from "./vp07-page.mjs";
import { desktop, until } from "./viewport-desktop.mjs";
import { delta, gpuTrace, noWork } from "./vp28-trace.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), "studio-vp29-"));
await mkdir(out, { recursive: true });
console.log("VP-29 evidence", out);
const report = {
  base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  runtime: (await verifyProvenance()).commit,
};
const json = JSON.stringify;
const retain = (name, value) => writeFile(join(out, name + ".json"), json(value, null, 2) + "\n");
const cube = p => p.scene.objects.find(o => o.id === CUBE_ID);
const fixture = JSON.parse(await readFile(join(root, "samples", "cube-animation.studio3d"), "utf8"));
fixture.name = "VP-29 recovery";
fixture.selection = [CUBE_ID];
fixture.scene.objects = [cube(fixture)];
fixture.scene.activeCamera = null;
fixture.timeline.tracks = [];
Object.assign(cube(fixture).kind.material, { baseColor: [1, 0, 1], metallic: 0, roughness: 1 });
Object.assign(fixture.viewport, { mode: "material", gridVisible: false });
Object.assign(fixture.render, { shadows: false, iblIntensity: 0 });
const path = join(out, "recovery.studio3d");
await writeFile(path, json(fixture, null, 2));

const d = "forge3dViewportDiagnostics()";
const host = d + ".terrainViewport";
const submitted = host + ".diagnosticSubmission";
const backend = 'document.querySelector("[data-viewport-backend]")?.textContent';
const terrainCanvas = 'document.querySelector(".viewport-canvas--terrain")';
const grip = 'document.querySelector(".world-x-grip")';
const displayedX = `(() => {
  const pose = ${host}.displayedObject(${d}.frame, ${json(CUBE_ID)});
  const placement = ${submitted}?.placement;
  return pose && pose.center[0] * placement.scale + placement.translation[0];
})()`;
const selected = `document.querySelector('[data-object-id="${CUBE_ID}"]')?.getAttribute("aria-selected") === "true"`;
const healthy = `${backend}?.includes("WebGPU available") && !${d}.runtime && !${terrainCanvas}.hidden && ${selected}`;

function observeBackends() {
  window.vp29.backends = [];
  new MutationObserver(() => {
    const text = document.querySelector("[data-viewport-backend]")?.textContent;
    if (text && text !== vp29.backends.at(-1)?.text) vp29.backends.push({ text, timeMs: performance.now() });
  }).observe(document, { subtree: true, childList: true, characterData: true });
}

async function listeners(cdp) {
  const result = {};
  const targets = {
    window: "window", document: "document", viewport: 'document.querySelector(".viewport")',
    grip, terrain: terrainCanvas, editor: 'document.querySelector(".viewport > canvas.viewport-canvas")',
  };
  try {
    for (const [name, expression] of Object.entries(targets)) {
      const { result: { objectId } } = await cdp.send("Runtime.evaluate", { expression, objectGroup: "vp29-listeners" });
      if (!objectId) {
        result[name] = [];
        continue;
      }
      const events = await cdp.send("DOMDebugger.getEventListeners", { objectId });
      result[name] = events.listeners.filter(({ type }) => /^(pointer|lostpointer|key|wheel|touch|webgl)/.test(type))
        .map(({ type, useCapture }) => useCapture ? type + " (capture)" : type).sort();
    }
    return result;
  } finally {
    await cdp.send("Runtime.releaseObjectGroup", { objectGroup: "vp29-listeners" });
  }
}

async function capture(cdp, name) {
  const rect = await cdp.evaluate(`${terrainCanvas}.parentElement.getBoundingClientRect().toJSON()`);
  const bytes = await cdp.screenshot();
  await writeFile(join(out, name + ".png"), bytes);
  const { data, width, height } = decodePng(bytes);
  let pixels = 0, sumX = 0;
  for (let y = Math.max(0, Math.ceil(rect.top)); y < Math.min(height, rect.bottom); y++) {
    for (let x = Math.max(0, Math.ceil(rect.left)); x < Math.min(width, rect.right); x++) {
      const i = (y * width + x) * 4;
      if (data[i] > data[i + 1] + 30 && data[i + 2] > data[i + 1] + 30) {
        pixels++;
        sumX += x;
      }
    }
  }
  assert.ok(pixels > 100, `Missing visible magenta cube in ${name}`);
  return { pixels, centerX: sumX / pixels };
}

function sameCubePixels(actual, expected) {
  // The DOM gizmo can cover a few pixels as its hover state changes.
  assert.ok(Math.abs(actual.centerX - expected.centerX) < 1);
  assert.ok(Math.abs(actual.pixels - expected.pixels) < expected.pixels * .01);
}

async function run(cdp) {
  const ev = expression => cdp.evaluate(expression);
  const wait = expression => until(cdp, expression);
  const read = () => ev('__TAURI_INTERNALS__.invoke("project_state")');
  const countCalls = () => ev("probe.calls.length");
  const transformCommands = offset => ev(`probe.calls.slice(${offset}).filter(call =>
    call.cmd === "apply_command" && call.args.command.type === "setTransform")`);
  const webgl = () => ev('__vp01Contexts.filter(call => call.requested.includes("webgl"))');
  const idle = async (ticks = 60) => {
    const observation = await ev(`vp29.observe(${ticks})`);
    assert.deepEqual(delta(observation.before, observation.after), noWork);
    return observation;
  };
  const waitForX = value => wait(`Math.abs(${displayedX} - ${value}) < 1e-6`);
  async function menu(name, command) {
    await ev(`[...document.querySelectorAll(".menu__button")].find(button => button.textContent.trim() === ${json(name)}).click()`);
    await ev(`[...document.querySelectorAll('[role="menuitem"]')].find(button =>
      button.textContent.replace(button.querySelector("kbd")?.textContent ?? "", "").trim() === ${json(command)}).click()`);
  }

  await wait(`!!window.forge3dViewportDiagnostics?.().frame.objects.find(o => o.id === ${json(CUBE_ID)})`);
  await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
    Object.assign(document.querySelector(".viewport").style,
      { boxSizing: "content-box", flex: "none", width: "794px", height: "727px" });
    ${d}.setOrbitPose([0, 5, 8], [0, 0, 0]);
    document.querySelector('button[title="Move (G)"]').click();`);
  await wait(`${healthy} && ${submitted}?.width === 794 && ${grip}.getClientRects().length > 0`);
  await idle();
  assert.deepEqual(await webgl(), []);
  const baseline = await read();
  await retain("before-edit-project", baseline.project);
  report.listeners = { before: await listeners(cdp) };
  assert.deepEqual(report.listeners.before.document.filter(type => type === "pointermove (capture)"), ["pointermove (capture)"]);
  const camera = await ev(`${submitted}.camera`);
  const studioCamera = await ev(`${d}.readCamera()`);
  const initialFrame = await capture(cdp, "before-edit");
  const sequence = await ev(`${submitted}.sequence`);
  const editStart = await countCalls();

  // Hold a real read inside the viewport owner while the gesture is committed.
  // This keeps the old visible pixels even if a preview RAF runs before release.
  await ev(`vp29.original = vp29.runtime;
    vp29.readBarrier = Promise.withResolvers();
    void ${host}.diagnosticRuntime.readRgba();
    vp29.beforeRender = () => {
      const object = ${d}.frame.objects.find(o => o.id === ${json(CUBE_ID)});
      if (object.translation[0] === 0) return;
      delete vp29.beforeRender;
      const frame = () => ({ sequence: ${submitted}?.sequence, hidden: ${terrainCanvas}.hidden, runtimeId: vp29.runtimeId });
      vp29.skipped = { before: frame() };
      queueMicrotask(() => { vp29.skipped.after = frame(); });
      return false;
    };`);
  await wait("vp29.readBarrier.started");
  await (await beginWorldXDrag(cdp, wait))();
  await wait(`${d}.frame.objects.find(o => o.id === ${json(CUBE_ID)}).translation[0] > 0`);
  assert.equal(await ev(`${submitted}.sequence`), sequence);
  sameCubePixels(await capture(cdp, "waiting-for-read"), initialFrame);
  assert.equal(await ev("vp29.skipped"), undefined);
  const committed = await read();
  const x = cube(committed.project).transform.translation.x;
  assert.ok(x > 0 && committed.dirty);
  assert.equal(committed.historyLen, baseline.historyLen + 1);
  assert.equal((await transformCommands(editStart)).length, 1);
  await retain("committed-project", committed.project);
  await ev("vp29.readBarrier.resolve(); delete vp29.readBarrier");
  await wait(`!!vp29.skipped?.after && ${submitted}?.sequence > ${sequence}`);
  await waitForX(x);
  const skipped = await ev("vp29.skipped");
  assert.deepEqual(skipped, { before: { sequence, hidden: false, runtimeId: 1 },
    after: { sequence, hidden: false, runtimeId: 1 } });
  assert.equal(await ev("vp29.runtime === vp29.original && vp29.attempts.length === 1"), true);
  assert.deepEqual(await webgl(), []);
  const committedFrame = await capture(cdp, "committed-edit");
  assert.ok(committedFrame.centerX > initialFrame.centerX + 10);
  report.skipped = { ...skipped, initialFrame, committedFrame, idle: await idle() };

  async function destroyDevice() {
    return ev(`vp29.retired = { runtime: vp29.runtime, owner: ${host}.diagnosticRuntime };
      vp29.device.destroy(); vp29.attempts.length`);
  }
  async function checkReplay(attempt) {
    await wait(`${healthy} && vp29.runtimeId === ${attempt}`);
    await waitForX(x);
    const state = await read();
    assert.deepEqual(state.project, committed.project);
    assert.equal(state.historyLen, committed.historyLen);
    assert.equal(await ev(`vp29.retired.runtime.disposed && !${host}.owns(vp29.retired.owner)`), true);
    assert.deepEqual(await ev(`${submitted}.selectionBoxes`), [CUBE_ID]);
    assert.deepEqual(await ev(`${submitted}.camera`), camera);
    const observation = await idle();
    assert.equal(await ev("vp29.attempts.length"), attempt);
    return { attempt, backend: await ev(backend), camera: await ev(`${submitted}.camera`), idle: observation };
  }

  report.idleLoss = await checkReplay((await destroyDevice()) + 1);
  await retain("after-idle-loss-project", (await read()).project);
  assert.deepEqual(await webgl(), []);
  const dragStart = await countCalls();
  await ev("probe.trace = []");
  const release = await beginWorldXDrag(cdp, wait);
  await wait(`${displayedX} > ${x + .1}`);
  const heldX = await ev(displayedX);
  assert.deepEqual((await read()).project, committed.project);
  const dragAttempt = (await destroyDevice()) + 1;
  await wait(`!${grip}.hasPointerCapture(probe.pointer)`);
  await release();
  report.dragLoss = { heldX, ...await checkReplay(dragAttempt), trace: await ev("probe.trace"),
    commands: await transformCommands(dragStart) };
  assert.deepEqual(report.dragLoss.commands, []);
  assert.deepEqual(await webgl(), []);
  await retain("after-drag-loss-project", (await read()).project);
  report.dragLoss.frame = await capture(cdp, "recovered-after-drag");
  sameCubePixels(report.dragLoss.frame, committedFrame);

  await ev(`vp29.beforeCreate = () => {
    delete vp29.beforeCreate;
    throw new Error("VP-29 injected recreation rejection");
  }`);
  const rejectedAttempt = (await destroyDevice()) + 1;
  await wait(`${backend}?.includes("three.js · WebGPU recovery failed") && !!${d}.runtime`);
  assert.equal(await ev("vp29.attempts.length"), rejectedAttempt);
  assert.equal(await ev("vp29.attempts.at(-1).outcome"), "rejected");
  assert.deepEqual(await ev(`${d}.readCamera()`), studioCamera);
  assert.equal(await ev(`${d}.runtime.gizmo.object?.userData.studioId`), CUBE_ID);
  assert.deepEqual(await ev(`${d}.runtime.objects.get(${json(CUBE_ID)}).position.toArray()`), [x, 0, 0]);
  assert.deepEqual((await read()).project, committed.project);
  assert.deepEqual((await webgl()).map(call => call.result), ["WebGL2RenderingContext"]);
  report.fallback = { attempt: rejectedAttempt, backend: await ev(backend), frame: await capture(cdp, "fallback") };
  report.listeners.fallback = await listeners(cdp);
  assert.equal(report.listeners.fallback.editor.filter(type => type === "pointerdown").length, 2);
  // OrbitControls adds its own document key handler while the editor is live.
  assert.deepEqual(report.listeners.fallback.document, [...report.listeners.before.document, "keydown (capture)"].sort());
  await menu("File", "Save");
  await wait('(async () => !(await __TAURI_INTERNALS__.invoke("project_state")).dirty)()');
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved, committed.project);
  await retain("saved-in-fallback-project", saved);
  assert.equal(await ev("probe.calls.filter(call => call.cmd === 'save_project').length"), 1);

  await menu("View", "Retry WebGPU");
  report.explicitRetry = await checkReplay(rejectedAttempt + 1);
  report.explicitRetry.frame = await capture(cdp, "recovered-after-retry");
  sameCubePixels(report.explicitRetry.frame, committedFrame);
  report.listeners.afterRetry = await listeners(cdp);
  assert.deepEqual(report.listeners.afterRetry, report.listeners.before);
  const resumedStart = await countCalls();
  await (await beginWorldXDrag(cdp, wait))();
  await wait(`${d}.frame.objects.find(o => o.id === ${json(CUBE_ID)}).translation[0] > ${x}`);
  const final = await read();
  await waitForX(cube(final.project).transform.translation.x);
  report.resumedDrag = { commands: await transformCommands(resumedStart), idle: await idle() };
  assert.equal(report.resumedDrag.commands.length, 1);
  assert.equal(final.historyLen, committed.historyLen + 1);
  assert.deepEqual((await webgl()).map(call => call.result), ["WebGL2RenderingContext"]);
  assert.deepEqual(await ev("vp29.attempts.map(attempt => attempt.outcome)"), ["created", "created", "created", "rejected", "created"]);
  await retain("after-retry-drag-project", final.project);
}

try {
  await desktop({ root, out, role: "editor", values: {}, report, direct: true, metrics: { width: 1440, height: 900 },
    candidatePlugins: [{ name: "vp29-observe-viewport", transform(code, id) {
      if (id.endsWith("/src/main.tsx")) return "await window.vp29.ready;\n" + code;
    } }],
    observeCandidate: cdp => cdp.send("Page.addScriptToEvaluateOnNewDocument", { runImmediately: true,
      source: `(${observeContexts})(false, "document"); (${instrument})(); window.vp29 = (${gpuTrace})(); (${observeBackends})();` }),
    beforeStudio: cdp => cdp.evaluate(`localStorage.setItem("studio.viewport.mapGrid", "0");
      __TAURI_INTERNALS__.invoke("open_project", { path: ${json(path)} })`),
  }, async cdp => {
    try { await run(cdp); }
    finally {
      report.trace = await cdp.evaluate(`({ backends: vp29.backends, attempts: vp29.attempts,
        counts: vp29.counts(), contexts: __vp01Contexts, commands: probe.calls, pointer: probe.trace })`).catch(() => undefined);
      if (report.trace) {
        const { attempts, contexts } = report.trace;
        const webgl = contexts.filter(call => call.requested.includes("webgl"));
        report.counts = { runtimeAttempts: attempts.length, webGpuRuntimes: attempts.filter(call => call.outcome === "created").length,
          webglRequests: webgl.length, webglContexts: webgl.filter(call => call.result).length };
      }
    }
  });
  report.passed = true;
  console.log("VP-29 passed");
} catch (error) {
  report.passed = false;
  report.failure = error.stack ?? String(error);
  throw error;
} finally {
  await retain("results", report);
}
