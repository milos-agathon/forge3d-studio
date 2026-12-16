import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { replayAll } from "./motion_replay.mjs";

const source = readFileSync(new URL("./e05_perf_a11y.mjs", import.meta.url), "utf8");

test("E05 rejects every injected stall in warm-up and takes and accepts the controls", async () => {
  for (const renderer of ["webgpu", "compatibility"]) {
    const decisions = await replayAll(source, { renderer });
    const wrong = decisions.filter(decision => !decision.correct)
      .map(({ stage, fault, result }) => `${renderer} ${stage}/${fault}: sufficient=${result.sufficient} ${result.error ?? ""}`);
    assert.deepEqual(wrong, []);
    assert.equal(decisions.length, 15);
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
