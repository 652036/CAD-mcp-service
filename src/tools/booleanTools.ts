import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CadSession } from "../session/index.js";
import { mcpJson } from "./mcpJson.js";

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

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

export function registerBooleanTools(
  server: McpServer,
  session: CadSession,
): void {
  const geometry = session.geometryEngine;

  const registerBoolean = (
    name: "boolean_union" | "boolean_subtract" | "boolean_intersect",
    operation: "union" | "subtract" | "intersect",
  ) => {
    server.registerTool(
      name,
      {
        description: `Perform OCCT B-Rep boolean ${operation} on two 3D solids.`,
        inputSchema: {
          solid_id_a: z.string().min(1),
          solid_id_b: z.string().min(1),
        },
      },
      async (args) => {
        try {
          const id = await geometry.createBooleanResultAsync(
            operation,
            args.solid_id_a,
            args.solid_id_b,
          );
          return mcpJson({ success: true, entity_ids: [id] });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  registerBoolean("boolean_union", "union");
  registerBoolean("boolean_subtract", "subtract");
  registerBoolean("boolean_intersect", "intersect");

  server.registerTool(
    "fillet_3d",
    {
      description: "Apply a 3D B-Rep fillet to selected (or all) sharp edges of a solid.",
      inputSchema: {
        solid_id: z.string().min(1),
        radius: z.number().positive(),
        edge_ids: z.array(z.string().min(1)).optional(),
      },
    },
    async (args) => {
      try {
        const id = await geometry.filletSolidAsync(
          args.solid_id,
          args.radius,
          args.edge_ids,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "chamfer_3d",
    {
      description: "Apply a 3D B-Rep chamfer to selected (or all) sharp edges of a solid.",
      inputSchema: {
        solid_id: z.string().min(1),
        distance: z.number().positive(),
        edge_ids: z.array(z.string().min(1)).optional(),
      },
    },
    async (args) => {
      try {
        const id = await geometry.chamferSolidAsync(
          args.solid_id,
          args.distance,
          args.edge_ids,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "shell",
    {
      description: "Hollow out a 3D solid with a specified wall thickness and optional open faces.",
      inputSchema: {
        solid_id: z.string().min(1),
        thickness: z.number().positive(),
        open_faces: z.array(z.string().min(1)).optional(),
      },
    },
    async (args) => {
      try {
        const id = await geometry.shellSolidAsync(
          args.solid_id,
          args.thickness,
          args.open_faces,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "draft_angle",
    {
      description: "Apply a B-Rep draft angle (in degrees) to side faces of a 3D solid.",
      inputSchema: {
        solid_id: z.string().min(1),
        angle: z.number().positive(),
        face_ids: z.array(z.string().min(1)).optional(),
        direction: z.array(z.number()).length(3).optional(),
      },
    },
    async (args) => {
      try {
        const id = await geometry.draftAngleSolidAsync(
          args.solid_id,
          args.angle,
          args.face_ids,
          args.direction,
        );
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "loft",
    {
      description: "Create a 3D lofted solid through two or more 2D profile entities.",
      inputSchema: {
        profiles: z.array(z.string().min(1)).min(2),
        guides: z.array(z.string().min(1)).optional(),
      },
    },
    async (args) => {
      try {
        const id = await geometry.loftProfilesAsync(args.profiles, args.guides);
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "sweep",
    {
      description: "Create a 3D swept solid by sweeping a 2D profile along a 2D path curve.",
      inputSchema: {
        profile_id: z.string().min(1),
        path_id: z.string().min(1),
      },
    },
    async (args) => {
      try {
        const id = await geometry.sweepProfileAsync(args.profile_id, args.path_id);
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
