import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import {
  getWorkspaceRoot,
  resolveSafeWriteDir,
  resolveSafeWritePath,
  WORKSPACE_ROOT_ENV,
} from "../src/utils/pathConfinement.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function buildMinimalGeoTiff(): Buffer {
  const width = 2;
  const height = 2;
  const pixels = Buffer.from([0, 85, 170, 255]);
  const ifdOffset = 8;
  const numEntries = 9;
  const dataOffset = ifdOffset + 2 + numEntries * 12 + 4;
  const buf = Buffer.alloc(dataOffset + pixels.length);
  buf.write("II", 0, "ascii");
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(ifdOffset, 4);
  buf.writeUInt16LE(numEntries, ifdOffset);

  const entries: Array<[number, number, number, number]> = [
    [256, 4, 1, width], // ImageWidth
    [257, 4, 1, height], // ImageLength
    [258, 3, 1, 8], // BitsPerSample
    [259, 3, 1, 1], // Compression = None
    [262, 3, 1, 1], // PhotometricInterpretation = BlackIsZero
    [273, 4, 1, dataOffset], // StripOffsets
    [277, 3, 1, 1], // SamplesPerPixel
    [278, 4, 1, height], // RowsPerStrip
    [279, 4, 1, pixels.length], // StripByteCounts
  ];
  let cursor = ifdOffset + 2;
  for (const [tag, type, count, value] of entries) {
    buf.writeUInt16LE(tag, cursor);
    buf.writeUInt16LE(type, cursor + 2);
    buf.writeUInt32LE(count, cursor + 4);
    buf.writeUInt32LE(value, cursor + 8);
    cursor += 12;
  }
  buf.writeUInt32LE(0, cursor);
  pixels.copy(buf, dataOffset);
  return buf;
}

test("resolveSafeWritePath and resolveSafeWriteDir allow valid workspace paths and reject traversal, outside absolute paths, null bytes, and symlink escapes", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cad-confinement-unit-"));
  const workspaceDir = path.join(base, "workspace");
  const outsideDir = path.join(base, "outside");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const canonicalWorkspace = await realpath(workspaceDir);

  try {
    // Valid relative, nested, and absolute paths inside workspace
    const relOut = await resolveSafeWritePath("exports/nested/model.dxf", workspaceDir);
    assert.equal(relOut, path.join(canonicalWorkspace, "exports", "nested", "model.dxf"));

    const absOut = await resolveSafeWritePath(
      path.join(workspaceDir, "project.json"),
      workspaceDir,
    );
    assert.equal(absOut, path.join(canonicalWorkspace, "project.json"));

    const rootDirOut = await resolveSafeWriteDir(".", workspaceDir);
    assert.equal(rootDirOut, canonicalWorkspace);

    const subDirOut = await resolveSafeWriteDir("batch/svgs", workspaceDir);
    assert.equal(subDirOut, path.join(canonicalWorkspace, "batch", "svgs"));

    // Reject relative traversal
    await assert.rejects(
      () => resolveSafeWritePath("../outside/escape.json", workspaceDir),
      /escapes workspace root/i,
    );
    await assert.rejects(
      () => resolveSafeWriteDir("../outside/dir", workspaceDir),
      /escapes workspace root/i,
    );

    // Reject outside absolute paths
    await assert.rejects(
      () => resolveSafeWritePath(path.join(outsideDir, "abs.dxf"), workspaceDir),
      /escapes workspace root/i,
    );
    await assert.rejects(
      () => resolveSafeWriteDir(outsideDir, workspaceDir),
      /escapes workspace root/i,
    );

    // Reject null bytes and empty strings
    await assert.rejects(
      () => resolveSafeWritePath("good\0evil.json", workspaceDir),
      /null bytes/i,
    );
    await assert.rejects(
      () => resolveSafeWriteDir("dir\0name", workspaceDir),
      /null bytes/i,
    );
    await assert.rejects(
      () => resolveSafeWritePath("   ", workspaceDir),
      /non-empty string/i,
    );

    // Reject overwriting workspace root itself or an existing directory as a file
    await assert.rejects(
      () => resolveSafeWritePath(".", workspaceDir),
      /workspace root directory/i,
    );
    const existingSub = path.join(workspaceDir, "existing-dir");
    await mkdir(existingSub);
    await assert.rejects(
      () => resolveSafeWritePath("existing-dir", workspaceDir),
      /is a directory/i,
    );

    // Reject existing regular file as output_dir
    const existingFile = path.join(workspaceDir, "existing.txt");
    await writeFile(existingFile, "hello", "utf8");
    await assert.rejects(
      () => resolveSafeWriteDir("existing.txt", workspaceDir),
      /not a directory/i,
    );

    // Symlink directory escape (existing outside directory)
    const dirSymlink = path.join(workspaceDir, "escape-dir-link");
    await symlink(outsideDir, dirSymlink, "dir");
    await assert.rejects(
      () => resolveSafeWritePath("escape-dir-link/sub/canary.json", workspaceDir),
      /symbolic link escapes workspace root/i,
    );
    await assert.rejects(
      () => resolveSafeWriteDir("escape-dir-link/batch", workspaceDir),
      /symbolic link escapes workspace root/i,
    );

    // Dangling symlink directory escape
    const danglingDirLink = path.join(workspaceDir, "dangling-dir-link");
    await symlink(path.join(outsideDir, "nonexistent-dir"), danglingDirLink, "dir");
    await assert.rejects(
      () => resolveSafeWritePath("dangling-dir-link/file.json", workspaceDir),
      /symbolic link/i,
    );

    // Existing target file symlink pointing outside workspace
    const outsideFile = path.join(outsideDir, "secret.json");
    await writeFile(outsideFile, "keep-me", "utf8");
    const fileSymlink = path.join(workspaceDir, "escape-file-link.json");
    await symlink(outsideFile, fileSymlink, "file");
    await assert.rejects(
      () => resolveSafeWritePath("escape-file-link.json", workspaceDir),
      /symbolic link escapes workspace root/i,
    );

    // Dangling target file symlink pointing outside workspace
    const danglingFileLink = path.join(workspaceDir, "dangling-file-link.json");
    await symlink(path.join(outsideDir, "dangling-target.json"), danglingFileLink, "file");
    await assert.rejects(
      () => resolveSafeWritePath("dangling-file-link.json", workspaceDir),
      /symbolic link/i,
    );

    // In-workspace symlink pointing inside workspace is allowed
    const internalTarget = path.join(workspaceDir, "real-sub");
    await mkdir(internalTarget);
    const internalLink = path.join(workspaceDir, "safe-link");
    await symlink(internalTarget, internalLink, "dir");
    const resolvedInternal = await resolveSafeWritePath("safe-link/ok.json", workspaceDir);
    assert.equal(resolvedInternal, path.join(canonicalWorkspace, "real-sub", "ok.json"));

    // Environment variable and fail-closed validation
    const prevEnv = process.env[WORKSPACE_ROOT_ENV];
    try {
      process.env[WORKSPACE_ROOT_ENV] = workspaceDir;
      assert.equal(await getWorkspaceRoot(), canonicalWorkspace);

      process.env[WORKSPACE_ROOT_ENV] = path.join(base, "does-not-exist");
      await assert.rejects(() => getWorkspaceRoot(), /could not be resolved/i);

      process.env[WORKSPACE_ROOT_ENV] = existingFile;
      await assert.rejects(() => getWorkspaceRoot(), /not a directory/i);

      delete process.env[WORKSPACE_ROOT_ENV];
      assert.equal(await getWorkspaceRoot(), await realpath(process.cwd()));
    } finally {
      if (prevEnv === undefined) delete process.env[WORKSPACE_ROOT_ENV];
      else process.env[WORKSPACE_ROOT_ENV] = prevEnv;
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("MCP file-writing tools reject outside paths, traversal, and symlink escapes with isError=true and create no outside files", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cad-confinement-mcp-"));
  const workspaceDir = path.join(base, "workspace");
  const outsideDir = path.join(base, "outside");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const escapeDirLink = path.join(workspaceDir, "outside-link");
  await symlink(outsideDir, escapeDirLink, "dir");

  const tiffPath = path.join(workspaceDir, "sample.tif");
  await writeFile(tiffPath, buildMinimalGeoTiff());

  const prevEnv = process.env[WORKSPACE_ROOT_ENV];
  process.env[WORKSPACE_ROOT_ENV] = workspaceDir;

  const server = await createCadMcpServer();
  const client = new Client({ name: "confinement-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    // Seed a 2D entity, a 3D entity, and a drawing so every export tool has valid input
    await client.callTool({ name: "create_line", arguments: { x1: 0, y1: 0, x2: 10, y2: 10 } });
    await client.callTool({ name: "create_box", arguments: { width: 10, height: 10, depth: 10 } });
    const drawRes = await client.callTool({ name: "create_drawing", arguments: { name: "TestSheet" } });
    const drawingId = JSON.parse((drawRes.content as Array<{ text: string }>)[0].text).data.drawing.id as string;

    const escapeCases: Array<{
      tool: string;
      args: Record<string, unknown>;
      forbiddenTargets: string[];
    }> = [
      {
        tool: "save_project",
        args: { path: "../outside/traversed-dir/project-canary.json" },
        forbiddenTargets: [path.join(outsideDir, "traversed-dir")],
      },
      {
        tool: "export_dxf",
        args: { path: path.join(outsideDir, "abs-dir", "dxf-canary.dxf") },
        forbiddenTargets: [path.join(outsideDir, "abs-dir")],
      },
      {
        tool: "export_svg",
        args: { path: "../outside/svg-canary.svg" },
        forbiddenTargets: [path.join(outsideDir, "svg-canary.svg")],
      },
      {
        tool: "export_step",
        args: { path: path.join(outsideDir, "step-canary.step") },
        forbiddenTargets: [path.join(outsideDir, "step-canary.step")],
      },
      {
        tool: "export_iges",
        args: { path: path.join(outsideDir, "iges-canary.iges") },
        forbiddenTargets: [path.join(outsideDir, "iges-canary.iges")],
      },
      {
        tool: "export_stl",
        args: { path: "../outside/stl-canary.stl" },
        forbiddenTargets: [path.join(outsideDir, "stl-canary.stl")],
      },
      {
        tool: "export_obj",
        args: { path: "../outside/obj-canary.obj" },
        forbiddenTargets: [path.join(outsideDir, "obj-canary.obj")],
      },
      {
        tool: "export_gltf",
        args: { path: "outside-link/gltf-canary.gltf" },
        forbiddenTargets: [path.join(outsideDir, "gltf-canary.gltf")],
      },
      {
        tool: "export_3mf",
        args: { path: "outside-link/3mf-canary.3mf" },
        forbiddenTargets: [path.join(outsideDir, "3mf-canary.3mf")],
      },
      {
        tool: "export_dwg",
        args: { path: "../outside/dwg-canary.dwg" },
        forbiddenTargets: [path.join(outsideDir, "dwg-canary.dwg")],
      },
      {
        tool: "export_geojson",
        args: { path: path.join(outsideDir, "geojson-canary.json") },
        forbiddenTargets: [path.join(outsideDir, "geojson-canary.json")],
      },
      {
        tool: "export_shapefile",
        args: { path: "../outside/shp-canary.zip" },
        forbiddenTargets: [path.join(outsideDir, "shp-canary.zip")],
      },
      {
        tool: "generate_pdf",
        args: { drawing_id: drawingId, paper_size: "A4", path: "outside-link/pdf-canary.pdf" },
        forbiddenTargets: [path.join(outsideDir, "pdf-canary.pdf")],
      },
      {
        tool: "render_raster_layer_png",
        args: { path: tiffPath, output_path: "../outside/raster-canary.png" },
        forbiddenTargets: [path.join(outsideDir, "raster-canary.png")],
      },
      {
        tool: "batch_generate_svg",
        args: { drawing_ids: [drawingId], output_dir: "../outside/batch-svg-dir" },
        forbiddenTargets: [path.join(outsideDir, "batch-svg-dir")],
      },
      {
        tool: "batch_generate_pdf",
        args: { drawing_ids: [drawingId], output_dir: "outside-link/batch-pdf-dir" },
        forbiddenTargets: [path.join(outsideDir, "batch-pdf-dir")],
      },
    ];

    for (const tc of escapeCases) {
      const result = await client.callTool({ name: tc.tool, arguments: tc.args });
      assert.equal(result.isError, true, `${tc.tool} must return isError === true`);
      const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "{}";
      const payload = JSON.parse(text) as { success: boolean; error?: string };
      assert.equal(payload.success, false, `${tc.tool} payload.success must be false`);
      assert.match(payload.error ?? "", /workspace root|symbolic link/i, `${tc.tool} error message`);
      for (const target of tc.forbiddenTargets) {
        assert.equal(existsSync(target), false, `${tc.tool} must not create ${target}`);
      }
    }

    // Verify valid in-workspace writes still succeed
    const okProject = await client.callTool({
      name: "save_project",
      arguments: { path: "exports/ok-project.json" },
    });
    assert.notEqual(okProject.isError, true);
    assert.equal(existsSync(path.join(workspaceDir, "exports", "ok-project.json")), true);

    const okSvg = await client.callTool({
      name: "export_svg",
      arguments: { path: "exports/ok.svg" },
    });
    assert.notEqual(okSvg.isError, true);
    assert.equal(existsSync(path.join(workspaceDir, "exports", "ok.svg")), true);

    const okRaster = await client.callTool({
      name: "render_raster_layer_png",
      arguments: { path: tiffPath, output_path: "exports/ok-raster.png" },
    });
    assert.notEqual(okRaster.isError, true);
    assert.equal(existsSync(path.join(workspaceDir, "exports", "ok-raster.png")), true);

    const okBatch = await client.callTool({
      name: "batch_generate_svg",
      arguments: { drawing_ids: [drawingId], output_dir: "exports/batch-svgs" },
    });
    assert.notEqual(okBatch.isError, true);
    assert.equal(existsSync(path.join(workspaceDir, "exports", "batch-svgs")), true);
  } finally {
    await client.close();
    await server.close();
    if (prevEnv === undefined) delete process.env[WORKSPACE_ROOT_ENV];
    else process.env[WORKSPACE_ROOT_ENV] = prevEnv;
    await rm(base, { recursive: true, force: true });
  }
});

test("dist/index.js spawned with cwd=workspaceDir rejects outside writes with isError=true", async () => {
  const distEntry = path.join(REPO_ROOT, "dist", "index.js");
  assert.equal(existsSync(distEntry), true, "dist/index.js must be built before running stdio confinement test");

  const base = await mkdtemp(path.join(os.tmpdir(), "cad-confinement-stdio-"));
  const workspaceDir = path.join(base, "workspace");
  const outsideDir = path.join(base, "outside");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== WORKSPACE_ROOT_ENV) env[k] = v;
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distEntry],
    cwd: workspaceDir,
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "confinement-stdio-proof", version: "1.0.0" });
  await client.connect(transport);

  try {
    const cases: Array<{ tool: string; args: Record<string, unknown>; target: string }> = [
      {
        tool: "save_project",
        args: { path: "../outside/traversed-dir/project-canary.json" },
        target: path.join(outsideDir, "traversed-dir", "project-canary.json"),
      },
      {
        tool: "export_dxf",
        args: { path: path.join(outsideDir, "abs-dir", "dxf-canary.dxf") },
        target: path.join(outsideDir, "abs-dir", "dxf-canary.dxf"),
      },
      {
        tool: "export_svg",
        args: { path: "../outside/svg-canary.svg" },
        target: path.join(outsideDir, "svg-canary.svg"),
      },
      {
        tool: "export_geojson",
        args: { path: path.join(outsideDir, "geojson-canary.json") },
        target: path.join(outsideDir, "geojson-canary.json"),
      },
    ];

    for (const c of cases) {
      const result = await client.callTool({ name: c.tool, arguments: c.args });
      assert.equal(result.isError, true, `${c.tool} must return isError === true`);
      assert.equal(existsSync(c.target), false, `${c.tool} must not create ${c.target}`);
    }

    // Confirm valid in-workspace write succeeds under default cwd workspace root
    const safeRes = await client.callTool({
      name: "save_project",
      arguments: { path: "inside/safe-project.json" },
    });
    assert.notEqual(safeRes.isError, true);
    assert.equal(existsSync(path.join(workspaceDir, "inside", "safe-project.json")), true);
  } finally {
    await client.close();
    await rm(base, { recursive: true, force: true });
  }
});
