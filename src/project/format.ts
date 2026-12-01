import type { RasterLayerMetadata } from "../core/RasterStore.js";
import type { CadSessionSnapshotV1, SceneSnapshotV1 } from "../core/types.js";

export type CadSessionSnapshotWithRastersV1 = CadSessionSnapshotV1 & {
  rasters?: RasterLayerMetadata[];
};

export type CadProjectFileV1 = {
  format: "cad-mcp-project";
  formatVersion: 1;
  savedAt: string;
  snapshot: SceneSnapshotV1 | CadSessionSnapshotWithRastersV1;
};
