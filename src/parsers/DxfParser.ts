import type { Entity2D, NewEntity2D } from "../core/types.js";
import { importDxfToSceneData } from "./dxfImport.js";
import { exportDxfSelection } from "./dxfWriter.js";

export type DxfMinimalParseResult = {
  layers: string[];
  entities: NewEntity2D[];
  error?: string;
  warnings?: string[];
  skippedTypes?: string[];
};

/**
 * Minimal DXF parse (no file I/O): geometry via `dxf-parser` and `importDxfToSceneData`.
 */
export function parseDxfMinimal(content: string): DxfMinimalParseResult {
  try {
    const result = importDxfToSceneData(content);
    const layers =
      result.layerNames.length > 0 ? result.layerNames : ["0"];
    return {
      layers,
      entities: result.newEntities,
      warnings: result.warnings,
      skippedTypes: result.skippedTypes,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      layers: ["0"],
      entities: [],
      error: msg || "DXF parse failed",
    };
  }
}

export type SceneSummary = Record<string, unknown>;

export function exportDxfFromEntities(entities: readonly Entity2D[]): string {
  return exportDxfSelection(entities).dxf;
}

export function exportDxfMinimal(_sceneSummary: SceneSummary): string {
  return exportDxfFromEntities([]);
}
