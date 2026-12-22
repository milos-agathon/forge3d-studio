/** P03: independent, deterministic full-duration fault corpus. No GPU or app. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { replayLane, faults, controls } from "./motion_replay.mjs";

const [directory, python = "python"] = process.argv.slice(2);
assert.ok(directory, "Usage: node scripts/phase-e/replay_motion_matrix.mjs <new-output> [python]");
const out = resolve(directory);
await mkdir(out);
const digest = value => createHash("sha256").update(value).digest("hex");
const sourceFile = name => fileURLToPath(new URL(name, import.meta.url));
const generator = sourceFile("./qi_extra_motion.py");
const modeMotions = { e05: ["active"], before: ["orbit", "pan", "fly"], after: ["orbit", "pan", "fly"], release: ["pan", "fly"] };
const protocol = {
  generatedUtc: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch,
  simulated: true, intervalMs: 10, gpuWaitMs: 8000, runSeconds: 30, preparationMs: 2500,
  sources: {}, runners: {}, results: [],
};
for (const file of ["e05_perf_a11y.mjs", "qi_extra_motion.py", "motion_replay.mjs", "stats.mjs",
                    "replay_motion_matrix.mjs", "live_motion_faults.mjs"]) {
  protocol.sources[file] = digest(await readFile(sourceFile(file)));
}

function inventory(decision, renderer) {
  const traces = Object.entries(decision.files).filter(([key]) => /^(warmup|frame|interrupted)-/.test(key));
  const result = { actual: traces.length, expected: decision.phases.length, moveCount: 0, frameCount: 0 };
  if (decision.motion === "idle") {
    assert.equal(traces.length, 1);
    result.expected = 1;
    return result;
  }
  assert.equal(traces.length, decision.phases.length);
  for (const [index, [, trace]] of traces.entries()) {
    const input = decision.phases[index];
    const frames = Array.from(trace.marks).filter(m => m.kind === "frame:" + renderer).map(m => m.atMs);
    assert.deepEqual(frames, input.frames);
    assert.deepEqual(Array.from(trace.moveTimes), input.moves);
    assert.equal(trace.inputs, input.moves.length);
    assert.equal(trace.entries.length, input.moves.length);
    result.moveCount += input.moves.length;
    result.frameCount += frames.length;
  }
  return result;
}

let failed = 0;
for (const [mode, motions] of Object.entries(modeMotions)) {
  const source = mode === "e05" ? await readFile(sourceFile("./e05_perf_a11y.mjs"), "utf8")
    : execFileSync(python, ["-B", generator, mode], { encoding: "utf8" });
  const path = join(out, mode + ".mjs");
  await writeFile(path, source, { flag: "wx" });
  execFileSync(process.execPath, ["--check", path]);
  assert.equal(source.split("trace.queue = this;").length, 2);
  protocol.runners[mode] = { sha256: digest(source), motions };
  for (const renderer of ["webgpu", "compatibility"]) for (const motion of motions) {
    const key = [mode, renderer, motion].join("-");
    const rows = [];
    for (const stage of ["warm-up", "take"]) {
      for (const fault of [...faults, "single input", "single frame", "other renderer", "interrupted",
        "missing first moves", "missing last moves", "missing first frames", "missing last frames",
        ...(renderer === "webgpu" ? ["missing submissions"] : [])]) rows.push({ stage, fault, motion });
    }
    for (const fault of controls) rows.push({ stage: "take", fault, motion: fault === "idle" ? "idle" : motion });
    for (const [index, injection] of rows.entries()) {
      const expected = controls.includes(injection.fault);
      const decision = await replayLane(source, { ...injection, renderer, runSeconds: protocol.runSeconds });
      const { result } = decision;
      const trace = key + "-" + String(index + 1).padStart(2, "0") + ".json.gz";
      const bytes = gzipSync(JSON.stringify(decision), { level: 1 });
      await writeFile(join(out, trace), bytes, { flag: "wx" });
      const receipt = { mode, renderer, lane: motion, ...injection, expected, actual: result.sufficient, trace, sha256: digest(bytes) };
      try {
        assert.equal(result.error, undefined);
        receipt.samples = inventory(decision, renderer);
        assert.equal(result.sufficient, expected);
        if (injection.fault === "490 ms first") assert.equal(result.runs[0].stats.worstMs, 490);
        if (renderer === "webgpu") {
          const wait = result.preparationMotion.gpuSettled;
          assert.equal(wait.waitMs, protocol.gpuWaitMs);
          assert.equal(wait.cold.withinLimit || wait.warm.withinLimit, false);
        }
        receipt.passed = true;
      } catch (error) {
        failed++;
        receipt.passed = false;
        receipt.reason = String(error).slice(0, 300);
      }
      protocol.results.push(receipt);
    }
    console.log(key, rows.length, "cases, cumulative failures", failed);
  }
}
const count = f => protocol.results.filter(f).length;
const faults4 = faults.slice(0, 4);
protocol.summary = {
  total: protocol.results.length, passed: count(r => r.passed), failed, skipped: 0,
  injectedStalls: count(r => faults4.includes(r.fault)), detected: count(r => faults4.includes(r.fault) && !r.actual && r.passed),
  controls: count(r => r.expected), falsePositives: count(r => r.expected && !r.actual),
  emptyDrives: count(r => ["empty", "zero frames"].includes(r.fault)),
  acceptedEmpty: count(r => ["empty", "zero frames"].includes(r.fault) && r.actual),
  samplesVerified: count(r => r.samples && r.samples.actual === r.samples.expected),
};
await writeFile(join(out, "replay.json"), JSON.stringify(protocol, null, 2) + "\n", { flag: "wx" });
console.log(protocol.summary);
process.exitCode = failed ? 1 : 0;
