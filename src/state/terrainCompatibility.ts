import type { TerrainCompatibilityReason } from "../bridge/types";

export const terrainCompatibilityMessages = {
  multipleTerrains: {
    reason: "Multiple visible terrains",
    notice: "This project's multiple visible terrains open in three.js compatibility mode.",
  },
  terrainTransform: {
    reason: "Terrain transform",
    notice: "This project's rotated or non-uniformly scaled terrain opens in three.js compatibility mode.",
  },
} satisfies Record<TerrainCompatibilityReason, { reason: string; notice: string }>;
