import type { Asset, TerrainPreview } from "../bridge/types";
import { isRemoteDemPath } from "../state/terrainLadder.ts";
import { sameProject, type ProjectScope } from "./assetIdentity.ts";
import { neighbourTerrainGrids, type TerrainPreviewRequest, type ViewportFrame } from "./viewportState.ts";

/** Neighbouring grids are sampled after the first interactions settle. */
const TERRAIN_PREFETCH_DELAY_MS = 2500;

export function terrainSampleKey(frame: ProjectScope, objectId: string, revision: string) {
  return JSON.stringify([frame.projectId, frame.projectGeneration, objectId, revision]);
}

type Source = { worldSpanXz: [number, number] | null; worldOriginXz: [number, number] | null };
type ReadTerrain = (key: string, asset: Asset, source: Source, resolution: number, current: () => boolean,
  limit: number) => Promise<TerrainPreview>;

const reduced = (frame: ViewportFrame | undefined, id: string) => {
  const shown = frame?.terrains.get(id);
  return !!shown?.admission && shown.preview.resolution < shown.admission.requestedResolution;
};

/** Sample a local DEM's neighbouring slider steps one at a time while idle. */
export function createTerrainPrefetch(current: () => ViewportFrame | undefined, ecoTier: () => boolean,
  previews: ReadonlyMap<string, unknown>, readTerrain: ReadTerrain) {
  // One schedule per terrain. A new start for that terrain replaces its old one.
  const prefetching = new Map<string, number>();
  let prefetchTickets = 0;
  return (request: TerrainPreviewRequest, asset: Asset, source: Source, limit = 256,
    desired: () => number | undefined) => {
    const { resolution } = request;
    const ticket = ++prefetchTickets;
    prefetching.set(request.objectId, ticket);
    const eco = ecoTier();
    const grids = isRemoteDemPath(asset.path) ? [] : neighbourTerrainGrids(resolution, limit, eco);
    if (!grids.length) return;
    const key = terrainSampleKey(request, request.objectId, request.terrainRevision);
    // A held sample stays valid while the terrain is unchanged: an edit may already be waiting on it.
    const same = () => {
      const frame = current();
      return !!frame && sameProject(frame, request) &&
        frame.objects.some(object => object.id === request.objectId && object.terrainRevision === request.terrainRevision);
    };
    // Start the next grid only while the terrain is shown at the same resolution and
    // tier, and no foreground request for it runs: speculation never competes with it.
    const wanted = () => prefetching.get(request.objectId) === ticket && same() &&
      current()?.objects.some(object => object.id === request.objectId && object.visible) &&
      ecoTier() === eco && desired() === resolution && !previews.has(request.objectId) &&
      // No speculation above a grid the GPU had to reduce under memory pressure.
      !reduced(current(), request.objectId);
    const next = () => {
      const grid = grids.shift();
      if (grid === undefined || !wanted()) return;
      const idle = window.requestIdleCallback ?? ((run: () => void) => window.setTimeout(run, 0));
      idle(() => {
        if (!wanted()) return;
        readTerrain(key, asset, source, grid, same, limit).then(next, () => undefined);
      }, { timeout: 4000 });
    };
    window.setTimeout(next, TERRAIN_PREFETCH_DELAY_MS);
  };
}
