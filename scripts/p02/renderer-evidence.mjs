import assert from "node:assert/strict";

export function checkDenseRenderer(row) {
  assert.equal(row.error, undefined);
  checkRenderer(row, row.id.endsWith("-forge3d-web") ? "forge3d-web" : "compatibility");
}

export function checkRenderer(row, renderer) {
  assert.ok(row.status?.startsWith(`Viewport ${renderer}`), `Expected ${renderer}, got ${row.status}`);
  if (renderer === "forge3d-web") {
    assert.equal(row.compatibilityFrames, 0, "WebGPU run must have zero Compatibility frames");
  }
}
