import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CadSession } from "../session/index.js";
import { ensureLayerForCreate, lengthUnitSchema, pointSchema, toolError } from "../utils/common.js";
import { mcpJson } from "./mcpJson.js";
import { normalizeLengthUnit, toMillimetres, type LengthUnit } from "./units.js";

const commonMeta = { layer: z.string().optional(), unit: lengthUnitSchema, attributes: z.record(z.string(), z.unknown()).optional() };

function domainProperties(kind: string, base: Record<string, unknown>, attributes?: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...(attributes ?? {}) };
  for (const [k, v] of Object.entries(base)) if (v !== undefined) result[k] = v;
  result.kind = kind;
  return result;
}

function validateWellDepthAndScreen(args: { depth?: number; screen_from?: number; screen_to?: number }): void {
  for (const [val, label] of [[args.depth, "depth"], [args.screen_from, "screen_from"], [args.screen_to, "screen_to"]] as const) {
    if (val !== undefined && (!Number.isFinite(val) || val < 0)) {
      throw new Error(`Monitoring well ${label} must be a non-negative finite number`);
    }
  }
  if (args.screen_from !== undefined && args.screen_to !== undefined && args.screen_from >= args.screen_to) {
    throw new Error("Monitoring well screen_from must be strictly less than screen_to");
  }
  if (args.depth !== undefined) {
    if (args.screen_from !== undefined && args.screen_from > args.depth) throw new Error("Monitoring well screen_from cannot exceed well depth");
    if (args.screen_to !== undefined && args.screen_to > args.depth) throw new Error("Monitoring well screen_to cannot exceed well depth");
  }
}

export const FIELD_SURVEY_TOOL_NAMES = [
  "create_sampling_point", "create_monitoring_well", "create_profile_line",
  "create_boundary_polygon", "list_entities_by_domain_kind",
] as const;

export function registerFieldSurveyTools(server: McpServer, session: CadSession): void {
  const toCoords = (pts: Array<{ x: number; y: number }>, u: LengthUnit) =>
    pts.flatMap((p) => [toMillimetres(p.x, u), toMillimetres(p.y, u)]);

  const regCreate = <T extends z.ZodRawShape>(
    name: string, description: string, inputSchema: T,
    build: (args: z.infer<z.ZodObject<T>>, unit: LengthUnit, layer: string, sourceUnit?: LengthUnit) => string,
  ) => {
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodRawShape }, async (raw) => {
      try {
        const args = raw as unknown as z.infer<z.ZodObject<T>> & { layer?: string; unit?: string };
        const unit = normalizeLengthUnit(args.unit);
        const layer = ensureLayerForCreate(session.sceneGraph, args.layer);
        const id = build(args, unit, layer, args.unit !== undefined ? unit : undefined);
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    });
  };

  regCreate(
    "create_sampling_point",
    "Create a resource/environment sampling point with optional label, elevation, and attribute metadata.",
    { x: z.number(), y: z.number(), label: z.string().optional(), elevation: z.number().optional(), ...commonMeta },
    (a, u, layer, sourceUnit) => session.sceneGraph.createPoint([toMillimetres(a.x, u), toMillimetres(a.y, u)], {
      layer, properties: domainProperties("sampling_point", { label: a.label, elevation: a.elevation, sourceUnit }, a.attributes),
    }),
  );

  regCreate(
    "create_monitoring_well",
    "Create a monitoring well point with optional depth and screened interval metadata.",
    {
      x: z.number(), y: z.number(), well_id: z.string().optional(),
      depth: z.number().optional(), screen_from: z.number().optional(), screen_to: z.number().optional(), ...commonMeta,
    },
    (a, u, layer, sourceUnit) => {
      validateWellDepthAndScreen(a);
      return session.sceneGraph.createPoint([toMillimetres(a.x, u), toMillimetres(a.y, u)], {
        layer,
        properties: domainProperties(
          "monitoring_well",
          { wellId: a.well_id, depth: a.depth, screenFrom: a.screen_from, screenTo: a.screen_to, sourceUnit },
          a.attributes,
        ),
      });
    },
  );

  regCreate(
    "create_profile_line",
    "Create a profile line used for section sampling and resource/environment transects.",
    { points: z.array(pointSchema).min(2), name: z.string().optional(), ...commonMeta },
    (a, u, layer, sourceUnit) => session.sceneGraph.createPolyline(toCoords(a.points, u), {
      layer, closed: false, properties: domainProperties("profile_line", { name: a.name, sourceUnit }, a.attributes),
    }),
  );

  regCreate(
    "create_boundary_polygon",
    "Create a study boundary or management zone polygon with domain metadata.",
    { points: z.array(pointSchema).min(3), name: z.string().optional(), ...commonMeta },
    (a, u, layer, sourceUnit) => session.sceneGraph.createPolygon(toCoords(a.points, u), {
      layer, properties: domainProperties("boundary_polygon", { name: a.name, closed: true, sourceUnit }, a.attributes),
    }),
  );

  server.registerTool(
    "list_entities_by_domain_kind",
    {
      description: "List entities tagged with a domain kind such as sampling_point, monitoring_well, or profile_line.",
      inputSchema: { kind: z.string().min(1) },
    },
    async (args) => {
      const entities = session.sceneGraph.listEntities().filter((e) => e.properties?.kind === args.kind);
      return mcpJson({ success: true, entity_ids: entities.map((e) => e.id), data: { entities } });
    },
  );
}
