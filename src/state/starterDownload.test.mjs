import { test } from "node:test";
import assert from "node:assert/strict";
import { downloadLabel } from "./starterDownload.ts";

const preset = { id: "swiss", available: false, downloadBytes: 29156558 };
test("only missing, downloadable starters advertise a transfer", () => {
  assert.equal(downloadLabel(undefined, null), "");
  assert.equal(downloadLabel({ ...preset, available: true }, null), "");
  assert.equal(downloadLabel({ ...preset, downloadBytes: null }, null), "");
  assert.equal(downloadLabel(preset, null), "Download 27.8 MiB");
  assert.equal(downloadLabel({ ...preset, reason: "Elevation file missing" }, null),
    "Download 27.8 MiB · Elevation file missing");
});
test("progress belongs to the selected starter and a retry shows the remaining size", () => {
  assert.equal(downloadLabel(preset, { id: "swiss", pending: true }), "Downloading…");
  assert.equal(downloadLabel(preset, { id: "bryce", pending: true }), "Download 27.8 MiB");
  assert.equal(downloadLabel({ ...preset, downloadBytes: 524288 }, { id: "swiss", pending: false }), "Download 0.5 MiB");
});
