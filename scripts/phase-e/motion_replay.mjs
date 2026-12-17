/**
 * Replays a motion runner's real lane code against a simulated page, clock,
 * renderer and GPU queue, with faults injected into one phase. No Studio, GPU
 * or browser is involved: this tests the runner's decisions, not the app.
 *
 * The same harness runs the E05 runner and the generated paired and release
 * samplers, which share E05's lane code from `const startTrace =` up to
 * `async function measurePerformance(`.
 */
import assert from "node:assert/strict";
import * as vm from "node:vm";
import * as stats from "./stats.mjs";

export const faults = ["second callback", "mid-drive", "late first frame", "truncated tail", "zero frames", "empty"];
export const controls = ["healthy", "idle", "490 ms first"];
const tracePrefix = "forge3d:viewport:";
const tickMs = 10;
const queueWaitMs = 8000;

export function laneBody(source) {
  const begin = source.indexOf("const startTrace =");
  const end = source.indexOf("async function measurePerformance(");
  assert.ok(begin > 0 && end > begin, "Runner source has no motion lane");
  return source.slice(begin, end);
}

/**
 * Run one lane of `source` with `fault` injected into `stage` ("warm-up" or
 * "take"). `motion` is the lane's motion name: "active" for E05, "orbit",
 * "pan" or "fly" for the generated samplers, or "idle".
 */
export async function replayLane(source, { stage, fault, motion = "active", renderer = "webgpu", runSeconds = 3, warnings = [] }) {
  let now = 0, marks = [], callback = 0, drive = -1, begin = 0, flyPressed = false;
  const phases = [], files = {};
  const listeners = {};
  const trace = { events: [], assets: [], queueHook: true, submissions: null,
    queue: { async onSubmittedWorkDone() { now += queueWaitMs; } } };
  const surface = {
    width: 794, height: 794,
    getBoundingClientRect: () => ({ left: 0, top: 0, x: 0, y: 0, width: 794, height: 794 }),
    dispatchEvent() {
      const phase = phases[drive], t = now - begin;
      phase.moves.push(t);
      const injected = stage === phase.stage;
      if (injected && (fault === "zero frames" || fault === "single frame" && phase.frames.length ||
        fault === "late first frame" && t < 810 ||
        fault === "truncated tail" && t > phase.durationMs - 810 ||
        fault === "490 ms first" && t < 490)) return true;
      phase.frames.push(t);
      for (const kind of ["wake", "navigation", `frame:${renderer}`]) marks.push({ name: tracePrefix + kind, startTime: now });
      // Compatibility draws on the CPU, so its lanes must show no GPU submission.
      if (renderer === "webgpu" && !(injected && fault === "missing submissions")) trace.submissions?.push(now);
      if (injected && fault === "other renderer" && phase.frames.length === 2) {
        marks.push({ name: tracePrefix + "frame:wrong", startTime: now });
      }
      if (injected && fault === "interrupted" && phase.frames.length === 2) {
        trace.events.push({ kind: "blur", focused: false, visible: true, at: now });
      }
      return true;
    },
  };
  const flyButton = {
    getAttribute: () => String(flyPressed),
    click() { flyPressed = !flyPressed; },
  };
  const document = {
    hidden: false,
    hasFocus: () => true,
    addEventListener(name, fn) { listeners[name] = fn; },
    querySelector(selector) {
      if (selector === "canvas" || selector.includes("canvas")) return surface;
      if (selector.includes("Fly camera")) return flyButton;
      if (selector.includes("status-engine")) return {};
      if (selector.includes("viewport-readout")) return { textContent: "1234 m" };
      return null;
    },
  };
  class EventStub { constructor(type, init = {}) { Object.assign(this, init, { type }); } }
  const page = vm.createContext({
    performance: {
      timeOrigin: 0, now: () => now,
      getEntriesByType: () => marks,
      clearMarks: name => { marks = marks.filter(mark => mark.name !== name); },
    },
    window: { e05GpuTrace: trace, dispatchEvent: () => true },
    document, PointerEvent: EventStub, KeyboardEvent: EventStub,
    requestAnimationFrame(fn) {
      callback++;
      const phase = phases[drive];
      const injected = phase && stage === phase.stage;
      now += injected && (fault === "second callback" && callback === 2 || fault === "mid-drive" && callback === 100) ? 1000 + tickMs
        : injected && (fault === "empty" && callback === 1 || fault === "single input" && callback === 2)
          ? phase.durationMs + tickMs : tickMs;
      queueMicrotask(fn);
    },
    Math, Error, Promise, JSON, Number, Boolean, String, Object, Array, queueMicrotask,
  });
  const cdp = {
    async send(method, params) {
      if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
        listeners.pointerdown?.({ pointerId: 1, pointerType: "mouse", button: params.button === "right" ? 2 : 0, isTrusted: true });
        begin = now; callback = 0; drive++;
        const warmUp = phases.length === 0;
        phases.push({ stage: warmUp ? "warm-up" : "take", durationMs: warmUp ? 2500 : runSeconds * 1000, moves: [], frames: [] });
      }
      return {};
    },
    async evaluate(expression) {
      const sample = await vm.runInContext(expression, page);
      // Remove an independently observed endpoint during transport. Retain
      // the full raw arrays so accidental acceptance cannot hide behind a gap.
      const lost = /^missing (first|last) (moves|frames)$/.exec(fault);
      if (lost && phases[drive]?.stage === stage && sample?.endpoints) {
        sample.endpoints[lost[2]][lost[1]] = null;
      }
      return sample;
    },
  };
  const until = async (client, expression) => {
    for (let i = 0; i < 100; i++) {
      if (await client.evaluate(expression)) return;
      now += 100;
    }
    throw Error(`Timed out waiting for ${expression}`);
  };
  const lane = vm.runInNewContext(`${laneBody(source)}\nmotionLane`, {
    ...stats, assert, until, tracePrefix, canvas: "document.querySelector('canvas')",
    openPreset: async () => ({}), writeJson: async (name, data) => { files[name] = data; }, nvidiaState: () => [],
    delay: async ms => { now += ms; }, runSeconds, runsPerLane: 1, fullSample: false,
    supportScope: { sampling: { maximumAllocationSampleGapMs: 3000, interruptionLimitPerLane: 3 }, ceilings: {} },
    console: { warn: message => warnings.push(message), log() {} },
    Math, Error, Promise, JSON, Number, Boolean, String, Object, Array, Set,
  });
  const spec = { id: `replay-${motion}`, scene: "replay", renderer, motion, tier: "eco" };
  let result;
  try {
    result = await lane({ cdp }, spec, "replay", { samples: [] }, false);
  } catch (error) {
    result = { sufficient: false, error: String(error.message ?? error) };
  }
  return { stage, fault, motion, phases, result, files };
}

/** Faults must be rejected, controls accepted. */
export function expectedSufficient(fault) {
  return controls.includes(fault);
}

/** Every fault in each active phase plus the controls, as one list of decisions. */
export async function replayAll(source, { activeMotion = "active", idleMotion = "idle", renderer = "webgpu", runSeconds = 3 } = {}) {
  const decisions = [];
  for (const stage of ["warm-up", "take"]) {
    for (const fault of faults) decisions.push(await replayLane(source, { stage, fault, motion: activeMotion, renderer, runSeconds }));
  }
  decisions.push(await replayLane(source, { stage: "take", fault: "healthy", motion: activeMotion, renderer, runSeconds }));
  decisions.push(await replayLane(source, { stage: "take", fault: "490 ms first", motion: activeMotion, renderer, runSeconds }));
  decisions.push(await replayLane(source, { stage: "take", fault: "idle", motion: idleMotion, renderer, runSeconds }));
  return decisions.map(decision => ({
    ...decision,
    expected: expectedSufficient(decision.fault),
    correct: expectedSufficient(decision.fault) === decision.result.sufficient,
  }));
}
