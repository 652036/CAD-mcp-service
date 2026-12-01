import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity3D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { getBoundingBox3D } from "../utils/solidMetrics.js";
import { mcpJson } from "./mcpJson.js";

function getSolid(session: CadSession, id: string): Entity3D {
  const entity = session.sceneGraph.getEntity(id);
  if (!entity || !is3dEntity(entity)) {
    throw new Error(`3D solid not found: ${id}`);
  }
  return entity;
}

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

export const TOPOLOGY_TOOL_NAMES = [
  "get_face_normal",
  "get_edge_list",
  "get_face_list",
  "get_vertex_list",
  "get_topology",
] as const;

export function registerTopologyTools(
  server: McpServer,
  session: CadSession,
): void {
  server.registerTool(
    "get_face_normal",
    {
      description: "Return the outward unit normal vector for a valid face ID on a 3D solid.",
      inputSchema: { solid_id: z.string().min(1), face_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const solid = getSolid(session, args.solid_id);
        const topo = await session.geometryEngine.getTopologyAsync(solid);
        const face = topo.faces.find((item) => item.id === args.face_id);
        if (!face) {
          const validFaces = topo.faces.map((item) => item.id).join(", ");
          return mcpJson({
            success: false,
            error: `Face "${args.face_id}" not found on solid "${solid.id}". Valid faces: [${validFaces}]`,
          });
        }
        return mcpJson({
          success: true,
          data: {
            solid_id: solid.id,
            face_id: face.id,
            normal: face.normal,
            center: face.center,
            area: face.area,
            surface_type: face.surfaceType,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "get_edge_list",
    {
      description: "Return B-Rep edge IDs and details for a 3D solid.",
      inputSchema: { solid_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const solid = getSolid(session, args.solid_id);
        const topo = await session.geometryEngine.getTopologyAsync(solid);
        return mcpJson({
          success: true,
          data: {
            edges: topo.edges.map((edge) => edge.id),
            edge_count: topo.edges.length,
            edge_details: topo.edges,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "get_face_list",
    {
      description: "Return B-Rep face IDs and details for a 3D solid.",
      inputSchema: { solid_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const solid = getSolid(session, args.solid_id);
        const topo = await session.geometryEngine.getTopologyAsync(solid);
        return mcpJson({
          success: true,
          data: {
            faces: topo.faces.map((face) => face.id),
            face_count: topo.faces.length,
            face_details: topo.faces,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "get_vertex_list",
    {
      description: "Return B-Rep vertices for a 3D solid.",
      inputSchema: { solid_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const solid = getSolid(session, args.solid_id);
        const topo = await session.geometryEngine.getTopologyAsync(solid);
        return mcpJson({
          success: true,
          data: {
            vertices: topo.vertices,
            vertex_count: topo.vertices.length,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "get_topology",
    {
      description: "Return B-Rep topology summary (bbox, faces, edges, vertices) for a 3D solid.",
      inputSchema: { solid_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const solid = getSolid(session, args.solid_id);
        const bbox = getBoundingBox3D(solid);
        const topo = await session.geometryEngine.getTopologyAsync(solid);
        return mcpJson({
          success: true,
          data: {
            bbox,
            faces: topo.faces.map((face) => face.id),
            face_count: topo.faces.length,
            edges: topo.edges.map((edge) => edge.id),
            edge_count: topo.edges.length,
            vertex_count: topo.vertices.length,
            vertices: topo.vertices,
            face_details: topo.faces,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
