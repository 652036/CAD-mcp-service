import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity3D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { createLengthUnitSchema, toolError } from "../utils/common.js";
import { normalizeLengthUnit, toMillimetres } from "./units.js";
import { mcpJson } from "./mcpJson.js";

const posNum = (desc: string) => z.number().positive().describe(desc);
const optNum = (desc: string) => z.number().optional().describe(desc);
const centerOpts = () => ({
  cx: optNum("Center X coordinate (default 0)."),
  cy: optNum("Center Y coordinate (default 0)."),
  cz: optNum("Center Z coordinate (default 0)."),
});
const commonOpts = () => ({
  layer: z.string().optional().describe('Target layer name (default "0").'),
  unit: createLengthUnitSchema("Length unit for coordinates and dimensions (default mm)."),
});

export const GEOMETRY_3D_TOOL_NAMES = [
  "create_box",
  "create_sphere",
  "create_cylinder",
  "create_cone",
  "create_torus",
  "create_prism",
  "create_revolution",
] as const;

export function registerGeometry3dTools(server: McpServer, session: CadSession): void {
  const geometry = session.geometryEngine;

  const regSolid = <T extends Record<string, z.ZodTypeAny>>(
    name: string,
    description: string,
    inputSchema: T,
    run: (args: { [K in keyof T]: z.infer<T[K]> }) => Promise<string>,
  ) => {
    (server.registerTool as Function)(name, { description, inputSchema }, async (args: unknown) => {
      try {
        const id = await run(args as { [K in keyof T]: z.infer<T[K]> });
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    });
  };

  const createPrimitive = async (
    type: Entity3D["type"],
    rawCoords: number[],
    unitArg: string | undefined,
    layerArg: string | undefined,
    properties?: Record<string, unknown>,
  ): Promise<string> => {
    const unit = normalizeLengthUnit(unitArg);
    const layer = geometry.ensureLayerForCreate(layerArg);
    return geometry.createSolidAsync({
      type,
      coords: rawCoords.map((v) => toMillimetres(v, unit)),
      layer,
      ...(properties ? { properties } : {}),
    });
  };

  regSolid(
    "create_box",
    "Create a box solid at origin with width, height, and depth.",
    {
      width: posNum("Box width along X."),
      height: posNum("Box height along Y."),
      depth: posNum("Box depth along Z."),
      x: optNum("Origin X coordinate (default 0)."),
      y: optNum("Origin Y coordinate (default 0)."),
      z: optNum("Origin Z coordinate (default 0)."),
      ...commonOpts(),
    },
    (a) => createPrimitive("box", [a.x ?? 0, a.y ?? 0, a.z ?? 0, a.width, a.height, a.depth], a.unit, a.layer),
  );

  regSolid(
    "create_sphere",
    "Create a sphere solid.",
    {
      radius: posNum("Sphere radius."),
      ...centerOpts(),
      segments: z.number().int().positive().optional().describe("Tessellation segment count (default 24)."),
      ...commonOpts(),
    },
    (a) => createPrimitive("sphere", [a.cx ?? 0, a.cy ?? 0, a.cz ?? 0, a.radius], a.unit, a.layer, { segments: a.segments ?? 24 }),
  );

  regSolid(
    "create_cylinder",
    "Create a vertical cylinder solid.",
    {
      radius: posNum("Cylinder radius."),
      height: posNum("Cylinder height along Z."),
      ...centerOpts(),
      segments: z.number().int().positive().optional().describe("Tessellation segment count (default 24)."),
      ...commonOpts(),
    },
    (a) => createPrimitive("cylinder", [a.cx ?? 0, a.cy ?? 0, a.cz ?? 0, a.radius, a.height], a.unit, a.layer, { segments: a.segments ?? 24 }),
  );

  regSolid(
    "create_cone",
    "Create a frustum or cone solid.",
    {
      bottomRadius: z.number().nonnegative().describe("Bottom radius (0 for an inverted cone)."),
      topRadius: z.number().nonnegative().describe("Top radius (0 for a pointed cone)."),
      height: posNum("Cone or frustum height along Z."),
      ...centerOpts(),
      ...commonOpts(),
    },
    async (a) => {
      if (a.bottomRadius === 0 && a.topRadius === 0) {
        throw new Error("At least one cone radius must be positive");
      }
      return createPrimitive("cone", [a.cx ?? 0, a.cy ?? 0, a.cz ?? 0, a.bottomRadius, a.topRadius, a.height], a.unit, a.layer);
    },
  );

  regSolid(
    "create_torus",
    "Create a torus solid (requires minorRadius < majorRadius).",
    {
      majorRadius: posNum("Major radius from center to tube centerline."),
      minorRadius: posNum("Tube minor radius (must be < majorRadius)."),
      ...centerOpts(),
      ...commonOpts(),
    },
    async (a) => {
      if (a.minorRadius >= a.majorRadius) {
        throw new Error(
          `Invalid torus dimensions: minorRadius (${a.minorRadius}) must be strictly less than majorRadius (${a.majorRadius}) to avoid self-intersection`,
        );
      }
      return createPrimitive("torus", [a.cx ?? 0, a.cy ?? 0, a.cz ?? 0, a.majorRadius, a.minorRadius], a.unit, a.layer);
    },
  );

  regSolid(
    "create_prism",
    "Create an extruded 3D prism solid from a 2D profile entity and height.",
    {
      profile_id: z.string().min(1).describe("Entity ID of the closed 2D profile to extrude."),
      height: posNum("Extrusion height along Z."),
      ...commonOpts(),
    },
    (a) => geometry.createPrismAsync(a.profile_id, toMillimetres(a.height, normalizeLengthUnit(a.unit)), a.layer),
  );

  regSolid(
    "create_revolution",
    "Create a 3D revolved solid from a 2D profile around a 2D axis line.",
    {
      profile_id: z.string().min(1).describe("Entity ID of the 2D profile to revolve."),
      axis: z.object({
        x1: z.number().describe("Axis start point X coordinate."),
        y1: z.number().describe("Axis start point Y coordinate."),
        x2: z.number().describe("Axis end point X coordinate."),
        y2: z.number().describe("Axis end point Y coordinate."),
      }).describe("2D revolution axis segment ({x1, y1, x2, y2})."),
      angle: z.number().positive().optional().describe("Revolution angle in radians (default 2π)."),
      ...commonOpts(),
    },
    (a) => {
      const u = normalizeLengthUnit(a.unit);
      const axisMm = {
        x1: toMillimetres(a.axis.x1, u),
        y1: toMillimetres(a.axis.y1, u),
        x2: toMillimetres(a.axis.x2, u),
        y2: toMillimetres(a.axis.y2, u),
      };
      return geometry.createRevolutionAsync(a.profile_id, axisMm, a.angle ?? Math.PI * 2, a.layer);
    },
  );
}
