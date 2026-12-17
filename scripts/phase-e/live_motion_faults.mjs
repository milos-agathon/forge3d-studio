/** Diagnostic WebView2 faults. No change to the collector or the packaged application. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { applicationMemory, boundedIntervals, utilization } from "./stats.mjs";

export const liveCases = ["healthy", "second", "middle", "first", "tail", "empty", "idle"];

// Runs only inside the disposable app's page. Wrap the input driver's rAF
// callback. Studio keeps its own renderer, timer, marks and pointer handlers.
export function armFault(kind, budget) {
  const trace = window.e05GpuTrace;
  if (trace.releaseFault) throw Error("A previous fault is still active");
  const original = window.requestAnimationFrame;
  const tick = original.bind(window);
  const observed = { kind, budget, callbacks: [], moves: [], frames: [], injected: null };
  let began;
  const record = entries => {
    for (const entry of entries) {
      if (entry.name.startsWith("forge3d:viewport:frame:")) {
        observed.frames.push([entry.name.slice("forge3d:viewport:".length), performance.timeOrigin + entry.startTime]);
      }
    }
  };
  const observer = new PerformanceObserver(list => record(list.getEntries()));
  observer.observe({ type: "mark" });
  const pointer = event => {
    if (!event.isTrusted && event.buttons) observed.moves.push([event.buttons, performance.timeOrigin + performance.now()]);
  };
  window.addEventListener("pointermove", pointer, true);
  trace.releaseFault = () => {
    window.requestAnimationFrame = original;
    window.removeEventListener("pointermove", pointer, true);
    record(observer.takeRecords());
    observer.disconnect();
    delete trace.releaseFault;
    return observed;
  };
  function stall() {
    const start = performance.now();
    const until = start + 760;
    while (performance.now() < until) { /* deliberate 760 ms main-thread stall */ }
    observed.injected = { beforeMove: observed.moves.length, offset: start - began, duration: performance.now() - start };
  }
  window.requestAnimationFrame = callback => {
    if (callback.name !== "move" || !callback.toString().includes("e05GpuTrace.warmInput")) return tick(callback);
    if (began === undefined) {
      began = performance.now();
      if (kind === "empty") {
        // Withhold the very first move until after the drive. The UI remains responsive.
        return setTimeout(() => {
          observed.injected = { beforeMove: 0, offset: 0, duration: performance.now() - began };
          tick(callback);
        }, budget + 40);
      }
    }
    return tick(time => {
      const elapsed = performance.now() - began;
      observed.callbacks.push(elapsed);
      if (!observed.injected && (
        (kind === "first" && observed.callbacks.length === 1) ||
        (kind === "second" && observed.callbacks.length === 2) ||
        (kind === "middle" && elapsed >= budget / 2) ||
        (kind === "tail" && elapsed >= budget - 700)
      )) stall();
      callback(time);
    });
  };
  return true;
}

export function checkFault(raw, data, observed, spec, kind, budget) {
  const { record, evidence } = data;
  assert.equal(observed.kind, kind);
  assert.equal(observed.budget, budget);
  assert.ok(raw.elapsedMs >= budget && !record.interruption && !record.otherFrames);
  assert.equal(record.sufficient, ["healthy", "idle"].includes(kind), record.reasons.join(", "));
  const moves = raw.moveTimes;
  const frames = raw.marks.filter(m => m.kind === "frame:" + spec.renderer).map(m => m.atMs);
  const seen = observed.frames.filter(([, at]) => at >= raw.beginEpochMs && at <= raw.endEpochMs);
  assert.equal(seen.length, frames.length, "Lost frame marks");
  assert.ok(seen.every(([name, at], i) => name === "frame:" + spec.renderer &&
    Math.abs(at - raw.beginEpochMs - frames[i]) < 0.002));
  assert.equal(observed.moves.length, moves.length, "Lost input events");
  assert.ok(observed.moves.every(([buttons, at], i) => buttons === (spec.motion === "pan" ? 2 : 1)
    && at - raw.beginEpochMs >= moves[i] - 0.002));
  if (kind === "idle") {
    assert.equal(raw.inputs, 0);
    assert.equal(observed.injected, null);
    return;
  }
  assert.equal(raw.contact.real, true);
  assert.equal(raw.inputs, moves.length);
  assert.deepEqual(evidence.movesIntervals, boundedIntervals(moves, raw.elapsedMs));
  assert.deepEqual(evidence.framesIntervals, boundedIntervals(frames, raw.elapsedMs));
  const effect = observed.injected;
  if (kind === "healthy") {
    assert.equal(effect, null);
    return;
  }
  assert.ok(effect, "Did not inject " + kind);
  if (kind === "empty") {
    assert.ok(effect.duration >= budget && !moves.length && record.reasons.includes("fewer than 2 moves"));
    return;
  }
  assert.ok(effect.duration >= 750 && record.blocking?.totalMs > 500, "Missed main-thread stall");
  assert.ok(moves.length >= 2 && frames.length >= 2);
  if (kind === "first") {
    assert.ok(effect.beforeMove === 0 && frames[0] > 500);
  } else if (kind === "tail") {
    assert.ok(effect.beforeMove === moves.length && raw.elapsedMs - frames.at(-1) > 500);
  } else {
    if (kind === "second") assert.equal(effect.beforeMove, 1);
    if (kind === "middle") assert.ok(effect.offset >= budget / 2 && effect.offset < budget / 2 + 500);
    assert.ok(moves[effect.beforeMove] - moves[effect.beforeMove - 1] > 500);
  }
  assert.ok(evidence.worstMoveGapMs > 500 && evidence.worstFrameGapMs > 500);
}

export async function rehearseFaults({ cdp, spec, frameTake, inspectTake, writeJson, allocation, warmUpMs, runSeconds }) {
  const report = { lane: spec.id, cases: [], passed: false };
  const stages = [["warmup", warmUpMs], ["take", runSeconds * 1000]];
  for (const [stage, budget] of stages) {
    for (const kind of liveCases) {
      const id = `fault-${spec.id}-${stage}-${kind}`;
      const row = { stage, kind, budget, file: id + ".json", passed: false };
      report.cases.push(row);
      const active = kind !== "idle";
      const choice = active ? spec : { ...spec, motion: "idle" };
      const trace = { stage, kind, budget, spec: choice };
      try {
        await delay(800);
        await cdp.evaluate(`(${armFault.toString()})(${JSON.stringify(kind)},${budget})`);
        try {
          trace.raw = await frameTake(cdp, choice.motion, budget);
        } finally {
          trace.observed = await cdp.evaluate("window.e05GpuTrace.releaseFault()");
        }
        const raw = trace.raw;
        trace.data = inspectTake(raw, choice, active, budget);
        await allocation.flushThrough(raw.endEpochMs);
        trace.memory = applicationMemory(allocation.samples, raw.beginEpochMs, raw.endEpochMs, 3000);
        trace.utilization = utilization(allocation.samples, raw.beginEpochMs, raw.endEpochMs);
        checkFault(raw, trace.data, trace.observed, choice, kind, budget);
        row.passed = true;
      } catch (error) {
        row.failure = String(error.stack ?? error);
      } finally {
        await writeJson(row.file, trace);
        row.sha256 = createHash("sha256").update(JSON.stringify(trace, null, 2) + "\n").digest("hex");
        await writeJson("fault-progress.json", report);
        console.log(`[P03] ${id} ${row.passed ? "ok" : row.failure}`);
      }
    }
  }
  report.passed = report.cases.every(row => row.passed);
  await writeJson("fault-progress.json", report);
  return report;
}
