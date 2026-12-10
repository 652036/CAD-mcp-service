import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CadSession } from "../src/session/index.js";
import { registerProjectFileTools } from "../src/tools/projectFileTools.js";

type Call = (name: "save_project" | "load_project", filePath: string) =>
  Promise<{ success: boolean; error?: string }>;

async function withProjectClient(
  fn: (session: CadSession, call: Call, dir: string) => Promise<void>,
): Promise<void> {
  const session = new CadSession();
  const server = new McpServer({ name: "project-io-test", version: "1.0.0" });
  const client = new Client({ name: "project-io-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cad-project-io-"));
  registerProjectFileTools(server, session);
  const previousWorkspace = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await fn(session, async (name, filePath) => {
      const result = await client.callTool({ name, arguments: { path: filePath } });
      assert(Array.isArray(result.content));
      const [item] = result.content;
      assert(item && item.type === "text");
      return JSON.parse(item.text as string);
    }, dir);
  } finally {
    if (previousWorkspace === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = previousWorkspace;
    await client.close();
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("save_project rejects a non-loadable snapshot without changing the previous file", () =>
  withProjectClient(async (session, call, dir) => {
    const filePath = path.join(dir, "project.cad.json");
    session.sceneGraph.setProjectName("Previous");
    const tableId = session.sceneGraph.addEntity({
      type: "table",
      coords: [0, 0],
      properties: { rows: 1, cols: 1, cells: [["Cell"]] },
    });
    assert.equal((await call("save_project", filePath)).success, true);
    const before = await fs.readFile(filePath);

    // Model a non-loadable in-memory state without running any renderer.
    const table = session.sceneGraph.getEntity(tableId)!;
    session.sceneGraph.replaceEntity({ ...table, properties: { ...table.properties, rows: 0 } });
    const result = await call("save_project", filePath);
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /Invalid table/);
    assert.deepEqual(await fs.readFile(filePath), before);
    assert.deepEqual(await fs.readdir(dir), ["project.cad.json"]);

    assert.equal((await call("load_project", filePath)).success, true);
    assert.equal(session.sceneGraph.getEntity(tableId)?.properties?.rows, 1);
  }));

test("save_project keeps the prior file and cleans up if atomic replace fails", (t) =>
  withProjectClient(async (session, call, dir) => {
    const filePath = path.join(dir, "project.cad.json");
    session.sceneGraph.setProjectName("Previous");
    assert.equal((await call("save_project", filePath)).success, true);
    const before = await fs.readFile(filePath);

    session.sceneGraph.setProjectName("Replacement");
    const renameMock = t.mock.method(fs, "rename", async () => {
      throw new Error("simulated replace failure");
    });
    syncBuiltinESMExports();
    try {
      const result = await call("save_project", filePath);
      assert.equal(renameMock.mock.callCount(), 1);
      assert.equal(result.success, false);
      assert.match(result.error ?? "", /simulated replace failure/);
      assert.deepEqual(await fs.readFile(filePath), before);
      assert.deepEqual(await fs.readdir(dir), ["project.cad.json"]);
    } finally {
      renameMock.mock.restore();
      syncBuiltinESMExports();
    }

    assert.equal((await call("save_project", filePath)).success, true);
    assert.notDeepEqual(await fs.readFile(filePath), before);
    session.sceneGraph.setProjectName("Unsaved");
    assert.equal((await call("load_project", filePath)).success, true);
    assert.equal(session.sceneGraph.getProjectMetadata().name, "Replacement");
  }));

test("save_project updates the target of an existing project link and keeps its permissions", {
  skip: process.platform === "win32" ? "Unix symlink and mode semantics" : false,
}, () => withProjectClient(async (session, call, dir) => {
  const filePath = path.join(dir, "project.cad.json");
  const linkPath = path.join(dir, "alias.cad.json");
  session.sceneGraph.setProjectName("Original");
  assert.equal((await call("save_project", filePath)).success, true);
  await fs.chmod(filePath, 0o600);
  await fs.symlink("project.cad.json", linkPath);

  session.sceneGraph.setProjectName("Replaced via link");
  assert.equal((await call("save_project", linkPath)).success, true);
  assert.equal(await fs.readlink(linkPath), "project.cad.json");
  assert.equal((await fs.stat(filePath)).mode & 0o777, 0o600);
  assert.equal((await call("load_project", filePath)).success, true);
  assert.equal(session.sceneGraph.getProjectMetadata().name, "Replaced via link");
}));
