export type PerformanceTier = "auto" | "high" | "eco";

// Auto keeps the qualified baseline until representative iGPU replays exist.
const high = {
  eco: false, maxDpr: 2, runtimeBytes: 1024 ** 3, power: "high-performance",
  drape: 2048, idlePixels: 2_500_000, motionPixels: 2_500_000,
  rungs: [96, 160, 256], timeout: 0,
} as const;
// Admission estimate for editor surfaces, separate from the runtime's own
// validation. Leave room for two generations during resize / device recovery.
// The Solid 4K reference costs ~86 B/px before readback. Round up and add
// staging and CPU pick/scratch planes. A mip chain is bounded by 4/3 of base.
export const ecoFrameBudget = {
  limit: 384 * 1024 ** 2,
  fixedReserve: 64 * 1024 ** 2,
  textureReserve: Math.ceil(4 * 1024 ** 2 * 4 * 4 / 3),
  bytesPerPixel: 96 + 8 + 20,
  generations: 2,
} as const;

export function ecoFrameBytes(pixels: number) {
  const b = ecoFrameBudget;
  return b.fixedReserve + b.textureReserve + pixels * b.bytesPerPixel * b.generations;
}

export const ecoMaxPixels = Math.floor(
  (ecoFrameBudget.limit - ecoFrameBytes(0)) /
  (ecoFrameBudget.bytesPerPixel * ecoFrameBudget.generations),
);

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
