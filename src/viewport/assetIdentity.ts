import type { Asset } from "../bridge/types";

export interface ProjectScope {
  projectId: string | null;
  projectGeneration: number;
}

export interface AssetSource extends ProjectScope {
  assetId: string;
  path: string;
  assetRevision: string;
}

export function sameProject(a: ProjectScope, b: ProjectScope) {
  return a.projectId === b.projectId && a.projectGeneration === b.projectGeneration;
}

export function assetRevision(asset: Asset, generation = 0): string {
  return JSON.stringify([asset.id, asset.path, asset.byteSize, generation]);
}

export function assetSource(scope: ProjectScope, asset: Asset, revision: string): AssetSource {
  return { projectId: scope.projectId, projectGeneration: scope.projectGeneration,
    assetId: asset.id, path: asset.path, assetRevision: revision };
}

export function assetKey(source: AssetSource): string {
  return JSON.stringify([source.projectId, source.projectGeneration, source.assetRevision]);
}
