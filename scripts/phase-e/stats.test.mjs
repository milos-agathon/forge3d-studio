import { referenceHardwareMatches } from "./e05_host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { accessibilityPassed } from "./e05_accessibility_requirements.mjs";
import { desktopProfile } from "../vp03/desktop.mjs";
import { resolve } from "node:path";
import {
  applicationMemory,
  contrastRatio,
  evaluateClaim,
  interruptionReason,
  nearestRankPercentile,
  relativeLuminance,
  rendererIntervals,
  summarizeIntervals,
} from "./stats.mjs";

test("only observed external interruptions can invalidate a timed take", () => {
  const blur = { kind: "blur", focused: false, visible: true };
  assert.equal(interruptionReason([blur], true), "lost-focus");
  assert.equal(interruptionReason([blur], false), null);
  assert.equal(interruptionReason([{ kind: "visibilitychange", visible: false }], false), "hidden");
  assert.equal(interruptionReason([{ kind: "focus" }, { kind: "resize" },
    { kind: "pointercancel" }, { kind: "lostpointercapture" }], true), null);
  assert.equal(interruptionReason([], true), null);
});

test("VP-34 rejects partial, failed or mismatched packaged fallback evidence", async () => {
  const { vp34Verdict } = await import("./vp34.mjs");
  const shell = "e".repeat(64), wheel = "c".repeat(64);
  const input = { executableSha256: shell, passed: true, replay: "vp36", cases: {} };
  const verdict = () => vp34Verdict(input, shell, wheel);
  assert.equal(verdict().passed, false);
  assert.equal(Object.keys(verdict().checks).length, 17);
  input.cases["missing-empty"] = {
    passed: true, candidateShell: { sha256: shell },
    candidateTrace: { rendererTransitions: [{ active: [], visible: [] }], contexts: [],
      imports: [], network: [], errors: [], uncaught: [] },
    sourceSha256: "f".repeat(64), frames: { empty: { sha256: "f".repeat(64) } },
    startup: { coldOpen: [], rejectedRetry: [] },
    transitions: [{ text: "Viewport compatibility editor · WebGPU unavailable" },
      { text: "Viewport forge3d-web · WebGPU available" }],
  };
  const lane = input.cases["missing-empty"];
  const status = () => verdict().checks["missing-empty"].passed;
  assert.equal(status(), true);
  assert.equal(verdict().passed, false);
  lane.passed = false;
  assert.equal(status(), false);
  lane.passed = true;
  lane.candidateShell.sha256 = "x".repeat(64);
  assert.equal(status(), false);
  lane.candidateShell.sha256 = shell;
  lane.candidateTrace.errors.push("unrelated device");
  assert.equal(status(), false);
  lane.candidateTrace.errors.length = 0;
  lane.transitions.pop();
  assert.equal(status(), false);
});

test("standalone packaged replays isolate native recovery as well as WebView", () => {
  const explicit = resolve("isolated", "application");
  const inherited = resolve("isolated", "qualification");
  assert.equal(desktopProfile("a", {}, {}), resolve("a"));
  assert.notEqual(desktopProfile("b", {}, {}), desktopProfile("a", {}, {}));
  assert.equal(desktopProfile("a", {}, { FORGE3D_STUDIO_PROFILE_DIR: inherited }), inherited);
  assert.equal(desktopProfile("a", { FORGE3D_STUDIO_PROFILE_DIR: explicit },
    { FORGE3D_STUDIO_PROFILE_DIR: inherited }), explicit);
});

test("accessibility accepts DPI transitions within one Studio window", () => {
  const layouts = [[1024, 640], [1440, 900], [1920, 1080]].flatMap(([width, height]) =>
    [1, 1.25, 1.5, 2].map(dpr => ({ width, height, dpr, passed: true })));
  const result = {
    recovery: { restored: true }, layouts, reader: { passed: true },
    uia: { ok: true, unnamedInteractiveVisible: 0 },
  };
  assert.equal(accessibilityPassed(result), true);
  assert.equal(accessibilityPassed({ ...result, layouts: [...layouts.slice(1), layouts[1]] }), false);
  assert.equal(accessibilityPassed({ ...result, reader: { passed: false } }), false);
});

test("nearestRankPercentile computes exact nearest-rank p95", () => {
  // 20 values 1..20 -> ceil(0.95 * 20) = 19 -> value 19
  const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
  assert.equal(nearestRankPercentile(twenty, 95), 19);
  assert.equal(nearestRankPercentile([...twenty].reverse(), 95), 19);
  // 30 values 1..30 -> ceil(0.95 * 30) = 29 -> value 29
  const thirty = Array.from({ length: 30 }, (_, i) => i + 1);
  assert.equal(nearestRankPercentile(thirty, 95), 29);
  assert.equal(nearestRankPercentile([12.5], 95), 12.5);
  assert.throws(() => nearestRankPercentile([], 95));
  assert.throws(() => nearestRankPercentile([1, Number.NaN], 95));
});

test("summarizeIntervals excludes idle gaps when configured and counts drops", () => {
  const samples = [16.5, 16.7, 16.8, 17.0, 22.0, 35.0, 400.0];
  const summary = summarizeIntervals(samples, { dropThresholdMs: 33.3, excludeIdleAboveMs: 250 });
  assert.equal(summary.count, 6);
  assert.equal(summary.excludedCount, 1);
  assert.equal(summary.drops, 1);
  assert.equal(summary.worstMs, 35);
  assert.equal(summary.p95Ms, 35);
  assert.deepEqual(rendererIntervals([
    { kind: "wake", atMs: 1 }, { kind: "frame:webgpu", atMs: 2 },
    { kind: "frame:compatibility", atMs: 6 }, { kind: "navigation", atMs: 13 },
    { kind: "frame:webgpu", atMs: 34 },
  ], "webgpu"), { frameTimes: [2, 34], intervals: [32] });
});

test("WCAG 2.1 contrastRatio verifies 4.5:1 text and 3:1 essential indicators", () => {
  assert.equal(relativeLuminance([0, 0, 0]), 0);
  assert.equal(relativeLuminance([255, 255, 255]), 1);
  assert.equal(contrastRatio([0, 0, 0], [255, 255, 255]), 21);
  assert.equal(contrastRatio([255, 255, 255], [255, 255, 255]), 1);
  // Typical Studio dark panel text (#e8ecea on #1a1f1d)
  const textRatio = contrastRatio([232, 236, 234], [26, 31, 29]);
  assert.ok(textRatio >= 4.5, `Expected >= 4.5, got ${textRatio}`);
  // Accent focus indicator (#f08a24 on #1a1f1d)
  const focusRatio = contrastRatio([240, 138, 36], [26, 31, 29]);
  assert.ok(focusRatio >= 3.0, `Expected >= 3.0, got ${focusRatio}`);
});

test("evaluateClaim withholds failed and unmeasured claims", () => {
  assert.equal(
    evaluateClaim({ measured: 14.2, ceiling: 50, label: "warm ack" }).status,
    "qualified",
  );
  assert.equal(
    evaluateClaim({ measured: 52.1, ceiling: 50, label: "warm ack" }).status,
    "withheld",
  );
  assert.equal(
    evaluateClaim({ measured: null, ceiling: 33.3, label: "4GB host", hardwareMeasured: false }).status,
    "withheld",
  );
  const process = { pid: 10, privateBytes: 120 };
  const gpu = { pid: 10, committed: 110, dedicated: 70, shared: 40 };
  const samples = [
    { timeMs: 1000, processes: [process], gpu: [gpu] },
    { timeMs: 2000, processes: [process], gpu: [{ ...gpu, pid: 999, committed: 500 }] },
    { timeMs: 3000, processes: [process], gpu: [{ ...gpu, committed: 140 }] },
  ];
  const window = applicationMemory(samples, 0, 4000, 1000);
  assert.equal(window.privateCoverage, true);
  assert.equal(window.gpuCoverage, false);
  assert.equal(window.gpuCommittedPeakBytes, 140);
  assert.equal(evaluateClaim({ measured: window.gpuCommittedPeakBytes, ceiling: 130, label: "GPU allocation" }).status, "withheld");
});

test("RTX reference identity uses hardware and renderer telemetry without display metadata", () => {
  const adapter = "NVIDIA GeForce RTX 3070";
  const inventory = {
    os: "Windows 11 (10.0.26300, x64)",
    powerPlan: { value: "Balanced" },
    windows: { value: { controllers: [{ Name: adapter, DriverVersion: "610.60" }] } },
    nvidia: [{ name: adapter, driver: "610.60", temperatureC: 29, powerW: 15.9, vramMiB: 8192 }],
  };
  const engine = { adapter, software: false };
  const browser = { vendor: "nvidia", fallback: false };
  assert.equal(referenceHardwareMatches(inventory, engine, browser), true);
  assert.equal(referenceHardwareMatches(inventory, { ...engine, software: true }, browser), false);
  assert.equal(referenceHardwareMatches(inventory, engine, { ...browser, fallback: true }), false);
});
