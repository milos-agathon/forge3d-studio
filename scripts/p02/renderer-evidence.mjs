import assert from "node:assert/strict";

export function checkDenseRenderer(row) {
  assert.equal(row.error, undefined);
  const web = row.id.endsWith("-forge3d-web");
  checkRenderer(row, web ? "forge3d-web" : "compatibility");
  assert.ok(["launcher", "reload"].includes(row.variant));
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
