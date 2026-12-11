import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity3D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { getBoundingBox3D, type SolidTopologyData } from "../utils/solidMetrics.js";
import { mcpJson } from "./mcpJson.js";

const reqId = (description: string) => z.string().min(1).describe(description);

export const TOPOLOGY_TOOL_NAMES = [
  "get_face_normal", "get_edge_list", "get_face_list", "get_vertex_list", "get_topology",
] as const;

export function registerTopologyTools(server: McpServer, session: CadSession): void {
  const regTopo = <T extends Record<string, z.ZodTypeAny>>(
    name: string,
    description: string,
    extraSchema: T,
    build: (
      solid: Entity3D,
      topo: SolidTopologyData,
      args: { solid_id: string } & { [K in keyof T]: z.infer<T[K]> },
    ) => Record<string, unknown>,
  ) => {
    (server.registerTool as Function)(
      name,
      { description, inputSchema: { solid_id: reqId("Target 3D solid entity ID."), ...extraSchema } },
      async (args: unknown) => {
        try {
          const typed = args as { solid_id: string } & { [K in keyof T]: z.infer<T[K]> };
          const entity = session.sceneGraph.getEntity(typed.solid_id);
          if (!entity || !is3dEntity(entity)) {
            throw new Error(`3D solid not found: ${typed.solid_id}`);
          }
          const topo = await session.geometryEngine.getTopologyAsync(entity);
          return mcpJson({ success: true, data: build(entity, topo, typed) });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  regTopo(
    "get_face_normal",
    "Return the outward unit normal vector for a valid face ID on a 3D solid.",
    { face_id: reqId("Face identifier on the 3D solid (from get_face_list or get_topology).") },
    (solid, topo, { face_id }) => {
      const face = topo.faces.find((item) => item.id === face_id);
      if (!face) {
        const valid = topo.faces.map((item) => item.id).join(", ");
        throw new Error(`Face "${face_id}" not found on solid "${solid.id}". Valid faces: [${valid}]`);
      }
      return {
        solid_id: solid.id, face_id: face.id, normal: face.normal,
        center: face.center, area: face.area, surface_type: face.surfaceType,
      };
    },
  );

  regTopo("get_edge_list", "Return B-Rep edge IDs and details for a 3D solid.", {}, (_s, t) => ({
    edges: t.edges.map((e) => e.id), edge_count: t.edges.length, edge_details: t.edges,
  }));
  regTopo("get_face_list", "Return B-Rep face IDs and details for a 3D solid.", {}, (_s, t) => ({
    faces: t.faces.map((f) => f.id), face_count: t.faces.length, face_details: t.faces,
  }));
  regTopo("get_vertex_list", "Return B-Rep vertices for a 3D solid.", {}, (_s, t) => ({
    vertices: t.vertices, vertex_count: t.vertices.length,
  }));
  regTopo("get_topology", "Return B-Rep topology summary (bbox, faces, edges, vertices) for a 3D solid.", {}, (s, t) => ({
    bbox: getBoundingBox3D(s), faces: t.faces.map((f) => f.id), face_count: t.faces.length,
    edges: t.edges.map((e) => e.id), edge_count: t.edges.length,
    vertex_count: t.vertices.length, vertices: t.vertices, face_details: t.faces,
  }));
}
