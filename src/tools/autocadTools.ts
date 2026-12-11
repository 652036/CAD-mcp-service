import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AutoCadComBridge, validateAutoCadCommand, type AutoCadCommandOptions } from "../integrations/AutoCadComBridge.js";
import { toolError } from "../utils/common.js";
import { mcpJson } from "./mcpJson.js";

const fail = (err: unknown) => ({ ...toolError(err), isError: true });

export const AUTOCAD_TOOL_NAMES = [
  "autocad_status", "autocad_list_documents", "autocad_attach", "autocad_detach",
  "autocad_activate_document", "autocad_get_variables", "autocad_list_layers",
  "autocad_list_modelspace_entities", "autocad_send_command",
] as const;

type AutoCadToolsBridge = Pick<
  AutoCadComBridge,
  | "getStatus" | "listDocuments" | "attach" | "detach" | "activateDocument"
  | "getVariables" | "listLayers" | "listModelSpaceEntities" | "sendCommand"
>;

const createDocumentSchema = (desc: string) => z.string().trim().min(1).max(4096).describe(desc);

export function registerAutoCadTools(
  server: McpServer,
  bridge: AutoCadToolsBridge = new AutoCadComBridge(),
): void {
  const reg = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: T,
    fn: (args: z.infer<z.ZodObject<T>>) => Promise<unknown>,
  ) => {
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodRawShape }, async (args) => {
      try { return mcpJson({ success: true, data: await fn(args as unknown as z.infer<z.ZodObject<T>>) }); } catch (err) { return fail(err); }
    });
  };

  reg("autocad_status",
    "Inspect a running AutoCAD application through COM: window/process identity, current binding, active document and idle state. This does not establish a persistent binding or operate on the internal CAD session.",
    {}, () => bridge.getStatus());

  reg("autocad_list_documents",
    "List COM-reachable AutoCAD applications and their open documents via Running Object Table enumeration and active-object lookup. Returns data.applications and data.documents with window/process identity for target selection.",
    {}, () => bridge.listDocuments());

  reg("autocad_attach",
    "Bind this MCP server to a COM-reachable AutoCAD application window/process and document. Use a decimal windowHandle and document name/full path returned by status/list calls; omit them to select the current target. activate defaults to true and activates the selected document; false only establishes the binding without activating it. Later commands reject if the bound document is no longer active.",
    {
      windowHandle: z.string().regex(/^[0-9]{1,20}$/).optional().describe("Decimal AutoCAD window handle returned by autocad_status or autocad_list_documents."),
      document: createDocumentSchema("Exact AutoCAD document name or full file path to attach to.").optional(),
      activate: z.boolean().optional().describe("Activate the selected document when attaching (default true)."),
    },
    (args) => bridge.attach(args));

  reg("autocad_detach",
    "Clear this MCP server's AutoCAD binding. Does not close AutoCAD, close a document, or discard drawing changes.",
    {}, () => bridge.detach());

  reg("autocad_activate_document",
    "Activate an already-open AutoCAD document by its exact name or full path and update the binding to that document. Does not open files. Use autocad_list_documents to identify the target.",
    { document: createDocumentSchema("Exact name or full path of the already-open AutoCAD document to activate.") },
    (args) => bridge.activateDocument(args.document));

  reg("autocad_get_variables",
    "Read 1–50 AutoCAD system variables from the live document, for example CMDACTIVE, CMDNAMES, CLAYER, VIEWCTR, 3DOSMODE or _VERNUM. Use readback to verify command effects; an idle state alone does not prove command success.",
    { names: z.array(z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_]+$/)).min(1).max(50).describe("List of 1–50 AutoCAD system variable names to read.") },
    (args) => bridge.getVariables(args.names));

  reg("autocad_list_layers",
    "List layers from the live AutoCAD document through COM, respecting the current application/document binding. Separate from the internal CAD session's list_layers.",
    { limit: z.number().int().positive().max(500).optional().describe("Maximum number of layers to return (1–500).") },
    async (args) => { const layers = await bridge.listLayers(args.limit); return { layers, count: layers.length }; });

  reg("autocad_list_modelspace_entities",
    "List entities from the live AutoCAD document's ModelSpace, respecting the current binding. Optional filters: layer, objectName, limit. Separate from the internal CAD session's list_entities.",
    {
      limit: z.number().int().positive().max(1000).optional().describe("Maximum number of entities to return (1–1000)."),
      layer: z.string().trim().min(1).max(255).optional().describe("Optional AutoCAD layer name filter."),
      objectName: z.string().trim().min(1).max(256).optional().describe("Optional AutoCAD COM objectName filter (e.g., AcDbLine)."),
    },
    async (args) => {
      const entities = await bridge.listModelSpaceEntities({ limit: args.limit, layer: args.layer, objectName: args.objectName });
      return { entities, count: entities.length };
    });

  server.registerTool(
    "autocad_send_command",
    {
      description: "Submit an allowlisted CAD drafting or view command to the live AutoCAD document. Only allowlisted drafting/view commands (such as ZOOM, REGEN, PAN, LINE, PLINE, CIRCLE, ARC, LAYER, ERASE, MOVE, COPY, UNDO, REDO, PURGE, AUDIT) are permitted; AutoLISP expressions and OS shell, plugin, or script execution commands (such as SHELL, SH, STARTAPP, APPLOAD, NETLOAD, ARX, SCRIPT, VBARUN, CUI, SYSWINDOWS) are blocked. Requires a prior autocad_attach binding unless document or allowUnbound: true is explicitly passed. When a drawing is already attached, passing a conflicting document is rejected; call autocad_activate_document or autocad_attach explicitly to switch drawings. Rejects a busy document (unless cancelActive/cancel_active: true is passed to prepend ^C^C) or a bound document that is no longer active. Trailing space, CR, or LF commands are sent verbatim without adding an extra CR. Example: `_.ZOOM _E`. waitForIdle defaults to false; true polls for idle for timeoutMs (1000–30000 ms) after the COM SendCommand call returns. A separate 45-second bridge timeout bounds blocking COM calls. Result state is submitted, idle_observed or timeout; none proves semantic command success. timeout is an MCP error with result data. Query intended results afterward. Submission is not retried; after an error or timeout do not resend before inspecting the drawing.",
      inputSchema: {
        command: z.string().min(1).max(16000).refine((v) => v.trim().length > 0).describe("Allowlisted AutoCAD command string to submit (e.g., '_.ZOOM _E')."),
        waitForIdle: z.boolean().optional().describe("Poll AutoCAD until idle after sending the command (default false)."),
        timeoutMs: z.number().int().min(1000).max(30000).optional().describe("Idle-polling timeout in milliseconds (1000–30000)."),
        document: createDocumentSchema("Optional target AutoCAD document name or full path.").optional(),
        allowUnbound: z.boolean().optional().describe("Allow sending to the currently active document without a prior autocad_attach binding."),
        cancelActive: z.boolean().optional().describe("Prepend ^C^C to cancel an active command before sending."),
        cancel_active: z.boolean().optional().describe("Alias for cancelActive; prepend ^C^C to cancel an active command."),
      },
    },
    async (args) => {
      try {
        validateAutoCadCommand(args.command);
        const opts: AutoCadCommandOptions = { waitForIdle: args.waitForIdle, timeoutMs: args.timeoutMs };
        if (args.document !== undefined) opts.document = args.document;
        if (args.allowUnbound !== undefined) opts.allowUnbound = args.allowUnbound;
        const cancelActive = args.cancelActive ?? args.cancel_active;
        if (cancelActive !== undefined) opts.cancelActive = cancelActive;
        const data = await bridge.sendCommand(args.command, opts);
        if (data.state === "timeout") {
          return {
            ...mcpJson({
              success: false, data,
              error: "AUTOCAD_IDLE_TIMEOUT: The command was submitted, but idle was not observed before the polling deadline. Do not resend the command before inspecting the drawing and command state; it may still be running or may already have changed the document.",
            }),
            isError: true,
          };
        }
        return mcpJson({ success: true, data });
      } catch (err) {
        return fail(err);
      }
    },
  );
}
