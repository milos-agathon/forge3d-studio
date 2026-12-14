// VP-34 defines the contract. VP-36 drives its 17 cases, which also cover the
// protected layouts and device loss protocols exercised in VP-18 and VP-29.
// Do not treat a filtered VP-36 run or just its top-level flag as proof.
import assert from "node:assert/strict";
import { assertRetiredEditor } from "../vp30-33/page.mjs";

const healthy = "Viewport forge3d-web · WebGPU available";
const compat = reason => "Viewport compatibility editor · " + reason;
const startup = {
  missing: "WebGPU unavailable",
  "adapter-unavailable": "WebGPU startup failed · No compatible WebGPU adapter is available",
  "adapter-rejected": "WebGPU startup failed · No compatible WebGPU adapter is available",
  "device-rejected": "WebGPU startup failed · Device request failed",
};
const requirements = {
  ...Object.fromEntries(Object.entries(startup).flatMap(([fault, reason]) =>
    [fault + "-empty", fault === "missing" ? "blocked-C" : fault + "-C"]
      .map(name => [name, [compat(reason), healthy]]))),
  "explicit-C": [compat("View menu override"), healthy],
  "healthy-C": [healthy],
  "saved-A": [compat("Multiple visible terrains")],
  "saved-B": [compat("Terrain transform")],
  "native-output": [healthy, compat("View menu override")],
};
for (const timing of ["idle", "mid-drag"]) {
  const loss = "Viewport forge3d-web · Recovering WebGPU · DEVICE_LOST";
  requirements["loss-" + timing] = [loss, compat("WebGPU recovery failed · Device recreation rejected"), healthy];
  requirements["recreate-" + timing] = [loss, healthy];
}
const digest = value => assert.match(value, /^[0-9a-f]{64}$/);

function verifyCase(name, result, shell, wheel) {
  assert.ok(result?.passed === true && !result.failure, result?.failure ?? "No successful lane");
  assert.equal(result.candidateShell.sha256, shell);
  assertRetiredEditor(result.candidateTrace);
  let index = 0;
  for (const status of requirements[name]) {
    const next = result.transitions.slice(index).findIndex(t => t.text === status);
    assert.ok(next >= 0, "Missing ordered status " + status);
    index += next + 1;
  }
  if (name === "native-output") {
    assert.equal(result.engine.readiness, "verified");
    assert.equal(result.engine.identity.wheelSha256, wheel);
    assert.equal(result.engine.identity.c07NativeMatch, true);
    digest(result.sourceSha256);
    assert.equal(result.auto.hashes.length, 4);
    result.auto.hashes.forEach(digest);
    assert.deepEqual(result.compatibility.hashes, result.auto.hashes);
    return;
  }
  if (name.endsWith("-empty")) {
    digest(result.sourceSha256);
    digest(result.frames.empty.sha256);
    assert.ok(Array.isArray(result.startup.coldOpen));
    assert.deepEqual(result.startup.rejectedRetry, result.startup.coldOpen);
    return;
  }
  if (/^(loss|recreate)-/.test(name)) {
    assert.deepEqual(result.lossCommands, []);
    const { beforeLoss: a, afterLoss: b } = result.frames;
    digest(a.sha256);
    digest(b.sha256);
    if (name.startsWith("recreate-")) {
      assert.ok(Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) < 1);
      assert.ok(a.pixels > 0 && Math.abs(a.pixels - b.pixels) / a.pixels < .01);
      return;
    }
    assert.equal(result.resumedDrag.historyAfter, result.resumedDrag.historyBefore + 1);
  } else {
    assert.ok(Object.keys(result.sourceHashes.before).length);
    for (const mode of ["solid", "material"]) {
      const { landmarks, picks, image } = result.terrain[mode];
      digest(image.sha256);
      assert.equal(landmarks.length, name === "saved-A" ? 10 : 5);
      assert.ok(landmarks.every(point => point.errorPx <= 1));
      assert.equal(picks.length, name === "saved-B" ? 1 : 2);
    }
  }
  digest(result.savedSha256);
  assert.deepEqual(result.sourceHashes.before, result.sourceHashes.after);
  assert.deepEqual(result.sourceHashes.before, result.sourceHashes.repositoryAfter);
  if (name.startsWith("saved-")) {
    assert.equal(result.saveProtection.menuDisabled, true);
    assert.equal(result.saveProtection.failures.length, 3);
    assert.equal(result.terrainControls.duplicateRejected, true);
    assert.equal(result.terrainControls.transformRejected, true);
    digest(result.terrainControls.changeDem.sourceHash);
  }
}

export function vp34Verdict(report, shell, wheel) {
  const checks = {};
  for (const [name, expected] of Object.entries(requirements)) {
    const result = report?.cases?.[name];
    const record = checks[name] = { expected, observed: result?.transitions?.map(t => t.text), passed: false };
    try {
      verifyCase(name, result, shell, wheel);
      record.passed = true;
    } catch (error) {
      record.failure = error.message;
    }
  }
  return { procedure: "docs/vp34.md", replay: "vp36", executableSha256: shell, checks,
    passed: report?.replay === "vp36" && report.passed === true && report.executableSha256 === shell &&
      Object.values(checks).every(check => check.passed) };
}
