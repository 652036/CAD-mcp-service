import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CadSession } from "../session/index.js";
import { DEFAULT_LAYER, toolError } from "../utils/common.js";
import { mcpJson, type ToolPayload } from "./mcpJson.js";

export const LAYER_TOOL_NAMES = [
  "delete_layer", "rename_layer", "set_layer_visible",
  "set_layer_locked", "set_layer_color", "get_layer_list",
] as const;

export function registerLayerTools(server: McpServer, session: CadSession): void {
  const { sceneGraph } = session;
  const nonEmpty = z.string().min(1);
  const idsOnLayer = (name: string) =>
    sceneGraph.listEntities().filter((e) => e.layer === name).map((e) => e.id);
  const run = (fn: () => ToolPayload) => {
    try { return mcpJson(fn()); } catch (err) { return toolError(err); }
  };

  server.registerTool(
    "delete_layer",
    {
      description: "Delete a layer by name. Entities on that layer are reassigned to the default layer 0.",
      inputSchema: { name: nonEmpty },
    },
    async ({ name }) => run(() => {
      const moved = idsOnLayer(name);
      sceneGraph.deleteLayer(name);
      return {
        success: true, entity_ids: moved,
        data: { deleted: name, moved_to_layer: DEFAULT_LAYER, moved_entity_count: moved.length },
      };
    }),
  );

  server.registerTool(
    "rename_layer",
    {
      description: "Rename an existing layer. Any entities on the old layer are updated to the new layer name.",
      inputSchema: { old_name: nonEmpty, new_name: nonEmpty },
    },
    async ({ old_name, new_name }) => run(() => {
      const moved = idsOnLayer(old_name);
      sceneGraph.renameLayer(old_name, new_name);
      return {
        success: true, entity_ids: moved,
        data: { old_name, new_name, updated_entity_count: moved.length },
      };
    }),
  );

  server.registerTool(
    "set_layer_visible",
    { description: "Set whether a layer is visible in previews and listings.", inputSchema: { name: nonEmpty, visible: z.boolean() } },
    async ({ name, visible }) => run(() => {
      sceneGraph.setLayerVisible(name, visible);
      return { success: true, data: { name, visible } };
    }),
  );

  server.registerTool(
    "set_layer_locked",
    { description: "Set whether a layer is locked against editing.", inputSchema: { name: nonEmpty, locked: z.boolean() } },
    async ({ name, locked }) => run(() => {
      sceneGraph.setLayerLocked(name, locked);
      return { success: true, data: { name, locked } };
    }),
  );

  server.registerTool(
    "set_layer_color",
    {
      description: "Set or clear a layer display color. Pass an empty string to clear the stored color.",
      inputSchema: { name: nonEmpty, color: z.string() },
    },
    async ({ name, color }) => run(() => {
      const nextColor = color.trim() === "" ? undefined : color;
      sceneGraph.setLayerColor(name, nextColor);
      return { success: true, data: { name, color: nextColor ?? null } };
    }),
  );

  server.registerTool(
    "get_layer_list",
    { description: "Alias for listing all layers.", inputSchema: {} },
    async () => {
      const layers = sceneGraph.listLayers();
      return mcpJson({ success: true, data: { layers, count: layers.length } });
    },
  );
}
