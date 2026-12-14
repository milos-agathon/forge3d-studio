import test from "node:test";
import assert from "node:assert/strict";
import { evaluateViewportMatrix, viewportClip } from "./e03_viewport.mjs";

test("E03 refuses comparisons with missing native outputs or empty viewport captures", async () => {
  for (const label of ["A", "B", "C", "swiss", "bryce"]) {
    for (const native of [undefined, { files: {}, previewLow: {} }]) {
      const scene = { renderObjects: [], renderSettings: {}, cameraPoses: {}, viewport: {}, native };
      const lane = { renderer: "forge3d-web", tier: "high", scenes: { [label]: scene } };
      const result = await evaluateViewportMatrix({
        releases: { Offline: { "high-webgpu": lane } }, errors: [],
      }, { caseFilter: label, variantFilter: "high-webgpu" });
      const [row] = result.comparisons;
      assert.equal(row.nativeBytewise, false, label + " missing native images");
      assert.equal(row.lowPreviewBytewise, false, label + " missing lower resolution preview");
      assert.equal(row.combinedPassed, false, label + " missing viewport images");
      assert.equal(row.passed, false);
      assert.equal(result.scopePassed, false);
    }
  }
});

test("E03 crops one pixel inside the composited canvas even below a fractional CSS edge", () => {
  for (const [y, start] of [[68, 69], [67.75, 69], [135.25, 136], [135.5, 137], [135.75, 137]]) {
    assert.deepEqual(viewportClip({ x: 283.25, y, width: 640, height: 480 }),
      { x: 284, y: start, width: 638, height: 478 });
  }
});
