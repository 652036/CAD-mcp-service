import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export type ToolPayload = {
  success: boolean;
  entity_ids?: string[];
  entity_ids_truncated?: boolean;
  entity_ids_total?: number;
  data?: unknown;
  error?: string;
  warnings?: string[];
};

export function mcpJson(payload: ToolPayload): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
  if (payload.success === false) {
    result.isError = true;
  }
  return result;
}
