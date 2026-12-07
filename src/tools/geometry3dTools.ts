import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity3D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { lengthUnitSchema, toolError } from "../utils/common.js";
import { normalizeLengthUnit, toMillimetres } from "./units.js";
import { mcpJson } from "./mcpJson.js";

const posNum = z.number().positive();
const optNum = z.number().optional();
const centerOpts = { cx: optNum, cy: optNum, cz: optNum };
const commonOpts = { layer: z.string().optional(), unit: lengthUnitSchema };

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
    { width: posNum, height: posNum, depth: posNum, x: optNum, y: optNum, z: optNum, ...commonOpts },
    (a) => createPrimitive("box", [a.x ?? 0, a.y ?? 0, a.z ?? 0, a.width, a.height, a.depth], a.unit, a.layer),
  );

  regSolid(
    "create_sphere",
    "Create a sphere solid.",
    { radius: posNum, ...centerOpts, segments: z.number().int().positive().optional(), ...commonOpts },
    (a) => createPrimitive("sphere", [a.cx ?? 0, a.cy ?? 0, a.cz ?? 0, a.radius], a.unit, a.layer, { segments: a.segments ?? 24 }),
  );

  regSolid(
    "create_cylinder",
    "Create a vertical cylinder solid.",
    { radius: posNum, height: posNum, ...centerOpts, segments: z.number().int().positive().optional(), ...commonOpts },
    (a) => createPrimitive("cylinder", [a.cx ?? 0, a.cy ?? 0, a.cz ?? 0, a.radius, a.height], a.unit, a.layer, { segments: a.segments ?? 24 }),
  );

  regSolid(
    "create_cone",
    "Create a frustum or cone solid.",
    { bottomRadius: z.number().nonnegative(), topRadius: z.number().nonnegative(), height: posNum, ...centerOpts, ...commonOpts },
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
    { majorRadius: posNum, minorRadius: posNum, ...centerOpts, ...commonOpts },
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
    { profile_id: z.string().min(1), height: posNum, ...commonOpts },
    (a) => geometry.createPrismAsync(a.profile_id, toMillimetres(a.height, normalizeLengthUnit(a.unit)), a.layer),
  );

  regSolid(
    "create_revolution",
    "Create a 3D revolved solid from a 2D profile around a 2D axis line.",
    {
      profile_id: z.string().min(1),
      axis: z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() }),
      angle: posNum.optional(),
      ...commonOpts,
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
