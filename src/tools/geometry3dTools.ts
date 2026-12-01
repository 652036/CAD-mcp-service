import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CadSession } from "../session/index.js";
import { normalizeLengthUnit, toMillimetres } from "./units.js";
import { mcpJson } from "./mcpJson.js";

const lengthUnitSchema = z
  .enum(["mm", "cm", "m", "in", "inch", "ft"])
  .optional();

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

export const GEOMETRY_3D_TOOL_NAMES = [
  "create_box",
  "create_sphere",
  "create_cylinder",
  "create_cone",
  "create_torus",
  "create_prism",
  "create_revolution",
] as const;

export function registerGeometry3dTools(
  server: McpServer,
  session: CadSession,
): void {
  const geometry = session.geometryEngine;

  server.registerTool(
    "create_box",
    {
      description: "Create a box solid at origin with width, height, and depth.",
      inputSchema: {
        width: z.number().positive(),
        height: z.number().positive(),
        depth: z.number().positive(),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const layer = geometry.ensureLayerForCreate(args.layer);
        const id = await geometry.createSolidAsync({
          type: "box",
          coords: [
            toMillimetres(args.x ?? 0, unit),
            toMillimetres(args.y ?? 0, unit),
            toMillimetres(args.z ?? 0, unit),
            toMillimetres(args.width, unit),
            toMillimetres(args.height, unit),
            toMillimetres(args.depth, unit),
          ],
          layer,
        });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_sphere",
    {
      description: "Create a sphere solid.",
      inputSchema: {
        radius: z.number().positive(),
        cx: z.number().optional(),
        cy: z.number().optional(),
        cz: z.number().optional(),
        segments: z.number().int().positive().optional(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const layer = geometry.ensureLayerForCreate(args.layer);
        const id = await geometry.createSolidAsync({
          type: "sphere",
          coords: [
            toMillimetres(args.cx ?? 0, unit),
            toMillimetres(args.cy ?? 0, unit),
            toMillimetres(args.cz ?? 0, unit),
            toMillimetres(args.radius, unit),
          ],
          layer,
          properties: { segments: args.segments ?? 24 },
        });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_cylinder",
    {
      description: "Create a vertical cylinder solid.",
      inputSchema: {
        radius: z.number().positive(),
        height: z.number().positive(),
        cx: z.number().optional(),
        cy: z.number().optional(),
        cz: z.number().optional(),
        segments: z.number().int().positive().optional(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const layer = geometry.ensureLayerForCreate(args.layer);
        const id = await geometry.createSolidAsync({
          type: "cylinder",
          coords: [
            toMillimetres(args.cx ?? 0, unit),
            toMillimetres(args.cy ?? 0, unit),
            toMillimetres(args.cz ?? 0, unit),
            toMillimetres(args.radius, unit),
            toMillimetres(args.height, unit),
          ],
          layer,
          properties: { segments: args.segments ?? 24 },
        });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_cone",
    {
      description: "Create a frustum or cone solid.",
      inputSchema: {
        bottomRadius: z.number().nonnegative(),
        topRadius: z.number().nonnegative(),
        height: z.number().positive(),
        cx: z.number().optional(),
        cy: z.number().optional(),
        cz: z.number().optional(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        if (args.bottomRadius === 0 && args.topRadius === 0) {
          return mcpJson({
            success: false,
            error: "At least one cone radius must be positive",
          });
        }
        const unit = normalizeLengthUnit(args.unit);
        const layer = geometry.ensureLayerForCreate(args.layer);
        const id = await geometry.createSolidAsync({
          type: "cone",
          coords: [
            toMillimetres(args.cx ?? 0, unit),
            toMillimetres(args.cy ?? 0, unit),
            toMillimetres(args.cz ?? 0, unit),
            toMillimetres(args.bottomRadius, unit),
            toMillimetres(args.topRadius, unit),
            toMillimetres(args.height, unit),
          ],
          layer,
        });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_torus",
    {
      description: "Create a torus solid (requires minorRadius < majorRadius).",
      inputSchema: {
        majorRadius: z.number().positive(),
        minorRadius: z.number().positive(),
        cx: z.number().optional(),
        cy: z.number().optional(),
        cz: z.number().optional(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        if (args.minorRadius >= args.majorRadius) {
          return mcpJson({
            success: false,
            error: `Invalid torus dimensions: minorRadius (${args.minorRadius}) must be strictly less than majorRadius (${args.majorRadius}) to avoid self-intersection`,
          });
        }
        const unit = normalizeLengthUnit(args.unit);
        const layer = geometry.ensureLayerForCreate(args.layer);
        const id = await geometry.createSolidAsync({
          type: "torus",
          coords: [
            toMillimetres(args.cx ?? 0, unit),
            toMillimetres(args.cy ?? 0, unit),
            toMillimetres(args.cz ?? 0, unit),
            toMillimetres(args.majorRadius, unit),
            toMillimetres(args.minorRadius, unit),
          ],
          layer,
        });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_prism",
    {
      description: "Create an extruded 3D prism solid from a 2D profile entity and height.",
      inputSchema: {
        profile_id: z.string().min(1),
        height: z.number().positive(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const heightMm = toMillimetres(args.height, unit);
        const id = await geometry.createPrismAsync(
          args.profile_id,
          heightMm,
          args.layer,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_revolution",
    {
      description: "Create a 3D revolved solid from a 2D profile around a 2D axis line.",
      inputSchema: {
        profile_id: z.string().min(1),
        axis: z.object({
          x1: z.number(),
          y1: z.number(),
          x2: z.number(),
          y2: z.number(),
        }),
        angle: z.number().positive().optional(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const axisMm = {
          x1: toMillimetres(args.axis.x1, unit),
          y1: toMillimetres(args.axis.y1, unit),
          x2: toMillimetres(args.axis.x2, unit),
          y2: toMillimetres(args.axis.y2, unit),
        };
        const id = await geometry.createRevolutionAsync(
          args.profile_id,
          axisMm,
          args.angle ?? Math.PI * 2,
          args.layer,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
