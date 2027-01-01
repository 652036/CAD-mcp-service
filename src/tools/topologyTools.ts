import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity3D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { createPaginationSchema, paginateItems, toolError } from "../utils/common.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { getBoundingBox3D, type SolidTopologyData } from "../utils/solidMetrics.js";
import { mcpJson } from "./mcpJson.js";

const reqId = (description: string) => z.string().min(1).describe(description);
const MAX_VALID_FACE_IDS_IN_ERROR = 20;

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
        const total = topo.faces.length;
        const sample = topo.faces.slice(0, MAX_VALID_FACE_IDS_IN_ERROR).map((item) => item.id).join(", ");
        const suffix = total > MAX_VALID_FACE_IDS_IN_ERROR ? `, ... (${total} total faces)` : "";
        throw new Error(`Face "${face_id}" not found on solid "${solid.id}". Valid faces (${total}): [${sample}${suffix}]`);
      }
      return {
        solid_id: solid.id, face_id: face.id, normal: face.normal,
        center: face.center, area: face.area, surface_type: face.surfaceType,
      };
    },
  );

  regTopo(
    "get_edge_list",
    "Return paginated B-Rep edge details for a 3D solid (default 200, max 1000).",
    createPaginationSchema(),
    (_s, t, { limit, offset }) => {
      const page = paginateItems(t.edges, { limit, offset });
      return {
        edges: page.items,
        edge_count: page.total_count,
        count: page.count,
        total_count: page.total_count,
        offset: page.offset,
        limit: page.limit,
        has_more: page.has_more,
      };
    },
  );

  regTopo(
    "get_face_list",
    "Return paginated B-Rep face details for a 3D solid (default 200, max 1000).",
    createPaginationSchema(),
    (_s, t, { limit, offset }) => {
      const page = paginateItems(t.faces, { limit, offset });
      return {
        faces: page.items,
        face_count: page.total_count,
        count: page.count,
        total_count: page.total_count,
        offset: page.offset,
        limit: page.limit,
        has_more: page.has_more,
      };
    },
  );

  regTopo(
    "get_vertex_list",
    "Return paginated B-Rep vertices for a 3D solid (default 200, max 1000).",
    createPaginationSchema(),
    (_s, t, { limit, offset }) => {
      const page = paginateItems(t.vertices, { limit, offset });
      return {
        vertices: page.items,
        vertex_count: page.total_count,
        count: page.count,
        total_count: page.total_count,
        offset: page.offset,
        limit: page.limit,
        has_more: page.has_more,
      };
    },
  );

  regTopo(
    "get_topology",
    "Return paginated B-Rep topology summary (bbox, faces, edges, vertices) for a 3D solid (default 200 per collection, max 1000).",
    createPaginationSchema(),
    (s, t, { limit, offset }) => {
      const facePage = paginateItems(t.faces, { limit, offset });
      const edgePage = paginateItems(t.edges, { limit, offset });
      const vertexPage = paginateItems(t.vertices, { limit, offset });
      return {
        bbox: getBoundingBox3D(s),
        faces: facePage.items,
        face_count: facePage.total_count,
        edges: edgePage.items,
        edge_count: edgePage.total_count,
        vertices: vertexPage.items,
        vertex_count: vertexPage.total_count,
        count: facePage.count + edgePage.count + vertexPage.count,
        total_count: facePage.total_count + edgePage.total_count + vertexPage.total_count,
        offset: facePage.offset,
        limit: facePage.limit,
        has_more: facePage.has_more || edgePage.has_more || vertexPage.has_more,
      };
    },
  );
}
