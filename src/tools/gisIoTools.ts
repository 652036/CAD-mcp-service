import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity2D, GeoReferenceMetadata, NewEntity2D } from "../core/types.js";
import { parseCsvPointsWithStats } from "../parsers/CsvParser.js";
import { exportEntitiesToGeoJsonWithReport, parseGeoJsonToEntities } from "../parsers/GeoJsonParser.js";
import { exportEntitiesToShapefileZipWithReport, parseShapefileToEntities } from "../parsers/ShapefileParser.js";
import type { CadSession } from "../session/index.js";
import { decodeInlineTextBounded, readTextFileBounded } from "../utils/boundedRead.js";
import { assertLayerUnlocked, capEntityIds, createLengthUnitSchema, ensureLayerForCreate, fastClone, toolError } from "../utils/common.js";
import { transformBetweenLocalAndWorld } from "../utils/crs.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { resolveSafeWritePath } from "../utils/pathConfinement.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { normalizeLengthUnit, toMillimetres, type LengthUnit } from "./units.js";
import { buildBinaryExportPayload, buildTextExportPayload, createBinaryExportOptionsSchema, createDiskExportOptionsSchema } from "./exportPayload.js";
import { mcpJson } from "./mcpJson.js";

async function loadInput(args: { content?: string; path?: string; encoding?: "utf8" | "base64" }): Promise<string> {
  if (args.path) return readTextFileBounded(await resolveAllowedReadPath(args.path), { label: "GIS input file" });
  if (!args.content) throw new Error("Either path or content is required");
  return decodeInlineTextBounded(args.content, { encoding: args.encoding, label: "GIS inline content" });
}

function scaleAndCommit(session: CadSession, raw: readonly NewEntity2D[], unitArg?: string, overrideLayer?: string): string[] {
  const count = raw.length;
  if (count === 0) return [];
  const unit: LengthUnit = normalizeLengthUnit(unitArg);
  const explicitUnit = unitArg !== undefined;
  const mmPerUnit = toMillimetres(1, unit);
  const hasOverrideLayer = Boolean(overrideLayer && overrideLayer !== "");
  const entities = new Array<NewEntity2D>(count);
  const seenIds = new Set<string>();
  const checkedLayers = new Set<string>();
  const sg = session.sceneGraph;

  for (let i = 0; i < count; i++) {
    const entity = raw[i];
    const id = entity.id;
    if (id !== undefined) {
      if (seenIds.has(id)) throw new Error(`Duplicate entity ID in import batch: "${id}"`);
      if (sg.getEntityRef(id)) throw new Error(`Entity "${id}" already exists`);
      seenIds.add(id);
    }
    const layer = hasOverrideLayer ? overrideLayer : entity.layer;
    const layerKey = layer ?? "";
    if (!checkedLayers.has(layerKey)) {
      assertLayerUnlocked(sg, layer);
      checkedLayers.add(layerKey);
    }

    const props = entity.properties ? fastClone(entity.properties) : {};
    if (Array.isArray(props.holes)) {
      for (const hole of props.holes) {
        if (!Array.isArray(hole)) continue;
        for (let k = 0; k < hole.length; k++) hole[k] *= mmPerUnit;
      }
    }
    if (explicitUnit) props.sourceUnit = unit;

    const srcCoords = entity.coords;
    const coords = new Array<number>(srcCoords.length);
    for (let k = 0; k < srcCoords.length; k++) coords[k] = srcCoords[k] * mmPerUnit;

    entities[i] = {
      ...entity,
      layer,
      coords,
      properties: props,
    };
  }

  for (const layerKey of checkedLayers) {
    if (layerKey) ensureLayerForCreate(sg, layerKey);
  }
  return sg.addEntities(entities, { takeOwnership: true });
}

function transformFlatCoordsLocalToWorld(coords: readonly number[], georef: GeoReferenceMetadata): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < coords.length; i += 2) {
    const pt = transformBetweenLocalAndWorld({ x: coords[i], y: coords[i + 1] }, georef, "local_to_world");
    out.push(pt.x, pt.y);
  }
  return out;
}

function transformEntityLocalToWorld(entity: Entity2D, georef: GeoReferenceMetadata): Entity2D {
  if (entity.type === "point" || entity.type === "line" || entity.type === "polyline") {
    return { ...entity, coords: transformFlatCoordsLocalToWorld(entity.coords, georef) };
  }
  if (entity.type === "polygon") {
    const nextProps = entity.properties ? { ...entity.properties } : undefined;
    if (nextProps && Array.isArray(nextProps.holes)) {
      nextProps.holes = (nextProps.holes as unknown[]).map((h) => Array.isArray(h) ? transformFlatCoordsLocalToWorld(h as number[], georef) : h);
    }
    return { ...entity, coords: transformFlatCoordsLocalToWorld(entity.coords, georef), properties: nextProps };
  }
  if (entity.type === "rectangle") {
    const [x = 0, y = 0, width = 0, height = 0] = entity.coords;
    const scale = georef.drawingScale ?? 1;
    const originPt = transformBetweenLocalAndWorld({ x, y }, georef, "local_to_world");
    return { ...entity, coords: [originPt.x, originPt.y, width * scale, height * scale] };
  }
  return entity;
}

function select2dEntities(session: CadSession, entityIds?: string[]): Entity2D[] {
  const selected = entityIds?.length ? new Set(entityIds) : null;
  return session.sceneGraph.listEntities().filter((e) => !selected || selected.has(e.id)).filter(is2dEntity);
}

export const GIS_IO_TOOL_NAMES = [
  "import_csv_points", "import_geojson", "export_geojson", "import_shapefile", "export_shapefile",
] as const;

export function registerGisIoTools(server: McpServer, session: CadSession): void {
  const createInputSchema = (formatLabel: string) => ({
    content: z.string().optional().describe(`Inline ${formatLabel} text content (UTF-8 or Base64 depending on encoding).`),
    path: z.string().optional().describe(`Local file path to read ${formatLabel} data from (alternative to content).`),
    encoding: z.enum(["utf8", "base64"]).optional().describe('Encoding of inline content: "utf8" (default) or "base64".'),
  });

  const reg = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    schema: T,
    fn: (args: z.infer<z.ZodObject<T>>) => Promise<Record<string, unknown>>,
  ) => {
    server.registerTool(name, { description, inputSchema: schema as z.ZodRawShape }, async (args) => {
      try { return mcpJson({ success: true, ...(await fn(args as unknown as z.infer<z.ZodObject<T>>)) }); } catch (err) { return toolError(err); }
    });
  };

  reg(
    "import_csv_points",
    "Import CSV rows into point entities for sampling points or monitoring wells while preserving tabular attributes.",
    {
      ...createInputSchema("CSV"),
      x_column: z.string().optional().describe("CSV column name containing X / easting coordinates."),
      y_column: z.string().optional().describe("CSV column name containing Y / northing coordinates."),
      z_column: z.string().optional().describe("Optional CSV column name containing Z / elevation values."),
      id_column: z.string().optional().describe("Optional CSV column name for point identifiers."),
      kind: z.string().optional().describe('Optional domain kind tag assigned to imported points (defaults to "sampling_point").'),
      layer: z.string().optional().describe("Target layer name for imported point entities."),
      unit: createLengthUnitSchema("Coordinate unit of the CSV values (mm, cm, m, in, inch, ft; defaults to mm)."),
    },
    async (args) => {
      const { entities, skipped } = parseCsvPointsWithStats(await loadInput(args), {
        xColumn: args.x_column, yColumn: args.y_column, zColumn: args.z_column, idColumn: args.id_column,
        kind: args.kind, layer: args.layer && args.layer !== "" ? args.layer : undefined,
      });
      const ids = scaleAndCommit(session, entities, args.unit, args.layer);
      return { ...capEntityIds(ids), data: { imported: ids.length, skipped, kind: args.kind ?? "sampling_point" } };
    },
  );

  reg(
    "import_geojson",
    "Import GeoJSON FeatureCollection data into point, line, polyline, and polygon entities.",
    {
      ...createInputSchema("GeoJSON"),
      layer: z.string().optional().describe("Target layer name for imported GeoJSON entities."),
      unit: createLengthUnitSchema("Coordinate unit of the GeoJSON geometries (mm, cm, m, in, inch, ft; defaults to mm)."),
    },
    async (args) => {
      const ids = scaleAndCommit(session, parseGeoJsonToEntities(await loadInput(args)), args.unit, args.layer);
      return { ...capEntityIds(ids), data: { imported: ids.length } };
    },
  );

  reg(
    "import_shapefile",
    "Import ESRI Shapefile geometry and DBF attributes into point, line, polyline, and polygon entities.",
    {
      shp_path: z.string().min(1).describe("Local file path to the .shp shapefile geometry file."),
      dbf_path: z.string().optional().describe("Optional local path to the companion .dbf attribute table file."),
      layer: z.string().optional().describe("Target layer name for imported shapefile entities."),
      unit: createLengthUnitSchema("Coordinate unit of the shapefile geometries (mm, cm, m, in, inch, ft; defaults to mm)."),
    },
    async (args) => {
      const parsed = await parseShapefileToEntities({ shpPath: args.shp_path, dbfPath: args.dbf_path });
      const ids = scaleAndCommit(session, parsed, args.unit, args.layer);
      return { ...capEntityIds(ids), data: { imported: ids.length } };
    },
  );

  reg(
    "export_geojson",
    "Export 2D entities to a GeoJSON FeatureCollection while preserving layer and properties metadata. Emits compact JSON by default (pass `pretty: true` for 2-space indented JSON). Optional `path` writes UTF-8 to disk and returns metadata only by default. Inline calls return UTF-8 by default; use `encoding` or `include_content` to override.",
    {
      entity_ids: z.array(z.string()).optional().describe("Optional subset of entity IDs to export (defaults to all 2D entities)."),
      path: z.string().optional().describe("Optional destination file path to write the GeoJSON file to disk."),
      pretty: z.boolean().optional().describe("Format GeoJSON output with 2-space indentation when true (defaults to false for compact JSON)."),
      ...createDiskExportOptionsSchema(),
    },
    async (args) => {
      const safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
      const report = exportEntitiesToGeoJsonWithReport(select2dEntities(session, args.entity_ids));
      const content = args.pretty
        ? JSON.stringify(report.featureCollection, null, 2)
        : JSON.stringify(report.featureCollection);
      const payload = buildTextExportPayload(content, {
        textField: "content",
        base64Field: "base64",
        path: safePath,
        encoding: args.encoding,
        includeContent: args.include_content,
      });
      if (safePath) {
        await mkdir(dirname(safePath), { recursive: true });
        await writeFile(safePath, content, "utf8");
      }
      return {
        ...capEntityIds(report.exportedIds),
        data: {
          ...payload,
          exported_count: report.exportedIds.length, skipped_ids: report.skippedIds, skipped_count: report.skippedIds.length,
        },
      };
    },
  );

  reg(
    "export_shapefile",
    "Export 2D entities as a zipped ESRI Shapefile package and optionally write it to disk. Returns metadata only by default when `path` is provided (pass `include_content: true` to also return `zip_base64`).",
    {
      entity_ids: z.array(z.string()).optional().describe("Optional subset of entity IDs to export (defaults to all 2D entities)."),
      path: z.string().optional().describe("Optional destination file path to write the zipped shapefile archive to disk."),
      ...createBinaryExportOptionsSchema("path"),
    },
    async (args) => {
      const safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
      const entities = select2dEntities(session, args.entity_ids);
      const georef = session.sceneGraph.getGeoReference();
      const nonDefault = (georef.drawingScale ?? 1) !== 1 || (georef.origin?.x ?? 0) !== 0 || (georef.origin?.y ?? 0) !== 0;
      const exportEntities = nonDefault ? entities.map((e) => transformEntityLocalToWorld(e, georef)) : entities;
      const { zip, exportedIds, skippedIds } = await exportEntitiesToShapefileZipWithReport(exportEntities, { crs: georef.crs });
      const payload = buildBinaryExportPayload(zip, {
        base64Field: "zip_base64",
        byteLengthField: "bytes",
        pathField: "path",
        path: safePath,
        includeContent: args.include_content,
      });
      if (safePath) {
        await mkdir(dirname(safePath), { recursive: true });
        await writeFile(safePath, zip);
      }
      return {
        ...capEntityIds(exportedIds),
        data: {
          ...payload,
          skipped_ids: skippedIds, skipped_count: skippedIds.length,
        },
      };
    },
  );
}
