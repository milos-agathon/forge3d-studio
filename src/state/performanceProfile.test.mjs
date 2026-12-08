import assert from "node:assert/strict";
import test from "node:test";
import { initialTier, resolveBudget, ecoMaxPixels, ecoFrameBytes } from "./performanceProfile.ts";
test("Auto and unknown preferences keep the qualified baseline", () => {
  assert.equal(initialTier(), "auto");
  assert.equal(resolveBudget("auto"), resolveBudget("high"));
  assert.equal(resolveBudget("high").motionPixels, 2_500_000);
});
test("Eco bounds both drapes and CPU presentation", () => {
  const budget = resolveBudget("eco");
  assert.equal(budget.maxDpr, 1);
  assert.equal(budget.drape, 1024);
  assert.deepEqual(budget.rungs, [64, 96, 160]);
  assert.ok(budget.motionPixels < budget.idlePixels);
});

test("Eco reserves both generations, scratch and texture headroom before allocating", () => {
  const cap = resolveBudget("eco").runtimeBytes;
  assert.ok(ecoMaxPixels >= resolveBudget("eco").idlePixels);
  assert.ok(ecoFrameBytes(ecoMaxPixels) <= cap);
  assert.ok(ecoFrameBytes(ecoMaxPixels+1) > cap);
  assert.ok(ecoFrameBytes(3840*2160) > cap);
});
