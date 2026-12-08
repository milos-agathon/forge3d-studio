// Resolve the authored sun direction in the shared viewport frame.
import * as THREE from "three";

import { localMatrix, objectParentWorld } from "./forge3dWebMapping.ts";
import type { ViewportObject } from "./viewportState";

type LightNode = Omit<ViewportObject, "terrainRevision">;

export function sceneSun(objects: readonly LightNode[]): LightingSun | null {
  const light = objects.find(o => o.visible && o.kind.type === "light" && o.kind.kind === "directional");
  if (light?.kind.type !== "light") return null;
  const world = localMatrix(light);
  if (light.parent) world.premultiply(objectParentWorld(light.parent, new Map(objects.map(object => [object.id, object]))).matrix);
  const direction = new THREE.Vector3(0,0,-1).transformDirection(world);
  if (!direction.lengthSq()) return null;
  return { direction: direction.toArray(),
    intensity: Math.max(0,light.kind.intensity), color: [...light.kind.color] };
}

export interface LightingSun {
  /** Unit direction the light travels, viewport frame (Y up, north at -Z). */
  direction: [number, number, number];
  /** Linear RGB radiance multiplier, exactly the project's value. */
  intensity: number;
  /** Linear RGB colour, exactly the project's value. */
  color: [number, number, number];
}
