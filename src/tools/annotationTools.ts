import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity2D, EntityType } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { createJsonRecordSchema, createPointSchema, ensureLayerForCreate, toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { TABLE_LIMITS, validateTableLayout } from "../utils/tableLimits.js";
import { computeBBox } from "./preview/svgPreview.js";
import { mcpJson } from "./mcpJson.js";

type Pt = { x: number; y: number };
type RawArgs = Record<string, unknown>;
type SchemaMap = Record<string, z.ZodTypeAny>;

const flatPoints = (pts: Pt[]): number[] => pts.flatMap((p) => [p.x, p.y]);
const optStr = (description: string) => z.string().optional().describe(description);
const posNum = (description: string) => z.number().positive().describe(description);
const posInt = (description: string) => z.number().int().positive().describe(description);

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

  const createLeaderSchema = (): SchemaMap => ({
    points: z.array(createPointSchema("Leader vertex.")).min(2).describe("Ordered list of at least 2 leader polyline points."),
    annotation: optStr("Optional annotation text displayed at the leader landing."),
    content: optStr("Alias for annotation text displayed at the leader landing."),
    style: optStr("Optional leader style name."),
  });
  const specs: Array<[string, EntityType, string, SchemaMap, (a: RawArgs) => { coords: number[]; properties?: RawArgs }]> = [
    ["add_linear_dimension", "dimension", "Add a linear dimension annotation.",
      {
        p1: createPointSchema("First dimension extension origin point."),
        p2: createPointSchema("Second dimension extension origin point."),
        offset: z.number().describe("Perpendicular offset distance of the dimension line in mm."),
        style: optStr("Optional dimension style name."),
      },
      (a) => ({ coords: flatPoints([a.p1 as Pt, a.p2 as Pt]) })],
    ["add_aligned_dimension", "dimension", "Add an aligned dimension annotation.",
      {
        p1: createPointSchema("First measured point."),
        p2: createPointSchema("Second measured point."),
        offset: z.number().describe("Offset distance from the measured segment in mm."),
      },
      (a) => ({ coords: flatPoints([a.p1 as Pt, a.p2 as Pt]) })],
    ["add_angular_dimension", "dimension", "Add an angular dimension annotation.",
      {
        vertex: createPointSchema("Angle vertex point."),
        p1: createPointSchema("Point on the first angle ray."),
        p2: createPointSchema("Point on the second angle ray."),
      },
      (a) => ({ coords: flatPoints([a.vertex as Pt, a.p1 as Pt, a.p2 as Pt]) })],
    ["add_radius_dimension", "dimension", "Add a radius dimension referencing an existing arc or circle entity.",
      {
        arc_id: z.string().min(1).describe("Entity ID of the referenced arc or circle."),
        leader_point: createPointSchema("Point where the radius dimension text/leader terminates."),
      },
      (a) => {
        const { center, radius } = requireArcOrCircle(String(a.arc_id), "arc/circle", "an arc or circle", "add_radius_dimension");
        return { coords: flatPoints([a.leader_point as Pt]), properties: { center, radius } };
      }],
    ["add_diameter_dimension", "dimension", "Add a diameter dimension referencing an existing circle or arc entity.",
      {
        circle_id: z.string().min(1).describe("Entity ID of the referenced circle or arc."),
        leader_point: createPointSchema("Point where the diameter dimension text/leader terminates."),
      },
      (a) => {
        const { center, radius } = requireArcOrCircle(String(a.circle_id), "circle", "a circle or arc", "add_diameter_dimension");
        return { coords: flatPoints([a.leader_point as Pt]), properties: { center, radius, diameter: radius !== undefined ? radius * 2 : undefined } };
      }],
    ["add_ordinate_dimension", "dimension", "Add an ordinate dimension.",
      {
        point: createPointSchema("Feature point whose ordinate is dimensioned."),
        datum_point: createPointSchema("Datum reference origin point."),
        axis: z.enum(["x", "y"]).describe('Ordinate axis to measure ("x" or "y").'),
      },
      (a) => ({ coords: flatPoints([a.point as Pt, a.datum_point as Pt]) })],
    ["add_baseline_dimension", "dimension", "Add baseline dimensions.",
      {
        points: z.array(createPointSchema("Dimension target point.")).min(1).describe("Ordered target points measured from the baseline."),
        baseline: z.number().describe("Baseline offset or reference coordinate in mm."),
      },
      (a) => ({ coords: flatPoints(a.points as Pt[]) })],
    ["add_continued_dimension", "dimension", "Add continued dimensions.",
      { points: z.array(createPointSchema("Chain dimension point.")).min(2).describe("Ordered points for chained continued dimensions.") },
      (a) => ({ coords: flatPoints(a.points as Pt[]) })],
    ["add_text", "text", "Add a single-line text annotation. DXF export uses degrees for rotation and the Standard text style.",
      {
        content: z.string().describe("Text string content to display."),
        position: createPointSchema("Insertion point of the text annotation."),
        height: posNum("Text character height in mm."),
        rotation: z.number().optional().describe("Optional text rotation angle in degrees."),
        style: optStr("Optional text style name."),
      },
      (a) => ({ coords: [(a.position as Pt).x, (a.position as Pt).y] })],
    ["add_mtext", "mtext", "Add a multi-line text annotation.",
      {
        content: z.string().describe("Multi-line text content."),
        position: createPointSchema("Top-left insertion point of the multi-line text box."),
        width: posNum("Text box wrapping width in mm."),
        height: posNum("Text character height in mm."),
        style: optStr("Optional text style name."),
      },
      (a) => ({ coords: [(a.position as Pt).x, (a.position as Pt).y] })],
    ["add_leader", "leader", "Add a leader annotation.", createLeaderSchema(), (a) => ({ coords: flatPoints(a.points as Pt[]) })],
    ["add_multileader", "multileader", "Add a multileader annotation.", createLeaderSchema(), (a) => ({ coords: flatPoints(a.points as Pt[]) })],
    ["create_table", "table", "Create a table annotation.",
      {
        rows: posInt("Number of table rows.").max(TABLE_LIMITS.maxRows),
        cols: posInt("Number of table columns.").max(TABLE_LIMITS.maxColumns),
        position: createPointSchema("Top-left insertion point of the table."),
        style: optStr("Optional table style name."),
      },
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
    server.registerTool(name, { description, inputSchema: { ...schema, layer: optStr('Target layer name (defaults to "0").') } }, async (args) => {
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
      inputSchema: {
        table_id: z.string().min(1).describe("Entity ID of the target table."),
        row: z.number().int().nonnegative().describe("Zero-based row index within the table."),
        col: z.number().int().nonnegative().describe("Zero-based column index within the table."),
        content: z.string().describe("Text content to store in the specified cell."),
      },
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

  const createSymbolSchema = () => ({
    position: createPointSchema("Optional placement point for the symbol annotation.").optional(),
    circle_id: optStr("Optional referenced circle or arc entity ID."),
    entities: z.array(z.string()).optional().describe("Optional list of referenced entity IDs for positioning or center-line derivation."),
    roughness: optStr("Optional surface roughness value string (e.g. Ra 1.6)."),
    options: createJsonRecordSchema("Optional key-value symbol annotation metadata options.").optional(),
    symbol: optStr("Optional weld or GD&T characteristic symbol code."),
    tolerance: optStr("Optional geometric tolerance value string."),
    datum: optStr("Optional datum reference label (e.g. A, B)."),
    layer: optStr('Target layer name (defaults to "0").'),
  });
  for (const name of ["add_surface_finish_symbol", "add_weld_symbol", "add_gdt_frame", "add_center_mark", "add_center_line"]) {
    server.registerTool(name, { description: `Add symbol annotation ${name}.`, inputSchema: createSymbolSchema() }, async (args) => {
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
