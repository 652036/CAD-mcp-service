import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity2D, GeoReferenceMetadata, NewEntity2D } from "../core/types.js";
import { parseCsvPointsWithStats } from "../parsers/CsvParser.js";
import { exportEntitiesToGeoJsonWithReport, parseGeoJsonToEntities } from "../parsers/GeoJsonParser.js";
import { exportEntitiesToShapefileZip, parseShapefileToEntities } from "../parsers/ShapefileParser.js";
import type { CadSession } from "../session/index.js";
import { assertLayerUnlocked, ensureLayerForCreate, lengthUnitSchema, toolError } from "../utils/common.js";
import { transformBetweenLocalAndWorld } from "../utils/crs.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { resolveSafeWritePath } from "../utils/pathConfinement.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { normalizeLengthUnit, toMillimetres, type LengthUnit } from "./units.js";
import { buildTextExportPayload, diskExportOptionsSchema } from "./exportPayload.js";
import { mcpJson } from "./mcpJson.js";

async function loadInput(args: { content?: string; path?: string; encoding?: "utf8" | "base64" }): Promise<string> {
  if (args.path) return readFile(await resolveAllowedReadPath(args.path), "utf8");
  if (!args.content) throw new Error("Either path or content is required");
  return args.encoding === "base64" ? Buffer.from(args.content, "base64").toString("utf8") : args.content;
}

function scaleAndCommit(session: CadSession, raw: readonly NewEntity2D[], unitArg?: string, overrideLayer?: string): string[] {
  const count = raw.length;
  if (count === 0) return [];
  const unit: LengthUnit = normalizeLengthUnit(unitArg);
  const explicitUnit = unitArg !== undefined;
  const isMm = unit === "mm";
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

    const props = entity.properties ? { ...entity.properties } : {};
    if (Array.isArray(props.holes)) {
      const rawHoles = props.holes as unknown[];
      const scaledHoles = new Array(rawHoles.length);
      for (let h = 0; h < rawHoles.length; h++) {
        const hole = rawHoles[h];
        if (Array.isArray(hole)) {
          if (isMm) {
            scaledHoles[h] = (hole as number[]).slice();
          } else {
            const nums = hole as number[];
            const out = new Array<number>(nums.length);
            for (let k = 0; k < nums.length; k++) out[k] = toMillimetres(nums[k], unit);
            scaledHoles[h] = out;
          }
        } else {
          scaledHoles[h] = hole;
        }
      }
      props.holes = scaledHoles;
    }
    if (explicitUnit) props.sourceUnit = unit;

    let coords: number[];
    if (isMm) {
      coords = entity.coords.slice();
    } else {
      const srcCoords = entity.coords;
      coords = new Array<number>(srcCoords.length);
      for (let k = 0; k < srcCoords.length; k++) coords[k] = toMillimetres(srcCoords[k], unit);
    }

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
  const inputSchema = { content: z.string().optional(), path: z.string().optional(), encoding: z.enum(["utf8", "base64"]).optional() };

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
      ...inputSchema, x_column: z.string().optional(), y_column: z.string().optional(), z_column: z.string().optional(),
      id_column: z.string().optional(), kind: z.string().optional(), layer: z.string().optional(), unit: lengthUnitSchema,
    },
    async (args) => {
      const { entities, skipped } = parseCsvPointsWithStats(await loadInput(args), {
        xColumn: args.x_column, yColumn: args.y_column, zColumn: args.z_column, idColumn: args.id_column,
        kind: args.kind, layer: args.layer && args.layer !== "" ? args.layer : undefined,
      });
      const ids = scaleAndCommit(session, entities, args.unit, args.layer);
      return { entity_ids: ids, data: { imported: ids.length, skipped, kind: args.kind ?? "sampling_point" } };
    },
  );

  reg(
    "import_geojson",
    "Import GeoJSON FeatureCollection data into point, line, polyline, and polygon entities.",
    { ...inputSchema, layer: z.string().optional(), unit: lengthUnitSchema },
    async (args) => {
      const ids = scaleAndCommit(session, parseGeoJsonToEntities(await loadInput(args)), args.unit, args.layer);
      return { entity_ids: ids, data: { imported: ids.length } };
    },
  );

  reg(
    "import_shapefile",
    "Import ESRI Shapefile geometry and DBF attributes into point, line, polyline, and polygon entities.",
    { shp_path: z.string().min(1), dbf_path: z.string().optional(), layer: z.string().optional(), unit: lengthUnitSchema },
    async (args) => {
      const parsed = await parseShapefileToEntities({ shpPath: args.shp_path, dbfPath: args.dbf_path });
      const ids = scaleAndCommit(session, parsed, args.unit, args.layer);
      return { entity_ids: ids, data: { imported: ids.length } };
    },
  );

  reg(
    "export_geojson",
    "Export 2D entities to a GeoJSON FeatureCollection while preserving layer and properties metadata. Optional `path` writes UTF-8 to disk. Returns UTF-8 and Base64 by default. Use `encoding` to select a single format or `include_content: false` to return metadata only.",
    { entity_ids: z.array(z.string()).optional(), path: z.string().optional(), ...diskExportOptionsSchema },
    async (args) => {
      const safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
      const report = exportEntitiesToGeoJsonWithReport(select2dEntities(session, args.entity_ids));
      const content = JSON.stringify(report.featureCollection, null, 2);
      if (safePath) {
        await mkdir(dirname(safePath), { recursive: true });
        await writeFile(safePath, content, "utf8");
      }
      return {
        entity_ids: report.exportedIds,
        data: {
          ...buildTextExportPayload(content, {
            textField: "content",
            base64Field: "base64",
            path: safePath,
            encoding: args.encoding,
            includeContent: args.include_content,
          }),
          exported_count: report.exportedIds.length, skipped_ids: report.skippedIds, skipped_count: report.skippedIds.length,
        },
      };
    },
  );

  reg(
    "export_shapefile",
    "Export 2D entities as a zipped ESRI Shapefile package and optionally write it to disk.",
    { entity_ids: z.array(z.string()).optional(), path: z.string().optional() },
    async (args) => {
      const safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
      const entities = select2dEntities(session, args.entity_ids);
      const georef = session.sceneGraph.getGeoReference();
      const nonDefault = (georef.drawingScale ?? 1) !== 1 || (georef.origin?.x ?? 0) !== 0 || (georef.origin?.y ?? 0) !== 0;
      const exportEntities = nonDefault ? entities.map((e) => transformEntityLocalToWorld(e, georef)) : entities;
      const report = exportEntitiesToGeoJsonWithReport(exportEntities);
      const zipped = await exportEntitiesToShapefileZip(exportEntities, { crs: georef.crs });
      if (safePath) {
        await mkdir(dirname(safePath), { recursive: true });
        await writeFile(safePath, Buffer.from(zipped));
      }
      return {
        entity_ids: report.exportedIds,
        data: {
          path: safePath, zip_base64: Buffer.from(zipped).toString("base64"), bytes: zipped.byteLength,
          skipped_ids: report.skippedIds, skipped_count: report.skippedIds.length,
        },
      };
    },
  );
}
