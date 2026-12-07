import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { mcpJson } from "./mcpJson.js";

const idStr = z.string().min(1);

export const BOOLEAN_TOOL_NAMES = [
  "boolean_union",
  "boolean_subtract",
  "boolean_intersect",
  "fillet_3d",
  "chamfer_3d",
  "shell",
  "draft_angle",
  "loft",
  "sweep",
] as const;

export function registerBooleanTools(server: McpServer, session: CadSession): void {
  const geometry = session.geometryEngine;

  const regOp = <T extends Record<string, z.ZodTypeAny>>(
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

  for (const op of ["union", "subtract", "intersect"] as const) {
    regOp(
      `boolean_${op}`,
      `Perform OCCT B-Rep boolean ${op} on two 3D solids.`,
      { solid_id_a: idStr, solid_id_b: idStr },
      (a) => geometry.createBooleanResultAsync(op, a.solid_id_a, a.solid_id_b),
    );
  }

  regOp(
    "fillet_3d",
    "Apply a 3D B-Rep fillet to selected (or all) sharp edges of a solid.",
    { solid_id: idStr, radius: z.number().positive(), edge_ids: z.array(idStr).optional() },
    (a) => geometry.filletSolidAsync(a.solid_id, a.radius, a.edge_ids),
  );

  regOp(
    "chamfer_3d",
    "Apply a 3D B-Rep chamfer to selected (or all) sharp edges of a solid.",
    { solid_id: idStr, distance: z.number().positive(), edge_ids: z.array(idStr).optional() },
    (a) => geometry.chamferSolidAsync(a.solid_id, a.distance, a.edge_ids),
  );

  regOp(
    "shell",
    "Hollow out a 3D solid with a specified wall thickness and optional open faces.",
    { solid_id: idStr, thickness: z.number().positive(), open_faces: z.array(idStr).optional() },
    (a) => geometry.shellSolidAsync(a.solid_id, a.thickness, a.open_faces),
  );

  regOp(
    "draft_angle",
    "Apply a B-Rep draft angle (in degrees) to side faces of a 3D solid.",
    {
      solid_id: idStr,
      angle: z.number().positive(),
      face_ids: z.array(idStr).optional(),
      direction: z.array(z.number()).length(3).optional(),
    },
    (a) => geometry.draftAngleSolidAsync(a.solid_id, a.angle, a.face_ids, a.direction),
  );

  regOp(
    "loft",
    "Create a 3D lofted solid through two or more 2D profile entities.",
    { profiles: z.array(idStr).min(2), guides: z.array(idStr).optional() },
    (a) => geometry.loftProfilesAsync(a.profiles, a.guides),
  );

  regOp(
    "sweep",
    "Create a 3D swept solid by sweeping a 2D profile along a 2D path curve.",
    { profile_id: idStr, path_id: idStr },
    (a) => geometry.sweepProfileAsync(a.profile_id, a.path_id),
  );
}
