import assert from "node:assert/strict";
import test from "node:test";
import { initialTier, resolveBudget, ecoMaxPixels, ecoFrameBytes } from "./performanceProfile.ts";
import * as policy from "./performanceProfile.ts";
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

test("profile disclosure distinguishes manual preferences, caps and the resolved preview", () => {
  for (const requested of ["eco", "high", "auto"]) {
    const eco = requested === "eco";
    const profile = policy.previewProfile(requested, 96);
    assert.deepEqual(profile, {
      requested, effective: eco ? "eco" : "high", reason: requested === "auto" ? "pending" : "manual",
      requestedGrid: 96, localGrid: eco ? 64 : 96, gridLimit: eco ? 64 : 256,
      maxDpr: eco ? 1 : 2, runtimeMiB: eco ? 384 : 1024,
      adapter: eco ? "low-power" : "high-performance", remote: eco ? [64,96,160] : [96,160,256],
      drape: eco ? 1024 : 2048, moving: eco ? 180000 : 2500000, idle: eco ? 640000 : 2500000,
      timeoutSeconds: eco ? 30 : 0, cacheEntries: eco ? 1 : 4, cacheMiB: eco ? 32 : 256,
    });
    assert.equal(policy.previewProfile(requested, 32).localGrid,32);
    assert.equal(policy.previewProfile(requested, 512).localGrid,eco ? 64 : 256);
  }
});

test("restart restores the grid preference independently of automatic or manual mode", () => {
  const saved = new Map(), previous = Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  try {
    Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{
      getItem: key => saved.get(key) ?? null,
      setItem: (key,value) => saved.set(key,value),
    }});
    for (const requested of ["eco","auto","high","nonsense"]) {
      policy.saveTier(requested);
      policy.savePreviewGrid(352);
      assert.equal(initialTier(),requested === "nonsense" ? "auto" : requested);
      assert.equal(policy.initialPreviewGrid(),352);
      assert.equal(policy.previewProfile(initialTier(),policy.initialPreviewGrid()).localGrid,requested === "eco" ? 64 : 256);
    }
    for (const bad of [0,33,Infinity,545,NaN]) {
      saved.set("studio.performance.grid",String(bad));
      assert.equal(policy.initialPreviewGrid(),96);
    }
    Object.defineProperty(globalThis,"localStorage",{configurable:true,get(){throw new Error("storage denied")}});
    policy.savePreviewGrid(192);
    policy.saveTier("eco");
    assert.equal(initialTier(),"auto");
    assert.equal(policy.initialPreviewGrid(),96);
  } finally {
    if (previous) Object.defineProperty(globalThis,"localStorage",previous);
    else delete globalThis.localStorage;
  }
});
test("unqualified signals cannot enable automatic resolution", () => {
  for (const signals of [undefined,{}, {deviceMemory:2}, {isFallbackAdapter:true},
    {engine:"software", viewport:"dedicated"}, {pressure:[1,1,1,0,0]}]) {
    assert.equal(resolveBudget("auto",signals),resolveBudget("high"));
    assert.equal(resolveBudget("eco",signals).eco,true);
  }
});

test("effective grid never exceeds the native sampler even for legacy 512 preferences", async () => {
  const { boundedTerrainResolution } = await import("../viewport/viewportState.ts");
  for (const tier of ["high", "auto", "eco"]) {
    const profile = policy.previewProfile(tier,512);
    assert.equal(profile.requestedGrid,512);
    assert.equal(profile.gridLimit,tier === "eco" ? 64 : boundedTerrainResolution(512));
    assert.equal(profile.localGrid,profile.gridLimit);
  }
});

test("a transient launcher can cancel the automatic probe before it starts", () => {
  assert.ok(policy.engineProbeDelay(false, false) > 0);
  assert.equal(policy.engineProbeDelay(false, true, true), 0);
});

test("Eco protects starter selection for the same interval as project loading", () => {
  assert.equal(policy.engineProbeDelay(true, false), 30_000);
  assert.equal(policy.engineProbeDelay(true, true), 30_000);
});

test("opening a project from the High launcher restarts the delay", () => {
  assert.equal(policy.engineProbeDelay(false, true, false), 5_000);
});
