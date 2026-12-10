import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import shpwrite from "shp-write";
import { CadSession } from "../src/session/index.js";
import { registerTools } from "../src/tools/register.js";
import {
  DEFAULT_PATH_ACCESS_ERROR,
  PathAccessError,
  resolveAllowedReadPath,
} from "../src/utils/pathGuard.js";

type ToolResponse<T = Record<string, unknown>> = {
  success: boolean;
  error?: string;
  entity_ids?: string[];
  data?: T;
};

function createToolHarness() {
  const session = new CadSession();
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const fakeServer = {
    registerTool(name: string, _def: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  registerTools(fakeServer, session);

  const call = async <T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResponse<T>> => {
    const handler = handlers.get(name);
    assert.ok(handler, `Tool not registered: ${name}`);
    const raw = (await handler(args)) as { content?: Array<{ text?: string }> };
    const text = raw?.content?.[0]?.text;
    assert.equal(typeof text, "string", `Expected JSON text payload from ${name}`);
    return JSON.parse(text!) as ToolResponse<T>;
  };

  return { session, call };
}

function writeShapefile(
  rows: Array<Record<string, unknown>>,
  geometryType: string,
  geometries: unknown[],
): Promise<{ shp: DataView; shx: DataView; dbf: DataView }> {
  return new Promise((resolve, reject) => {
    shpwrite.write(rows, geometryType, geometries, (err, res) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

test("resolveAllowedReadPath enforces workspace boundaries, symlink confinement, and uniform policy errors", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-pathguard-unit-"));
  const workspaceDir = path.join(base, "workspace");
  const extraAllowedDir = path.join(base, "extra");
  const outsideDir = path.join(base, "outside");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(extraAllowedDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const insideFile = path.join(workspaceDir, "inside.csv");
  const extraFile = path.join(extraAllowedDir, "extra.csv");
  const outsideFile = path.join(outsideDir, "canary.csv");
  const outsideMissing = path.join(outsideDir, "missing.csv");
  await writeFile(insideFile, "x,y\n1,2\n", "utf8");
  await writeFile(extraFile, "x,y\n3,4\n", "utf8");
  await writeFile(outsideFile, "x,y\n9,9\n", "utf8");

  const symlinkToOutside = path.join(workspaceDir, "escape.csv");
  const brokenSymlinkToOutside = path.join(workspaceDir, "broken-escape.csv");
  const symlinkDirToOutside = path.join(workspaceDir, "escape-dir");
  await symlink(outsideFile, symlinkToOutside);
  await symlink(outsideMissing, brokenSymlinkToOutside);
  await symlink(outsideDir, symlinkDirToOutside);

  try {
    // Valid relative and absolute paths inside workspace
    assert.equal(
      await resolveAllowedReadPath("inside.csv", { workspaceRoot: workspaceDir, allowedDirs: [] }),
      await realpath(insideFile),
    );
    assert.equal(
      await resolveAllowedReadPath(insideFile, { workspaceRoot: workspaceDir, allowedDirs: [] }),
      await realpath(insideFile),
    );

    // Multi-root via allowedDirs
    assert.equal(
      await resolveAllowedReadPath(extraFile, { workspaceRoot: workspaceDir, allowedDirs: [extraAllowedDir] }),
      await realpath(extraFile),
    );

    // Reject null byte
    await assert.rejects(
      () => resolveAllowedReadPath("inside.csv\0.txt", { workspaceRoot: workspaceDir, allowedDirs: [] }),
      PathAccessError,
    );

    // Reject relative traversal and absolute out-of-root paths with identical messages
    const relErr = await resolveAllowedReadPath(path.relative(workspaceDir, outsideFile), {
      workspaceRoot: workspaceDir, allowedDirs: [],
    }).catch((err: unknown) => err);
    const absExistErr = await resolveAllowedReadPath(outsideFile, {
      workspaceRoot: workspaceDir, allowedDirs: [],
    }).catch((err: unknown) => err);
    const absMissingErr = await resolveAllowedReadPath(outsideMissing, {
      workspaceRoot: workspaceDir, allowedDirs: [],
    }).catch((err: unknown) => err);

    assert.ok(relErr instanceof PathAccessError);
    assert.ok(absExistErr instanceof PathAccessError);
    assert.ok(absMissingErr instanceof PathAccessError);
    assert.equal(absExistErr.message, DEFAULT_PATH_ACCESS_ERROR);
    assert.equal(absMissingErr.message, absExistErr.message);
    assert.equal(relErr.message, absExistErr.message);

    // Reject symlinks escaping allowed roots (existing target, broken target, and symlinked ancestor dir)
    await assert.rejects(
      () => resolveAllowedReadPath(symlinkToOutside, { workspaceRoot: workspaceDir, allowedDirs: [] }),
      PathAccessError,
    );
    await assert.rejects(
      () => resolveAllowedReadPath(brokenSymlinkToOutside, { workspaceRoot: workspaceDir, allowedDirs: [], allowMissing: true }),
      PathAccessError,
    );
    await assert.rejects(
      () =>
        resolveAllowedReadPath(path.join(symlinkDirToOutside, "nonexistent.csv"), {
          workspaceRoot: workspaceDir, allowedDirs: [],
          allowMissing: true,
        }),
      PathAccessError,
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("file-reading MCP tools reject traversal, external absolute paths, and symlink escapes", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-pathguard-tools-"));
  const workspaceDir = path.join(base, "workspace");
  const outsideDir = path.join(base, "outside");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const outsideCsv = path.join(outsideDir, "canary.csv");
  const outsideMissing = path.join(outsideDir, "definitely-missing.csv");
  const outsideDbf = path.join(outsideDir, "secret.dbf");
  const outsideCpg = path.join(outsideDir, "secret.cpg");
  await writeFile(outsideCsv, "x,y,name\n10,20,SECRET\n", "utf8");
  await writeFile(outsideDbf, "secret-dbf", "utf8");
  await writeFile(outsideCpg, "UTF-8\n", "utf8");

  const insideCsv = path.join(workspaceDir, "valid.csv");
  await writeFile(insideCsv, "x,y,name\n1,2,OK\n", "utf8");
  const insideComponent = path.join(workspaceDir, "part.step");
  await writeFile(insideComponent, "ISO-10303-21;\nEND-ISO-10303-21;\n", "utf8");

  // Symlink escape inside workspace
  const symlinkEscape = path.join(workspaceDir, "link_canary.csv");
  await symlink(outsideCsv, symlinkEscape);

  // Shapefile inside workspace whose derived .dbf or .cpg sidecar is a symlink escaping workspace
  const shape = await writeShapefile([{ name: "P1" }], "POINT", [[10, 20]]);
  const shpDbfEscape = path.join(workspaceDir, "dbf_escape.shp");
  await writeFile(shpDbfEscape, Buffer.from(shape.shp.buffer));
  await writeFile(path.join(workspaceDir, "dbf_escape.shx"), Buffer.from(shape.shx.buffer));
  await symlink(outsideDbf, path.join(workspaceDir, "dbf_escape.dbf"));

  const shpCpgEscape = path.join(workspaceDir, "cpg_escape.shp");
  await writeFile(shpCpgEscape, Buffer.from(shape.shp.buffer));
  await writeFile(path.join(workspaceDir, "cpg_escape.shx"), Buffer.from(shape.shx.buffer));
  await writeFile(path.join(workspaceDir, "cpg_escape.dbf"), Buffer.from(shape.dbf.buffer));
  await symlink(outsideCpg, path.join(workspaceDir, "cpg_escape.cpg"));

  const priorRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = workspaceDir;

  try {
    const { call } = createToolHarness();
    const relOutside = path.relative(workspaceDir, outsideCsv);

    // 1. Valid in-workspace CSV import and inline content import still succeed
    const validCsv = await call("import_csv_points", { path: "valid.csv" });
    assert.equal(validCsv.success, true);
    const inlineCsv = await call("import_csv_points", {
      content: Buffer.from("x,y,name\n5,6,INLINE\n", "utf8").toString("base64"),
      encoding: "base64",
    });
    assert.equal(inlineCsv.success, true);

    // 2. All path-based import/load/raster tools reject traversal, external absolute path, and symlink escape
    const pathTools: Array<[string, (p: string) => Record<string, unknown>]> = [
      ["import_csv_points", (p) => ({ path: p })],
      ["import_geojson", (p) => ({ path: p })],
      ["import_shapefile", (p) => ({ shp_path: p })],
      ["import_step", (p) => ({ path: p })],
      ["import_iges", (p) => ({ path: p })],
      ["import_obj", (p) => ({ path: p })],
      ["import_svg", (p) => ({ path: p })],
      ["import_stl", (p) => ({ path: p })],
      ["import_pdf_as_underlay", (p) => ({ path: p })],
      ["import_dwg", (p) => ({ path: p })],
      ["import_dxf", (p) => ({ path: p })],
      ["load_project", (p) => ({ path: p })],
      ["open_project", (p) => ({ path: p })],
      ["import_geotiff_metadata", (p) => ({ path: p })],
      ["attach_raster_layer", (p) => ({ path: p })],
      ["render_raster_layer_png", (p) => ({ path: p })],
    ];

    for (const [toolName, buildArgs] of pathTools) {
      for (const badPath of [relOutside, outsideCsv, symlinkEscape]) {
        const res = await call(toolName, buildArgs(badPath));
        assert.equal(res.success, false, `${toolName} should reject ${badPath}`);
        assert.equal(
          res.error,
          DEFAULT_PATH_ACCESS_ERROR,
          `${toolName} should return uniform policy error for ${badPath}, got: ${res.error}`,
        );
      }
    }

    // 3. Shapefile .shp, derived .dbf, and .cpg sidecar symlink escapes are rejected
    const shpSymlinkEscape = path.join(workspaceDir, "link_escape.shp");
    await symlink(outsideCsv, shpSymlinkEscape);
    const shpEscapeRes = await call("import_shapefile", { shp_path: shpSymlinkEscape });
    assert.equal(shpEscapeRes.success, false);
    assert.equal(shpEscapeRes.error, DEFAULT_PATH_ACCESS_ERROR);

    const dbfEscapeRes = await call("import_shapefile", { shp_path: shpDbfEscape });
    assert.equal(dbfEscapeRes.success, false);
    assert.equal(dbfEscapeRes.error, DEFAULT_PATH_ACCESS_ERROR);

    const cpgEscapeRes = await call("import_shapefile", { shp_path: shpCpgEscape });
    assert.equal(cpgEscapeRes.success, false);
    assert.equal(cpgEscapeRes.error, DEFAULT_PATH_ACCESS_ERROR);

    // 4. attach_raster_layer returns identical policy errors for existing and non-existing outside paths
    const attachExist = await call("attach_raster_layer", { path: outsideCsv });
    const attachMissing = await call("attach_raster_layer", { path: outsideMissing });
    assert.equal(attachExist.success, false);
    assert.equal(attachMissing.success, false);
    assert.equal(attachExist.error, DEFAULT_PATH_ACCESS_ERROR);
    assert.equal(attachMissing.error, attachExist.error);

    // 5. add_component returns identical policy errors for existing and non-existing outside paths
    const asm = await call<{ assembly: { id: string } }>("create_assembly", { name: "GuardAsm" });
    assert.equal(asm.success, true);
    const assemblyId = asm.data!.assembly.id;

    const probeExist = await call("add_component", {
      assembly_id: assemblyId,
      file_path_or_id: outsideCsv,
      position: [0, 0, 0],
    });
    const probeMissing = await call("add_component", {
      assembly_id: assemblyId,
      file_path_or_id: outsideMissing,
      position: [0, 0, 0],
    });
    const probeSymlink = await call("add_component", {
      assembly_id: assemblyId,
      file_path_or_id: symlinkEscape,
      position: [0, 0, 0],
    });
    assert.equal(probeExist.success, false);
    assert.equal(probeMissing.success, false);
    assert.equal(probeSymlink.success, false);
    assert.equal(probeExist.error, DEFAULT_PATH_ACCESS_ERROR);
    assert.equal(probeMissing.error, probeExist.error);
    assert.equal(probeSymlink.error, probeExist.error);

    // Valid in-workspace file component succeeds
    const validComp = await call("add_component", {
      assembly_id: assemblyId,
      file_path_or_id: insideComponent,
      position: [0, 0, 0],
    });
    assert.equal(validComp.success, true);
  } finally {
    if (priorRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = priorRoot;
    await rm(base, { recursive: true, force: true });
  }
});

test("stdio dist/index.js rejects traversal in import_csv_points and external existence probe in add_component", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-stdio-guard-"));
  const workspaceDir = path.join(base, "workspace");
  const outsideDir = path.join(base, "outside");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const canaryCsv = path.join(outsideDir, "canary.csv");
  const missingCsv = path.join(outsideDir, "missing.csv");
  await writeFile(canaryCsv, "x,y,name\n1,2,CANARY\n", "utf8");

  const distEntry = path.resolve("dist/index.js");
  const env = { ...process.env };
  delete env.CAD_MCP_ALLOWED_DIRS;
  delete env.CAD_MCP_WORKSPACE_ROOT;

  const child = spawn(process.execPath, [distEntry], {
    cwd: workspaceDir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const childClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  let nextId = 1;
  let buffer = "";
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? "RPC error"));
          else entry.resolve(msg.result);
        }
      }
      nl = buffer.indexOf("\n");
    }
  });

  const rpc = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const parseToolPayload = (res: unknown): ToolResponse => {
    const content = (res as { content?: Array<{ text?: string }> })?.content;
    return JSON.parse(content?.[0]?.text ?? "{}") as ToolResponse;
  };

  try {
    await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "path-guard-test", version: "1.0.0" },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    // 1. Relative traversal read via import_csv_points must be rejected
    const importResp = parseToolPayload(
      await rpc("tools/call", {
        name: "import_csv_points",
        arguments: { path: path.relative(workspaceDir, canaryCsv) },
      }),
    );
    assert.equal(importResp.success, false);
    assert.equal(importResp.error, DEFAULT_PATH_ACCESS_ERROR);

    // 2. External path probe via add_component must be rejected identically for existing and missing paths
    const asmResp = parseToolPayload(
      await rpc("tools/call", {
        name: "create_assembly",
        arguments: { name: "ProbeAsm" },
      }),
    );
    assert.equal(asmResp.success, true);
    const assemblyId = (asmResp.data as { assembly: { id: string } }).assembly.id;

    const probeExistResp = parseToolPayload(
      await rpc("tools/call", {
        name: "add_component",
        arguments: { assembly_id: assemblyId, file_path_or_id: canaryCsv, position: [0, 0, 0] },
      }),
    );
    const probeMissingResp = parseToolPayload(
      await rpc("tools/call", {
        name: "add_component",
        arguments: { assembly_id: assemblyId, file_path_or_id: missingCsv, position: [0, 0, 0] },
      }),
    );
    assert.equal(probeExistResp.success, false);
    assert.equal(probeMissingResp.success, false);
    assert.equal(probeExistResp.error, DEFAULT_PATH_ACCESS_ERROR);
    assert.equal(probeMissingResp.error, probeExistResp.error);
  } finally {
    child.kill();
    await childClosed;
    await rm(base, { recursive: true, force: true });
  }
});


test("relative save and load share the configured workspace, while extra roots only allow reads", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cad-workspace-shared-"));
  const workspace = path.join(base, "workspace");
  const extra = path.join(base, "read-only");
  const priorWorkspace = process.env.CAD_MCP_WORKSPACE_ROOT;
  const priorAllowed = process.env.CAD_MCP_ALLOWED_DIRS;
  const client = new Client({ name: "workspace-roundtrip", version: "1.0.0" });
  const server = new McpServer({ name: "workspace-test", version: "1.0.0" });
  const session = new CadSession();
  registerTools(server, session);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = (name: string, args: { path: string }) => client.callTool({ name, arguments: args });
  try {
    await mkdir(workspace);
    await mkdir(extra);
    process.env.CAD_MCP_WORKSPACE_ROOT = workspace;
    process.env.CAD_MCP_ALLOWED_DIRS = extra;
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    session.sceneGraph.setProjectName("Saved from the primary root");
    const basename = process.platform === "win32" ? " project.cad.json" : " project.cad.json ";
    await writeFile(path.join(workspace, basename.trim()), "original");
    assert.equal((await call("save_project", { path: basename })).isError ?? false, false);
    assert.equal(await readFile(path.join(workspace, basename.trim()), "utf8"), "original");

    const saved = await readFile(path.join(workspace, basename), "utf8");
    session.sceneGraph.setProjectName("cleared");
    assert.equal((await call("load_project", { path: basename })).isError ?? false, false);
    assert.equal(session.sceneGraph.getProjectMetadata().name, "Saved from the primary root");

    const extraProject = path.join(extra, "saved.cad.json");
    await writeFile(extraProject, saved);
    assert.equal((await call("load_project", { path: extraProject })).isError ?? false, false);
    assert.equal((await call("save_project", { path: extraProject })).isError ?? false, true);
    assert.equal(await readFile(extraProject, "utf8"), saved);
  } finally {
    await Promise.all([client.close(), server.close()]);
    if (priorWorkspace === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = priorWorkspace;
    if (priorAllowed === undefined) delete process.env.CAD_MCP_ALLOWED_DIRS;
    else process.env.CAD_MCP_ALLOWED_DIRS = priorAllowed;
    await rm(base, { recursive: true, force: true });
  }
});

test("Shapefile uses logical sidecars when the geometry is a link within the workspace", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-shp-logical-name-"));
  const priorRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  try {
    process.env.CAD_MCP_WORKSPACE_ROOT = dir;
    const { session, call } = createToolHarness();
    const fixture = await writeShapefile([{ name: "Attached to the selected name" }], "POINT", [[12, 34]]);
    const backing = path.join(dir, "geometry-data");
    await writeFile(backing, Buffer.from(fixture.shp.buffer));
    try {
      await symlink(backing, path.join(dir, "survey.shp"), "file");
    } catch (err) {
      if (process.platform === "win32" && err && typeof err === "object" && "code" in err && err.code === "EPERM") {
        t.skip("Windows file symlinks are not available to this test runner");
        return;
      }
      throw err;
    }
    await writeFile(path.join(dir, "survey.dbf"), Buffer.from(fixture.dbf.buffer));
    await writeFile(path.join(dir, "survey.cpg"), "UTF-8");
    const result = await call("import_shapefile", { shp_path: "survey" });
    assert.equal(result.success, true, result.error);
    assert.equal(result.entity_ids?.length, 1);
    assert.equal(session.sceneGraph.getEntity(result.entity_ids![0])?.properties?.name, "Attached to the selected name");

    const geometryOnly = await call("import_shapefile", { shp_path: "geometry-only.shp" });
    assert.equal(geometryOnly.success, false);
    await writeFile(path.join(dir, "geometry-only.shp"), Buffer.from(fixture.shp.buffer));
    assert.equal((await call("import_shapefile", { shp_path: "geometry-only.shp" })).success, true);
  } finally {
    if (priorRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = priorRoot;
    await rm(dir, { recursive: true, force: true });
  }
});
