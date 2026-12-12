import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MAX_PREVIEW_SVG_BYTES, Renderer } from "../src/core/Renderer.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { runConverter } from "../src/tools/ioTools.js";
import { readFileBounded, readTextFileBounded } from "../src/utils/boundedRead.js";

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

function buildPointShpBuffer(pointCount: number): Buffer {
  const byteLength = 100 + pointCount * 28;
  const buf = Buffer.alloc(byteLength, 0);
  buf.writeInt32BE(9994, 0); // file code
  buf.writeInt32BE(byteLength / 2, 24); // file length in 16-bit words
  buf.writeInt32LE(1000, 28); // version
  buf.writeInt32LE(1, 32); // shape type: Point
  // bounding box
  buf.writeDoubleLE(0, 36);
  buf.writeDoubleLE(0, 44);
  buf.writeDoubleLE(Math.max(1, pointCount), 52);
  buf.writeDoubleLE(Math.max(1, pointCount), 60);
  for (let i = 0; i < pointCount; i++) {
    const off = 100 + i * 28;
    buf.writeInt32BE(i + 1, off); // record number (1-based)
    buf.writeInt32BE(10, off + 4); // content length in 16-bit words (20 bytes)
    buf.writeInt32LE(1, off + 8); // Point
    buf.writeDoubleLE(i * 10, off + 12); // X
    buf.writeDoubleLE(i * 5, off + 20); // Y
  }
  return buf;
}

function buildSimpleDbfBuffer(rowCount: number): Buffer {
  const headerLen = 32 + 32 + 1; // 65 bytes
  const recordLen = 1 + 10; // 11 bytes
  const buf = Buffer.alloc(headerLen + rowCount * recordLen + 1, 0);
  buf[0] = 0x03;
  buf[1] = 126;
  buf[2] = 1;
  buf[3] = 1;
  buf.writeUInt32LE(rowCount, 4);
  buf.writeUInt16LE(headerLen, 8);
  buf.writeUInt16LE(recordLen, 10);
  Buffer.from("FID", "ascii").copy(buf, 32);
  buf[32 + 11] = "N".charCodeAt(0);
  buf[32 + 16] = 10;
  buf[headerLen - 1] = 0x0d;
  for (let i = 0; i < rowCount; i++) {
    const off = headerLen + i * recordLen;
    buf[off] = 0x20;
    buf.fill(0x20, off + 1, off + recordLen);
    const val = String(i + 1);
    Buffer.from(val, "ascii").copy(buf, off + recordLen - val.length);
  }
  buf[buf.length - 1] = 0x1a;
  return buf;
}

test("import_shapefile enforces CAD_MCP_MAX_READ_BYTES on .shp, .dbf, and combined pair", async () => {
  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-shp-bounds-")));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  const prevMax = process.env.CAD_MCP_MAX_READ_BYTES;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  process.env.CAD_MCP_MAX_READ_BYTES = "256";
  try {
    // 1. Valid pair within 256 bytes: 1-point .shp (128B) + 1-row .dbf (77B) = 205B
    const validShp = path.join(tmpDir, "valid.shp");
    const validDbf = path.join(tmpDir, "valid.dbf");
    await writeFile(validShp, buildPointShpBuffer(1));
    await writeFile(validDbf, buildSimpleDbfBuffer(1));

    // 2. Geometry-only .shp within 256 bytes (128B, no .dbf)
    const geomOnlyShp = path.join(tmpDir, "geom_only.shp");
    await writeFile(geomOnlyShp, buildPointShpBuffer(1));

    // 3. Oversized .shp (10 points = 380B > 256B)
    const bigShp = path.join(tmpDir, "big_shp.shp");
    await writeFile(bigShp, buildPointShpBuffer(10));
    await writeFile(path.join(tmpDir, "big_shp.dbf"), buildSimpleDbfBuffer(10));

    // 4. Oversized .dbf (20 rows = 286B > 256B) with small .shp (128B)
    const bigDbfShp = path.join(tmpDir, "big_dbf.shp");
    await writeFile(bigDbfShp, buildPointShpBuffer(1));
    await writeFile(path.join(tmpDir, "big_dbf.dbf"), buildSimpleDbfBuffer(20));

    // 5. Individually <= 256B, combined > 256B: 2-point .shp (156B) + 10-row .dbf (176B) = 332B
    const combinedShp = path.join(tmpDir, "combined.shp");
    await writeFile(combinedShp, buildPointShpBuffer(2));
    await writeFile(path.join(tmpDir, "combined.dbf"), buildSimpleDbfBuffer(10));

    await withConnectedClient(async (client) => {
      const okPair = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: validShp },
      }));
      assert.equal(okPair.isError, undefined);
      assert.equal(okPair.payload.success, true);
      assert.equal(okPair.payload.data.imported, 1);

      const okGeomOnly = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: geomOnlyShp },
      }));
      assert.equal(okGeomOnly.isError, undefined);
      assert.equal(okGeomOnly.payload.success, true);
      assert.equal(okGeomOnly.payload.data.imported, 1);

      const errBigShp = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: bigShp },
      }));
      assert.equal(errBigShp.isError, true);
      assert.equal(errBigShp.payload.success, false);
      assert.match(errBigShp.payload.error, /exceeds maximum allowed read limit of 256 bytes/i);

      const errBigDbf = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: bigDbfShp },
      }));
      assert.equal(errBigDbf.isError, true);
      assert.equal(errBigDbf.payload.success, false);
      assert.match(errBigDbf.payload.error, /exceeds maximum allowed read limit of 256 bytes/i);

      const errCombined = parseToolResult(await client.callTool({
        name: "import_shapefile",
        arguments: { shp_path: combinedShp },
      }));
      assert.equal(errCombined.isError, true);
      assert.equal(errCombined.payload.success, false);
      assert.match(errCombined.payload.error, /exceeds maximum allowed read limit of 256 bytes/i);
    });
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    if (prevMax === undefined) delete process.env.CAD_MCP_MAX_READ_BYTES;
    else process.env.CAD_MCP_MAX_READ_BYTES = prevMax;
    await rm(tmpDir, { recursive: true, force: true });
  }
});
