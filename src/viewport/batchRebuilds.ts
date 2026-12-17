import * as THREE from "three";

// P02 requires 0 scene-batch rebuilds caused solely by an object entering or
// leaving the view frustum. Replacing the scatter batches rebuilds WebGPU
// pipelines, so authored draws stay resident across frustum crossings. These
// helpers classify each rebuild while frame tracing is on.

/** Why the object batches were replaced on one frame. */
export interface RebuildCauses {
  /** The objects, their imports, placement or display settings changed. */
  content: boolean;
  /** Camera-facing index sets changed (back-face selection, bulbs). */
  faces: boolean;
  /** Model-view rounded or rasterized thin primitives changed with the projection. */
  raster: boolean;
  /** The draw list changed: transparent depth order or an emptied draw. */
  order: boolean;
  /** The sun direction used by the batch palette changed. */
  sun: boolean;
}

const planes = new THREE.Frustum();
const matrix = new THREE.Matrix4();

/** IDs whose bounds intersect the frustum of a column-major view-projection matrix. */
export function frustumMembers(bounds: Iterable<readonly [string, THREE.Box3]>, viewProjection: ArrayLike<number>) {
  // forge3d-web projects into WebGPU clip space (depth 0..1), not three's WebGL default.
  planes.setFromProjectionMatrix(matrix.fromArray(Array.from(viewProjection)), THREE.WebGPUCoordinateSystem);
  const inside = new Set<string>();
  for (const [id, box] of bounds) if (!box.isEmpty() && planes.intersectsBox(box)) inside.add(id);
  return inside;
}

/** Objects that entered or left the frustum between two frames. */
export function frustumCrossings(previous: ReadonlySet<string> | undefined, next: ReadonlySet<string>) {
  if (!previous) return 0;
  let crossed = 0;
  for (const id of next) if (!previous.has(id)) crossed++;
  for (const id of previous) if (!next.has(id)) crossed++;
  return crossed;
}

/**
 * A rebuild counts as frustum-only when objects crossed the frustum on that
 * frame and nothing but the draw list changed. Transparent re-sorting during
 * a crossing is counted too, which makes the check stricter than the code.
 */
export function frustumOnlyRebuild(causes: RebuildCauses, crossed: number) {
  return crossed > 0 && !causes.content && !causes.faces && !causes.raster && !causes.sun;
}
