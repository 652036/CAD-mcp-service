import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity2D, EntityType } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { ensureLayerForCreate, pointSchema, toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { TABLE_LIMITS, validateTableLayout } from "../utils/tableLimits.js";
import { computeBBox } from "./preview/svgPreview.js";
import { mcpJson } from "./mcpJson.js";

type Pt = { x: number; y: number };
type RawArgs = Record<string, unknown>;
type SchemaMap = Record<string, z.ZodTypeAny>;

const flatPoints = (pts: Pt[]): number[] => pts.flatMap((p) => [p.x, p.y]);
const optStr = z.string().optional();
const posNum = z.number().positive();
const posInt = z.number().int().positive();

function getEntityCenterAndRadius(entity: Entity): { center: Pt; radius?: number } {
  const c = entity.coords;
  if ((entity.type === "circle" || entity.type === "arc") && c.length >= 3) {
    return { center: { x: c[0], y: c[1] }, radius: Math.abs(c[2]) };
  }
  if (entity.type === "ellipse" && c.length >= 4) {
    return { center: { x: c[0], y: c[1] }, radius: Math.max(Math.abs(c[2]), Math.abs(c[3])) };
  }
  if (entity.type === "line" && c.length >= 4) {
    return { center: { x: (c[0] + c[2]) / 2, y: (c[1] + c[3]) / 2 } };
  }
  if (entity.type === "rectangle" && c.length >= 4) {
    return { center: { x: c[0] + c[2] / 2, y: c[1] + c[3] / 2 }, radius: Math.min(Math.abs(c[2]), Math.abs(c[3])) / 2 };
  }
  const bbox = is2dEntity(entity) ? computeBBox([entity]) : null;
  if (bbox) {
    return {
      center: { x: (bbox.minX + bbox.maxX) / 2, y: (bbox.minY + bbox.maxY) / 2 },
      radius: Math.max(bbox.maxX - bbox.minX, bbox.maxY - bbox.minY) / 2,
    };
  }
  return { center: { x: c[0] ?? 0, y: c[1] ?? 0 } };
}

function computeCenterLineCoords(entities: Entity[]): number[] {
  if (entities.length === 2) {
    const [a, b] = entities;
    if (a.type === "line" && b.type === "line" && a.coords.length >= 4 && b.coords.length >= 4) {
      const [ax1, ay1, ax2, ay2] = a.coords;
      const [bx1, by1, bx2, by2] = b.coords;
      const flip = Math.hypot(ax1 - bx2, ay1 - by2) + Math.hypot(ax2 - bx1, ay2 - by1) <
        Math.hypot(ax1 - bx1, ay1 - by1) + Math.hypot(ax2 - bx2, ay2 - by2);
      const [x1, y1, x2, y2] = flip ? [bx2, by2, bx1, by1] : [bx1, by1, bx2, by2];
      return [(ax1 + x1) / 2, (ay1 + y1) / 2, (ax2 + x2) / 2, (ay2 + y2) / 2];
    }
    const [ca, cb] = [getEntityCenterAndRadius(a).center, getEntityCenterAndRadius(b).center];
    return [ca.x, ca.y, cb.x, cb.y];
  }
  if (entities.length === 1) {
    const e = entities[0];
    if (e.type === "rectangle" && e.coords.length >= 4) return [e.coords[0], e.coords[1] + e.coords[3] / 2, e.coords[0] + e.coords[2], e.coords[1] + e.coords[3] / 2];
    if (e.type === "line" && e.coords.length >= 4) return e.coords.slice(0, 4);
    const info = getEntityCenterAndRadius(e);
    const half = Math.max((info.radius ?? 10) * 1.2, 5);
    return [info.center.x - half, info.center.y, info.center.x + half, info.center.y];
  }
  const bbox = computeBBox(entities.filter(is2dEntity) as Entity2D[]);
  return bbox ? [bbox.minX, (bbox.minY + bbox.maxY) / 2, bbox.maxX, (bbox.minY + bbox.maxY) / 2] : [0, 0, 20, 0];
}

export const ANNOTATION_TOOL_NAMES = [
  "add_linear_dimension", "add_aligned_dimension", "add_angular_dimension",
  "add_radius_dimension", "add_diameter_dimension", "add_ordinate_dimension",
  "add_baseline_dimension", "add_continued_dimension",
  "add_text", "add_mtext", "add_leader", "add_multileader", "create_table", "set_table_cell",
  "add_surface_finish_symbol", "add_weld_symbol", "add_gdt_frame", "add_center_mark", "add_center_line",
] as const;

export function registerAnnotationTools(server: McpServer, session: CadSession): void {
  const createAnnotation = (type: EntityType, coords: number[], properties: RawArgs, layer?: string): string =>
    session.sceneGraph.addEntity({
      type, layer: ensureLayerForCreate(session.sceneGraph, layer?.trim()), coords, properties,
    } as never);

  const requireArcOrCircle = (id: string, label: string, expected: string, toolName: string) => {
    const entity = session.sceneGraph.getEntity(id);
    if (!entity) throw new Error(`Referenced ${label} entity not found: ${id}`);
    if (entity.type !== "arc" && entity.type !== "circle") {
      throw new Error(`${toolName} requires ${expected} entity, got "${entity.type}" (${id})`);
    }
    return getEntityCenterAndRadius(entity);
  };

  const leaderSchema: SchemaMap = { points: z.array(pointSchema).min(2), annotation: optStr, content: optStr, style: optStr };
  const specs: Array<[string, EntityType, string, SchemaMap, (a: RawArgs) => { coords: number[]; properties?: RawArgs }]> = [
    ["add_linear_dimension", "dimension", "Add a linear dimension annotation.",
      { p1: pointSchema, p2: pointSchema, offset: z.number(), style: optStr },
      (a) => ({ coords: flatPoints([a.p1 as Pt, a.p2 as Pt]) })],
    ["add_aligned_dimension", "dimension", "Add an aligned dimension annotation.",
      { p1: pointSchema, p2: pointSchema, offset: z.number() },
      (a) => ({ coords: flatPoints([a.p1 as Pt, a.p2 as Pt]) })],
    ["add_angular_dimension", "dimension", "Add an angular dimension annotation.",
      { vertex: pointSchema, p1: pointSchema, p2: pointSchema },
      (a) => ({ coords: flatPoints([a.vertex as Pt, a.p1 as Pt, a.p2 as Pt]) })],
    ["add_radius_dimension", "dimension", "Add a radius dimension referencing an existing arc or circle entity.",
      { arc_id: z.string().min(1), leader_point: pointSchema },
      (a) => {
        const { center, radius } = requireArcOrCircle(String(a.arc_id), "arc/circle", "an arc or circle", "add_radius_dimension");
        return { coords: flatPoints([a.leader_point as Pt]), properties: { center, radius } };
      }],
    ["add_diameter_dimension", "dimension", "Add a diameter dimension referencing an existing circle or arc entity.",
      { circle_id: z.string().min(1), leader_point: pointSchema },
      (a) => {
        const { center, radius } = requireArcOrCircle(String(a.circle_id), "circle", "a circle or arc", "add_diameter_dimension");
        return { coords: flatPoints([a.leader_point as Pt]), properties: { center, radius, diameter: radius !== undefined ? radius * 2 : undefined } };
      }],
    ["add_ordinate_dimension", "dimension", "Add an ordinate dimension.",
      { point: pointSchema, datum_point: pointSchema, axis: z.enum(["x", "y"]) },
      (a) => ({ coords: flatPoints([a.point as Pt, a.datum_point as Pt]) })],
    ["add_baseline_dimension", "dimension", "Add baseline dimensions.",
      { points: z.array(pointSchema).min(1), baseline: z.number() },
      (a) => ({ coords: flatPoints(a.points as Pt[]) })],
    ["add_continued_dimension", "dimension", "Add continued dimensions.",
      { points: z.array(pointSchema).min(2) },
      (a) => ({ coords: flatPoints(a.points as Pt[]) })],
    ["add_text", "text", "Add a single-line text annotation. DXF export uses degrees for rotation and the Standard text style.",
      { content: z.string(), position: pointSchema, height: posNum, rotation: z.number().optional(), style: optStr },
      (a) => ({ coords: [(a.position as Pt).x, (a.position as Pt).y] })],
    ["add_mtext", "mtext", "Add a multi-line text annotation.",
      { content: z.string(), position: pointSchema, width: posNum, height: posNum, style: optStr },
      (a) => ({ coords: [(a.position as Pt).x, (a.position as Pt).y] })],
    ["add_leader", "leader", "Add a leader annotation.", leaderSchema, (a) => ({ coords: flatPoints(a.points as Pt[]) })],
    ["add_multileader", "multileader", "Add a multileader annotation.", leaderSchema, (a) => ({ coords: flatPoints(a.points as Pt[]) })],
    ["create_table", "table", "Create a table annotation.",
      { rows: posInt.max(TABLE_LIMITS.maxRows), cols: posInt.max(TABLE_LIMITS.maxColumns), position: pointSchema, style: optStr },
      (a) => {
        const rows = Number(a.rows), cols = Number(a.cols);
        validateTableLayout({ rows, cols, cells: [] });
        return {
          coords: [(a.position as Pt).x, (a.position as Pt).y],
          properties: { cells: Array.from({ length: rows }, () => Array.from({ length: cols }, () => "")) },
        };
      }],
  ];

  for (const [name, type, description, schema, build] of specs) {
    server.registerTool(name, { description, inputSchema: { ...schema, layer: optStr } }, async (args) => {
      try {
        const raw = args as RawArgs;
        const { coords, properties } = build(raw);
        const props = type === "dimension" ? { subtype: name, ...raw, ...(properties ?? {}) } : { ...raw, ...(properties ?? {}) };
        const id = createAnnotation(type, coords, props, typeof raw.layer === "string" ? raw.layer : undefined);
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    });
  }

  server.registerTool(
    "set_table_cell",
    {
      description: "Set a table cell value within table bounds.",
      inputSchema: { table_id: z.string().min(1), row: z.number().int().nonnegative(), col: z.number().int().nonnegative(), content: z.string() },
    },
    async (args) => {
      try {
        const table = session.sceneGraph.getEntity(args.table_id);
        if (!table || table.type !== "table") return mcpJson({ success: false, error: `Table not found: ${args.table_id}` });
        const currentLayout = validateTableLayout(table.properties);
        const cells = structuredClone(currentLayout.cells) as unknown[][];
        const rows = typeof table.properties?.rows === "number" && table.properties.rows > 0 ? table.properties.rows : cells.length;
        const cols = typeof table.properties?.cols === "number" && table.properties.cols > 0 ? table.properties.cols : cells[0]?.length ?? 0;
        if (args.row < 0 || args.row >= rows || args.col < 0 || args.col >= cols) {
          return mcpJson({ success: false, error: `Cell index (${args.row}, ${args.col}) out of bounds for ${rows}x${cols} table` });
        }
        while (cells.length < rows) cells.push(Array.from({ length: cols }, () => ""));
        if (!Array.isArray(cells[args.row])) cells[args.row] = Array.from({ length: cols }, () => "");
        while (cells[args.row].length < cols) cells[args.row].push("");
        cells[args.row][args.col] = args.content;
        const properties = { ...(table.properties ?? {}), rows, cols, cells };
        validateTableLayout(properties);
        session.sceneGraph.replaceEntity({ ...table, properties });
        return mcpJson({ success: true, entity_ids: [args.table_id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  const symbolSchema = {
    position: pointSchema.optional(), circle_id: optStr, entities: z.array(z.string()).optional(),
    roughness: optStr, options: z.record(z.string(), z.unknown()).optional(),
    symbol: optStr, tolerance: optStr, datum: optStr, layer: optStr,
  };
  for (const name of ["add_surface_finish_symbol", "add_weld_symbol", "add_gdt_frame", "add_center_mark", "add_center_line"]) {
    server.registerTool(name, { description: `Add symbol annotation ${name}.`, inputSchema: symbolSchema }, async (args) => {
      try {
        const refs = [...(args.circle_id ? [args.circle_id] : []), ...(args.entities ?? [])].map((id) => {
          const found = session.sceneGraph.getEntity(id);
          if (!found) throw new Error(`Referenced entity not found: ${id}`);
          return found;
        });
        const extraProps: RawArgs = {};
        let coords: number[];
        if (name === "add_center_mark") {
          const info = refs.length > 0 ? getEntityCenterAndRadius(refs[0]) : undefined;
          const pos = args.position ?? info?.center ?? { x: 0, y: 0 };
          coords = [pos.x, pos.y];
          if (info?.radius !== undefined) extraProps.radius = info.radius;
        } else if (name === "add_center_line") {
          coords = refs.length > 0
            ? computeCenterLineCoords(refs)
            : args.position ? [args.position.x - 10, args.position.y, args.position.x + 10, args.position.y] : [0, 0, 20, 0];
        } else {
          const pos = args.position ?? (refs.length > 0 ? getEntityCenterAndRadius(refs[0]).center : { x: 0, y: 0 });
          coords = [pos.x, pos.y];
        }
        const id = createAnnotation("symbol", coords, { subtype: name, ...args, ...extraProps }, args.layer);
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    });
  }
}
