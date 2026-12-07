import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseProjectFileJson, readProjectFile, serializeProjectFile, writeProjectFile } from "../project/index.js";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { mcpJson, type ToolPayload } from "./mcpJson.js";

const pathSchema = { path: z.string().trim().min(1) };

export function registerProjectFileTools(server: McpServer, session: CadSession): void {
  const run = async (fn: () => Promise<ToolPayload> | ToolPayload) => {
    try { return mcpJson(await fn()); } catch (err) { return toolError(err); }
  };

  server.registerTool(
    "new_project",
    {
      description: "Start a new empty CAD project (default layer 0, no entities). Optional project name.",
      inputSchema: { name: z.string().optional() },
    },
    ({ name }) => run(() => { session.newEmptyScene(name); return { success: true }; }),
  );

  server.registerTool(
    "get_project_info",
    { description: "Return current project metadata and scene counts.", inputSchema: {} },
    () => run(async () => ({
      success: true,
      data: {
        ...session.sceneGraph.getProjectMetadata(),
        geometryBackend: await session.geometryEngine.getBackendStatus(),
      },
    })),
  );

  server.registerTool(
    "save_project",
    { description: "Save the current scene to a project JSON file on disk (cad-mcp-project v1).", inputSchema: pathSchema },
    ({ path }) => run(async () => {
      await writeProjectFile(path, parseProjectFileJson(serializeProjectFile(session.exportSnapshot())));
      return { success: true };
    }),
  );

  for (const [name, description] of [
    ["load_project", "Load a project JSON file from disk and replace the current scene (undo/redo cleared)."],
    ["open_project", "Alias for load_project: load a project JSON file from disk and replace the current scene."],
  ] as const) {
    server.registerTool(name, { description, inputSchema: pathSchema }, ({ path }) =>
      run(async () => {
        session.loadSnapshot((await readProjectFile(path)).snapshot);
        return { success: true };
      }),
    );
  }
}
