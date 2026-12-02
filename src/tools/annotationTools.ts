import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity2D, EntityType } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { TABLE_LIMITS, validateTableLayout } from "../utils/tableLimits.js";
import { computeBBox } from "./preview/svgPreview.js";
import { mcpJson } from "./mcpJson.js";

const pointSchema = z.object({ x: z.number(), y: z.number() });

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function flatPoints(points: Array<{ x: number; y: number }>): number[] {
  return points.flatMap((point) => [point.x, point.y]);
}

function ensureLayerForAnnotation(session: CadSession, layer?: string): string {
  const name = typeof layer === "string" && layer.trim().length > 0 ? layer.trim() : "0";
  if (!session.sceneGraph.getLayers().has(name)) {
    session.sceneGraph.createLayer(name, {});
  }
  return name;
}

function createAnnotationEntity(
  session: CadSession,
  type: EntityType,
  coords: number[],
  properties: Record<string, unknown>,
  layer?: string,
): string {
  const targetLayer = ensureLayerForAnnotation(session, layer);
  return session.sceneGraph.addEntity({
    type,
    layer: targetLayer,
    coords,
    properties,
  } as never);
}

function getEntityCenterAndRadius(entity: Entity): {
  center: { x: number; y: number };
  radius?: number;
} {
  const c = entity.coords;
  if ((entity.type === "circle" || entity.type === "arc") && c.length >= 3) {
    return { center: { x: c[0], y: c[1] }, radius: Math.abs(c[2]) };
  }
  if (entity.type === "ellipse" && c.length >= 4) {
    return {
      center: { x: c[0], y: c[1] },
      radius: Math.max(Math.abs(c[2]), Math.abs(c[3])),
    };
  }
  if (entity.type === "line" && c.length >= 4) {
    return {
      center: { x: (c[0] + c[2]) / 2, y: (c[1] + c[3]) / 2 },
    };
  }
  if (entity.type === "rectangle" && c.length >= 4) {
    return {
      center: { x: c[0] + c[2] / 2, y: c[1] + c[3] / 2 },
      radius: Math.min(Math.abs(c[2]), Math.abs(c[3])) / 2,
    };
  }
  if (is2dEntity(entity)) {
    const bbox = computeBBox([entity]);
    if (bbox) {
      return {
        center: {
          x: (bbox.minX + bbox.maxX) / 2,
          y: (bbox.minY + bbox.maxY) / 2,
        },
        radius: Math.max(bbox.maxX - bbox.minX, bbox.maxY - bbox.minY) / 2,
      };
    }
  }
  return { center: { x: c[0] ?? 0, y: c[1] ?? 0 } };
}

function computeCenterLineCoords(entities: Entity[]): number[] {
  if (entities.length === 2) {
    const [a, b] = entities;
    if (a.type === "line" && b.type === "line" && a.coords.length >= 4 && b.coords.length >= 4) {
      const [ax1, ay1, ax2, ay2] = a.coords;
      const [bx1, by1, bx2, by2] = b.coords;
      // Pair endpoints so the centerline doesn't twist if lines are oriented oppositely
      const directDist =
        Math.hypot(ax1 - bx1, ay1 - by1) + Math.hypot(ax2 - bx2, ay2 - by2);
      const flippedDist =
        Math.hypot(ax1 - bx2, ay1 - by2) + Math.hypot(ax2 - bx1, ay2 - by1);
      if (flippedDist < directDist) {
        return [(ax1 + bx2) / 2, (ay1 + by2) / 2, (ax2 + bx1) / 2, (ay2 + by1) / 2];
      }
      return [(ax1 + bx1) / 2, (ay1 + by1) / 2, (ax2 + bx2) / 2, (ay2 + by2) / 2];
    }
    const ca = getEntityCenterAndRadius(a).center;
    const cb = getEntityCenterAndRadius(b).center;
    return [ca.x, ca.y, cb.x, cb.y];
  }

  if (entities.length === 1) {
    const e = entities[0];
    if (e.type === "rectangle" && e.coords.length >= 4) {
      const [x, y, w, h] = e.coords;
      return [x, y + h / 2, x + w, y + h / 2];
    }
    if (e.type === "line" && e.coords.length >= 4) {
      return [e.coords[0], e.coords[1], e.coords[2], e.coords[3]];
    }
    const info = getEntityCenterAndRadius(e);
    const half = Math.max((info.radius ?? 10) * 1.2, 5);
    return [info.center.x - half, info.center.y, info.center.x + half, info.center.y];
  }

  const entities2d = entities.filter(is2dEntity) as Entity2D[];
  const bbox = computeBBox(entities2d);
  if (bbox) {
    const midY = (bbox.minY + bbox.maxY) / 2;
    return [bbox.minX, midY, bbox.maxX, midY];
  }
  return [0, 0, 20, 0];
}

export const ANNOTATION_TOOL_NAMES = [
  "add_linear_dimension",
  "add_aligned_dimension",
  "add_angular_dimension",
  "add_radius_dimension",
  "add_diameter_dimension",
  "add_ordinate_dimension",
  "add_baseline_dimension",
  "add_continued_dimension",
  "add_text",
  "add_mtext",
  "add_leader",
  "add_multileader",
  "create_table",
  "set_table_cell",
  "add_surface_finish_symbol",
  "add_weld_symbol",
  "add_gdt_frame",
  "add_center_mark",
  "add_center_line",
] as const;

export function registerAnnotationTools(
  server: McpServer,
  session: CadSession,
): void {
  const registerDimension = (
    name: string,
    description: string,
    schema: Record<string, z.ZodTypeAny>,
    build: (args: Record<string, unknown>) => {
      coords: number[];
      extraProps?: Record<string, unknown>;
    },
  ) => {
    server.registerTool(
      name,
      {
        description,
        inputSchema: {
          ...schema,
          layer: z.string().optional(),
        },
      },
      async (args) => {
        try {
          const { coords, extraProps } = build(args as Record<string, unknown>);
          const id = createAnnotationEntity(
            session,
            "dimension",
            coords,
            {
              subtype: name,
              ...args,
              ...(extraProps ?? {}),
            },
            typeof args.layer === "string" ? args.layer : undefined,
          );
          return mcpJson({ success: true, entity_ids: [id] });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  registerDimension(
    "add_linear_dimension",
    "Add a linear dimension annotation.",
    { p1: pointSchema, p2: pointSchema, offset: z.number(), style: z.string().optional() },
    (args) => ({
      coords: flatPoints([args.p1 as { x: number; y: number }, args.p2 as { x: number; y: number }]),
    }),
  );

  registerDimension(
    "add_aligned_dimension",
    "Add an aligned dimension annotation.",
    { p1: pointSchema, p2: pointSchema, offset: z.number() },
    (args) => ({
      coords: flatPoints([args.p1 as { x: number; y: number }, args.p2 as { x: number; y: number }]),
    }),
  );

  registerDimension(
    "add_angular_dimension",
    "Add an angular dimension annotation.",
    { vertex: pointSchema, p1: pointSchema, p2: pointSchema },
    (args) => ({
      coords: flatPoints([
        args.vertex as { x: number; y: number },
        args.p1 as { x: number; y: number },
        args.p2 as { x: number; y: number },
      ]),
    }),
  );

  registerDimension(
    "add_radius_dimension",
    "Add a radius dimension referencing an existing arc or circle entity.",
    { arc_id: z.string().min(1), leader_point: pointSchema },
    (args) => {
      const arcId = String(args.arc_id);
      const entity = session.sceneGraph.getEntity(arcId);
      if (!entity) {
        throw new Error(`Referenced arc/circle entity not found: ${arcId}`);
      }
      if (entity.type !== "arc" && entity.type !== "circle") {
        throw new Error(
          `add_radius_dimension requires an arc or circle entity, got "${entity.type}" (${arcId})`,
        );
      }
      const { center, radius } = getEntityCenterAndRadius(entity);
      return {
        coords: flatPoints([args.leader_point as { x: number; y: number }]),
        extraProps: { center, radius },
      };
    },
  );

  registerDimension(
    "add_diameter_dimension",
    "Add a diameter dimension referencing an existing circle or arc entity.",
    { circle_id: z.string().min(1), leader_point: pointSchema },
    (args) => {
      const circleId = String(args.circle_id);
      const entity = session.sceneGraph.getEntity(circleId);
      if (!entity) {
        throw new Error(`Referenced circle entity not found: ${circleId}`);
      }
      if (entity.type !== "circle" && entity.type !== "arc") {
        throw new Error(
          `add_diameter_dimension requires a circle or arc entity, got "${entity.type}" (${circleId})`,
        );
      }
      const { center, radius } = getEntityCenterAndRadius(entity);
      return {
        coords: flatPoints([args.leader_point as { x: number; y: number }]),
        extraProps: { center, radius, diameter: radius !== undefined ? radius * 2 : undefined },
      };
    },
  );

  registerDimension(
    "add_ordinate_dimension",
    "Add an ordinate dimension.",
    { point: pointSchema, datum_point: pointSchema, axis: z.enum(["x", "y"]) },
    (args) => ({
      coords: flatPoints([
        args.point as { x: number; y: number },
        args.datum_point as { x: number; y: number },
      ]),
    }),
  );

  registerDimension(
    "add_baseline_dimension",
    "Add baseline dimensions.",
    { points: z.array(pointSchema).min(1), baseline: z.number() },
    (args) => ({
      coords: flatPoints(args.points as Array<{ x: number; y: number }>),
    }),
  );

  registerDimension(
    "add_continued_dimension",
    "Add continued dimensions.",
    { points: z.array(pointSchema).min(2) },
    (args) => ({
      coords: flatPoints(args.points as Array<{ x: number; y: number }>),
    }),
  );

  server.registerTool(
    "add_text",
    {
      description:
        "Add a single-line text annotation. DXF export uses degrees for rotation and the Standard text style.",
      inputSchema: {
        content: z.string(),
        position: pointSchema,
        height: z.number().positive(),
        rotation: z.number().optional(),
        style: z.string().optional(),
        layer: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const id = createAnnotationEntity(
          session,
          "text",
          [args.position.x, args.position.y],
          args,
          args.layer,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "add_mtext",
    {
      description: "Add a multi-line text annotation.",
      inputSchema: {
        content: z.string(),
        position: pointSchema,
        width: z.number().positive(),
        height: z.number().positive(),
        style: z.string().optional(),
        layer: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const id = createAnnotationEntity(
          session,
          "mtext",
          [args.position.x, args.position.y],
          args,
          args.layer,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  const registerLeader = (
    name: "add_leader" | "add_multileader",
    type: "leader" | "multileader",
  ) => {
    server.registerTool(
      name,
      {
        description: `Add a ${type} annotation.`,
        inputSchema: {
          points: z.array(pointSchema).min(2),
          annotation: z.string().optional(),
          content: z.string().optional(),
          style: z.string().optional(),
          layer: z.string().optional(),
        },
      },
      async (args) => {
        try {
          const id = createAnnotationEntity(
            session,
            type,
            flatPoints(args.points),
            args,
            args.layer,
          );
          return mcpJson({ success: true, entity_ids: [id] });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };
  registerLeader("add_leader", "leader");
  registerLeader("add_multileader", "multileader");

  server.registerTool(
    "create_table",
    {
      description: "Create a table annotation.",
      inputSchema: {
        rows: z.number().int().positive().max(TABLE_LIMITS.maxRows),
        cols: z.number().int().positive().max(TABLE_LIMITS.maxColumns),
        position: pointSchema,
        style: z.string().optional(),
        layer: z.string().optional(),
      },
    },
    async (args) => {
      try {
        validateTableLayout({ rows: args.rows, cols: args.cols, cells: [] });
        const id = createAnnotationEntity(
          session,
          "table",
          [args.position.x, args.position.y],
          {
            ...args,
            cells: Array.from({ length: args.rows }, () =>
              Array.from({ length: args.cols }, () => ""),
            ),
          },
          args.layer,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "set_table_cell",
    {
      description: "Set a table cell value within table bounds.",
      inputSchema: {
        table_id: z.string().min(1),
        row: z.number().int().nonnegative(),
        col: z.number().int().nonnegative(),
        content: z.string(),
      },
    },
    async (args) => {
      try {
        const table = session.sceneGraph.getEntity(args.table_id);
        if (!table || table.type !== "table") {
          return mcpJson({ success: false, error: `Table not found: ${args.table_id}` });
        }
        const currentLayout = validateTableLayout(table.properties);
        const cells = structuredClone(currentLayout.cells) as unknown[][];
        const rows =
          typeof table.properties?.rows === "number" && table.properties.rows > 0
            ? table.properties.rows
            : cells.length;
        const cols =
          typeof table.properties?.cols === "number" && table.properties.cols > 0
            ? table.properties.cols
            : cells[0]?.length ?? 0;

        if (args.row < 0 || args.row >= rows || args.col < 0 || args.col >= cols) {
          return mcpJson({
            success: false,
            error: `Cell index (${args.row}, ${args.col}) out of bounds for ${rows}x${cols} table`,
          });
        }

        while (cells.length < rows) {
          cells.push(Array.from({ length: cols }, () => ""));
        }
        if (!Array.isArray(cells[args.row])) {
          cells[args.row] = Array.from({ length: cols }, () => "");
        }
        while (cells[args.row].length < cols) {
          cells[args.row].push("");
        }
        cells[args.row][args.col] = args.content;

        const properties = { ...(table.properties ?? {}), rows, cols, cells };
        validateTableLayout(properties);

        session.sceneGraph.replaceEntity({
          ...table,
          properties,
        });
        return mcpJson({ success: true, entity_ids: [args.table_id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  const registerSymbol = (name: string) => {
    server.registerTool(
      name,
      {
        description: `Add symbol annotation ${name}.`,
        inputSchema: {
          position: pointSchema.optional(),
          circle_id: z.string().optional(),
          entities: z.array(z.string()).optional(),
          roughness: z.string().optional(),
          options: z.record(z.string(), z.unknown()).optional(),
          symbol: z.string().optional(),
          tolerance: z.string().optional(),
          datum: z.string().optional(),
          layer: z.string().optional(),
        },
      },
      async (args) => {
        try {
          let targetEntity: Entity | undefined;
          const referencedEntities: Entity[] = [];

          if (args.circle_id) {
            targetEntity = session.sceneGraph.getEntity(args.circle_id);
            if (!targetEntity) {
              return mcpJson({
                success: false,
                error: `Referenced entity not found: ${args.circle_id}`,
              });
            }
            referencedEntities.push(targetEntity);
          }

          if (args.entities && args.entities.length > 0) {
            for (const entId of args.entities) {
              const found = session.sceneGraph.getEntity(entId);
              if (!found) {
                return mcpJson({
                  success: false,
                  error: `Referenced entity not found: ${entId}`,
                });
              }
              referencedEntities.push(found);
            }
          }

          let coords: number[];
          const extraProps: Record<string, unknown> = {};

          if (name === "add_center_mark") {
            if (targetEntity) {
              const info = getEntityCenterAndRadius(targetEntity);
              const pos = args.position ?? info.center;
              coords = [pos.x, pos.y];
              if (info.radius !== undefined) {
                extraProps.radius = info.radius;
              }
            } else if (referencedEntities.length > 0) {
              const info = getEntityCenterAndRadius(referencedEntities[0]);
              const pos = args.position ?? info.center;
              coords = [pos.x, pos.y];
              if (info.radius !== undefined) {
                extraProps.radius = info.radius;
              }
            } else {
              const pos = args.position ?? { x: 0, y: 0 };
              coords = [pos.x, pos.y];
            }
          } else if (name === "add_center_line") {
            if (referencedEntities.length > 0) {
              coords = computeCenterLineCoords(referencedEntities);
            } else if (args.position) {
              coords = [args.position.x - 10, args.position.y, args.position.x + 10, args.position.y];
            } else {
              coords = [0, 0, 20, 0];
            }
          } else {
            let pos = args.position;
            if (!pos && referencedEntities.length > 0) {
              pos = getEntityCenterAndRadius(referencedEntities[0]).center;
            }
            const resolved = pos ?? { x: 0, y: 0 };
            coords = [resolved.x, resolved.y];
          }

          const id = createAnnotationEntity(
            session,
            "symbol",
            coords,
            {
              subtype: name,
              ...args,
              ...extraProps,
            },
            args.layer,
          );
          return mcpJson({ success: true, entity_ids: [id] });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  registerSymbol("add_surface_finish_symbol");
  registerSymbol("add_weld_symbol");
  registerSymbol("add_gdt_frame");
  registerSymbol("add_center_mark");
  registerSymbol("add_center_line");
}
