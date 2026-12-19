import assert from "node:assert/strict";

const request = "forge3d:load:runtime-request";
const created = "forge3d:load:runtime-created";
const adopted = "forge3d:warmup:adopted";
const timeout = "forge3d:warmup:retire-timeout";
const lifecycle = [request, adopted, created];

function checkProjectSwitch(probe, web) {
  assert.ok(probe, "Missing launcher project switch");
  assert.equal(probe.error, undefined);
  assert.ok(!probe.warmup.some(entry => entry.name === timeout), "Device retirement timed out during project switch");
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
  for (let i = 1; i < frames.length; i++) {
    const gap = frames[i].startTime - frames[i - 1].startTime;
    assert.ok(gap >= 0 && gap <= 500, `Project switch presentation gap ${gap} ms`);
  }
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

export function checkRenderer(row, renderer) {
  assert.ok(row.status?.startsWith(`Viewport ${renderer}`), `Expected ${renderer}, got ${row.status}`);
  if (renderer === "forge3d-web") {
    assert.equal(row.compatibilityFrames, 0, "WebGPU run must have zero Compatibility frames");
  }
}
