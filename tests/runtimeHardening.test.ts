import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import shpwrite from "shp-write";
import { MAX_PREVIEW_PNG_BYTES, MAX_PREVIEW_SVG_BYTES, Renderer } from "../src/core/Renderer.js";
import { weldTriangleMesh } from "../src/parsers/StlParser.js";
import { DEFAULT_RESOURCE_ENTITY_LIMIT } from "../src/resources/register.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { runConverter } from "../src/tools/ioTools.js";
import { BATCH_DRAWING_LIMITS, MAX_BATCH_PDF_SVG_BYTES } from "../src/tools/mapDrawingTools.js";
import {
  assertInlineByteLimit,
  decodeInlineBinaryBounded,
  decodeInlineTextBounded,
  readFileBounded,
  readTextFileBounded,
} from "../src/utils/boundedRead.js";
import {
  buildPdfFromSvg,
  MAX_PDF_SHEET_SVG_BYTES,
  MAX_PDF_SHEET_SVG_HEADROOM_BYTES,
  MAX_PDF_SVG_BYTES,
} from "../src/utils/pdfWriter.js";

const execFileAsync = promisify(execFile);

async function withConnectedClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const server = await createCadMcpServer();
  const client = new Client({ name: "runtime-hardening-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function parseToolResult(res: Awaited<ReturnType<Client["callTool"]>>) {
  const text = (res.content as Array<{ text: string }>)[0].text;
  return { isError: res.isError, payload: JSON.parse(text) as Record<string, any> };
}

function writeShapefileFixture(
  rows: Array<Record<string, unknown>>,
  geometryType: string,
  geometries: unknown[],
): Promise<{ shp: Buffer; dbf: Buffer }> {
  return new Promise((resolve, reject) => {
    shpwrite.write(rows, geometryType, geometries, (err, res) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({
        shp: Buffer.from(res.shp.buffer, res.shp.byteOffset, res.shp.byteLength),
        dbf: Buffer.from(res.dbf.buffer, res.dbf.byteOffset, res.dbf.byteLength),
      });
    });
  });
}

test("cold get_project_info returns in < 20 ms without initializing OCCT WASM", async () => {
  const repoRoot = path.resolve(process.cwd());
  const script = `
    import { performance } from "node:perf_hooks";
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
    import { createCadMcpServer } from "./dist/server/CadMcpServer.js";
    import { getLoadedOcctModuleSync } from "./dist/core/OpenCascadeAdapter.js";

    const server = await createCadMcpServer();
    const client = new Client({ name: "cold-probe", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);

    const t0 = performance.now();
    const res = await client.callTool({ name: "get_project_info", arguments: {} });
    const elapsedMs = performance.now() - t0;
    const payload = JSON.parse(res.content[0].text);
    const loadedSync = getLoadedOcctModuleSync();

    await client.close();
    await server.close();
    process.stdout.write(JSON.stringify({ elapsedMs, payload, occtLoaded: loadedSync !== null }));
  `;

  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    timeout: 15_000,
  });

  const parsed = JSON.parse(stdout) as {
    elapsedMs: number;
    payload: { success: boolean; data: { geometryBackend: { available: boolean; backend: string; reason?: string } } };
    occtLoaded: boolean;
  };

  assert.equal(parsed.payload.success, true);
  assert.equal(parsed.occtLoaded, false, "get_project_info must not initialize OCCT WASM");
  assert.equal(parsed.payload.data.geometryBackend.available, false);
  assert.equal(parsed.payload.data.geometryBackend.backend, "mock");
  assert.match(parsed.payload.data.geometryBackend.reason ?? "", /not initialized/i);
  assert.ok(parsed.elapsedMs < 20, `Expected cold get_project_info < 20 ms, got ${parsed.elapsedMs.toFixed(2)} ms`);
});

test("list_entities supports limit/offset pagination with total_count and has_more", async () => {
  await withConnectedClient(async (client) => {
    for (let i = 0; i < 12; i++) {
      await client.callTool({ name: "create_point", arguments: { x: i, y: i * 2 } });
    }

    const page1 = parseToolResult(await client.callTool({
      name: "list_entities",
      arguments: { limit: 5, offset: 0 },
    }));
    assert.equal(page1.isError, undefined);
    assert.equal(page1.payload.success, true);
    assert.equal(page1.payload.data.entities.length, 5);
    assert.equal(page1.payload.data.count, 5);
    assert.equal(page1.payload.data.total_count, 12);
    assert.equal(page1.payload.data.limit, 5);
    assert.equal(page1.payload.data.offset, 0);
    assert.equal(page1.payload.data.has_more, true);

    const page3 = parseToolResult(await client.callTool({
      name: "list_entities",
      arguments: { limit: 5, offset: 10 },
    }));
    assert.equal(page3.payload.success, true);
    assert.equal(page3.payload.data.entities.length, 2);
    assert.equal(page3.payload.data.total_count, 12);
    assert.equal(page3.payload.data.has_more, false);

    // Exceeding max limit (1000) is rejected by schema validation
    const invalid = await client.callTool({
      name: "list_entities",
      arguments: { limit: 1001 },
    });
    assert.equal(invalid.isError, true);
  });
});

test("readFileBounded and import tools reject oversized files", async () => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-bounded-read-")));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  const prevMax = process.env.CAD_MCP_MAX_READ_BYTES;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    const smallFile = path.join(tmpDir, "small.txt");
    const largeFile = path.join(tmpDir, "large.dxf");
    await writeFile(smallFile, "hello", "utf8");
    await writeFile(largeFile, "x".repeat(256), "utf8");

    const okBuf = await readFileBounded(smallFile, { maxBytes: 64 });
    assert.equal(okBuf.toString("utf8"), "hello");
    const okText = await readTextFileBounded(smallFile, { maxBytes: 64 });
    assert.equal(okText, "hello");

    await assert.rejects(() => readFileBounded(largeFile, { maxBytes: 64 }), /exceeds maximum allowed read limit/i);

    process.env.CAD_MCP_MAX_READ_BYTES = "64";
    await withConnectedClient(async (client) => {
      const dxfRes = parseToolResult(await client.callTool({
        name: "import_dxf",
        arguments: { path: largeFile },
      }));
      assert.equal(dxfRes.isError, true);
      assert.equal(dxfRes.payload.success, false);
      assert.match(dxfRes.payload.error, /exceeds maximum allowed read limit/i);

      const projFile = path.join(tmpDir, "large.cad.json");
      await writeFile(projFile, JSON.stringify({ pad: "y".repeat(200) }), "utf8");
      const openRes = parseToolResult(await client.callTool({
        name: "open_project",
        arguments: { path: projFile },
      }));
      assert.equal(openRes.isError, true);
      assert.equal(openRes.payload.success, false);
      assert.match(openRes.payload.error, /exceeds maximum allowed read limit/i);
    });
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    if (prevMax === undefined) delete process.env.CAD_MCP_MAX_READ_BYTES;
    else process.env.CAD_MCP_MAX_READ_BYTES = prevMax;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("import_shapefile enforces CAD_MCP_MAX_READ_BYTES across .shp, .dbf, and combined size", async () => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-shp-bounded-read-")));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  const prevMax = process.env.CAD_MCP_MAX_READ_BYTES;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  process.env.CAD_MCP_MAX_READ_BYTES = "256";
  try {
    // 1. Oversized .shp (10 points -> 380 bytes > 256) with .dbf
    const tenPts = await writeShapefileFixture(
      Array.from({ length: 10 }, (_, i) => ({ name: `P${i}` })),
      "POINT",
      Array.from({ length: 10 }, (_, i) => [i, i]),
    );
    assert.ok(tenPts.shp.byteLength > 256, `Expected oversized .shp > 256 bytes, got ${tenPts.shp.byteLength}`);
    const overShp = path.join(tmpDir, "oversized_shp.shp");
    await writeFile(overShp, tenPts.shp);
    await writeFile(path.join(tmpDir, "oversized_shp.dbf"), tenPts.dbf);

    // 2. Oversized .dbf (.shp = 128 bytes <= 256, .dbf > 256 bytes)
    const overDbfFixture = await writeShapefileFixture(
      [{ note: "B".repeat(220) }],
      "POINT",
      [[1, 2]],
    );
    assert.ok(overDbfFixture.shp.byteLength <= 256);
    assert.ok(overDbfFixture.dbf.byteLength > 256, `Expected oversized .dbf > 256 bytes, got ${overDbfFixture.dbf.byteLength}`);
    const overDbf = path.join(tmpDir, "oversized_dbf.shp");
    await writeFile(overDbf, overDbfFixture.shp);
    await writeFile(path.join(tmpDir, "oversized_dbf.dbf"), overDbfFixture.dbf);

    // 3. Combined .shp + .dbf > 256 while each file is individually <= 256
    const combinedFixture = await writeShapefileFixture(
      [{ id: 1 }, { id: 2 }],
      "POINT",
      [[3, 4], [5, 6]],
    );
    assert.ok(combinedFixture.shp.byteLength <= 256, `Expected .shp <= 256, got ${combinedFixture.shp.byteLength}`);
    assert.ok(combinedFixture.dbf.byteLength <= 256, `Expected .dbf <= 256, got ${combinedFixture.dbf.byteLength}`);
    assert.ok(
      combinedFixture.shp.byteLength + combinedFixture.dbf.byteLength > 256,
      `Expected combined .shp + .dbf > 256 bytes, got ${combinedFixture.shp.byteLength + combinedFixture.dbf.byteLength}`,
    );
    const combinedShp = path.join(tmpDir, "combined_over.shp");
    await writeFile(combinedShp, combinedFixture.shp);
    await writeFile(path.join(tmpDir, "combined_over.dbf"), combinedFixture.dbf);

    // 4. Small .shp + .dbf within 256 bytes total
    const smallFixture = await writeShapefileFixture(
      [{ id: 7 }],
      "POINT",
      [[10, 20]],
    );
    assert.ok(
      smallFixture.shp.byteLength + smallFixture.dbf.byteLength <= 256,
      `Expected small .shp + .dbf <= 256 bytes, got ${smallFixture.shp.byteLength + smallFixture.dbf.byteLength}`,
    );
    const smallShp = path.join(tmpDir, "within_limit.shp");
    await writeFile(smallShp, smallFixture.shp);
    await writeFile(path.join(tmpDir, "within_limit.dbf"), smallFixture.dbf);

    // 5. Geometry-only .shp (no .dbf) within limit
    const geomOnlyShp = path.join(tmpDir, "geom_only.shp");
    await writeFile(geomOnlyShp, smallFixture.shp);

    await withConnectedClient(async (client) => {
      const overShpRes = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: overShp },
      }));
      assert.equal(overShpRes.isError, true);
      assert.equal(overShpRes.payload.success, false);
      assert.match(overShpRes.payload.error, /exceeds maximum allowed read limit of 256 bytes/i);

      const overDbfRes = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: overDbf },
      }));
      assert.equal(overDbfRes.isError, true);
      assert.equal(overDbfRes.payload.success, false);
      assert.match(overDbfRes.payload.error, /exceeds maximum allowed read limit of 256 bytes/i);

      const combinedRes = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: combinedShp },
      }));
      assert.equal(combinedRes.isError, true);
      assert.equal(combinedRes.payload.success, false);
      assert.match(combinedRes.payload.error, /exceeds maximum allowed read limit of 256 bytes/i);

      const okRes = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: smallShp },
      }));
      assert.equal(okRes.isError, undefined, okRes.payload.error);
      assert.equal(okRes.payload.success, true);
      assert.equal(okRes.payload.data.imported, 1);

      // Exact-limit check: when limit == .shp size, geometry-only succeeds and paired .shp + .dbf rejects
      process.env.CAD_MCP_MAX_READ_BYTES = String(smallFixture.shp.byteLength);
      const exactGeomOnly = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: geomOnlyShp },
      }));
      assert.equal(exactGeomOnly.isError, undefined, exactGeomOnly.payload.error);
      assert.equal(exactGeomOnly.payload.success, true);
      assert.equal(exactGeomOnly.payload.data.imported, 1);

      const exactPaired = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: smallShp },
      }));
      assert.equal(exactPaired.isError, true);
      assert.equal(exactPaired.payload.success, false);
      assert.match(
        exactPaired.payload.error,
        new RegExp(`exceeds maximum allowed read limit of ${smallFixture.shp.byteLength} bytes`, "i"),
      );
    });
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    if (prevMax === undefined) delete process.env.CAD_MCP_MAX_READ_BYTES;
    else process.env.CAD_MCP_MAX_READ_BYTES = prevMax;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("runConverter enforces timeout and caps stdout/stderr output", { skip: process.platform === "win32" }, async () => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-converter-test-")));
  try {
    const inFile = path.join(tmpDir, "in.dwg");
    const outFile = path.join(tmpDir, "out.dxf");
    await writeFile(inFile, "dummy", "utf8");

    const slowScript = path.join(tmpDir, "slow-converter.mjs");
    await writeFile(slowScript, `#!${process.execPath}\nsetTimeout(() => {}, 10000);\n`, "utf8");
    await chmod(slowScript, 0o755);

    const t0 = Date.now();
    await assert.rejects(
      () => runConverter(slowScript, inFile, outFile, { timeoutMs: 150, killGraceMs: 100 }),
      /timed out after 150\s*ms/i,
    );
    assert.ok(Date.now() - t0 < 5000, "Timed-out converter process should exit promptly");

    const noisyScript = path.join(tmpDir, "noisy-converter.mjs");
    await writeFile(
      noisyScript,
      `#!${process.execPath}\nprocess.stdout.write("A".repeat(20000)); process.stderr.write("B".repeat(20000)); process.exit(1);\n`,
      "utf8",
    );
    await chmod(noisyScript, 0o755);

    await assert.rejects(
      () => runConverter(noisyScript, inFile, outFile, { timeoutMs: 5000, maxOutputBytes: 256 }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.length < 1200, `Expected capped converter error output, got length ${msg.length}`);
        assert.match(msg, /truncated/i);
        return true;
      },
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("binary export tools and render_preview_svg default to metadata-only on disk and honor include_content", async () => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-binary-bounds-")));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    await withConnectedClient(async (client) => {
      await client.callTool({ name: "create_box", arguments: { width: 10, height: 10, depth: 10 } });
      await client.callTool({ name: "create_line", arguments: { x1: 0, y1: 0, x2: 20, y2: 20 } });

      // export_3mf disk default vs include_content: true
      const out3mf = path.join(tmpDir, "model.3mf");
      const meta3mf = parseToolResult(await client.callTool({
        name: "export_3mf",
        arguments: { path: out3mf },
      }));
      assert.equal(meta3mf.payload.success, true);
      assert.equal(meta3mf.payload.data.path, out3mf);
      assert.equal(meta3mf.payload.data.base64, undefined);
      assert.equal(meta3mf.payload.data.byte_length, (await readFile(out3mf)).byteLength);

      const full3mf = parseToolResult(await client.callTool({
        name: "export_3mf",
        arguments: { path: out3mf, include_content: true },
      }));
      assert.equal(full3mf.payload.success, true);
      assert.equal(typeof full3mf.payload.data.base64, "string");

      // render_preview_svg disk default vs include_content: true
      const outSvg = path.join(tmpDir, "preview.svg");
      const metaSvg = parseToolResult(await client.callTool({
        name: "render_preview_svg",
        arguments: { path: outSvg },
      }));
      assert.equal(metaSvg.payload.success, true);
      assert.equal(metaSvg.payload.data.path, outSvg);
      assert.equal(metaSvg.payload.data.svg, undefined);
      const writtenSvg = await readFile(outSvg, "utf8");
      assert.ok(writtenSvg.includes("<svg"));
      assert.equal(metaSvg.payload.data.byte_length, Buffer.byteLength(writtenSvg, "utf8"));

      const fullSvg = parseToolResult(await client.callTool({
        name: "render_preview_svg",
        arguments: { path: outSvg, include_content: true },
      }));
      assert.equal(fullSvg.payload.success, true);
      assert.equal(fullSvg.payload.data.svg, writtenSvg);

      // add_component async access check
      const asmRes = parseToolResult(await client.callTool({
        name: "create_assembly",
        arguments: { name: "TestAsm" },
      }));
      const asmId = asmRes.payload.data.assembly.id as string;
      const partPath = path.join(tmpDir, "part.step");
      await writeFile(partPath, "ISO-10303-21;\nEND-ISO-10303-21;\n", "utf8");
      const compRes = parseToolResult(await client.callTool({
        name: "add_component",
        arguments: { assembly_id: asmId, file_path_or_id: partPath, position: [0, 0, 0] },
      }));
      assert.equal(compRes.isError, undefined);
      assert.equal(compRes.payload.success, true);
    });
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("runConverter waits for a timed-out converter to exit after forced termination", { skip: process.platform === "win32" }, async () => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-cleanup-test-")));
  try {
    const input = path.join(tmpDir, "in.dwg");
    const output = path.join(tmpDir, "out.dxf");
    await writeFile(input, "dummy");
    const script = path.join(tmpDir, "slow-cleanup.mjs");
    await writeFile(script, [
      "#!" + process.execPath,
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      "const output = process.argv[3];",
      "process.once('SIGTERM', () => { appendFileSync(output, '\\nterminating'); });",
      "writeFileSync(output, String(process.pid));",
      "setTimeout(() => {}, 10000);",
    ].join("\n") + "\n", { mode: 0o755 });

    await assert.rejects(() => runConverter(script, input, output, { timeoutMs: 750, killGraceMs: 150 }), /timed out/);
    const [pid, state] = (await readFile(output, "utf8")).split("\n");
    assert.equal(state, "terminating", "the converter should see the graceful shutdown request before escalation");
    assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" }, "converter must already be gone when the call rejects");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("oversized inline SVG export does not overwrite the destination and can be retried disk-only", async (t) => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-svg-response-test-")));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    const destination = path.join(tmpDir, "preview.svg");
    await writeFile(destination, "<svg/>");
    const largeSvg = '<svg xmlns="http://www.w3.org/2000/svg">' + " ".repeat(MAX_PREVIEW_SVG_BYTES) + "</svg>";
    t.mock.method(Renderer.prototype, "renderSvg", () => largeSvg);
    await withConnectedClient(async (client) => {
      const failure = parseToolResult(await client.callTool({
        name: "render_preview_svg",
        arguments: { path: destination, include_content: true },
      }));
      assert.equal(failure.isError, true);
      assert.match(failure.payload.error, /exceeds inline limit/);
      assert.equal(await readFile(destination, "utf8"), "<svg/>");

      const result = parseToolResult(await client.callTool({
        name: "render_preview_svg",
        arguments: { path: destination },
      }));
      assert.equal(result.payload.success, true);
      assert.equal(result.payload.data.byte_length, Buffer.byteLength(largeSvg));
      assert.equal(result.payload.data.svg, undefined);
      assert.equal(await readFile(destination, "utf8"), largeSvg);
    });
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("cold cad://project/current returns in < 20 ms without initializing OCCT WASM", async () => {
  const repoRoot = path.resolve(process.cwd());
  const script = `
    import { performance } from "node:perf_hooks";
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
    import { createCadMcpServer } from "./dist/server/CadMcpServer.js";
    import { getLoadedOcctModuleSync } from "./dist/core/OpenCascadeAdapter.js";

    const server = await createCadMcpServer();
    const client = new Client({ name: "cold-resource-probe", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);

    const t0 = performance.now();
    const res = await client.readResource({ uri: "cad://project/current" });
    const elapsedMs = performance.now() - t0;
    const payload = JSON.parse(res.contents[0].text);
    const loadedSync = getLoadedOcctModuleSync();

    await client.close();
    await server.close();
    process.stdout.write(JSON.stringify({ elapsedMs, payload, occtLoaded: loadedSync !== null }));
  `;

  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    timeout: 15_000,
  });

  const parsed = JSON.parse(stdout) as {
    elapsedMs: number;
    payload: { geometryBackend: { available: boolean; backend: string; reason?: string } };
    occtLoaded: boolean;
  };

  assert.equal(parsed.occtLoaded, false, "cad://project/current must not initialize OCCT WASM");
  assert.equal(parsed.payload.geometryBackend.available, false);
  assert.equal(parsed.payload.geometryBackend.backend, "mock");
  assert.match(parsed.payload.geometryBackend.reason ?? "", /not initialized/i);
  assert.ok(parsed.elapsedMs < 20, `Expected cold cad://project/current < 20 ms, got ${parsed.elapsedMs.toFixed(2)} ms`);
});

test("query tools and list_entities_by_domain_kind support limit/offset pagination with aligned entity_ids", async () => {
  await withConnectedClient(async (client) => {
    await client.callTool({ name: "create_layer", arguments: { name: "SURVEY" } });
    for (let i = 0; i < 7; i++) {
      await client.callTool({
        name: "create_sampling_point",
        arguments: { x: i * 10, y: 5, label: `S${i}`, layer: "SURVEY", attributes: { group: "batch-a" } },
      });
    }

    const cases: Array<[string, Record<string, unknown>]> = [
      ["find_entities_by_layer", { layer_name: "SURVEY" }],
      ["find_entities_in_region", { x1: -10, y1: -10, x2: 100, y2: 100 }],
      ["find_entities_by_property", { property: "group", value: "batch-a" }],
      ["list_entities_by_domain_kind", { kind: "sampling_point" }],
    ];

    for (const [toolName, baseArgs] of cases) {
      const page1 = parseToolResult(await client.callTool({
        name: toolName,
        arguments: { ...baseArgs, limit: 3, offset: 0 },
      }));
      assert.equal(page1.isError, undefined, `${toolName} page1 should succeed`);
      assert.equal(page1.payload.success, true);
      assert.equal(page1.payload.data.entities.length, 3);
      assert.equal(page1.payload.entity_ids.length, 3);
      assert.deepEqual(page1.payload.entity_ids, page1.payload.data.entities.map((e: { id: string }) => e.id));
      assert.equal(page1.payload.data.count, 3);
      assert.equal(page1.payload.data.total_count, 7);
      assert.equal(page1.payload.data.offset, 0);
      assert.equal(page1.payload.data.limit, 3);
      assert.equal(page1.payload.data.has_more, true);

      const page3 = parseToolResult(await client.callTool({
        name: toolName,
        arguments: { ...baseArgs, limit: 3, offset: 6 },
      }));
      assert.equal(page3.payload.success, true);
      assert.equal(page3.payload.data.entities.length, 1);
      assert.equal(page3.payload.entity_ids.length, 1);
      assert.equal(page3.payload.data.count, 1);
      assert.equal(page3.payload.data.total_count, 7);
      assert.equal(page3.payload.data.offset, 6);
      assert.equal(page3.payload.data.limit, 3);
      assert.equal(page3.payload.data.has_more, false);

      const invalid = await client.callTool({
        name: toolName,
        arguments: { ...baseArgs, limit: 1001 },
      });
      assert.equal(invalid.isError, true, `${toolName} should reject limit > 1000`);
    }
  });
});

test("entity list resources return arrays within cap and truncated summary objects above cap", async () => {
  await withConnectedClient(async (client) => {
    // Under cap: returns plain JSON array
    await client.callTool({ name: "create_sampling_point", arguments: { x: 0, y: 0, label: "P0" } });
    await client.callTool({
      name: "create_profile_line",
      arguments: { points: [{ x: 0, y: 0 }, { x: 10, y: 10 }], name: "L0" },
    });

    for (const uri of ["cad://entities/list", "cad://domain/sampling_points", "cad://domain/profile_lines"]) {
      const res = await client.readResource({ uri });
      const parsed = JSON.parse((res.contents[0] as { text: string }).text);
      assert.ok(Array.isArray(parsed), `${uri} should return a JSON array when under cap`);
    }

    // Over cap (> 200): populate 205 sampling points and 205 profile lines
    for (let i = 1; i < DEFAULT_RESOURCE_ENTITY_LIMIT + 5; i++) {
      await client.callTool({ name: "create_sampling_point", arguments: { x: i, y: 0, label: `P${i}` } });
      await client.callTool({
        name: "create_profile_line",
        arguments: { points: [{ x: i, y: 0 }, { x: i, y: 10 }], name: `L${i}` },
      });
    }

    const expectedTotals: Array<[string, number]> = [
      ["cad://entities/list", (DEFAULT_RESOURCE_ENTITY_LIMIT + 5) * 2],
      ["cad://domain/sampling_points", DEFAULT_RESOURCE_ENTITY_LIMIT + 5],
      ["cad://domain/profile_lines", DEFAULT_RESOURCE_ENTITY_LIMIT + 5],
    ];

    for (const [uri, expectedTotal] of expectedTotals) {
      const res = await client.readResource({ uri });
      const parsed = JSON.parse((res.contents[0] as { text: string }).text) as {
        entities: unknown[];
        count: number;
        total_count: number;
        truncated: boolean;
        limit: number;
      };
      assert.equal(Array.isArray(parsed), false, `${uri} should return a structured object when capped`);
      assert.equal(parsed.entities.length, DEFAULT_RESOURCE_ENTITY_LIMIT);
      assert.equal(parsed.count, DEFAULT_RESOURCE_ENTITY_LIMIT);
      assert.equal(parsed.total_count, expectedTotal);
      assert.equal(parsed.truncated, true);
      assert.equal(parsed.limit, DEFAULT_RESOURCE_ENTITY_LIMIT);
    }
  });
});

test("inline byte-limit helpers and all inline import tools enforce CAD_MCP_MAX_READ_BYTES", async () => {
  assert.equal(assertInlineByteLimit("hello", { maxBytes: 10 }), 5);
  assert.throws(() => assertInlineByteLimit("x".repeat(11), { maxBytes: 10 }), /exceeds maximum allowed read limit/i);

  assert.equal(decodeInlineTextBounded("hello", { maxBytes: 10 }), "hello");
  assert.equal(
    decodeInlineTextBounded(Buffer.from("hello", "utf8").toString("base64"), { encoding: "base64", maxBytes: 16 }),
    "hello",
  );
  assert.throws(
    () => decodeInlineTextBounded(Buffer.from("x".repeat(32), "utf8").toString("base64"), { encoding: "base64", maxBytes: 16 }),
    /exceeds maximum allowed read limit/i,
  );
  assert.equal(
    decodeInlineBinaryBounded(Buffer.from("abc", "utf8").toString("base64"), { encoding: "base64", maxBytes: 16 }).toString("utf8"),
    "abc",
  );
  assert.throws(
    () => decodeInlineBinaryBounded(Buffer.from("x".repeat(32), "utf8").toString("base64"), { encoding: "base64", maxBytes: 16 }),
    /exceeds maximum allowed read limit/i,
  );

  const prevMax = process.env.CAD_MCP_MAX_READ_BYTES;
  process.env.CAD_MCP_MAX_READ_BYTES = "64";
  try {
    const oversizedUtf8 = "A".repeat(128);
    const oversizedBase64 = Buffer.from("B".repeat(128), "utf8").toString("base64");

    await withConnectedClient(async (client) => {
      const utf8AndBase64Tools = [
        "import_dxf",
        "import_csv_points",
        "import_geojson",
        "import_step",
        "import_iges",
        "import_obj",
        "import_svg",
        "import_stl",
        "import_pdf_as_underlay",
      ];

      for (const toolName of utf8AndBase64Tools) {
        const utf8Res = parseToolResult(await client.callTool({
          name: toolName,
          arguments: { content: oversizedUtf8, encoding: "utf8" },
        }));
        assert.equal(utf8Res.isError, true, `${toolName} (utf8) must reject oversized inline content`);
        assert.equal(utf8Res.payload.success, false);
        assert.match(utf8Res.payload.error, /exceeds maximum allowed read limit/i);

        const b64Res = parseToolResult(await client.callTool({
          name: toolName,
          arguments: { content: oversizedBase64, encoding: "base64" },
        }));
        assert.equal(b64Res.isError, true, `${toolName} (base64) must reject oversized inline content`);
        assert.equal(b64Res.payload.success, false);
        assert.match(b64Res.payload.error, /exceeds maximum allowed read limit/i);
      }

      // import_dwg rejects oversized base64 content before invoking converter
      const dwgRes = parseToolResult(await client.callTool({
        name: "import_dwg",
        arguments: { content: oversizedBase64, encoding: "base64" },
      }));
      assert.equal(dwgRes.isError, true, "import_dwg must reject oversized inline base64 content");
      assert.equal(dwgRes.payload.success, false);
      assert.match(dwgRes.payload.error, /exceeds maximum allowed read limit/i);
    });
  } finally {
    if (prevMax === undefined) delete process.env.CAD_MCP_MAX_READ_BYTES;
    else process.env.CAD_MCP_MAX_READ_BYTES = prevMax;
  }
});

test("render_preview enforces MAX_PREVIEW_PNG_BYTES and supports path / include_content disk export", async (t) => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-png-preview-test-")));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    // Direct Renderer.renderImagePreview enforces maxPngBytes
    const renderer = new Renderer();
    await assert.rejects(
      () => renderer.renderImagePreview([], 64, 64, { maxPngBytes: 1 }),
      /MAX_PREVIEW_PNG_BYTES|exceeds inline limit/i,
    );

    await withConnectedClient(async (client) => {
      await client.callTool({ name: "create_line", arguments: { x1: 0, y1: 0, x2: 100, y2: 50 } });

      // Disk-only default when path is supplied
      const outPng = path.join(tmpDir, "preview.png");
      const diskOnly = parseToolResult(await client.callTool({
        name: "render_preview",
        arguments: { width: 128, height: 128, path: outPng },
      }));
      assert.equal(diskOnly.isError, undefined);
      assert.equal(diskOnly.payload.success, true);
      assert.equal(diskOnly.payload.data.path, outPng);
      assert.equal(diskOnly.payload.data.imageBase64, undefined);
      const writtenPng = await readFile(outPng);
      assert.equal(diskOnly.payload.data.byte_length, writtenPng.byteLength);
      assert.ok(writtenPng.byteLength > 8);

      // include_content: true returns imageBase64 alongside path
      const withContent = parseToolResult(await client.callTool({
        name: "render_preview",
        arguments: { width: 128, height: 128, path: outPng, include_content: true },
      }));
      assert.equal(withContent.isError, undefined);
      assert.equal(withContent.payload.success, true);
      assert.equal(typeof withContent.payload.data.imageBase64, "string");
      assert.equal(Buffer.from(withContent.payload.data.imageBase64, "base64").byteLength, writtenPng.byteLength);

      // Oversized PNG (> MAX_PREVIEW_PNG_BYTES): rejected inline without overwriting destination, succeeds disk-only
      const oversizedDest = path.join(tmpDir, "oversized.png");
      await writeFile(oversizedDest, "sentinel");
      const hugePng = Buffer.alloc(MAX_PREVIEW_PNG_BYTES + 1, 0x42);
      t.mock.method(Renderer.prototype, "renderImagePreviewBuffer", async () => ({
        mimeType: "image/png",
        buffer: hugePng,
      }));

      const inlineFail = parseToolResult(await client.callTool({
        name: "render_preview",
        arguments: { width: 128, height: 128 },
      }));
      assert.equal(inlineFail.isError, true);
      assert.equal(inlineFail.payload.success, false);
      assert.match(inlineFail.payload.error, /exceeds inline limit/i);

      const overwriteFail = parseToolResult(await client.callTool({
        name: "render_preview",
        arguments: { width: 128, height: 128, path: oversizedDest, include_content: true },
      }));
      assert.equal(overwriteFail.isError, true);
      assert.equal(overwriteFail.payload.success, false);
      assert.match(overwriteFail.payload.error, /exceeds inline limit/i);
      assert.equal(await readFile(oversizedDest, "utf8"), "sentinel");

      const diskOk = parseToolResult(await client.callTool({
        name: "render_preview",
        arguments: { width: 128, height: 128, path: oversizedDest },
      }));
      assert.equal(diskOk.isError, undefined);
      assert.equal(diskOk.payload.success, true);
      assert.equal(diskOk.payload.data.imageBase64, undefined);
      assert.equal(diskOk.payload.data.byte_length, hugePng.byteLength);
      assert.equal((await readFile(oversizedDest)).byteLength, hugePng.byteLength);
    });
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("spatial grid index and mesh welder terminate cleanly on extreme and MAX_SAFE_INTEGER coordinates", async () => {
  // Direct weldTriangleMesh boundary test with extreme coordinates
  const farTri = weldTriangleMesh({
    positions: [
      1e19, 1e19, 0,
      1e19 + 1e10, 1e19, 0,
      1e19, 1e19 + 1e10, 0,
      -1e19, -1e19, 0,
      -1e19 + 1e10, -1e19, 0,
      -1e19, -1e19 + 1e10, 0,
    ],
    indices: [0, 1, 2, 3, 4, 5],
  }, 1e-5);
  assert.equal(farTri.positions.length, 18);
  assert.equal(farTri.indices.length, 6);

  await withConnectedClient(async (client) => {
    // 1. find_entities_in_region on extreme coordinates with empty scene
    for (const coord of [1e19, -1e19, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
      const emptyQuery = parseToolResult(await client.callTool({
        name: "find_entities_in_region",
        arguments: { x1: coord, y1: coord, x2: coord, y2: coord },
      }));
      assert.equal(emptyQuery.isError, undefined);
      assert.equal(emptyQuery.payload.success, true);
      assert.equal(emptyQuery.payload.data.count, 0);
    }

    // 2. create_point + find_entities_in_region at 1e19, -1e19, and Number.MAX_SAFE_INTEGER
    const extremePoints = [
      { x: 1e19, y: 1e19 },
      { x: -1e19, y: -1e19 },
      { x: Number.MAX_SAFE_INTEGER, y: Number.MAX_SAFE_INTEGER },
    ];
    const createdIds: string[] = [];
    for (const pt of extremePoints) {
      const created = parseToolResult(await client.callTool({
        name: "create_point",
        arguments: pt,
      }));
      assert.equal(created.isError, undefined);
      assert.equal(created.payload.success, true);
      createdIds.push(created.payload.entity_ids[0]);
    }

    for (let i = 0; i < extremePoints.length; i++) {
      const pt = extremePoints[i];
      const found = parseToolResult(await client.callTool({
        name: "find_entities_in_region",
        arguments: { x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y },
      }));
      assert.equal(found.isError, undefined);
      assert.equal(found.payload.success, true);
      assert.ok(
        found.payload.entity_ids.includes(createdIds[i]),
        `expected point at (${pt.x}, ${pt.y}) to be found`,
      );
    }

    // 3. create_box at 1e12 + export_3mf terminates cleanly and produces valid 3MF zip
    const boxRes = parseToolResult(await client.callTool({
      name: "create_box",
      arguments: { x: 1e12, y: 1e12, z: 0, width: 100, height: 100, depth: 100 },
    }));
    assert.equal(boxRes.isError, undefined);
    assert.equal(boxRes.payload.success, true);

    const exportRes = parseToolResult(await client.callTool({
      name: "export_3mf",
      arguments: {},
    }));
    assert.equal(exportRes.isError, undefined);
    assert.equal(exportRes.payload.success, true);
    const zipBuf = Buffer.from(exportRes.payload.data.base64, "base64");
    assert.equal(zipBuf.subarray(0, 2).toString("ascii"), "PK", "export_3mf must return a valid ZIP archive");
  });
});

test("buildPdfFromSvg and batch_generate_pdf enforce SVG byte budgets and reject duplicate drawing_ids", async (t) => {
  assert.equal(MAX_PDF_SVG_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_PDF_SHEET_SVG_BYTES, MAX_PDF_SVG_BYTES + MAX_PDF_SHEET_SVG_HEADROOM_BYTES);
  assert.equal(BATCH_DRAWING_LIMITS.maxPdfSvgBytesPerDrawing, MAX_PDF_SVG_BYTES);
  assert.equal(BATCH_DRAWING_LIMITS.maxBatchPdfSvgBytes, MAX_BATCH_PDF_SVG_BYTES);

  // 1. Direct buildPdfFromSvg rejects >8 MiB input SVG with byte count and budget in error
  const oversizedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${"a".repeat(MAX_PDF_SVG_BYTES + 1)}</svg>`;
  const oversizedBytes = Buffer.byteLength(oversizedSvg, "utf8");
  await assert.rejects(
    () => buildPdfFromSvg({ title: "TooBig", svg: oversizedSvg }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes(String(oversizedBytes)), `error must include measured bytes: ${err.message}`);
      assert.ok(err.message.includes(String(MAX_PDF_SVG_BYTES)), `error must include budget: ${err.message}`);
      return true;
    },
  );

  // 2. Direct buildPdfFromSvg rejects composed sheet SVG exceeding MAX_PDF_SHEET_SVG_BYTES
  const nearLimitSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${"b".repeat(MAX_PDF_SVG_BYTES - 1024)}</svg>`;
  const hugeTitle = "T".repeat(MAX_PDF_SHEET_SVG_HEADROOM_BYTES + 2048);
  await assert.rejects(
    () => buildPdfFromSvg({ title: hugeTitle, svg: nearLimitSvg }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes(String(MAX_PDF_SHEET_SVG_BYTES)), `error must include sheet budget: ${err.message}`);
      return true;
    },
  );

  // 3. Normal SVG succeeds cleanly
  const validPdf = await buildPdfFromSvg({
    title: "Normal Sheet",
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="10" y="10" width="80" height="80" fill="none" stroke="#000"/></svg>',
    sheetSize: "A4",
  });
  assert.equal(validPdf.subarray(0, 8).toString("ascii"), "%PDF-1.4");

  // 4. Integration: batch_generate_pdf rejects duplicate IDs, oversized per-drawing SVG, and aggregate batch budget
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-pdf-budget-test-")));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    await withConnectedClient(async (client) => {
      await client.callTool({ name: "create_line", arguments: { x1: 0, y1: 0, x2: 100, y2: 100 } });
      const drawingIds: string[] = [];
      for (let i = 0; i < 5; i++) {
        const layout = parseToolResult(await client.callTool({
          name: "create_map_layout",
          arguments: { name: `BudgetSheet_${i}`, sheet_size: "A4" },
        }));
        assert.equal(layout.payload.success, true);
        drawingIds.push(layout.payload.data.drawing.id);
      }

      // Normal batch export succeeds
      const okDir = path.join(tmpDir, "ok-pdf");
      const okRes = parseToolResult(await client.callTool({
        name: "batch_generate_pdf",
        arguments: { drawing_ids: [drawingIds[0], drawingIds[1]], output_dir: okDir },
      }));
      assert.equal(okRes.isError, undefined);
      assert.equal(okRes.payload.success, true);
      assert.equal(okRes.payload.data.count, 2);

      // Duplicate drawing_ids rejected before rasterization
      const dupDir = path.join(tmpDir, "dup-pdf");
      const dupRes = parseToolResult(await client.callTool({
        name: "batch_generate_pdf",
        arguments: { drawing_ids: [drawingIds[0], drawingIds[0]], output_dir: dupDir },
      }));
      assert.equal(dupRes.payload.success, false);
      assert.match(dupRes.payload.error, /duplicate drawing_ids/i);

      // Oversized single drawing (> 8 MiB) rejected before sharp rasterization
      const mockOver = t.mock.method(Renderer.prototype, "renderSvg", () => oversizedSvg);
      const overDir = path.join(tmpDir, "over-pdf");
      const overRes = parseToolResult(await client.callTool({
        name: "batch_generate_pdf",
        arguments: { drawing_ids: [drawingIds[0]], output_dir: overDir },
      }));
      assert.equal(overRes.payload.success, false);
      assert.ok(overRes.payload.error.includes(String(MAX_PDF_SVG_BYTES)));
      mockOver.mock.restore();

      // Aggregate batch SVG budget (> 32 MiB across 5 drawings of 7 MiB each = 35 MiB) rejected
      const sevenMbSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${"c".repeat(7 * 1024 * 1024)}</svg>`;
      const mockAgg = t.mock.method(Renderer.prototype, "renderSvg", () => sevenMbSvg);
      const aggDir = path.join(tmpDir, "agg-pdf");
      const aggRes = parseToolResult(await client.callTool({
        name: "batch_generate_pdf",
        arguments: { drawing_ids: drawingIds, output_dir: aggDir },
      }));
      assert.equal(aggRes.payload.success, false);
      assert.ok(aggRes.payload.error.includes(String(MAX_BATCH_PDF_SVG_BYTES)));
      mockAgg.mock.restore();
    });
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    await rm(tmpDir, { recursive: true, force: true });
  }
});
