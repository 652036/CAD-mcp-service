import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCadMcpServer } from "./server/CadMcpServer.js";

async function main(): Promise<void> {
  const server = await createCadMcpServer();
  const transport = new StdioServerTransport();
  let closing = false;
  const closeServer = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try { await server.close(); } catch { /* ignore shutdown errors */ }
  };
  transport.onclose = () => { void closeServer(); };
  process.once("SIGINT", () => { void closeServer().finally(() => process.exit(0)); });
  process.once("SIGTERM", () => { void closeServer().finally(() => process.exit(0)); });
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
