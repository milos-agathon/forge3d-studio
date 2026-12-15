import assert from "node:assert/strict";
import { test } from "node:test";
import { declineWaitingDraw, presentStaged } from "./frameStaging.ts";

// Models the measured forge3d-web behaviour: setScatterBatches compiles the
// scatter shader for the current shadow and IBL state, and render compiles it
// again when that state has changed since (D:/tmp/webgpu-freeze load traces).
function runtime() {
  const state = { shadows: false, ibl: false };
  const compiled = [];
  let batches = null, built = null;
  const build = () => {
    const variant = `shadows=${state.shadows} ibl=${state.ibl}`;
    if (batches && built !== variant) compiled.push(built = variant);
  };
  return {
    compiled,
    setShadows(enabled) { state.shadows = enabled; },
    setIbl(enabled) { state.ibl = enabled; },
    setScatterBatches(next) { batches = next; built = null; build(); },
    render() { build(); },
  };
}

function staged(web, log = []) {
  return {
    commit() { log.push("commit"); web.setScatterBatches([{ id: "bulb" }]); },
    abandon() { log.push("abandon"); },
  };
}

test("object batches are compiled once, for the frame's final shadow state", () => {
  const web = runtime();
  web.setIbl(true);
  presentStaged([staged(web)], () => web.setShadows(true));
  web.render();
  assert.deepEqual(web.compiled, ["shadows=true ibl=true"]);
});

test("a shadow failure abandons the staged batches instead of committing them", () => {
  const web = runtime();
  const log = [];
  assert.throws(() => presentStaged([staged(web, log), undefined, staged(web, log)], () => { throw new Error("invalid cascade range"); }), /cascade/);
  assert.deepEqual(log, ["abandon", "abandon"]);
  assert.deepEqual(web.compiled, []);
  presentStaged([undefined], () => web.setShadows(true));
  assert.deepEqual(web.compiled, []);
});

test("a declined terrain commit abandons the object batches staged after it", () => {
  const web = runtime();
  const log = [];
  const terrain = { commit() { log.push("terrain"); return false; }, abandon() { log.push("terrain abandoned"); } };
  assert.equal(presentStaged([terrain, staged(web, log)], () => web.setShadows(true)), false);
  assert.deepEqual(log, ["terrain", "abandon"]);
  assert.deepEqual(web.compiled, []);
  assert.equal(presentStaged([{ commit() {}, abandon() {} }, staged(web, log)], () => {}), true);
  assert.deepEqual(log, ["terrain", "abandon", "commit"]);
});

test("a terrain commit that throws abandons the object batches staged after it", () => {
  const web = runtime();
  const log = [];
  const terrain = { commit() { throw new Error("unusable terrain grid"); }, abandon() { log.push("terrain abandoned"); } };
  assert.throws(() => presentStaged([terrain, staged(web, log)], () => web.setShadows(true)), /unusable/);
  assert.deepEqual(log, ["abandon"]);
  assert.deepEqual(web.compiled, []);
});

test("nothing is submitted while the first frame still waits for terrain or sky lighting", () => {
  const first = { uploaded: false, recovery: false, presented: false };
  assert.equal(declineWaitingDraw({ ...first, waiting: "Loading terrain" }), true);
  assert.equal(declineWaitingDraw({ ...first, waiting: "Preparing studio sky" }), true);
  // An error still presents what is available, as before.
  assert.equal(declineWaitingDraw({ ...first, waiting: "Loading terrain", previewError: "Terrain unavailable" }), false);
  assert.equal(declineWaitingDraw({ ...first, previewError: "Terrain unavailable" }), false);
  assert.equal(declineWaitingDraw(first), false);
  // Unchanged after the first frame.
  const shown = { ...first, presented: true };
  assert.equal(declineWaitingDraw({ ...shown, waiting: "Preparing HDRI lighting" }), false);
  assert.equal(declineWaitingDraw({ ...shown, uploaded: true, waiting: "Loading terrain" }), true);
  assert.equal(declineWaitingDraw({ ...shown, uploaded: true, previewError: "Terrain unavailable" }), true);
  assert.equal(declineWaitingDraw({ ...shown, recovery: true, waiting: "Loading terrain" }), true);
  assert.equal(declineWaitingDraw({ ...shown, uploaded: true }), false);
});

test("opening a terrain scene compiles only the complete frame's scatter variant", () => {
  // The measured Swiss sequence: terrain loads, then the studio sky, then the
  // complete frame with IBL and sun shadows.
  const web = runtime();
  const draws = [
    { waiting: "Loading terrain", ibl: false },
    { waiting: "Preparing studio sky", ibl: false },
    { ibl: true },
  ];
  let presented = false;
  for (const { waiting, ibl } of draws) {
    if (declineWaitingDraw({ waiting, uploaded: false, recovery: false, presented })) continue;
    web.setIbl(ibl);
    presentStaged([staged(web)], () => web.setShadows(true));
    web.render();
    presented = true;
  }
  assert.deepEqual(web.compiled, ["shadows=true ibl=true"]);
});
