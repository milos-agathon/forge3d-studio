export type PerformanceTier = "auto" | "high" | "eco";

// Auto keeps the qualified baseline until representative iGPU replays exist.
const high = {
  eco: false, maxDpr: 2, runtimeBytes: 1024 ** 3, power: "high-performance",
  drape: 2048, idlePixels: 2_500_000, motionPixels: 2_500_000,
  rungs: [96, 160, 256], timeout: 0,
} as const;
import { ecoFrameBudget } from "../viewport/frameMemory.ts";
export { ecoFrameBudget, ecoFrameBytes, ecoMaxPixels } from "../viewport/frameMemory.ts";

const eco = {
  eco: true, maxDpr: 1, runtimeBytes: ecoFrameBudget.limit, power: "low-power",
  drape: 1024, idlePixels: 640_000, motionPixels: 180_000,
  rungs: [64, 96, 160], timeout: 30_000,
} as const;
export type Budget = typeof eco | typeof high;

export function resolveBudget(tier: PerformanceTier): Budget {
  return tier === "eco" ? eco : high;
}

export function initialTier(): PerformanceTier {
  try {
    const tier = localStorage.getItem("studio.performance.tier");
    if (tier === "eco" || tier === "high") return tier;
  } catch { /* Storage is optional. */ }
  return "auto";
}

export function saveTier(tier: PerformanceTier) {
  try { localStorage.setItem("studio.performance.tier", tier); } catch { /* Session only. */ }
}

function validGrid(grid: number) {
  return Number.isInteger(grid) && grid >= 32 && grid <= 512 && grid % 32 === 0;
}

export function initialPreviewGrid() {
  try {
    const saved = Number(localStorage.getItem("studio.performance.grid"));
    if (validGrid(saved)) return saved;
  } catch { /* Storage is optional. */ }
  return 96;
}

export function savePreviewGrid(grid: number) {
  if (!validGrid(grid)) return;
  try { localStorage.setItem("studio.performance.grid", String(grid)); } catch { /* Session only. */ }
}

/** This projection drives both rendering and disclosure. Tier changes never
 * write the preview preference or any project/export field. */
export function previewProfile(requested: PerformanceTier, requestedGrid: number) {
  const b = resolveBudget(requested);
  // Both native samplers reject grids above 256. Older sliders accepted 512.
  const gridLimit = b.eco ? 64 : 256;
  return {
    requested, effective: b.eco ? "eco" : "high", reason: requested === "auto" ? "pending" : "manual",
    requestedGrid, localGrid: Math.min(validGrid(requestedGrid) ? requestedGrid : 96, gridLimit), gridLimit,
    maxDpr: b.maxDpr, runtimeMiB: b.runtimeBytes / 1024 ** 2, adapter: b.power,
    remote: b.rungs, drape: b.drape, moving: b.motionPixels, idle: b.idlePixels,
    timeoutSeconds: b.timeout / 1000, cacheEntries: b.eco ? 1 : 4, cacheMiB: b.eco ? 32 : 256,
  } as const;
}

export function engineProbeDelay(eco: boolean, hasProject: boolean, restored = false) {
  // Starting a native probe is irreversible across document reloads. Let a
  // transient launcher cancel its timer. Eco also waits for a running probe
  // before opening a starter, so protect the entire early selection period.
  return eco ? 30_000 : hasProject && restored ? 0 : 5_000;
}
