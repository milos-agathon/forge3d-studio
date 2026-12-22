import assert from "node:assert/strict";

const request = "forge3d:load:runtime-request";
const created = "forge3d:load:runtime-created";
const adopted = "forge3d:warmup:adopted";
const timeout = "forge3d:warmup:retire-timeout";
const lifecycle = [request, adopted, created];

function checkProjectSwitch(probe, web) {
  assert.ok(probe, "Missing launcher project switch");
  assert.equal(probe.error, undefined);
  assert.match(probe.label ?? "", /ELEVATION SOURCE.*bryce/i);
  assert.ok(Number.isFinite(probe.shownMs) && probe.shownMs >= 0 && probe.shownMs <= 500,
    `Replacement label shown after ${probe.shownMs} ms`);
  assert.equal(probe.runningAtTimeout, probe.warmup.findLast(entry => entry.name === timeout)?.detail.running ?? 0);
  const runtime = probe.runtime.map(entry => entry.name);
  if (web) {
    assert.deepEqual(runtime.slice(0, 3), lifecycle, "Switch must retire an adopted runtime");
    assert.deepEqual(runtime.slice(3), runtime.length === 5 ? [request, created] : lifecycle,
      "Expected a new runtime for the replacement project");
  } else assert.deepEqual(runtime, []);
  const { frames } = probe;
  assert.ok(frames.length >= 2 && frames[0].session !== frames.at(-1).session, "Missing replacement presentation");
  for (const frame of frames) {
    assert.ok(Number.isInteger(frame.session));
    assert.equal(frame.backend, web ? "webgpu" : "compatibility", "Unexpected switch renderer");
  }
  const terrain = frames.find(frame => frame.session !== frames[0].session && frame.terrain);
  assert.equal(terrain, frames.at(-1), "Missing first replacement terrain frame");
  assert.ok(Number.isFinite(probe.clickedAt) && probe.clickedAt >= frames[0].startTime);
  assert.equal(probe.terrainMs, terrain.startTime - probe.clickedAt);
  assert.ok(probe.terrainMs >= 0 && probe.terrainMs <= 5000, `Replacement terrain after ${probe.terrainMs} ms`);
  let worst = 0;
  for (let i = 1; i < frames.length; i++) {
    const gap = frames[i].startTime - frames[i - 1].startTime;
    assert.ok(gap >= 0);
    worst = Math.max(worst, gap);
  }
  assert.equal(probe.worstGapMs, worst);
}

export function checkDenseRenderer(row) {
  assert.equal(row.error, undefined);
  const web = row.id.endsWith("-forge3d-web");
  checkRenderer(row, web ? "forge3d-web" : "compatibility");
  assert.ok(["launcher", "reload"].includes(row.variant));
  assert.ok(!row.warmup.some(entry => entry.name === timeout), "Device retirement timed out");
  if (row.variant === "launcher") {
    // User Timing preserves insertion order even when adjacent marks share a timestamp.
    assert.deepEqual(row.runtime.map(entry => entry.name), web ? lifecycle : [],
      "Expected exactly one adopted WebGPU runtime and none for Compatibility");
    checkProjectSwitch(row.projectSwitch, web);
  }
  if (web && row.variant === "launcher") {
    const names = row.warmup.map(entry => entry.name);
    for (const step of ["start", "device", "ready", "adopted"]) {
      assert.ok(names.includes("forge3d:warmup:" + step), "Missing warm-up step " + step);
    }
  } else assert.deepEqual(row.warmup, [], "Unexpected device warm-up");
}

export function firstTerrainMark(marks, backend) {
  return marks.find(({name, at, detail}) => name === "forge3d:viewport:frame:" + backend &&
    Number.isFinite(at) && at >= 0 && detail === true)?.at ?? null;
}

export function recordCapture(row, phase, fromMs, terrain) {
  (row.captures ??= []).push({phase, fromMs, terrain});
  if (!terrain) row.lastBlankMs = fromMs;
}

export function dragAnswered(turned, change, terrain) {
  return turned && change >= 4 && terrain;
}

// The unrounded terrain mark is distinct from the first (possibly empty) frame.
export function terrainReadyInOrder(row) {
  return !row.failed && Number.isFinite(row.firstPresentMs) && Number.isFinite(row.readyMs) &&
    Number.isFinite(row.firstTerrainMs) && row.firstTerrainMs >= 0 && row.firstTerrainMs <= row.readyMs &&
    row.firstPresentMs <= row.readyMs + 0.5 && row.earlyReadyMs === 0 &&
    (row.lastBlankMs == null || row.lastBlankMs < row.readyMs) && row.visibleAtResponse === true &&
    (row.pressAfter === undefined || row.visibleAtPress === true);
}

export function checkRenderer(row, renderer) {
  assert.ok(row.status?.startsWith(`Viewport ${renderer}`), `Expected ${renderer}, got ${row.status}`);
  if (renderer === "forge3d-web") {
    assert.equal(row.compatibilityFrames, 0, "WebGPU run must have zero Compatibility frames");
  }
}
