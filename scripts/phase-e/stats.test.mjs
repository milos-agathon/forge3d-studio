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
  hasContinuousFrames,
  interruptionReason,
  nearestRankPercentile,
  relativeLuminance,
  rendererIntervals,
  summarizeIntervals,
  boundedIntervals,
  gapCounts,
  motionEvidence,
  inputResponse,
  utilization,
  threadBlocking,
} from "./stats.mjs";

test("coalesced and unmatched inputs are preserved independently of display latency", () => {
  const result = inputResponse([[5], [6], [11], [22]], [10, 20]);
  assert.deepEqual(result.entries.map(e => e.delay), [5, 4, 9, null]);
  assert.equal(result.unpaired, 1);
  assert.equal(result.coalesced, 1);
  assert.equal(result.distinctSubmissions, 2);
  assert.equal(result.inputToSubmitted.p95Ms, 9);
});

test("active and idle utilization counts missing observations instead of filling zeroes", () => {
  const sample = (timeMs, cpuMs, gpu) => ({
    timeMs, logicalProcessors: 4, processes: [{ pid: 3, started: 1, cpuMs, privateBytes: 123 }],
    engines: gpu?.map(([engine, percent]) => ({ pid: 3, engine, percent })),
  });
  const rows = [sample(100, 0), sample(1100, 1000, [["a", 12], ["b", 20]]),
    sample(2100, 1500, [["a", 0]]), sample(3100, 2000)];
  const u = utilization(rows, 0, 3200);
  assert.equal(u.cpuPercent.p95, 25);
  assert.equal(u.gpuPercent.p95, 20);
  assert.equal(u.gpuPercent.measured, 2);
  assert.equal(u.gpuPercent.missing, 2);
  assert.equal(u.cpuPercent.missing, 1);
  assert.deepEqual(u.pids, [3]);
  assert.equal(u.durationMs, 3200);
  assert.equal(utilization([], 0, 2000).cpuPercent.p95, null);
  assert.equal(utilization(rows, 2050, 3500).cpuPercent.measured, 1);
});

test("long task blocking is clipped to the sampled window and missing support stays unmeasured", () => {
  const events = [{ start: 5, duration: 120 }, { start: 180, duration: 200 }, { start: 400, duration: 50 }];
  assert.deepEqual(threadBlocking(events, 100, 300), { tasks: 2, totalMs: 95, longestMs: 120 });
  assert.equal(threadBlocking(null, 0, 20), null);
  assert.equal(threadBlocking([], 0, 20).totalMs, 0);
});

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

test("active coverage catches a single mid-flight freeze even when p95 is normal", () => {
  const frames = times => rendererIntervals(times.map(atMs => ({ kind: "frame:webgpu", atMs })), "webgpu");
  const normal = Array.from({ length: 141 }, (_, i) => 7 * (i + 1));
  const frozen = frames([...normal, 12187, 12194]);
  assert.equal(summarizeIntervals(frozen.intervals).p95Ms, 7);
  assert.equal(hasContinuousFrames(frozen, 12200), false);
  assert.equal(hasContinuousFrames(frames([500, 1000]), 1500), true);
  assert.equal(hasContinuousFrames(frames([501, 1000]), 1500), false);
  assert.equal(hasContinuousFrames(frames([500, 1000]), 1501), false);
  assert.equal(hasContinuousFrames(frames([500, 1001]), 1501), false);
  assert.equal(hasContinuousFrames(frames([100]), 200), false);
});

test("motion evidence applies one interval rule with both boundaries", () => {
  const marks = times => times.map(atMs => ({ kind: "frame:webgpu", atMs }));
  const steady = Array.from({ length: 249 }, (_, i) => 10 * (i + 1));
  const check = (moveTimes, frameTimes, elapsedMs) => motionEvidence({ moveTimes, marks: marks(frameTimes), elapsedMs }, "webgpu");
  assert.deepEqual(boundedIntervals([490, 500], 600), [490, 10, 100]);
  assert.deepEqual(gapCounts([49, 51, 101, 251, 501]), { over50Ms: 4, over100Ms: 3, over250Ms: 2, over500Ms: 1 });
  const healthy = check(steady, steady, 2500);
  assert.equal(healthy.sufficient, true);
  assert.equal(healthy.worstFrameGapMs, 10);
  // E05 Swiss Eco warm-up: first callback after 19,745 ms, zero moves.
  assert.match(check([], [], 19745.3).reasons.join(), /fewer than 2 moves/);
  // Moves without any renderer frame.
  assert.match(check(steady, [], 2500).reasons.join(), /fewer than 2 frames/);
  // A recovered stall inside the drive.
  const stalled = [...steady.slice(0, 100), ...steady.slice(100).map(t => t + 1000)].filter(t => t < 2500);
  const mid = check(stalled, stalled, 2500);
  assert.equal(mid.sufficient, false);
  assert.equal(mid.worstFrameGapMs, 1010);
  assert.equal(mid.framesGaps.over500Ms, 1);
  // A late first frame and a truncated tail are boundary gaps.
  assert.match(check(steady, steady.filter(t => t >= 810), 2500).reasons.join(), /missing first frames/);
  assert.match(check(steady, steady.filter(t => t <= 1690), 2500).reasons.join(), /missing last frames/);
  // 490 ms before the first frame is within the limit and is reported, not dropped.
  const late = check(steady, steady.filter(t => t >= 490), 2500);
  assert.equal(late.sufficient, true);
  assert.equal(late.worstFrameGapMs, 490);
  assert.equal(late.framesIntervals.length, late.frames + 1);
  assert.match(check([20, 10], steady, 2500).reasons.join(), /invalid moves/);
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

test("cycle growth compares settled medians after priming", async () => {
  const { cycleGrowth } = await import("./stats.mjs");
  const flat = Array.from({ length: 30 }, (_, i) => ({ privateBytes: 1_000_000 + (i % 3), gpuCommittedBytes: 500_000 }));
  const steady = cycleGrowth(flat);
  assert.equal(steady.sufficient, true);
  assert.equal(steady.privateBytes.withinLimit, true);
  assert.equal(steady.gpuCommittedBytes.growth, 0);
  // 1% growth per cycle over 25 measured cycles exceeds 5%.
  const leak = Array.from({ length: 30 }, (_, i) => ({ privateBytes: Math.round(1_000_000 * 1.01 ** i), gpuCommittedBytes: 500_000 }));
  const leaking = cycleGrowth(leak);
  assert.equal(leaking.privateBytes.withinLimit, false);
  assert.ok(leaking.privateBytes.growth > 0.05);
  assert.equal(cycleGrowth(flat.slice(0, 20)).sufficient, false);
  assert.equal(cycleGrowth([...flat.slice(0, 29), { privateBytes: null, gpuCommittedBytes: 1 }]).sufficient, false);
});
