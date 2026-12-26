import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import {
  buildBinaryExportPayload,
  buildTextExportPayload,
  DEFAULT_MAX_INLINE_BINARY_BYTES,
  DEFAULT_MAX_INLINE_TEXT_BYTES,
} from "../src/tools/exportPayload.js";

test("buildTextExportPayload defaults to utf8 inline and metadata-only on disk while supporting explicit overrides", () => {
  const sample = "hello 尺寸\nworld";
  const expectedBytes = Buffer.byteLength(sample, "utf8");
  const expectedBase64 = Buffer.from(sample, "utf8").toString("base64");

  // Inline default -> utf8 only (no redundant base64)
  const inlineDefault = buildTextExportPayload(sample);
  assert.deepEqual(inlineDefault, { content: sample, byte_length: expectedBytes });
  assert.equal("base64" in inlineDefault, false);

  const inlineUtf8 = buildTextExportPayload(sample, { encoding: "utf8" });
  assert.deepEqual(inlineUtf8, { content: sample, byte_length: expectedBytes });

  // Inline explicit base64 -> base64 only
  const inlineBase64 = buildTextExportPayload(sample, { encoding: "base64" });
  assert.deepEqual(inlineBase64, { base64: expectedBase64, byte_length: expectedBytes });
  assert.equal("content" in inlineBase64, false);

  // Inline explicit both -> both fields
  const inlineBoth = buildTextExportPayload(sample, { encoding: "both" });
  assert.deepEqual(inlineBoth, { content: sample, base64: expectedBase64, byte_length: expectedBytes });

  // Disk write default -> metadata only (no inline content)
  const diskDefault = buildTextExportPayload(sample, { path: "/tmp/out.txt" });
  assert.deepEqual(diskDefault, { byte_length: expectedBytes, path: "/tmp/out.txt" });
  assert.equal("content" in diskDefault, false);
  assert.equal("base64" in diskDefault, false);

  const diskMetadata = buildTextExportPayload(sample, { path: "/tmp/out.txt", includeContent: false });
  assert.deepEqual(diskMetadata, { byte_length: expectedBytes, path: "/tmp/out.txt" });

  // Disk write with explicit includeContent: true -> defaults to utf8
  const diskInclude = buildTextExportPayload(sample, { path: "/tmp/out.txt", includeContent: true });
  assert.deepEqual(diskInclude, { content: sample, byte_length: expectedBytes, path: "/tmp/out.txt" });
  assert.equal("base64" in diskInclude, false);

  // Disk write with includeContent: true and encoding: "base64"
  const diskBase64 = buildTextExportPayload(sample, {
    textField: "dxf",
    base64Field: "dxf_base64",
    path: "/tmp/out.dxf",
    includeContent: true,
    encoding: "base64",
  });
  assert.deepEqual(diskBase64, { dxf_base64: expectedBase64, byte_length: expectedBytes, path: "/tmp/out.dxf" });
  assert.equal("dxf" in diskBase64, false);

  // Custom field names for SVG
  const svgDefault = buildTextExportPayload("<svg/>", { textField: "svg", base64Field: "svg_base64" });
  assert.deepEqual(svgDefault, { svg: "<svg/>", byte_length: 6 });
});

test("buildBinaryExportPayload defaults to metadata-only on disk and enforces inline byte ceiling", () => {
  const buf = Buffer.from([1, 2, 3, 4, 5]);
  const b64 = buf.toString("base64");

  const inlineDefault = buildBinaryExportPayload(buf, { base64Field: "pdf_base64" });
  assert.deepEqual(inlineDefault, { pdf_base64: b64, byte_length: 5 });

  const diskDefault = buildBinaryExportPayload(buf, { base64Field: "pdf_base64", path: "/tmp/out.pdf" });
  assert.deepEqual(diskDefault, { byte_length: 5, path: "/tmp/out.pdf" });
  assert.equal("pdf_base64" in diskDefault, false);

  const diskInclude = buildBinaryExportPayload(buf, {
    base64Field: "pdf_base64",
    path: "/tmp/out.pdf",
    includeContent: true,
  });
  assert.deepEqual(diskInclude, { pdf_base64: b64, byte_length: 5, path: "/tmp/out.pdf" });

  assert.throws(
    () => buildBinaryExportPayload(buf, { base64Field: "base64", maxInlineBytes: 4 }),
    /exceeds inline limit/i,
  );
  // 5 raw bytes encode to 8 Base64 bytes: passes at 8, fails at 7 even though raw byteLength (5) <= 7
  assert.deepEqual(buildBinaryExportPayload(buf, { base64Field: "base64", maxInlineBytes: 8 }), {
    base64: b64,
    byte_length: 5,
  });
  assert.throws(
    () => buildBinaryExportPayload(buf, { base64Field: "base64", maxInlineBytes: 7 }),
    /8 Base64 bytes, 5 raw bytes.*exceeds inline limit of 7 bytes/i,
  );
  // Disk metadata-only write is allowed even when buffer exceeds inline cap
  const largeDisk = buildBinaryExportPayload(buf, {
    base64Field: "base64",
    path: "/tmp/large.bin",
    maxInlineBytes: 4,
  });
  assert.deepEqual(largeDisk, { byte_length: 5, path: "/tmp/large.bin" });
  assert.equal(DEFAULT_MAX_INLINE_BINARY_BYTES, 8 * 1024 * 1024);

  // 8 MiB raw buffer encodes to 11,184,812 Base64 bytes (> 8 MiB maxInlineBytes) and must be rejected inline
  const eightMiB = Buffer.alloc(DEFAULT_MAX_INLINE_BINARY_BYTES);
  assert.throws(
    () => buildBinaryExportPayload(eightMiB, { base64Field: "base64" }),
    /11184812 Base64 bytes, 8388608 raw bytes.*exceeds inline limit of 8388608 bytes/i,
  );
  // Disk-only export of 8 MiB buffer succeeds without Base64 encoding
  assert.deepEqual(
    buildBinaryExportPayload(eightMiB, { base64Field: "base64", path: "/tmp/8mib.bin" }),
    { byte_length: DEFAULT_MAX_INLINE_BINARY_BYTES, path: "/tmp/8mib.bin" },
  );
});

test("all nine text export tools default to utf8 inline and metadata-only on disk", async () => {
  const server = await createCadMcpServer();
  const client = new Client({ name: "export-payload-regression-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-export-payload-")));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    async function call(name: string, args: Record<string, unknown>) {
      const response = await client.callTool({ name, arguments: args });
      const [content] = response.content as { text: string }[];
      const payload = JSON.parse(content.text) as {
        success: boolean;
        error?: string;
        data?: Record<string, unknown>;
        entity_ids?: string[];
        warnings?: string[];
      };
      assert.equal(payload.success, true, `${name} failed: ${payload.error}`);
      return payload;
    }

    // Seed both 2D and 3D entities so every export tool produces non-empty output
    await call("create_line", { x1: 0, y1: 0, x2: 50, y2: 25 });
    await call("create_box", { width: 10, height: 10, depth: 10 });

    const diskTools: Array<{
      name: string;
      ext: string;
      textField: "content" | "dxf";
      base64Field: "base64" | "dxf_base64";
      deterministic: boolean;
    }> = [
      { name: "export_step", ext: "step", textField: "content", base64Field: "base64", deterministic: false },
      { name: "export_iges", ext: "iges", textField: "content", base64Field: "base64", deterministic: false },
      { name: "export_stl", ext: "stl", textField: "content", base64Field: "base64", deterministic: true },
      { name: "export_obj", ext: "obj", textField: "content", base64Field: "base64", deterministic: true },
      { name: "export_gltf", ext: "gltf", textField: "content", base64Field: "base64", deterministic: true },
      { name: "export_svg", ext: "svg", textField: "content", base64Field: "base64", deterministic: true },
      { name: "export_dxf", ext: "dxf", textField: "dxf", base64Field: "dxf_base64", deterministic: true },
      { name: "export_geojson", ext: "geojson", textField: "content", base64Field: "base64", deterministic: true },
    ];

    for (const tool of diskTools) {
      // 1. Default inline -> utf8 only (no redundant base64)
      const inlineRes = await call(tool.name, {});
      const inlineData = inlineRes.data!;
      assert.equal(typeof inlineData[tool.textField], "string", `${tool.name} inline should include ${tool.textField}`);
      assert.equal(tool.base64Field in inlineData, false, `${tool.name} default inline should omit ${tool.base64Field}`);
      const inlineText = inlineData[tool.textField] as string;
      assert.ok(inlineText.length > 0, `${tool.name} inline text should be non-empty`);
      assert.equal(inlineData.byte_length, Buffer.byteLength(inlineText, "utf8"), `${tool.name} byte_length mismatch`);

      // 2. Inline encoding: "base64" -> base64 only, NO raw text field
      const b64Res = await call(tool.name, { encoding: "base64" });
      const b64Data = b64Res.data!;
      assert.equal(tool.textField in b64Data, false, `${tool.name} encoding=base64 must omit ${tool.textField}`);
      assert.equal(typeof b64Data[tool.base64Field], "string", `${tool.name} encoding=base64 should include ${tool.base64Field}`);
      const decodedB64 = Buffer.from(b64Data[tool.base64Field] as string, "base64").toString("utf8");
      assert.equal(b64Data.byte_length, Buffer.byteLength(decodedB64, "utf8"));
      if (tool.deterministic) assert.equal(decodedB64, inlineText);

      // 3. Inline encoding: "both" -> both fields present and byte-for-byte equal
      const bothRes = await call(tool.name, { encoding: "both" });
      const bothData = bothRes.data!;
      const bothText = bothData[tool.textField] as string;
      assert.equal(Buffer.from(bothData[tool.base64Field] as string, "base64").toString("utf8"), bothText);
      assert.equal(bothData.byte_length, Buffer.byteLength(bothText, "utf8"));
      if (tool.deterministic) assert.equal(bothText, inlineText);

      // 4. Default disk write -> metadata only (omits content and base64)
      const outPath = path.join(tmpDir, `${tool.name}.${tool.ext}`);
      const diskRes = await call(tool.name, { path: outPath });
      const diskData = diskRes.data!;
      assert.equal(diskData.path, outPath);
      assert.equal(tool.textField in diskData, false, `${tool.name} default disk write must omit ${tool.textField}`);
      assert.equal(tool.base64Field in diskData, false, `${tool.name} default disk write must omit ${tool.base64Field}`);
      const written = await readFile(outPath, "utf8");
      assert.equal(diskData.byte_length, Buffer.byteLength(written, "utf8"), `${tool.name} disk byte_length must match file`);
      if (tool.deterministic) assert.equal(written, inlineText, `${tool.name} written file must match inline UTF-8 output`);

      // 5. Disk write with explicit include_content: true -> defaults to utf8
      const includePath = path.join(tmpDir, `${tool.name}-inc.${tool.ext}`);
      const incData = (await call(tool.name, { path: includePath, include_content: true })).data!;
      assert.equal(incData.path, includePath);
      assert.equal(incData[tool.textField], await readFile(includePath, "utf8"));
      assert.equal(tool.base64Field in incData, false);

      // 6. Disk write with path + include_content: true + encoding: "base64"
      const outPathOpt = path.join(tmpDir, `${tool.name}-opt.${tool.ext}`);
      const diskOptRes = await call(tool.name, { path: outPathOpt, include_content: true, encoding: "base64" });
      const diskOptData = diskOptRes.data!;
      assert.equal(diskOptData.path, outPathOpt);
      assert.equal(tool.textField in diskOptData, false);
      const writtenOpt = await readFile(outPathOpt, "utf8");
      assert.equal(Buffer.from(diskOptData[tool.base64Field] as string, "base64").toString("utf8"), writtenOpt);
      assert.equal(diskOptData.byte_length, Buffer.byteLength(writtenOpt, "utf8"));
    }

    // 7. generate_svg (inline-only tool)
    const genDefault = (await call("generate_svg", {})).data!;
    assert.equal(typeof genDefault.svg, "string");
    assert.ok((genDefault.svg as string).length > 0);
    assert.equal("svg_base64" in genDefault, false, "generate_svg default should omit svg_base64");
    const svgText = genDefault.svg as string;
    const svgByteLen = Buffer.byteLength(svgText, "utf8");
    assert.equal(genDefault.byte_length, svgByteLen);

    const genBase64 = (await call("generate_svg", { encoding: "base64" })).data!;
    assert.equal("svg" in genBase64, false, "generate_svg encoding=base64 must omit svg");
    assert.equal(Buffer.from(genBase64.svg_base64 as string, "base64").toString("utf8"), svgText);
    assert.equal(genBase64.byte_length, svgByteLen);

    const genBoth = (await call("generate_svg", { encoding: "both" })).data!;
    assert.equal(genBoth.svg, svgText);
    assert.equal(Buffer.from(genBoth.svg_base64 as string, "base64").toString("utf8"), svgText);
    assert.equal(genBoth.byte_length, svgByteLen);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await client.close();
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("buildTextExportPayload enforces inline byte limits across utf8, base64, and both before Base64 encoding", (t) => {
  assert.equal(DEFAULT_MAX_INLINE_TEXT_BYTES, 8 * 1024 * 1024);

  // 9 ASCII bytes -> 12 base64 bytes -> 21 combined inline bytes
  const ascii = "123456789";
  assert.deepEqual(buildTextExportPayload(ascii, { encoding: "utf8", maxInlineBytes: 9 }), {
    content: ascii,
    byte_length: 9,
  });
  assert.throws(
    () => buildTextExportPayload(ascii, { encoding: "utf8", maxInlineBytes: 8 }),
    /Text export payload \(9 bytes\) exceeds inline limit of 8 bytes.*`path`.*include_content.*`entity_ids`/i,
  );

  // base64 fits at 12 bytes, fails at 11 even though raw UTF-8 is 9 bytes
  assert.deepEqual(buildTextExportPayload(ascii, { encoding: "base64", maxInlineBytes: 12 }), {
    base64: Buffer.from(ascii, "utf8").toString("base64"),
    byte_length: 9,
  });
  assert.throws(
    () => buildTextExportPayload(ascii, { encoding: "base64", maxInlineBytes: 11 }),
    /12 inline bytes for encoding "base64", 9 UTF-8 bytes.*exceeds inline limit of 11 bytes/i,
  );

  // both fits at 21 bytes, fails at 20
  assert.deepEqual(buildTextExportPayload(ascii, { encoding: "both", maxInlineBytes: 21 }), {
    content: ascii,
    base64: Buffer.from(ascii, "utf8").toString("base64"),
    byte_length: 9,
  });
  assert.throws(
    () => buildTextExportPayload(ascii, { encoding: "both", maxInlineBytes: 20 }),
    /21 inline bytes for encoding "both", 9 UTF-8 bytes.*exceeds inline limit of 20 bytes/i,
  );

  // Multi-byte UTF-8: 4 CJK chars = 12 UTF-8 bytes, 16 base64 bytes, 28 combined bytes
  const multibyte = "尺寸尺寸";
  assert.equal(Buffer.byteLength(multibyte, "utf8"), 12);
  assert.throws(
    () => buildTextExportPayload(multibyte, { encoding: "utf8", maxInlineBytes: 11 }),
    /12 bytes.*exceeds inline limit of 11 bytes/i,
  );
  assert.throws(
    () => buildTextExportPayload(multibyte, { encoding: "both", maxInlineBytes: 27 }),
    /28 inline bytes for encoding "both", 12 UTF-8 bytes.*exceeds inline limit of 27 bytes/i,
  );

  // Disk-only exports succeed even when text exceeds maxInlineBytes
  const diskOnly = buildTextExportPayload(ascii, {
    path: "/tmp/large.dxf",
    maxInlineBytes: 4,
  });
  assert.deepEqual(diskOnly, { byte_length: 9, path: "/tmp/large.dxf" });
  assert.equal("content" in diskOnly, false);
  assert.equal("base64" in diskOnly, false);

  const diskExplicitFalse = buildTextExportPayload(ascii, {
    path: "/tmp/large.dxf",
    includeContent: false,
    encoding: "both",
    maxInlineBytes: 4,
  });
  assert.deepEqual(diskExplicitFalse, { byte_length: 9, path: "/tmp/large.dxf" });

  // Disk write with includeContent: true enforces the inline limit
  assert.throws(
    () => buildTextExportPayload(ascii, { path: "/tmp/large.dxf", includeContent: true, maxInlineBytes: 8 }),
    /exceeds inline limit of 8 bytes/i,
  );

  // Rejects BEFORE allocating Base64 buffers via Buffer.from
  const fromMock = t.mock.method(Buffer, "from", () => {
    throw new Error("Buffer.from should not be called when inline limit is exceeded");
  });
  assert.throws(
    () => buildTextExportPayload(ascii, { encoding: "base64", maxInlineBytes: 11 }),
    /exceeds inline limit of 11 bytes/i,
  );
  assert.throws(
    () => buildTextExportPayload(ascii, { encoding: "both", maxInlineBytes: 20 }),
    /exceeds inline limit of 20 bytes/i,
  );
  assert.equal(fromMock.mock.callCount(), 0);
});

test("MCP text export tools reject oversized inline exports before writing to disk and allow disk-only exports", async () => {
  const server = await createCadMcpServer();
  const client = new Client({ name: "export-payload-limit-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-export-limit-")));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    async function callRaw(name: string, args: Record<string, unknown>) {
      const response = await client.callTool({ name, arguments: args });
      const [content] = response.content as { text: string }[];
      return JSON.parse(content.text) as {
        success: boolean;
        error?: string;
        data?: Record<string, unknown>;
        entity_ids?: string[];
      };
    }

    // Create a 250-vertex polygon and replicate it 50x50 times (> 8 MiB SVG, DXF, GeoJSON)
    const vertices = Array.from({ length: 250 }, (_, i) => {
      const angle = (i / 250) * Math.PI * 2;
      return { x: Number((Math.cos(angle) * 10).toFixed(4)), y: Number((Math.sin(angle) * 10).toFixed(4)) };
    });
    const polyRes = await callRaw("create_polygon", { points: vertices, closed: true });
    assert.equal(polyRes.success, true, polyRes.error);
    const arrRes = await callRaw("array_rectangular", {
      entity_ids: [polyRes.entity_ids![0]],
      rows: 50,
      cols: 50,
      dx: 25,
      dy: 25,
    });
    assert.equal(arrRes.success, true, arrRes.error);

    // Inline-only generate_svg must reject utf8, base64, and both
    for (const encoding of ["utf8", "base64", "both"] as const) {
      const res = await callRaw("generate_svg", { encoding });
      assert.equal(res.success, false, `generate_svg (${encoding}) should fail for oversized inline payload`);
      assert.match(res.error ?? "", /exceeds inline limit/i);
    }

    // Disk-capable text export tools must reject oversized inline requests, not overwrite destination on path+include_content, and succeed disk-only
    const oversizedDiskTools: Array<{
      name: string;
      ext: string;
      textField: "content" | "dxf";
      base64Field: "base64" | "dxf_base64";
    }> = [
      { name: "export_svg", ext: "svg", textField: "content", base64Field: "base64" },
      { name: "export_dxf", ext: "dxf", textField: "dxf", base64Field: "dxf_base64" },
      { name: "export_geojson", ext: "geojson", textField: "content", base64Field: "base64" },
    ];

    for (const tool of oversizedDiskTools) {
      for (const encoding of ["utf8", "base64", "both"] as const) {
        const res = await callRaw(tool.name, { encoding });
        assert.equal(res.success, false, `${tool.name} (${encoding}) should fail for oversized inline payload`);
        assert.match(res.error ?? "", /exceeds inline limit/i);
      }

      const destPath = path.join(tmpDir, `${tool.name}-large.${tool.ext}`);
      await writeFile(destPath, "sentinel-content", "utf8");

      const includeFail = await callRaw(tool.name, { path: destPath, include_content: true });
      assert.equal(includeFail.success, false, `${tool.name} with path + include_content: true should fail`);
      assert.match(includeFail.error ?? "", /exceeds inline limit/i);
      assert.equal(await readFile(destPath, "utf8"), "sentinel-content", `${tool.name} must not overwrite file when inline limit is exceeded`);

      const diskOk = await callRaw(tool.name, { path: destPath });
      assert.equal(diskOk.success, true, `${tool.name} disk-only export failed: ${diskOk.error}`);
      assert.equal(diskOk.data?.path, destPath);
      assert.equal(tool.textField in (diskOk.data ?? {}), false);
      assert.equal(tool.base64Field in (diskOk.data ?? {}), false);
      assert.ok(Number(diskOk.data?.byte_length) > DEFAULT_MAX_INLINE_TEXT_BYTES);
      const written = await readFile(destPath, "utf8");
      assert.equal(Buffer.byteLength(written, "utf8"), diskOk.data?.byte_length);
    }
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await client.close();
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("export_geojson defaults to compact JSON, supports pretty: true, preserves FeatureCollection parity, and enforces inline limits", async () => {
  const server = await createCadMcpServer();
  const client = new Client({ name: "export-geojson-compact-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-geojson-compact-")));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    async function callRaw(name: string, args: Record<string, unknown>) {
      const response = await client.callTool({ name, arguments: args });
      const [content] = response.content as { text: string }[];
      return JSON.parse(content.text) as {
        success: boolean;
        error?: string;
        data?: Record<string, unknown>;
        entity_ids?: string[];
      };
    }

    assert.equal((await callRaw("create_point", { x: 10, y: 20 })).success, true);
    assert.equal((await callRaw("create_line", { x1: 0, y1: 0, x2: 50, y2: 25 })).success, true);

    // 1. Default inline export -> compact JSON (no newlines)
    const compactInline = await callRaw("export_geojson", {});
    assert.equal(compactInline.success, true, compactInline.error);
    const compactText = compactInline.data!.content as string;
    assert.equal(compactText.includes("\n"), false, "default export_geojson must emit compact JSON without newlines");
    const parsedCompact = JSON.parse(compactText);
    assert.equal(compactText, JSON.stringify(parsedCompact));
    assert.equal(compactInline.data!.byte_length, Buffer.byteLength(compactText, "utf8"));

    // 2. Explicit pretty: false -> compact JSON
    const explicitCompact = await callRaw("export_geojson", { pretty: false });
    assert.equal(explicitCompact.success, true);
    assert.equal(explicitCompact.data!.content, compactText);

    // 3. Explicit pretty: true -> 2-space indented JSON with identical FeatureCollection
    const prettyInline = await callRaw("export_geojson", { pretty: true });
    assert.equal(prettyInline.success, true, prettyInline.error);
    const prettyText = prettyInline.data!.content as string;
    assert.equal(prettyText.includes("\n"), true, "pretty: true must emit indented JSON with newlines");
    assert.equal(prettyText, JSON.stringify(parsedCompact, null, 2));
    assert.deepEqual(JSON.parse(prettyText), parsedCompact);
    assert.equal(prettyInline.data!.byte_length, Buffer.byteLength(prettyText, "utf8"));
    assert.ok(prettyText.length > compactText.length);

    // 4. Disk exports match compact default and pretty: true with FeatureCollection parity
    const compactDiskPath = path.join(tmpDir, "compact.geojson");
    const compactDiskRes = await callRaw("export_geojson", { path: compactDiskPath });
    assert.equal(compactDiskRes.success, true);
    const compactDiskText = await readFile(compactDiskPath, "utf8");
    assert.equal(compactDiskText, compactText);
    assert.equal(compactDiskRes.data!.byte_length, Buffer.byteLength(compactDiskText, "utf8"));

    const prettyDiskPath = path.join(tmpDir, "pretty.geojson");
    const prettyDiskRes = await callRaw("export_geojson", { path: prettyDiskPath, pretty: true });
    assert.equal(prettyDiskRes.success, true);
    const prettyDiskText = await readFile(prettyDiskPath, "utf8");
    assert.equal(prettyDiskText, prettyText);
    assert.deepEqual(JSON.parse(prettyDiskText), parsedCompact);
    assert.equal(prettyDiskRes.data!.byte_length, Buffer.byteLength(prettyDiskText, "utf8"));

    // 5. Oversized inline limit enforcement: pretty: true inflates past 8 MiB while compact stays under 8 MiB
    const vertices = Array.from({ length: 150 }, (_, i) => {
      const angle = (i / 150) * Math.PI * 2;
      return { x: Number((Math.cos(angle) * 10).toFixed(4)), y: Number((Math.sin(angle) * 10).toFixed(4)) };
    });
    const polyRes = await callRaw("create_polygon", { points: vertices, closed: true });
    assert.equal(polyRes.success, true, polyRes.error);
    const arrRes = await callRaw("array_rectangular", {
      entity_ids: [polyRes.entity_ids![0]],
      rows: 40,
      cols: 30,
      dx: 25,
      dy: 25,
    });
    assert.equal(arrRes.success, true, arrRes.error);

    // Compact fits under 8 MiB inline ceiling
    const compactMed = await callRaw("export_geojson", {});
    assert.equal(compactMed.success, true, `compact export should stay under 8 MiB: ${compactMed.error}`);
    assert.ok(Number(compactMed.data!.byte_length) < DEFAULT_MAX_INLINE_TEXT_BYTES);

    // Pretty inflates > 8 MiB and is rejected inline
    const prettyOversized = await callRaw("export_geojson", { pretty: true });
    assert.equal(prettyOversized.success, false, "pretty: true on medium-large scene should exceed 8 MiB inline limit");
    assert.match(prettyOversized.error ?? "", /exceeds inline limit/i);

    // Disk-only pretty export succeeds even when > 8 MiB
    const largePrettyPath = path.join(tmpDir, "large-pretty.geojson");
    const largePrettyDisk = await callRaw("export_geojson", { path: largePrettyPath, pretty: true });
    assert.equal(largePrettyDisk.success, true, largePrettyDisk.error);
    assert.ok(Number(largePrettyDisk.data!.byte_length) > DEFAULT_MAX_INLINE_TEXT_BYTES);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await client.close();
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
