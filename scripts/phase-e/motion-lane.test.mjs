import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { replayAll, replayLane } from "./motion_replay.mjs";

const source = readFileSync(new URL("./e05_perf_a11y.mjs", import.meta.url), "utf8");

for (const mode of ["before", "after", "release"]) {
  test(`${mode} uses the collector's faults, controls and full interval trace on both renderers`, async () => {
    const js = execFileSync(process.env.PYTHON || (process.platform === "win32" ? "python" : "python3"),
      ["-B", fileURLToPath(new URL("./qi_extra_motion.py", import.meta.url)), mode], { encoding: "utf8" });
    execFileSync(process.execPath, ["--check", "--input-type=module"], { input: js });
    assert.equal(js.split("trace.queue = this;").length, 2);
    for (const renderer of ["webgpu", "compatibility"]) {
      for (const motion of mode === "release" ? ["pan", "fly"] : ["orbit", "pan", "fly"]) {
        const rows = await replayAll(js, { renderer, activeMotion: motion });
        for (const { stage, fault, correct, result, phases, files } of rows) {
          const label = [mode, renderer, motion, stage, fault].join(" ");
          assert.equal(result.error, undefined, label + ": " + result.error);
          assert.ok(correct, label);
          if (fault === "idle") continue;
          for (const [i, key] of ["warmup-replay-" + motion, "frame-replay-" + motion + "-1"].entries()) {
            const raw = files[key + ".json"];
            assert.deepEqual(Array.from(raw.moveTimes), phases[i].moves, label);
            assert.equal(raw.entries.length, raw.inputs, label);
            assert.equal(raw.contact.button, motion === "pan" ? 2 : 0);
            assert.equal(raw.contact.real, true);
            if (motion === "fly" && fault === "healthy") assert.ok(raw.keys.length >= 4);
            const evidence = i ? result.runs[0].evidence : result.preparationMotion.warmUp;
            assert.equal(evidence.framesStats.count, phases[i].frames.length + 1, label);
            assert.equal(evidence.movesStats.count, phases[i].moves.length + 1, label);
          }
        }
      }
      const { result } = await replayLane(js, { renderer, motion: "hover", fault: "healthy" });
      assert.equal(result.sufficient, true, result.error);
      assert.equal(result.observed.setup.elevation, "1234 m");
    }
  });
}

test("a missing independent endpoint invalidates even a smooth complete-looking drive", async () => {
  for (const stage of ["warm-up", "take"]) for (const stream of ["moves", "frames"]) {
    for (const edge of ["first", "last"]) {
      const fault = "missing " + edge + " " + stream;
      const { result } = await replayLane(source, { stage, fault });
      assert.equal(result.error, undefined);
      assert.equal(result.sufficient, false, fault);
      const evidence = stage === "warm-up" ? result.preparationMotion.warmUp : result.runs[0].evidence;
      assert.ok(evidence.reasons.includes("incomplete " + stream + " endpoints"));
    }
  }
});

test("incomplete or interrupted warm-ups retain all raw samples and withhold the lane", async () => {
  for (const fault of ["single input", "single frame", "other renderer", "missing submissions", "interrupted"]) {
    const { result, phases, files } = await replayLane(source, { stage: "warm-up", fault });
    const raw = files["warmup-replay-active.json"];
    assert.equal(result.error, undefined, fault);
    assert.equal(result.sufficient, false, fault);
    assert.ok(raw.evidence.reasons.length, fault);
    assert.equal(raw.moveTimes.length, phases[0].moves.length, fault);
    assert.equal(raw.entries.length, phases[0].moves.length, fault);
    assert.equal(raw.evidence.frames, phases[0].frames.length, fault);
    assert.equal(raw.evidence.framesStats.count, phases[0].frames.length + 1, fault);
  }
});

test("the queue delay stays visible even when the subsequent drive is smooth", async () => {
  const { result } = await replayLane(source, { stage: "take", fault: "healthy" });
  assert.equal(result.sufficient, true);
  assert.equal(result.preparationMotion.gpuSettled.waitMs, 8000);
  assert.equal(result.preparationMotion.gpuSettled.cold.withinLimit, false);
  assert.equal(result.preparationMotion.gpuSettled.warm.withinLimit, false);
  assert.equal(result.preparationMotion.warmUp.movesStats.worstMs, 10);
  assert.equal(result.preparationMotion.warmUp.framesStats.p99Ms, 10);
  assert.equal(result.runs[0].inputToSubmitted.p95Ms, 0);
  assert.equal(result.runs[0].unpaired, 0);
});

test("E05 rejects every injected stall in warm-up and takes and accepts the controls", async () => {
  for (const renderer of ["webgpu", "compatibility"]) {
    const decisions = await replayAll(source, { renderer });
    const wrong = decisions.filter(decision => !decision.correct)
      .map(({ stage, fault, result }) => `${renderer} ${stage}/${fault}: sufficient=${result.sufficient} ${result.error ?? ""}`);
    assert.deepEqual(wrong, []);
    assert.equal(decisions.length, 15);
  }
});

test("the visible terrain patch samples slopes below the horizon and rejects blank or flat frames", async () => {
  const { terrainClip, showsTerrain } = await import("./terrain_pixels.mjs");
  const clip = terrainClip({ x: 40, y: 80, width: 794, height: 794 });
  assert.deepEqual(clip, { x: 197, y: 397, width: 480, height: 280, scale: 1 });
  const small = terrainClip({ x: 10, y: 12, width: 241, height: 197 });
  assert.deepEqual(small, { x: 10, y: 12, width: 241, height: 197, scale: 1 });
  const view = { ...clip, data: Buffer.alloc(clip.width * clip.height * 3), channels: 3 };
  for (const renderer of ["webgpu", "compatibility"]) assert.equal(showsTerrain(view, renderer), false);
  for (let i = 0; i < view.data.length; i += 3) {
    // A flat gradient can have many pixel values but too few distinct shades.
    view.data.fill(i % 256, i, i + 3);
  }
  assert.equal(showsTerrain(view, "webgpu"), false);
  // Variation below the center of the canvas is needed on desaturated Swiss scenes.
  for (let i = 3 * clip.width * 180; i < view.data.length; i += 3) view.data[i + 1] = (i >> 7) % 256;
  assert.equal(showsTerrain(view, "webgpu"), true);
  // A low-chroma view may have 160 seven-bit shades but only 80 six-bit
  // groups. Small overlays or a smooth loading gradient are insufficient.
  for (const kind of ["slopes", "gradient", "label"]) {
    for (let y = 0; y < clip.height; y++) for (let x = 0; x < clip.width; x++) {
      const i = (y * clip.width + x) * 3;
      const v = kind === "slopes" || (kind === "label" && y < 16) ? x % 160 : Math.floor(x / 3);
      view.data[i] = v % 128 * 2;
      view.data[i + 1] = v < 128 ? 160 : 164;
      view.data[i + 2] = 160;
    }
    assert.equal(showsTerrain(view, "webgpu"), kind === "slopes", kind);
  }
});

test("E05 statistics include both take boundaries and the warm-up record", async () => {
  const decisions = await replayAll(source);
  const late = decisions.find(decision => decision.fault === "490 ms first").result;
  assert.equal(late.runs[0].stats.worstMs, 490);
  assert.equal(late.runs[0].stats.count, late.runs[0].frameCount + 1);
  const healthy = decisions.find(decision => decision.fault === "healthy").result;
  const warmUp = healthy.preparationMotion.warmUp;
  assert.equal(warmUp.sufficient, true);
  assert.ok(warmUp.moves > 200 && warmUp.frames > 200);
  assert.equal(warmUp.framesGaps.over500Ms, 0);
  const stalled = decisions.find(decision => decision.stage === "warm-up" && decision.fault === "mid-drive").result;
  assert.equal(stalled.preparationMotion.warmUp.framesGaps.over500Ms, 1);
  assert.equal(stalled.preparationMotion.warmUpSmooth, false);
});
