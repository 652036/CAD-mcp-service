import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity2D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import {
  capEntityIds,
  capNotFoundIds,
  DEFAULT_ENTITY_IDS_LIMIT,
  createJsonValueSchema,
  createPaginationSchema,
  DEFAULT_LAYER,
  formatUnknownEntityIdsWarning,
  hasUnsafePropertyKeyDeep,
  isUnsafePropertyKey,
  paginateItems,
  sanitizeJsonValue,
  toolError,
} from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { arcSweepAngle, distance, ellipsePerimeter, pointsFromCoords, splineArcLength } from "../utils/math2d.js";
import { sanitizeEntitiesForMcp, sanitizeEntityForMcp } from "../utils/mcpEntitySerializer.js";
import { validateTableLayout } from "../utils/tableLimits.js";
import { mcpJson } from "./mcpJson.js";
import { computeBBox } from "./preview/svgPreview.js";

const reqId = (description: string) => z.string().min(1).describe(description);
const isClosedEntity = (e: Entity2D): boolean =>
  e.type === "polygon" ? e.properties?.closed !== false : e.type === "polyline" && e.closed === true;
const getEntityProp = (e: Entity, prop: string): unknown => {
  if (isUnsafePropertyKey(prop)) return undefined;
  if (Object.prototype.hasOwnProperty.call(e, prop)) return e[prop as keyof Entity];
  if (e.properties && Object.prototype.hasOwnProperty.call(e.properties, prop)) return e.properties[prop];
  return undefined;
};
const valuesMatch = (a: unknown, b: unknown): boolean =>
  typeof a === "object" && a !== null && typeof b === "object" && b !== null
    ? JSON.stringify(a) === JSON.stringify(b)
    : Object.is(a, b);

export function getCurveLengthValue(entity: Entity2D): number {
  const c = entity.coords;
  switch (entity.type) {
    case "line": return c.length >= 4 ? distance({ x: c[0], y: c[1] }, { x: c[2], y: c[3] }) : 0;
    case "circle": return c.length >= 3 ? 2 * Math.PI * Math.abs(c[2]) : 0;
    case "arc": return c.length >= 5 ? Math.abs(c[2]) * arcSweepAngle(c[3], c[4]) : 0;
    case "ellipse": return c.length >= 4 ? ellipsePerimeter(c[2], c[3]) : 0;
    case "rectangle": return c.length >= 4 ? 2 * (Math.abs(c[2]) + Math.abs(c[3])) : 0;
    case "polygon": case "polyline": {
      const pts = pointsFromCoords(c);
      let sum = 0;
      for (let i = 1; i < pts.length; i++) sum += distance(pts[i - 1], pts[i]);
      if (pts.length >= 2 && isClosedEntity(entity)) sum += distance(pts[pts.length - 1], pts[0]);
      return sum;
    }
    case "spline":
      return splineArcLength(pointsFromCoords(c), typeof entity.properties?.degree === "number" ? entity.properties.degree : 3);
    default: return 0;
  }
}

function validateEntityCoords(entity: Entity, c: number[]): string | null {
  if (c.length === 0 || c.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
    return "coords must be a non-empty array of finite numbers";
  }
  const t = entity.type;
  switch (t) {
    case "point": case "text": case "mtext":
      return c.length === 2 ? null : `${t} coords must have exactly 2 values [x, y]`;
    case "line": return c.length === 4 ? null : "line coords must have exactly 4 values [x1, y1, x2, y2]";
    case "circle": return c.length !== 3 ? "circle coords must have exactly 3 values [cx, cy, r]" : c[2] <= 0 ? "circle radius must be positive" : null;
    case "arc": return c.length !== 5 ? "arc coords must have exactly 5 values [cx, cy, r, startAngle, endAngle]" : c[2] <= 0 ? "arc radius must be positive" : null;
    case "ellipse": return c.length !== 4 && c.length !== 5 ? "ellipse coords must have 4 or 5 values [cx, cy, rx, ry, rotation]" : c[2] <= 0 || c[3] <= 0 ? "ellipse radii rx and ry must be positive" : null;
    case "rectangle": return c.length !== 4 ? "rectangle coords must have exactly 4 values [x, y, width, height]" : c[2] <= 0 || c[3] <= 0 ? "rectangle width and height must be positive" : null;
    case "polygon": return c.length >= 6 && c.length % 2 === 0 ? null : "polygon coords must contain at least 3 (x, y) vertices";
    case "polyline": case "spline": return c.length >= 4 && c.length % 2 === 0 ? null : `${t} coords must contain at least 2 (x, y) points`;
    case "box": return c.length !== 6 ? "box coords must have 6 values [x, y, z, width, height, depth]" : c[3] <= 0 || c[4] <= 0 || c[5] <= 0 ? "box dimensions must be positive" : null;
    case "sphere": return c.length !== 4 ? "sphere coords must have 4 values [cx, cy, cz, radius]" : c[3] <= 0 ? "sphere radius must be positive" : null;
    case "cylinder": return c.length !== 5 ? "cylinder coords must have 5 values [cx, cy, cz, radius, height]" : c[3] <= 0 || c[4] <= 0 ? "cylinder radius and height must be positive" : null;
    case "cone":
      return c.length !== 6 ? "cone coords must have 6 values [cx, cy, cz, bottomRadius, topRadius, height]"
        : c[3] < 0 || c[4] < 0 || (c[3] === 0 && c[4] === 0) || c[5] <= 0
          ? "cone radii must be non-negative (at least one positive) and height must be positive" : null;
    case "torus":
      return c.length !== 5 ? "torus coords must have 5 values [cx, cy, cz, majorRadius, minorRadius]"
        : c[3] <= 0 || c[4] <= 0 || c[4] >= c[3] ? "torus requires positive radii with minorRadius < majorRadius" : null;
    default: return c.length >= 2 ? null : "coords must contain at least 2 values";
  }
}

export function patchEntityProperties(entity: Entity, patch: Record<string, unknown>): Entity {
  if (hasUnsafePropertyKeyDeep(patch)) {
    throw new Error("Cannot set unsafe property key in entity properties");
  }
  const nextProps: Record<string, unknown> = {};
  if (entity.properties) {
    for (const [k, v] of Object.entries(entity.properties)) {
      if (!isUnsafePropertyKey(k)) nextProps[k] = v;
    }
  }
  for (const [k, v] of Object.entries(patch)) {
    nextProps[k] = sanitizeJsonValue(v);
  }
  return { ...entity, properties: nextProps };
}

export const QUERY_TOOL_NAMES = [
  "get_entity_type", "find_entities_by_layer", "find_entities_in_region",
  "find_entities_by_property", "get_bounding_box", "get_curve_length",
  "set_entity_property", "set_entity_color", "set_entity_linetype", "set_entity_lineweight",
] as const;

export function registerQueryTools(server: McpServer, session: CadSession): void {
  const { sceneGraph } = session;
  const isVisible = (e: Entity) => sceneGraph.getLayers().get(e.layer ?? DEFAULT_LAYER)?.visible !== false;

  server.registerTool(
    "get_entity_type",
    {
      description: "Get the entity type string for a specific entity id.",
      inputSchema: { entity_id: reqId("Entity ID to inspect.") },
    },
    async ({ entity_id }) => {
      const entity = sceneGraph.getEntity(entity_id);
      return entity
        ? mcpJson({ success: true, data: { entity_id, type: entity.type } })
        : mcpJson({ success: false, error: `Entity not found: ${entity_id}` });
    },
  );

  server.registerTool(
    "find_entities_by_layer",
    {
      description: "Return entities assigned to a specific layer name with pagination (default 200, max 1000). Hidden layers are excluded unless include_hidden is true.",
      inputSchema: {
        layer_name: reqId("Exact layer name to query."),
        include_hidden: z.boolean().optional().describe("Include entities even if the layer is currently hidden (defaults to false)."),
        ...createPaginationSchema(),
      },
    },
    async ({ layer_name, include_hidden, limit, offset }) => {
      const matched = sceneGraph.listEntitiesByLayer(layer_name, include_hidden === true);
      const page = paginateItems(matched, { limit, offset });
      return mcpJson({
        success: true,
        entity_ids: page.items.map((e) => e.id),
        data: {
          entities: sanitizeEntitiesForMcp(page.items),
          count: page.count,
          total_count: page.total_count,
          offset: page.offset,
          limit: page.limit,
          has_more: page.has_more,
          layer_name,
        },
      });
    },
  );

  server.registerTool(
    "find_entities_in_region",
    {
      description: "Find entities whose bounding boxes intersect the given region with pagination (default 200, max 1000). Hidden layers are excluded unless include_hidden is true.",
      inputSchema: {
        x1: z.number().describe("First corner X coordinate of the search box in mm."),
        y1: z.number().describe("First corner Y coordinate of the search box in mm."),
        x2: z.number().describe("Opposite corner X coordinate of the search box in mm."),
        y2: z.number().describe("Opposite corner Y coordinate of the search box in mm."),
        include_hidden: z.boolean().optional().describe("Include entities on hidden layers (defaults to false)."),
        ...createPaginationSchema(),
      },
    },
    async ({ x1, y1, x2, y2, include_hidden, limit, offset }) => {
      const [minX, maxX, minY, maxY] = [Math.min(x1, x2), Math.max(x1, x2), Math.min(y1, y2), Math.max(y1, y2)];
      const matched = sceneGraph.findEntitiesInRegion(minX, minY, maxX, maxY, include_hidden === true);
      const page = paginateItems(matched, { limit, offset });
      return mcpJson({
        success: true,
        entity_ids: page.items.map((e) => e.id),
        data: {
          entities: sanitizeEntitiesForMcp(page.items),
          count: page.count,
          total_count: page.total_count,
          offset: page.offset,
          limit: page.limit,
          has_more: page.has_more,
          region: { minX, minY, maxX, maxY },
        },
      });
    },
  );

  server.registerTool(
    "find_entities_by_property",
    {
      description: "Find entities by direct field or property-bag value using exact matching with pagination (default 200, max 1000). Hidden layers are excluded unless include_hidden is true.",
      inputSchema: {
        property: reqId("Direct entity field name or custom property-bag key to match."),
        value: createJsonValueSchema("Exact JSON value to match against the property (string, number, boolean, null, array, or object)."),
        include_hidden: z.boolean().optional().describe("Include entities on hidden layers (defaults to false)."),
        ...createPaginationSchema(),
      },
    },
    async ({ property, value, include_hidden, limit, offset }) => {
      const includeHidden = include_hidden === true;
      const matched = sceneGraph.listEntities().filter(
        (e) => (includeHidden || isVisible(e)) && valuesMatch(getEntityProp(e, property), value),
      );
      const page = paginateItems(matched, { limit, offset });
      return mcpJson({
        success: true,
        entity_ids: page.items.map((e) => e.id),
        data: {
          entities: sanitizeEntitiesForMcp(page.items),
          count: page.count,
          total_count: page.total_count,
          offset: page.offset,
          limit: page.limit,
          has_more: page.has_more,
          property,
          value,
        },
      });
    },
  );

  server.registerTool(
    "get_bounding_box",
    {
      description: "Compute a bounding box for all visible entities or a selected subset. Hidden layers are excluded unless include_hidden is true.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional().describe("Optional subset of entity IDs to compute bounds for."),
        include_hidden: z.boolean().optional().describe("Include entities on hidden layers (defaults to false)."),
      },
    },
    async ({ entity_ids, include_hidden }) => {
      const includeHidden = include_hidden === true;
      const selected = entity_ids?.length ? new Set(entity_ids) : null;
      const entities = sceneGraph
        .listEntities()
        .filter((e): e is Entity2D => is2dEntity(e) && (includeHidden || isVisible(e)) && (!selected || selected.has(e.id)));
      return mcpJson({
        success: true, ...capEntityIds(entities.map((e) => e.id)),
        data: { bbox: computeBBox(entities), entity_count: entities.length },
      });
    },
  );

  server.registerTool(
    "get_curve_length",
    {
      description: "Measure length or perimeter for a 2D entity in internal millimetres.",
      inputSchema: { entity_id: reqId("Entity ID of the 2D curve to measure.") },
    },
    async ({ entity_id }) => {
      const entity = sceneGraph.getEntity(entity_id);
      if (!entity) return mcpJson({ success: false, error: `Entity not found: ${entity_id}` });
      if (!is2dEntity(entity)) return mcpJson({ success: false, error: `Curve length is only supported for 2D entities: ${entity_id}` });
      return mcpJson({ success: true, data: { entity_id, type: entity.type, length: getCurveLengthValue(entity) } });
    },
  );

  server.registerTool(
    "set_entity_property",
    {
      description: "Set a mutable entity field (`layer`, `coords`, `closed`, `properties`) or a custom property-bag value. Reserved fields id and type cannot be changed.",
      inputSchema: {
        entity_id: reqId("Entity ID to modify."),
        property: reqId("Mutable field name (layer, coords, closed, properties) or custom property key."),
        value: createJsonValueSchema("New JSON value to assign to the property (string, number, boolean, null, array, or object)."),
      },
    },
    async ({ entity_id, property, value }) => {
      try {
        if (property === "id" || property === "type") {
          return mcpJson({ success: false, error: `Cannot modify reserved field: ${property}` });
        }
        if (isUnsafePropertyKey(property)) {
          return mcpJson({ success: false, error: `Cannot modify unsafe property key: ${property}` });
        }
        const entity = sceneGraph.getEntity(entity_id);
        if (!entity) return mcpJson({ success: false, error: `Entity not found: ${entity_id}` });

        let next: Entity;
        if (property === "layer") {
          const res = sceneGraph.setEntityLayer([entity_id], String(value));
          if (res.missingLayer) return mcpJson({ success: false, error: `Layer not found: ${String(value)}` });
          next = sceneGraph.getEntity(entity_id)!;
        } else {
          if (property === "coords") {
            if (!Array.isArray(value)) return mcpJson({ success: false, error: "coords must be an array of finite numbers" });
            const err = validateEntityCoords(entity, value as number[]);
            if (err) return mcpJson({ success: false, error: err });
            next = { ...entity, coords: [...(value as number[])] };
          } else if (property === "closed") {
            if (entity.type !== "polyline" && entity.type !== "polygon") {
              return mcpJson({ success: false, error: "closed can only be set on polyline or polygon entities" });
            }
            if (typeof value !== "boolean") return mcpJson({ success: false, error: "closed must be a boolean value" });
            next = entity.type === "polyline" ? { ...entity, closed: value } : patchEntityProperties(entity, { closed: value });
          } else if (property === "properties") {
            if (value === null || typeof value !== "object" || Array.isArray(value)) {
              return mcpJson({ success: false, error: "properties must be an object" });
            }
            if (hasUnsafePropertyKeyDeep(value)) {
              return mcpJson({ success: false, error: "properties contains unsafe property key" });
            }
            next = { ...entity, properties: sanitizeJsonValue(value as Record<string, unknown>) };
          } else {
            if (hasUnsafePropertyKeyDeep(value)) {
              return mcpJson({ success: false, error: `Property "${property}" value contains unsafe property key` });
            }
            next = patchEntityProperties(entity, { [property]: value });
          }
          if (next.type === "table") validateTableLayout(next.properties);
          sceneGraph.replaceEntity(next);
        }
        return mcpJson({ success: true, entity_ids: [entity_id], data: { entity: sanitizeEntityForMcp(next) } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  for (const [name, prop, propDesc] of [
    ["set_entity_color", "color", "CSS/hex color string to apply (e.g. #ff0000)."],
    ["set_entity_linetype", "linetype", "Linetype name to apply (e.g. CONTINUOUS, DASHED, CENTER)."],
    ["set_entity_lineweight", "lineweight", "Non-negative lineweight value in mm (e.g. 0.35)."],
  ] as const) {
    server.registerTool(
      name,
      {
        description: `Set entity ${prop} display metadata on one or more entities.`,
        inputSchema: {
          entity_ids: z.array(z.string()).min(1).describe("Entity IDs to update."),
          [prop]: prop === "lineweight" ? z.number().nonnegative().describe(propDesc) : reqId(propDesc),
        },
      },
      async (args) => {
        try {
          const updated: Entity[] = [];
          const notFound: string[] = [];
          for (const id of args.entity_ids as string[]) {
            const entity = sceneGraph.getEntity(id);
            if (!entity) notFound.push(id);
            else updated.push(patchEntityProperties(entity, { [prop]: args[prop] }));
          }
          if (updated.length === 0) {
            const cappedNotFound = capNotFoundIds(notFound);
            return mcpJson({
              success: false,
              error: `No matching entities found: ${cappedNotFound.not_found.join(", ")}${cappedNotFound.not_found_truncated ? ` (and ${notFound.length - cappedNotFound.not_found.length} more)` : ""}`,
              data: { updated: [], updated_count: 0, ...cappedNotFound },
            });
          }
          sceneGraph.replaceEntities(updated);
          const ids = updated.map((e) => e.id);
          return mcpJson({
            success: true,
            ...capEntityIds(ids),
            data: { updated_count: ids.length, ...(ids.length <= DEFAULT_ENTITY_IDS_LIMIT ? { updated: ids } : {}), ...capNotFoundIds(notFound) },
            warnings: notFound.length > 0 ? [formatUnknownEntityIdsWarning(notFound)] : undefined,
          });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  }
}
