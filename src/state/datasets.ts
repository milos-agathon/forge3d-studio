import type { DatasetInfo } from "../bridge/types";

/**
 * The engine's dataset registry, as the import sites see it.
 *
 * The registry is the engine's own (`forge3d.datasets`): a name, a kind and
 * a file. Resolving a name to a local path is the shell's `dataset_path`
 * command — the engine fetches it (hash-verified) and caches it under
 * `~/.forge3d/datasets`; nothing is downloaded until the user picks one.
 */
export type DatasetKind = "dem" | "vector" | "overlay" | "buildings";

/**
 * The registry kinds each import site can open.
 *
 * The registry files building footprints under `geojson`. Its `cityjson`
 * entries stay out: the engine does not read their geometry, so the layer
 * would fail the still.
 */
const REGISTRY_KINDS: Record<DatasetKind, string[]> = {
  dem: ["dem"],
  vector: ["vector"],
  overlay: ["overlay"],
  buildings: ["geojson"],
};

/** The registry entries of one kind, in the registry's own order. */
export function datasetEntries(
  datasets: DatasetInfo[] | null | undefined,
  kind: DatasetKind,
): DatasetInfo[] {
  const kinds = REGISTRY_KINDS[kind];
  return (datasets ?? []).filter((entry) => kinds.includes(entry.kind ?? ""));
}

/**
 * The kinds the import sites can open, and what each one is for.
 *
 * `overlay` is the engine's name for a raster drape (the Swiss land cover);
 * `vector` covers the two GeoPackage vector datasets; `dem` the heightmaps.
 */
export const DATASET_KINDS: Record<DatasetKind, string> = {
  dem: "Terrain DEM",
  vector: "Vector layer",
  overlay: "Raster overlay",
  buildings: "Building footprints",
};

// Listing the registry can start a native engine probe that an Eco starter
// must wait for. Let the local choices paint before committing to that work.
export function scheduleGallery(load: () => void, frame = requestAnimationFrame, cancel = cancelAnimationFrame) {
  let pending = frame(() => { pending = frame(load); });
  return () => cancel(pending);
}
