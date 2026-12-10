import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SceneGraph } from "../core/SceneGraph.js";
import type { Entity, EntityType } from "../core/types.js";
import { importDxfToSceneData } from "../parsers/dxfImport.js";
import { exportDxfSelection } from "../parsers/dxfWriter.js";
import type { CadSession } from "../session/index.js";
import { DEFAULT_LAYER, ensureLayerForCreate, lengthUnitSchema, pointSchema, toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { coordsFromPoints } from "../utils/math2d.js";
import { resolveSafeWritePath } from "../utils/pathConfinement.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { ADVANCED_2D_TOOL_NAMES, registerAdvanced2dTools } from "./advanced2dTools.js";
import { ANALYSIS_TOOL_NAMES, registerAnalysisTools } from "./analysisTools.js";
import { ANNOTATION_TOOL_NAMES, registerAnnotationTools } from "./annotationTools.js";
import { ASSEMBLY_TOOL_NAMES, registerAssemblyTools } from "./assemblyTools.js";
import { AutoCadComBridge } from "../integrations/AutoCadComBridge.js";
import { AUTOCAD_TOOL_NAMES, registerAutoCadTools } from "./autocadTools.js";
import { BOOLEAN_TOOL_NAMES, registerBooleanTools } from "./booleanTools.js";
import { CONSTRAINT_TOOL_NAMES, registerConstraintTools } from "./constraintTools.js";
import { DRAWING_TOOL_NAMES, registerDrawingTools } from "./drawingTools.js";
import { buildTextExportPayload, diskExportOptionsSchema } from "./exportPayload.js";
import { FIELD_SURVEY_TOOL_NAMES, registerFieldSurveyTools } from "./fieldSurveyTools.js";
import { GEOMETRY_3D_TOOL_NAMES, registerGeometry3dTools } from "./geometry3dTools.js";
import { GIS_IO_TOOL_NAMES, registerGisIoTools } from "./gisIoTools.js";
import { GIS_TOOL_NAMES, registerGisTools } from "./gisTools.js";
import { IO_TOOL_NAMES, registerIoTools } from "./ioTools.js";
import { LAYER_TOOL_NAMES, registerLayerTools } from "./layerTools.js";
import { MAP_DRAWING_TOOL_NAMES, registerMapDrawingTools } from "./mapDrawingTools.js";
import { mcpJson } from "./mcpJson.js";
import { MODIFY_2D_TOOL_NAMES, registerModify2dTools } from "./modify2dTools.js";
import { ORGANIZATION_TOOL_NAMES, registerOrganizationTools } from "./organizationTools.js";
import { registerProjectFileTools } from "./projectFileTools.js";
import { QUERY_TOOL_NAMES, registerQueryTools } from "./queryTools.js";
import { RASTER_TOOL_NAMES, registerRasterTools } from "./rasterTools.js";
import { registerTerrainAnalysisTools, TERRAIN_ANALYSIS_TOOL_NAMES } from "./terrainAnalysisTools.js";
import { registerTopologyTools, TOPOLOGY_TOOL_NAMES } from "./topologyTools.js";
import { normalizeLengthUnit, toMillimetres } from "./units.js";

type EntityListFilter = { kind?: EntityType | EntityType[]; layer?: string; ids?: string[]; color?: string };
const ENTITY_3D_TYPES = new Set<string>(["box", "sphere", "cylinder", "cone", "torus", "prism", "revolution", "boolean_result"]);

function parseEntityFilter(raw: unknown): EntityListFilter | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const filter: EntityListFilter = {};
  const k = o.kind ?? o.type;
  if (typeof k === "string" || Array.isArray(k)) filter.kind = k as EntityType | EntityType[];
  if (typeof o.layer === "string") filter.layer = o.layer;
  if (Array.isArray(o.ids)) filter.ids = o.ids.filter((x): x is string => typeof x === "string");
  if (typeof o.color === "string") filter.color = o.color;
  return filter;
}

function filterEntities(list: readonly Entity[], filter?: EntityListFilter): Entity[] {
  let out = [...list];
  if (!filter) return out;
  if (filter.ids?.length) { const set = new Set(filter.ids); out = out.filter((e) => set.has(e.id)); }
  if (filter.kind !== undefined) {
    const kset = new Set(Array.isArray(filter.kind) ? filter.kind : [filter.kind]);
    out = out.filter((e) => kset.has(e.type));
  }
  if (filter.layer) out = out.filter((e) => (e.layer ?? DEFAULT_LAYER) === filter.layer);
  if (filter.color) out = out.filter((e) => e.properties?.color === filter.color);
  return out;
}

const filterRequests3d = (filter?: EntityListFilter): boolean =>
  filter?.kind !== undefined && (Array.isArray(filter.kind) ? filter.kind : [filter.kind]).some((k) => ENTITY_3D_TYPES.has(k));

const filterVisibleEntities = (sceneGraph: SceneGraph, list: readonly Entity[]): Entity[] => {
  const layers = sceneGraph.getLayers();
  return list.filter((e) => layers.get(e.layer ?? DEFAULT_LAYER)?.visible !== false);
};

export const REGISTERED_TOOL_NAMES = [
  "create_point", "create_line", "create_circle", "create_arc", "create_rectangle",
  "create_polygon", "create_polyline", "create_layer", "set_entity_layer",
  "list_entities", "list_layers", "get_entity_properties", "delete_entity",
  "render_preview_svg", "import_dxf", "export_dxf",
  "begin_transaction", "commit_transaction", "rollback_transaction",
  "push_undo_checkpoint", "undo", "redo",
  "new_project", "get_project_info", "save_project", "load_project", "open_project",
  "geometry_backend_status",
  ...LAYER_TOOL_NAMES, ...QUERY_TOOL_NAMES, ...MODIFY_2D_TOOL_NAMES,
  ...GEOMETRY_3D_TOOL_NAMES, ...BOOLEAN_TOOL_NAMES, ...CONSTRAINT_TOOL_NAMES,
  ...ORGANIZATION_TOOL_NAMES, ...ASSEMBLY_TOOL_NAMES, ...ANALYSIS_TOOL_NAMES,
  ...ANNOTATION_TOOL_NAMES, ...DRAWING_TOOL_NAMES, ...IO_TOOL_NAMES,
  ...ADVANCED_2D_TOOL_NAMES, ...TOPOLOGY_TOOL_NAMES, ...AUTOCAD_TOOL_NAMES,
  ...GIS_TOOL_NAMES, ...GIS_IO_TOOL_NAMES, ...FIELD_SURVEY_TOOL_NAMES,
  ...MAP_DRAWING_TOOL_NAMES, ...TERRAIN_ANALYSIS_TOOL_NAMES, ...RASTER_TOOL_NAMES,
] as const;

export function registerTools(server: McpServer, session: CadSession): void {
  const { sceneGraph } = session;
  const run = async (fn: () => Promise<ReturnType<typeof mcpJson>> | ReturnType<typeof mcpJson>) => {
    try { return await fn(); } catch (err) { return toolError(err); }
  };
  const mm = (v: number, u: ReturnType<typeof normalizeLengthUnit>) => toMillimetres(v, u);
  const mmPts = (points: ReadonlyArray<{ x: number; y: number }>, u: ReturnType<typeof normalizeLengthUnit>) =>
    coordsFromPoints(points.map((p) => ({ x: mm(p.x, u), y: mm(p.y, u) })));
  const geomBase = { layer: z.string().optional(), unit: lengthUnitSchema };

  server.registerTool(
    "create_point",
    {
      description: "Create a point at (x, y). Coordinates are converted from `unit` (default mm) to internal mm. Optional `layer` is a layer name (created if missing).",
      inputSchema: { x: z.number(), y: z.number(), ...geomBase },
    },
    ({ x, y, layer, unit }) => run(() => {
      const u = normalizeLengthUnit(unit);
      return mcpJson({ success: true, entity_ids: [sceneGraph.createPoint([mm(x, u), mm(y, u)], { layer: ensureLayerForCreate(sceneGraph, layer) })] });
    }),
  );

  server.registerTool(
    "create_line",
    {
      description: "Create a line from (x1,y1) to (x2,y2). Lengths use `unit` (default mm).",
      inputSchema: { x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), ...geomBase },
    },
    ({ x1, y1, x2, y2, layer, unit }) => run(() => {
      const u = normalizeLengthUnit(unit);
      return mcpJson({ success: true, entity_ids: [sceneGraph.createLine([mm(x1, u), mm(y1, u), mm(x2, u), mm(y2, u)], { layer: ensureLayerForCreate(sceneGraph, layer) })] });
    }),
  );

  server.registerTool(
    "create_circle",
    {
      description: "Create a circle with centre (cx,cy) and radius. Lengths use `unit` (default mm).",
      inputSchema: { cx: z.number(), cy: z.number(), radius: z.number().positive(), ...geomBase },
    },
    ({ cx, cy, radius, layer, unit }) => run(() => {
      const u = normalizeLengthUnit(unit);
      return mcpJson({ success: true, entity_ids: [sceneGraph.createCircle([mm(cx, u), mm(cy, u), mm(radius, u)], { layer: ensureLayerForCreate(sceneGraph, layer) })] });
    }),
  );

  server.registerTool(
    "create_arc",
    {
      description: "Create a circular arc: centre (cx,cy), radius, startAngle and endAngle in **radians** (counterclockwise from +X; mathematical Y-up). Radius uses `unit` (default mm). Stored as coords [cx,cy,r,startAngle,endAngle] in mm.",
      inputSchema: { cx: z.number(), cy: z.number(), radius: z.number().positive(), startAngle: z.number(), endAngle: z.number(), ...geomBase },
    },
    ({ cx, cy, radius, startAngle, endAngle: rawEnd, layer, unit }) => run(() => {
      const rawDelta = rawEnd - startAngle;
      if (Math.abs(rawDelta) <= 1e-12) {
        return mcpJson({ success: false, error: "Arc startAngle and endAngle must differ (non-zero sweep required)" });
      }
      const twoPi = Math.PI * 2;
      let endAngle = rawEnd;
      if (Math.abs(rawDelta) > twoPi + 1e-9) {
        const sweep = ((rawDelta % twoPi) + twoPi) % twoPi;
        endAngle = startAngle + (sweep <= 1e-12 ? twoPi : sweep);
      }
      const u = normalizeLengthUnit(unit);
      const id = sceneGraph.createArc([mm(cx, u), mm(cy, u), mm(radius, u), startAngle, endAngle], { layer: ensureLayerForCreate(sceneGraph, layer) });
      return mcpJson({ success: true, entity_ids: [id] });
    }),
  );

  server.registerTool(
    "create_rectangle",
    {
      description: "Axis-aligned rectangle: corner (x,y), width, height, optional cornerRadius (must be <= min(width, height) / 2). Lengths use `unit` (default mm). Y increases upward; (x,y) is the lower-left corner. Stored as coords [x,y,width,height] in mm; cornerRadius in properties.",
      inputSchema: { x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(), cornerRadius: z.number().nonnegative().optional(), ...geomBase },
    },
    ({ x, y, width, height, cornerRadius: rawCR, layer, unit }) => run(() => {
      const u = normalizeLengthUnit(unit);
      const [w, h] = [mm(width, u), mm(height, u)];
      const cornerRadius = rawCR !== undefined ? mm(rawCR, u) : undefined;
      const maxCR = Math.min(w, h) / 2;
      if (cornerRadius !== undefined && cornerRadius > maxCR + 1e-9) {
        return mcpJson({ success: false, error: `cornerRadius (${cornerRadius}) cannot exceed half of the smaller dimension (${maxCR})` });
      }
      const id = sceneGraph.createRectangle([mm(x, u), mm(y, u), w, h], {
        layer: ensureLayerForCreate(sceneGraph, layer),
        properties: cornerRadius !== undefined ? { cornerRadius } : undefined,
      });
      return mcpJson({ success: true, entity_ids: [id] });
    }),
  );

  server.registerTool(
    "create_polygon",
    {
      description: "Create a polygon path from at least 3 vertices. `closed` selects closed vs open stroke in preview (stored on entity properties). Points use `unit` (default mm).",
      inputSchema: { points: z.array(pointSchema).min(3), closed: z.boolean(), ...geomBase },
    },
    ({ points, closed, layer, unit }) => run(() => {
      const id = sceneGraph.createPolygon(mmPts(points, normalizeLengthUnit(unit)), {
        layer: ensureLayerForCreate(sceneGraph, layer), properties: { closed },
      });
      return mcpJson({ success: true, entity_ids: [id] });
    }),
  );

  server.registerTool(
    "create_polyline",
    {
      description: "Create a polyline from at least 2 points. If `closed` is true, stroke is closed in SVG preview. Points use `unit` (default mm).",
      inputSchema: { points: z.array(pointSchema).min(2), closed: z.boolean(), ...geomBase },
    },
    ({ points, closed, layer, unit }) => run(() => {
      const id = sceneGraph.createPolyline(mmPts(points, normalizeLengthUnit(unit)), {
        closed, layer: ensureLayerForCreate(sceneGraph, layer),
      });
      return mcpJson({ success: true, entity_ids: [id] });
    }),
  );

  server.registerTool(
    "create_layer",
    {
      description: 'Create a named layer with optional color (e.g. #ff0000). Layers are keyed by name; default geometry layer is "0".',
      inputSchema: { name: z.string().min(1), color: z.string().optional() },
    },
    async ({ name, color }) => {
      try {
        sceneGraph.createLayer(name, { color });
        return mcpJson({ success: true, data: { name, layer: sceneGraph.getLayers().get(name) } });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("already exists")) {
          return mcpJson({ success: true, data: { name, layer: sceneGraph.getLayers().get(name) }, warnings: ["Layer already existed."] });
        }
        return mcpJson({ success: false, error: msg });
      }
    },
  );

  server.registerTool(
    "set_entity_layer",
    { description: "Assign entities to a layer by name.", inputSchema: { entity_ids: z.array(z.string()).min(1), layer_name: z.string().min(1) } },
    ({ entity_ids, layer_name }) => run(() => {
      const r = sceneGraph.setEntityLayer(entity_ids, layer_name);
      if (r.missingLayer) return mcpJson({ success: false, error: `Layer not found: ${layer_name}`, data: { not_found: r.notFound } });
      return mcpJson({
        success: true, entity_ids: r.updated, data: { updated: r.updated, not_found: r.notFound },
        warnings: r.notFound.length ? [`Unknown entity ids: ${r.notFound.join(", ")}`] : undefined,
      });
    }),
  );

  server.registerTool(
    "list_entities",
    {
      description: "List scene entities. Optional `filter`: { kind or type?, layer?, ids?, color? } — supports all 2D types (point, line, circle, arc, ellipse, rectangle, polygon, polyline, spline, text, mtext, leader, multileader, table, dimension, symbol, viewport) and 3D types when `include_3d` is true or a 3D kind is requested. Hidden layers are excluded unless `include_hidden` is true.",
      inputSchema: { filter: z.record(z.string(), z.unknown()).optional(), include_3d: z.boolean().optional(), include_hidden: z.boolean().optional() },
    },
    ({ filter: rawFilter, include_3d, include_hidden }) => run(() => {
      const filter = parseEntityFilter(rawFilter);
      let base = sceneGraph.listEntities();
      if (include_hidden !== true) base = filterVisibleEntities(sceneGraph, base);
      if (include_3d !== true && !filterRequests3d(filter)) base = base.filter(is2dEntity);
      const entities = filterEntities(base, filter);
      return mcpJson({ success: true, data: { entities, count: entities.length } });
    }),
  );

  server.registerTool(
    "list_layers",
    { description: "List all layers (name, color, visible, locked).", inputSchema: {} },
    async () => {
      const layers = sceneGraph.listLayers();
      return mcpJson({ success: true, data: { layers, count: layers.length } });
    },
  );

  server.registerTool(
    "get_entity_properties",
    { description: "Return one entity record by id.", inputSchema: { entity_id: z.string().min(1) } },
    async ({ entity_id }) => {
      const entity = sceneGraph.getEntity(entity_id);
      return entity ? mcpJson({ success: true, data: { entity } }) : mcpJson({ success: false, error: `Entity not found: ${entity_id}` });
    },
  );

  server.registerTool(
    "delete_entity",
    { description: "Remove an entity by id.", inputSchema: { entity_id: z.string().min(1) } },
    ({ entity_id }) => run(() => {
      if (!sceneGraph.deleteEntity(entity_id)) return mcpJson({ success: false, error: `Entity not found: ${entity_id}` });
      session.organizationManager.removeEntityFromGroups(entity_id);
      return mcpJson({ success: true, data: { deleted: entity_id } });
    }),
  );

  server.registerTool(
    "render_preview_svg",
    { description: "Wireframe SVG preview of entities (mm). Optional entity_ids limits which shapes are drawn.", inputSchema: { entity_ids: z.array(z.string()).optional() } },
    async ({ entity_ids }) => {
      let list = filterVisibleEntities(sceneGraph, sceneGraph.listEntities());
      if (entity_ids?.length) { const set = new Set(entity_ids); list = list.filter((e) => set.has(e.id)); }
      return mcpJson({ success: true, data: { svg: session.renderer.renderSvg(list), entity_count: list.length } });
    },
  );

  server.registerTool(
    "import_dxf",
    {
      description: "Import DXF entities from UTF-8 text, base64, or a local DXF file `path` into the 2D scene. Coordinates are treated as mm, arcs use radians internally, and layer colors from TABLES/LAYER are preserved.",
      inputSchema: { content: z.string().min(1).optional(), path: z.string().min(1).optional(), encoding: z.enum(["utf8", "base64"]).optional() },
    },
    ({ content, path, encoding }) => run(async () => {
      const safePath = !content && path ? await resolveAllowedReadPath(path) : undefined;
      let text = content ?? (safePath ? await readFile(safePath, "utf8") : undefined);
      if (!text) return mcpJson({ success: false, error: "Either content or path must be provided" });
      if (encoding === "base64") text = Buffer.from(text, "base64").toString("utf8");
      const result = importDxfToSceneData(text);
      if (!result.success) {
        return mcpJson({ success: false, error: result.error ?? "DXF parse failed", data: { skippedTypes: result.skippedTypes } });
      }
      const layerColors = (result as { layerColors?: Record<string, string> }).layerColors;
      for (const name of result.layerNames) {
        const color = layerColors?.[name];
        if (!sceneGraph.getLayers().has(name)) {
          try { sceneGraph.createLayer(name, color ? { color } : {}); } catch { /* duplicate */ }
        } else if (color && !sceneGraph.getLayers().get(name)?.color) {
          sceneGraph.setLayerColor(name, color);
        }
      }
      const entity_ids = result.newEntities.map((ent) => sceneGraph.addEntity(ent));
      return mcpJson({
        success: true, entity_ids, warnings: result.warnings.length ? result.warnings : undefined,
        data: { imported: result.imported, skippedTypes: result.skippedTypes, ...(path ? { path } : {}) },
      });
    }),
  );

  server.registerTool(
    "export_dxf",
    {
      description: "Export AutoCAD 2010 DXF (mm). A nonempty entity_ids limits the selection; optional `path` writes the DXF directly to disk; hidden layers are excluded unless `include_hidden` is true. Returns UTF-8 and Base64 by default, along with the number actually written and reasons for skipped entities. Use `encoding` to select a single format or `include_content: false` to return metadata only.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
        path: z.string().min(1).optional(),
        include_hidden: z.boolean().optional(),
        ...diskExportOptionsSchema,
      },
    },
    ({ entity_ids, path, include_hidden, encoding, include_content }) => run(async () => {
      const safePath = path ? await resolveSafeWritePath(path) : undefined;
      const includeHidden = include_hidden === true;
      const all = sceneGraph.listEntities();
      const entities = includeHidden ? all : filterVisibleEntities(sceneGraph, all);
      const layers = sceneGraph.listLayers().map(({ name, color, visible }) => ({ name, color, visible }));
      const { dxf, ...meta } = exportDxfSelection(entities, entity_ids, { layers, includeHidden });
      if (safePath) {
        const dir = dirname(safePath);
        if (dir && dir !== ".") await mkdir(dir, { recursive: true });
        await writeFile(safePath, dxf, "utf8");
      }
      return mcpJson({
        success: true,
        warnings: meta.skipped_entities.length ? ["Some entities were not exported; see data.skipped_entities."] : undefined,
        data: {
          ...meta,
          ...buildTextExportPayload(dxf, {
            textField: "dxf",
            base64Field: "dxf_base64",
            path: safePath,
            encoding,
            includeContent: include_content,
          }),
        },
      });
    }),
  );

  const sessionOps: ReadonlyArray<[string, string, () => void]> = [
    ["begin_transaction", "Start a nested editing transaction; pair with commit_transaction or rollback_transaction.", () => session.beginTransaction()],
    ["commit_transaction", "Commit the innermost active transaction.", () => session.commitTransaction()],
    ["rollback_transaction", "Discard changes since the matching begin_transaction and restore scene state.", () => session.rollbackTransaction()],
    ["push_undo_checkpoint", "Record the current scene state on the undo stack (clears redo). Call before a batch of edits you want to revert in one step.", () => session.pushUndoCheckpoint()],
    ["undo", "Restore the scene to the previous undo checkpoint.", () => session.undo()],
    ["redo", "Re-apply the last undone scene state.", () => session.redo()],
  ];
  for (const [name, description, op] of sessionOps) {
    server.registerTool(name, { description, inputSchema: {} }, () => run(() => { op(); return mcpJson({ success: true }); }));
  }

  server.registerTool(
    "geometry_backend_status",
    {
      description: 'Report the current 3D geometry backend. Returns one of: { backend: "occt", available: true, version? } when OpenCascade.js is loaded, { backend: "occt-error", available: false, reason } when load failed, or { backend: "mock", available: false, reason } when running with the lightweight fallback. Use this to verify whether STEP/STL/IGES/GLTF tools are running on real OCCT or on stubbed geometry.',
      inputSchema: {},
    },
    () => run(async () => mcpJson({ success: true, data: await session.geometryEngine.getBackendStatus() })),
  );

  for (const reg of [
    registerLayerTools, registerQueryTools, registerModify2dTools, registerGeometry3dTools,
    registerBooleanTools, registerConstraintTools, registerOrganizationTools, registerAssemblyTools,
    registerAnalysisTools, registerAnnotationTools, registerDrawingTools, registerMapDrawingTools,
    registerIoTools, registerGisIoTools, registerGisTools, registerFieldSurveyTools,
    registerTerrainAnalysisTools, registerRasterTools, registerAdvanced2dTools, registerTopologyTools,
    registerProjectFileTools,
  ]) {
    reg(server, session);
  }
  const autoCadBridge = new AutoCadComBridge();
  registerAutoCadTools(server, autoCadBridge);
  if (typeof server.close === "function") {
    const origClose = server.close.bind(server);
    server.close = async () => {
      try {
        await origClose();
      } finally {
        await autoCadBridge.dispose();
      }
    };
  }
}
