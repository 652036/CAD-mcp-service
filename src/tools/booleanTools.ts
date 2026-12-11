import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { mcpJson } from "./mcpJson.js";

const reqId = (description: string) => z.string().min(1).describe(description);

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
      {
        solid_id_a: reqId(`Primary (target) 3D solid ID for boolean ${op}.`),
        solid_id_b: reqId(`Secondary (tool) 3D solid ID for boolean ${op}.`),
      },
      (a) => geometry.createBooleanResultAsync(op, a.solid_id_a, a.solid_id_b),
    );
  }

  regOp(
    "fillet_3d",
    "Apply a 3D B-Rep fillet to selected (or all) sharp edges of a solid.",
    {
      solid_id: reqId("Target 3D solid ID."),
      radius: z.number().positive().describe("Fillet radius in mm (positive number)."),
      edge_ids: z.array(z.string().min(1)).optional().describe("Optional edge IDs to fillet (defaults to all sharp edges)."),
    },
    (a) => geometry.filletSolidAsync(a.solid_id, a.radius, a.edge_ids),
  );

  regOp(
    "chamfer_3d",
    "Apply a 3D B-Rep chamfer to selected (or all) sharp edges of a solid.",
    {
      solid_id: reqId("Target 3D solid ID."),
      distance: z.number().positive().describe("Chamfer distance in mm (positive number)."),
      edge_ids: z.array(z.string().min(1)).optional().describe("Optional edge IDs to chamfer (defaults to all sharp edges)."),
    },
    (a) => geometry.chamferSolidAsync(a.solid_id, a.distance, a.edge_ids),
  );

  regOp(
    "shell",
    "Hollow out a 3D solid with a specified wall thickness and optional open faces.",
    {
      solid_id: reqId("Target 3D solid ID to hollow out."),
      thickness: z.number().positive().describe("Shell wall thickness in mm (positive number)."),
      open_faces: z.array(z.string().min(1)).optional().describe("Optional face IDs to remove as shell openings."),
    },
    (a) => geometry.shellSolidAsync(a.solid_id, a.thickness, a.open_faces),
  );

  regOp(
    "draft_angle",
    "Apply a B-Rep draft angle (in degrees) to side faces of a 3D solid.",
    {
      solid_id: reqId("Target 3D solid ID."),
      angle: z.number().positive().describe("Draft angle in degrees (positive number)."),
      face_ids: z.array(z.string().min(1)).optional().describe("Optional face IDs to draft (defaults to side faces)."),
      direction: z.array(z.number()).length(3).optional().describe("Optional 3D pull direction vector [dx, dy, dz]."),
    },
    (a) => geometry.draftAngleSolidAsync(a.solid_id, a.angle, a.face_ids, a.direction),
  );

  regOp(
    "loft",
    "Create a 3D lofted solid through two or more 2D profile entities.",
    {
      profiles: z.array(z.string().min(1)).min(2).describe("Ordered list of at least 2 cross-section profile entity IDs."),
      guides: z.array(z.string().min(1)).optional().describe("Optional guide curve entity IDs."),
    },
    (a) => geometry.loftProfilesAsync(a.profiles, a.guides),
  );

  regOp(
    "sweep",
    "Create a 3D swept solid by sweeping a 2D profile along a 2D path curve.",
    {
      profile_id: reqId("2D profile entity ID to sweep."),
      path_id: reqId("2D path curve entity ID to sweep along."),
    },
    (a) => geometry.sweepProfileAsync(a.profile_id, a.path_id),
  );
}
