import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SceneGraph } from "../core/SceneGraph.js";
import type { Entity, EntityType } from "../core/types.js";
import { importDxfToSceneData } from "../parsers/dxfImport.js";
import { exportDxfSelection } from "../parsers/dxfWriter.js";
import type { CadSession } from "../session/index.js";
import { normalizeLengthUnit, toMillimetres } from "./units.js";
import { mcpJson } from "./mcpJson.js";
import { LAYER_TOOL_NAMES, registerLayerTools } from "./layerTools.js";
import { MODIFY_2D_TOOL_NAMES, registerModify2dTools } from "./modify2dTools.js";
import { registerProjectFileTools } from "./projectFileTools.js";
import { QUERY_TOOL_NAMES, registerQueryTools } from "./queryTools.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { GEOMETRY_3D_TOOL_NAMES, registerGeometry3dTools } from "./geometry3dTools.js";
import { BOOLEAN_TOOL_NAMES, registerBooleanTools } from "./booleanTools.js";
import { CONSTRAINT_TOOL_NAMES, registerConstraintTools } from "./constraintTools.js";
import { ORGANIZATION_TOOL_NAMES, registerOrganizationTools } from "./organizationTools.js";
import { ASSEMBLY_TOOL_NAMES, registerAssemblyTools } from "./assemblyTools.js";
import { ANALYSIS_TOOL_NAMES, registerAnalysisTools } from "./analysisTools.js";
import { ANNOTATION_TOOL_NAMES, registerAnnotationTools } from "./annotationTools.js";
import { DRAWING_TOOL_NAMES, registerDrawingTools } from "./drawingTools.js";
import { IO_TOOL_NAMES, registerIoTools } from "./ioTools.js";
import { ADVANCED_2D_TOOL_NAMES, registerAdvanced2dTools } from "./advanced2dTools.js";
import { TOPOLOGY_TOOL_NAMES, registerTopologyTools } from "./topologyTools.js";
import { AUTOCAD_TOOL_NAMES, registerAutoCadTools } from "./autocadTools.js";
import { GIS_TOOL_NAMES, registerGisTools } from "./gisTools.js";
import { GIS_IO_TOOL_NAMES, registerGisIoTools } from "./gisIoTools.js";
import { FIELD_SURVEY_TOOL_NAMES, registerFieldSurveyTools } from "./fieldSurveyTools.js";
import { MAP_DRAWING_TOOL_NAMES, registerMapDrawingTools } from "./mapDrawingTools.js";
import {
  TERRAIN_ANALYSIS_TOOL_NAMES,
  registerTerrainAnalysisTools,
} from "./terrainAnalysisTools.js";
import { RASTER_TOOL_NAMES, registerRasterTools } from "./rasterTools.js";

const DEFAULT_LAYER = "0";

const lengthUnitSchema = z
  .enum(["mm", "cm", "m", "in", "inch", "ft"])
  .optional();

const pointSchema = z.object({ x: z.number(), y: z.number() });

function flatCoords(points: ReadonlyArray<{ x: number; y: number }>): number[] {
  const out: number[] = [];
  for (const p of points) {
    out.push(p.x, p.y);
  }
  return out;
}

/** Ensure a layer name exists before creating geometry (default layer "0"). */
function ensureLayerForCreate(sceneGraph: SceneGraph, layer?: string): string {
  const name = layer === undefined || layer === "" ? DEFAULT_LAYER : layer;
  if (!sceneGraph.getLayers().has(name)) {
    try {
      sceneGraph.createLayer(name, {});
    } catch {
      /* duplicate name */
    }
  }
  return name;
}

type EntityListFilter = {
  kind?: EntityType | EntityType[];
  layer?: string;
  ids?: string[];
  color?: string;
};

function parseEntityFilter(raw: unknown): EntityListFilter | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const o = raw as Record<string, unknown>;
  const filter: EntityListFilter = {};
  const k = o.kind ?? o.type;
  if (k !== undefined) {
    if (typeof k === "string") {
      filter.kind = k as EntityType;
    } else if (Array.isArray(k)) {
      filter.kind = k as EntityType[];
    }
  }
  if (typeof o.layer === "string") {
    filter.layer = o.layer;
  }
  if (Array.isArray(o.ids)) {
    filter.ids = o.ids.filter((x): x is string => typeof x === "string");
  }
  if (typeof o.color === "string") {
    filter.color = o.color;
  }
  return filter;
}

function filterEntities(
  list: readonly Entity[],
  filter?: EntityListFilter,
): Entity[] {
  let out = [...list];
  if (!filter) {
    return out;
  }
  if (filter.ids?.length) {
    const set = new Set(filter.ids);
    out = out.filter((e) => set.has(e.id));
  }
  if (filter.kind !== undefined) {
    const kinds = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
    const kset = new Set(kinds);
    out = out.filter((e) => kset.has(e.type));
  }
  if (filter.layer !== undefined && filter.layer !== "") {
    out = out.filter((e) => (e.layer ?? DEFAULT_LAYER) === filter.layer);
  }
  if (filter.color !== undefined && filter.color !== "") {
    out = out.filter((e) => e.properties?.color === filter.color);
  }
  return out;
}

const ENTITY_3D_TYPES = new Set<string>([
  "box",
  "sphere",
  "cylinder",
  "cone",
  "torus",
  "prism",
  "revolution",
  "boolean_result",
]);

function filterRequests3d(filter?: EntityListFilter): boolean {
  if (!filter?.kind) {
    return false;
  }
  const kinds = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
  return kinds.some((k) => ENTITY_3D_TYPES.has(k));
}

function filterVisibleEntities(
  sceneGraph: SceneGraph,
  list: readonly Entity[],
): Entity[] {
  const layers = sceneGraph.getLayers();
  return list.filter((entity) => {
    const layerName = entity.layer ?? DEFAULT_LAYER;
    return layers.get(layerName)?.visible !== false;
  });
}

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

export const REGISTERED_TOOL_NAMES = [
  "create_point",
  "create_line",
  "create_circle",
  "create_arc",
  "create_rectangle",
  "create_polygon",
  "create_polyline",
  "create_layer",
  "set_entity_layer",
  "list_entities",
  "list_layers",
  "get_entity_properties",
  "delete_entity",
  "render_preview_svg",
  "import_dxf",
  "export_dxf",
  "begin_transaction",
  "commit_transaction",
  "rollback_transaction",
  "push_undo_checkpoint",
  "undo",
  "redo",
  "new_project",
  "get_project_info",
  "save_project",
  "load_project",
  "open_project",
  "geometry_backend_status",
  ...LAYER_TOOL_NAMES,
  ...QUERY_TOOL_NAMES,
  ...MODIFY_2D_TOOL_NAMES,
  ...GEOMETRY_3D_TOOL_NAMES,
  ...BOOLEAN_TOOL_NAMES,
  ...CONSTRAINT_TOOL_NAMES,
  ...ORGANIZATION_TOOL_NAMES,
  ...ASSEMBLY_TOOL_NAMES,
  ...ANALYSIS_TOOL_NAMES,
  ...ANNOTATION_TOOL_NAMES,
  ...DRAWING_TOOL_NAMES,
  ...IO_TOOL_NAMES,
  ...ADVANCED_2D_TOOL_NAMES,
  ...TOPOLOGY_TOOL_NAMES,
  ...AUTOCAD_TOOL_NAMES,
  ...GIS_TOOL_NAMES,
  ...GIS_IO_TOOL_NAMES,
  ...FIELD_SURVEY_TOOL_NAMES,
  ...MAP_DRAWING_TOOL_NAMES,
  ...TERRAIN_ANALYSIS_TOOL_NAMES,
  ...RASTER_TOOL_NAMES,
] as const;

export function registerTools(server: McpServer, session: CadSession): void {
  const sceneGraph = session.sceneGraph;
  server.registerTool(
    "create_point",
    {
      description:
        "Create a point at (x, y). Coordinates are converted from `unit` (default mm) to internal mm. Optional `layer` is a layer name (created if missing).",
      inputSchema: {
        x: z.number(),
        y: z.number(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const x = toMillimetres(args.x, unit);
        const y = toMillimetres(args.y, unit);
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.createPoint([x, y], { layer });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_line",
    {
      description:
        "Create a line from (x1,y1) to (x2,y2). Lengths use `unit` (default mm).",
      inputSchema: {
        x1: z.number(),
        y1: z.number(),
        x2: z.number(),
        y2: z.number(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const x1 = toMillimetres(args.x1, unit);
        const y1 = toMillimetres(args.y1, unit);
        const x2 = toMillimetres(args.x2, unit);
        const y2 = toMillimetres(args.y2, unit);
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.createLine([x1, y1, x2, y2], { layer });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_circle",
    {
      description:
        "Create a circle with centre (cx,cy) and radius. Lengths use `unit` (default mm).",
      inputSchema: {
        cx: z.number(),
        cy: z.number(),
        radius: z.number().positive(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const cx = toMillimetres(args.cx, unit);
        const cy = toMillimetres(args.cy, unit);
        const radius = toMillimetres(args.radius, unit);
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.createCircle([cx, cy, radius], { layer });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_arc",
    {
      description:
        "Create a circular arc: centre (cx,cy), radius, startAngle and endAngle in **radians** (counterclockwise from +X; mathematical Y-up). Radius uses `unit` (default mm). Stored as coords [cx,cy,r,startAngle,endAngle] in mm.",
      inputSchema: {
        cx: z.number(),
        cy: z.number(),
        radius: z.number().positive(),
        startAngle: z.number(),
        endAngle: z.number(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const rawDelta = args.endAngle - args.startAngle;
        if (Math.abs(rawDelta) <= 1e-12) {
          return mcpJson({
            success: false,
            error: "Arc startAngle and endAngle must differ (non-zero sweep required)",
          });
        }
        let endAngle = args.endAngle;
        const twoPi = Math.PI * 2;
        if (Math.abs(rawDelta) > twoPi + 1e-9) {
          let sweep = ((rawDelta % twoPi) + twoPi) % twoPi;
          if (sweep <= 1e-12) {
            sweep = twoPi;
          }
          endAngle = args.startAngle + sweep;
        }
        const unit = normalizeLengthUnit(args.unit);
        const cx = toMillimetres(args.cx, unit);
        const cy = toMillimetres(args.cy, unit);
        const radius = toMillimetres(args.radius, unit);
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.createArc(
          [cx, cy, radius, args.startAngle, endAngle],
          { layer },
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_rectangle",
    {
      description:
        "Axis-aligned rectangle: corner (x,y), width, height, optional cornerRadius (must be <= min(width, height) / 2). Lengths use `unit` (default mm). Y increases upward; (x,y) is the lower-left corner. Stored as coords [x,y,width,height] in mm; cornerRadius in properties.",
      inputSchema: {
        x: z.number(),
        y: z.number(),
        width: z.number().positive(),
        height: z.number().positive(),
        cornerRadius: z.number().nonnegative().optional(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const x = toMillimetres(args.x, unit);
        const y = toMillimetres(args.y, unit);
        const width = toMillimetres(args.width, unit);
        const height = toMillimetres(args.height, unit);
        const cornerRadius =
          args.cornerRadius !== undefined
            ? toMillimetres(args.cornerRadius, unit)
            : undefined;
        const maxCornerRadius = Math.min(width, height) / 2;
        if (cornerRadius !== undefined && cornerRadius > maxCornerRadius + 1e-9) {
          return mcpJson({
            success: false,
            error: `cornerRadius (${cornerRadius}) cannot exceed half of the smaller dimension (${maxCornerRadius})`,
          });
        }
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.createRectangle([x, y, width, height], {
          layer,
          properties:
            cornerRadius !== undefined ? { cornerRadius } : undefined,
        });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_polygon",
    {
      description:
        "Create a polygon path from at least 3 vertices. `closed` selects closed vs open stroke in preview (stored on entity properties). Points use `unit` (default mm).",
      inputSchema: {
        points: z.array(pointSchema).min(3),
        closed: z.boolean(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const pts = args.points.map((p) => ({
          x: toMillimetres(p.x, unit),
          y: toMillimetres(p.y, unit),
        }));
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.createPolygon(flatCoords(pts), {
          layer,
          properties: { closed: args.closed },
        });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_polyline",
    {
      description:
        "Create a polyline from at least 2 points. If `closed` is true, stroke is closed in SVG preview. Points use `unit` (default mm).",
      inputSchema: {
        points: z.array(pointSchema).min(2),
        closed: z.boolean(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const pts = args.points.map((p) => ({
          x: toMillimetres(p.x, unit),
          y: toMillimetres(p.y, unit),
        }));
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.createPolyline(flatCoords(pts), {
          closed: args.closed,
          layer,
        });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_layer",
    {
      description:
        "Create a named layer with optional color (e.g. #ff0000). Layers are keyed by name; default geometry layer is \"0\".",
      inputSchema: {
        name: z.string().min(1),
        color: z.string().optional(),
      },
    },
    async (args) => {
      try {
        sceneGraph.createLayer(args.name, { color: args.color });
        return mcpJson({
          success: true,
          data: { name: args.name, layer: sceneGraph.getLayers().get(args.name) },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("already exists")) {
          return mcpJson({
            success: true,
            data: {
              name: args.name,
              layer: sceneGraph.getLayers().get(args.name),
            },
            warnings: ["Layer already existed."],
          });
        }
        return mcpJson({ success: false, error: msg });
      }
    },
  );

  server.registerTool(
    "set_entity_layer",
    {
      description: "Assign entities to a layer by name.",
      inputSchema: {
        entity_ids: z.array(z.string()).min(1),
        layer_name: z.string().min(1),
      },
    },
    async (args) => {
      try {
        const r = sceneGraph.setEntityLayer(args.entity_ids, args.layer_name);
        if (r.missingLayer) {
          return mcpJson({
            success: false,
            error: `Layer not found: ${args.layer_name}`,
            data: { not_found: r.notFound },
          });
        }
        const warnings: string[] = [];
        if (r.notFound.length) {
          warnings.push(`Unknown entity ids: ${r.notFound.join(", ")}`);
        }
        return mcpJson({
          success: true,
          entity_ids: r.updated,
          data: { updated: r.updated, not_found: r.notFound },
          warnings: warnings.length ? warnings : undefined,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "list_entities",
    {
      description:
        "List scene entities. Optional `filter`: { kind or type?, layer?, ids?, color? } — supports all 2D types (point, line, circle, arc, ellipse, rectangle, polygon, polyline, spline, text, mtext, leader, multileader, table, dimension, symbol, viewport) and 3D types when `include_3d` is true or a 3D kind is requested. Hidden layers are excluded unless `include_hidden` is true.",
      inputSchema: {
        filter: z.record(z.string(), z.unknown()).optional(),
        include_3d: z.boolean().optional(),
        include_hidden: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const filter = parseEntityFilter(args.filter);
        let base = sceneGraph.listEntities();
        if (args.include_hidden !== true) {
          base = filterVisibleEntities(sceneGraph, base);
        }
        if (args.include_3d !== true && !filterRequests3d(filter)) {
          base = base.filter(is2dEntity);
        }
        const list = filterEntities(base, filter);
        return mcpJson({
          success: true,
          data: { entities: list, count: list.length },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "list_layers",
    {
      description: "List all layers (name, color, visible, locked).",
      inputSchema: {},
    },
    async () => {
      const layers = sceneGraph.listLayers();
      return mcpJson({
        success: true,
        data: { layers, count: layers.length },
      });
    },
  );

  server.registerTool(
    "get_entity_properties",
    {
      description: "Return one entity record by id.",
      inputSchema: { entity_id: z.string().min(1) },
    },
    async (args) => {
      const e = sceneGraph.getEntity(args.entity_id);
      if (!e) {
        return mcpJson({
          success: false,
          error: `Entity not found: ${args.entity_id}`,
        });
      }
      return mcpJson({ success: true, data: { entity: e } });
    },
  );

  server.registerTool(
    "delete_entity",
    {
      description: "Remove an entity by id.",
      inputSchema: { entity_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const ok = sceneGraph.deleteEntity(args.entity_id);
        if (!ok) {
          return mcpJson({
            success: false,
            error: `Entity not found: ${args.entity_id}`,
          });
        }
        session.organizationManager.removeEntityFromGroups(args.entity_id);
        return mcpJson({ success: true, data: { deleted: args.entity_id } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "render_preview_svg",
    {
      description:
        "Wireframe SVG preview of entities (mm). Optional entity_ids limits which shapes are drawn.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      let list = filterVisibleEntities(sceneGraph, sceneGraph.listEntities());
      if (args.entity_ids?.length) {
        const set = new Set(args.entity_ids);
        list = list.filter((e) => set.has(e.id));
      }
      const svg = session.renderer.renderSvg(list);
      return mcpJson({
        success: true,
        data: { svg, entity_count: list.length },
      });
    },
  );

  server.registerTool(
    "import_dxf",
    {
      description:
        "Import DXF entities from UTF-8 text, base64, or a local DXF file `path` into the 2D scene. Coordinates are treated as mm, arcs use radians internally, and layer colors from TABLES/LAYER are preserved.",
      inputSchema: {
        content: z.string().min(1).optional(),
        path: z.string().trim().min(1).optional(),
        encoding: z.enum(["utf8", "base64"]).optional(),
      },
    },
    async (args) => {
      try {
        let text = args.content;
        if (!text && args.path) {
          text = await readFile(args.path, "utf8");
        }
        if (!text) {
          return mcpJson({
            success: false,
            error: "Either content or path must be provided",
          });
        }
        if (args.encoding === "base64") {
          text = Buffer.from(text, "base64").toString("utf8");
        }
        const result = importDxfToSceneData(text);
        if (!result.success) {
          return mcpJson({
            success: false,
            error: result.error ?? "DXF parse failed",
            data: { skippedTypes: result.skippedTypes },
          });
        }
        const {
          layerNames,
          newEntities,
          warnings: parseWarnings,
          imported,
          skippedTypes,
        } = result;
        const layerColors = (
          result as { layerColors?: Record<string, string> }
        ).layerColors;
        for (const name of layerNames) {
          const color = layerColors?.[name];
          if (!sceneGraph.getLayers().has(name)) {
            try {
              sceneGraph.createLayer(name, color ? { color } : {});
            } catch {
              /* duplicate layer */
            }
          } else if (color && !sceneGraph.getLayers().get(name)?.color) {
            sceneGraph.setLayerColor(name, color);
          }
        }
        const entity_ids: string[] = [];
        for (const ent of newEntities) {
          entity_ids.push(sceneGraph.addEntity(ent));
        }
        return mcpJson({
          success: true,
          entity_ids,
          warnings: parseWarnings.length ? parseWarnings : undefined,
          data: {
            imported,
            skippedTypes,
            ...(args.path ? { path: args.path } : {}),
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "export_dxf",
    {
      description:
        "Export AutoCAD 2010 DXF (mm). A nonempty entity_ids limits the selection; optional `path` writes the DXF directly to disk; hidden layers are excluded unless `include_hidden` is true. Returns the number actually written and reasons for skipped entities.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
        path: z.string().trim().min(1).optional(),
        include_hidden: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const includeHidden = args.include_hidden === true;
        const allEntities = sceneGraph.listEntities();
        const entities = includeHidden
          ? allEntities
          : filterVisibleEntities(sceneGraph, allEntities);
        const layers = sceneGraph.listLayers().map((layer) => ({
          name: layer.name,
          color: layer.color,
          visible: layer.visible,
        }));
        const exportFn = exportDxfSelection as (
          entities: readonly Entity[],
          entityIds?: readonly string[],
          options?: {
            layers?: Array<{ name: string; color?: string; visible?: boolean }>;
            includeHidden?: boolean;
          },
        ) => ReturnType<typeof exportDxfSelection>;
        const result = exportFn(entities, args.entity_ids, {
          layers,
          includeHidden,
        });
        if (args.path) {
          const dir = dirname(args.path);
          if (dir && dir !== ".") {
            await mkdir(dir, { recursive: true });
          }
          await writeFile(args.path, result.dxf, "utf8");
        }
        const bytes = Buffer.from(result.dxf, "utf8");
        return mcpJson({
          success: true,
          warnings: result.skipped_entities.length
            ? ["Some entities were not exported; see data.skipped_entities."]
            : undefined,
          data: {
            ...result,
            dxf_base64: bytes.toString("base64"),
            byte_length: bytes.length,
            ...(args.path ? { path: args.path } : {}),
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "begin_transaction",
    {
      description:
        "Start a nested editing transaction; pair with commit_transaction or rollback_transaction.",
      inputSchema: {},
    },
    async () => {
      try {
        session.beginTransaction();
        return mcpJson({ success: true });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "commit_transaction",
    {
      description: "Commit the innermost active transaction.",
      inputSchema: {},
    },
    async () => {
      try {
        session.commitTransaction();
        return mcpJson({ success: true });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "rollback_transaction",
    {
      description: "Discard changes since the matching begin_transaction and restore scene state.",
      inputSchema: {},
    },
    async () => {
      try {
        session.rollbackTransaction();
        return mcpJson({ success: true });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "push_undo_checkpoint",
    {
      description:
        "Record the current scene state on the undo stack (clears redo). Call before a batch of edits you want to revert in one step.",
      inputSchema: {},
    },
    async () => {
      try {
        session.pushUndoCheckpoint();
        return mcpJson({ success: true });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "undo",
    {
      description: "Restore the scene to the previous undo checkpoint.",
      inputSchema: {},
    },
    async () => {
      try {
        session.undo();
        return mcpJson({ success: true });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "redo",
    {
      description: "Re-apply the last undone scene state.",
      inputSchema: {},
    },
    async () => {
      try {
        session.redo();
        return mcpJson({ success: true });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "geometry_backend_status",
    {
      description:
        "Report the current 3D geometry backend. Returns one of: { backend: \"occt\", available: true, version? } when OpenCascade.js is loaded, { backend: \"occt-error\", available: false, reason } when load failed, or { backend: \"mock\", available: false, reason } when running with the lightweight fallback. Use this to verify whether STEP/STL/IGES/GLTF tools are running on real OCCT or on stubbed geometry.",
      inputSchema: {},
    },
    async () => {
      try {
        const status = await session.geometryEngine.getBackendStatus();
        return mcpJson({ success: true, data: status });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerLayerTools(server, session);
  registerQueryTools(server, session);
  registerModify2dTools(server, session);
  registerGeometry3dTools(server, session);
  registerBooleanTools(server, session);
  registerConstraintTools(server, session);
  registerOrganizationTools(server, session);
  registerAssemblyTools(server, session);
  registerAnalysisTools(server, session);
  registerAnnotationTools(server, session);
  registerDrawingTools(server, session);
  registerMapDrawingTools(server, session);
  registerIoTools(server, session);
  registerGisIoTools(server, session);
  registerGisTools(server, session);
  registerFieldSurveyTools(server, session);
  registerTerrainAnalysisTools(server, session);
  registerRasterTools(server, session);
  registerAdvanced2dTools(server, session);
  registerTopologyTools(server, session);
  registerProjectFileTools(server, session);
  registerAutoCadTools(server);
}
