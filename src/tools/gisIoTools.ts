import { readFile, writeFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity2D, GeoReferenceMetadata, NewEntity2D } from "../core/types.js";
import { parseCsvPointsWithStats } from "../parsers/CsvParser.js";
import {
  exportEntitiesToGeoJsonWithReport,
  parseGeoJsonToEntities,
} from "../parsers/GeoJsonParser.js";
import {
  exportEntitiesToShapefileZip,
  parseShapefileToEntities,
} from "../parsers/ShapefileParser.js";
import type { CadSession } from "../session/index.js";
import { transformBetweenLocalAndWorld } from "../utils/crs.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { normalizeLengthUnit, toMillimetres, type LengthUnit } from "./units.js";
import { mcpJson } from "./mcpJson.js";

async function loadInput(args: {
  content?: string;
  path?: string;
  encoding?: "utf8" | "base64";
}): Promise<string> {
  if (args.path) {
    return readFile(args.path, "utf8");
  }
  if (!args.content) {
    throw new Error("Either path or content is required");
  }
  if (args.encoding === "base64") {
    return Buffer.from(args.content, "base64").toString("utf8");
  }
  return args.content;
}

function encodeOutput(
  text: string,
  path?: string,
): Promise<{ content: string; base64: string; path?: string }> {
  const base64 = Buffer.from(text, "utf8").toString("base64");
  if (!path) {
    return Promise.resolve({ content: text, base64 });
  }
  return writeFile(path, text, "utf8").then(() => ({ content: text, base64, path }));
}

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function ensureLayer(session: CadSession, layer?: string): string | undefined {
  if (!layer || layer === "") {
    return undefined;
  }
  if (!session.sceneGraph.getLayers().has(layer)) {
    session.sceneGraph.createLayer(layer, {});
  }
  return layer;
}

function validateImportBatch(
  session: CadSession,
  entities: readonly NewEntity2D[],
): void {
  const seenIds = new Set<string>();
  const layers = session.sceneGraph.getLayers();

  for (const entity of entities) {
    if (entity.id !== undefined) {
      if (seenIds.has(entity.id)) {
        throw new Error(`Duplicate entity ID in import batch: "${entity.id}"`);
      }
      if (session.sceneGraph.getEntity(entity.id)) {
        throw new Error(`Entity "${entity.id}" already exists`);
      }
      seenIds.add(entity.id);
    }
    const targetLayer = entity.layer && entity.layer !== "" ? entity.layer : "0";
    const existingLayer = layers.get(targetLayer);
    if (existingLayer?.locked) {
      throw new Error(`Layer "${targetLayer}" is locked`);
    }
  }
}

function scaleImportedEntity(
  entity: NewEntity2D,
  unit: LengthUnit,
  explicitUnit: boolean,
  overrideLayer?: string,
): NewEntity2D {
  const resolvedLayer =
    overrideLayer && overrideLayer !== "" ? overrideLayer : entity.layer;
  const props = entity.properties ? { ...entity.properties } : {};
  if (Array.isArray(props.holes)) {
    props.holes = (props.holes as unknown[]).map((hole) =>
      Array.isArray(hole)
        ? (hole as number[]).map((v) => toMillimetres(v, unit))
        : hole,
    );
  }
  if (explicitUnit) {
    props.sourceUnit = unit;
  }
  return {
    ...entity,
    layer: resolvedLayer,
    coords: entity.coords.map((value) => toMillimetres(value, unit)),
    properties: props,
  };
}

function hasNonDefaultGeoTransform(georef: GeoReferenceMetadata): boolean {
  const scale = georef.drawingScale ?? 1;
  const originX = georef.origin?.x ?? 0;
  const originY = georef.origin?.y ?? 0;
  return scale !== 1 || originX !== 0 || originY !== 0;
}

function transformFlatCoordsLocalToWorld(
  coords: readonly number[],
  georef: GeoReferenceMetadata,
): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < coords.length; i += 2) {
    const pt = transformBetweenLocalAndWorld(
      { x: coords[i], y: coords[i + 1] },
      georef,
      "local_to_world",
    );
    out.push(pt.x, pt.y);
  }
  return out;
}

function transformEntityLocalToWorld(
  entity: Entity2D,
  georef: GeoReferenceMetadata,
): Entity2D {
  switch (entity.type) {
    case "point":
    case "line":
    case "polyline":
      return {
        ...entity,
        coords: transformFlatCoordsLocalToWorld(entity.coords, georef),
      };
    case "polygon": {
      const nextProps = entity.properties ? { ...entity.properties } : undefined;
      if (nextProps && Array.isArray(nextProps.holes)) {
        nextProps.holes = (nextProps.holes as unknown[]).map((hole) =>
          Array.isArray(hole)
            ? transformFlatCoordsLocalToWorld(hole as number[], georef)
            : hole,
        );
      }
      return {
        ...entity,
        coords: transformFlatCoordsLocalToWorld(entity.coords, georef),
        properties: nextProps,
      };
    }
    case "rectangle": {
      const [x = 0, y = 0, width = 0, height = 0] = entity.coords;
      const scale = georef.drawingScale ?? 1;
      const originPt = transformBetweenLocalAndWorld(
        { x, y },
        georef,
        "local_to_world",
      );
      return {
        ...entity,
        coords: [originPt.x, originPt.y, width * scale, height * scale],
      };
    }
    default:
      return entity;
  }
}

function commitImportBatch(
  session: CadSession,
  entities: readonly NewEntity2D[],
): string[] {
  validateImportBatch(session, entities);
  for (const entity of entities) {
    ensureLayer(session, entity.layer);
  }
  return entities.map((entity) => session.sceneGraph.addEntity(entity));
}

export const GIS_IO_TOOL_NAMES = [
  "import_csv_points",
  "import_geojson",
  "export_geojson",
  "import_shapefile",
  "export_shapefile",
] as const;

export function registerGisIoTools(
  server: McpServer,
  session: CadSession,
): void {
  const inputSchema = {
    content: z.string().optional(),
    path: z.string().optional(),
    encoding: z.enum(["utf8", "base64"]).optional(),
  };

  server.registerTool(
    "import_csv_points",
    {
      description:
        "Import CSV rows into point entities for sampling points or monitoring wells while preserving tabular attributes.",
      inputSchema: {
        ...inputSchema,
        x_column: z.string().optional(),
        y_column: z.string().optional(),
        z_column: z.string().optional(),
        id_column: z.string().optional(),
        kind: z.string().optional(),
        layer: z.string().optional(),
        unit: z.enum(["mm", "cm", "m", "in", "inch", "ft"]).optional(),
      },
    },
    async (args) => {
      try {
        const text = await loadInput(args);
        const unit = normalizeLengthUnit(args.unit);
        const explicitUnit = args.unit !== undefined;
        const { entities: rawEntities, skipped } = parseCsvPointsWithStats(text, {
          xColumn: args.x_column,
          yColumn: args.y_column,
          zColumn: args.z_column,
          idColumn: args.id_column,
          kind: args.kind,
          layer: args.layer && args.layer !== "" ? args.layer : undefined,
        });
        const entities = rawEntities.map((entity) =>
          scaleImportedEntity(entity, unit, explicitUnit, args.layer),
        );
        const ids = commitImportBatch(session, entities);
        return mcpJson({
          success: true,
          entity_ids: ids,
          data: {
            imported: ids.length,
            skipped,
            kind: args.kind ?? "sampling_point",
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "import_geojson",
    {
      description:
        "Import GeoJSON FeatureCollection data into point, line, polyline, and polygon entities.",
      inputSchema: {
        ...inputSchema,
        layer: z.string().optional(),
        unit: z.enum(["mm", "cm", "m", "in", "inch", "ft"]).optional(),
      },
    },
    async (args) => {
      try {
        const text = await loadInput(args);
        const unit = normalizeLengthUnit(args.unit);
        const explicitUnit = args.unit !== undefined;
        const entities = parseGeoJsonToEntities(text).map((entity) =>
          scaleImportedEntity(entity, unit, explicitUnit, args.layer),
        );
        const ids = commitImportBatch(session, entities);
        return mcpJson({
          success: true,
          entity_ids: ids,
          data: { imported: ids.length },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "import_shapefile",
    {
      description:
        "Import ESRI Shapefile geometry and DBF attributes into point, line, polyline, and polygon entities.",
      inputSchema: {
        shp_path: z.string().min(1),
        dbf_path: z.string().optional(),
        layer: z.string().optional(),
        unit: z.enum(["mm", "cm", "m", "in", "inch", "ft"]).optional(),
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const explicitUnit = args.unit !== undefined;
        const parsed = await parseShapefileToEntities({
          shpPath: args.shp_path,
          dbfPath: args.dbf_path,
        });
        const entities = parsed.map((entity) =>
          scaleImportedEntity(entity, unit, explicitUnit, args.layer),
        );
        const ids = commitImportBatch(session, entities);
        return mcpJson({
          success: true,
          entity_ids: ids,
          data: { imported: ids.length },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "export_geojson",
    {
      description:
        "Export 2D entities to a GeoJSON FeatureCollection while preserving layer and properties metadata.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
        path: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const selected = args.entity_ids?.length ? new Set(args.entity_ids) : null;
        const entities = session.sceneGraph
          .listEntities()
          .filter((entity) => (selected ? selected.has(entity.id) : true))
          .filter(is2dEntity);
        const report = exportEntitiesToGeoJsonWithReport(entities);
        const text = JSON.stringify(report.featureCollection, null, 2);
        const out = await encodeOutput(text, args.path);
        return mcpJson({
          success: true,
          entity_ids: report.exportedIds,
          data: {
            ...out,
            exported_count: report.exportedIds.length,
            skipped_ids: report.skippedIds,
            skipped_count: report.skippedIds.length,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "export_shapefile",
    {
      description:
        "Export 2D entities as a zipped ESRI Shapefile package and optionally write it to disk.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
        path: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const selected = args.entity_ids?.length ? new Set(args.entity_ids) : null;
        const entities = session.sceneGraph
          .listEntities()
          .filter((entity) => (selected ? selected.has(entity.id) : true))
          .filter(is2dEntity);
        const georef = session.sceneGraph.getGeoReference();
        const exportEntities = hasNonDefaultGeoTransform(georef)
          ? entities.map((entity) => transformEntityLocalToWorld(entity, georef))
          : entities;
        const report = exportEntitiesToGeoJsonWithReport(exportEntities);
        const zipped = await exportEntitiesToShapefileZip(exportEntities, {
          crs: georef.crs,
        });
        if (args.path) {
          await writeFile(args.path, Buffer.from(zipped));
        }
        return mcpJson({
          success: true,
          entity_ids: report.exportedIds,
          data: {
            path: args.path,
            zip_base64: Buffer.from(zipped).toString("base64"),
            bytes: zipped.byteLength,
            skipped_ids: report.skippedIds,
            skipped_count: report.skippedIds.length,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
