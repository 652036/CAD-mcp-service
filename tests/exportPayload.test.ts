import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Renderer } from "../src/core/Renderer.js";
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

test("buildTextExportPayload enforces inline byte ceiling across utf8, base64, and both while allowing uncapped disk-only exports", () => {
  assert.equal(DEFAULT_MAX_INLINE_TEXT_BYTES, 8 * 1024 * 1024);

  // 9 UTF-8 bytes -> base64 is 12 bytes, both is 21 bytes
  const sample = "123456789";

  // utf8 within limit passes, above limit rejects
  assert.deepEqual(buildTextExportPayload(sample, { encoding: "utf8", maxInlineBytes: 9 }), {
    content: sample,
    byte_length: 9,
  });
  assert.throws(
    () => buildTextExportPayload(sample, { encoding: "utf8", maxInlineBytes: 8 }),
    /9 bytes.*exceeds inline limit of 8 bytes.*path.*include_content.*entity_ids/i,
  );

  // base64 (12 bytes) cannot bypass a 10-byte cap even though raw utf8 is 9 bytes
  assert.throws(
    () => buildTextExportPayload(sample, { encoding: "base64", maxInlineBytes: 10 }),
    /12 bytes.*base64.*exceeds inline limit of 10 bytes/i,
  );
  assert.equal(
    buildTextExportPayload(sample, { encoding: "base64", maxInlineBytes: 12 }).byte_length,
    9,
  );

  // both (9 + 12 = 21 bytes) cannot bypass a 20-byte cap
  assert.throws(
    () => buildTextExportPayload(sample, { encoding: "both", maxInlineBytes: 20 }),
    /21 bytes.*both.*exceeds inline limit of 20 bytes/i,
  );
  assert.equal(
    buildTextExportPayload(sample, { encoding: "both", maxInlineBytes: 21 }).byte_length,
    9,
  );

  // Multibyte UTF-8 uses byte length, not UTF-16 code units ("尺寸" = 6 UTF-8 bytes, 2 chars)
  assert.throws(
    () => buildTextExportPayload("尺寸", { encoding: "utf8", maxInlineBytes: 5 }),
    /6 bytes.*exceeds inline limit of 5 bytes/i,
  );

  // Disk-only exports (path set, includeContent false/omitted) remain uncapped
  const diskOmitted = buildTextExportPayload(sample, { path: "/tmp/large.txt", maxInlineBytes: 4 });
  assert.deepEqual(diskOmitted, { byte_length: 9, path: "/tmp/large.txt" });
  const diskFalse = buildTextExportPayload(sample, {
    path: "/tmp/large.txt",
    includeContent: false,
    encoding: "both",
    maxInlineBytes: 4,
  });
  assert.deepEqual(diskFalse, { byte_length: 9, path: "/tmp/large.txt" });

  // Disk write with explicit includeContent: true enforces the inline limit
  assert.throws(
    () => buildTextExportPayload(sample, { path: "/tmp/large.txt", includeContent: true, maxInlineBytes: 4 }),
    /exceeds inline limit of 4 bytes/i,
  );
});

test("MCP text export tools reject oversized inline payloads without overwriting disk and allow disk-only export", async (t) => {
  const server = await createCadMcpServer();
  const client = new Client({ name: "export-payload-cap-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-export-cap-")));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    // 5 MiB SVG fits utf8 (< 8 MiB), fits base64 (6.67 MiB < 8 MiB), but exceeds 8 MiB under "both" (11.67 MiB)
    const mediumSvg = "<svg>" + "a".repeat(5 * 1024 * 1024) + "</svg>";
    // > 8 MiB SVG exceeds even utf8
    const hugeSvg = "<svg>" + "b".repeat(DEFAULT_MAX_INLINE_TEXT_BYTES + 64) + "</svg>";

    const dest = path.join(tmpDir, "export.svg");
    await writeFile(dest, "SENTINEL", "utf8");

    let currentSvg = mediumSvg;
    t.mock.method(Renderer.prototype, "renderSvg", () => currentSvg);

    // "both" exceeds 8 MiB inline cap on export_svg
    const bothRes = await client.callTool({ name: "export_svg", arguments: { encoding: "both" } });
    assert.equal(bothRes.isError, true);
    const bothPayload = JSON.parse((bothRes.content as { text: string }[])[0].text);
    assert.equal(bothPayload.success, false);
    assert.match(bothPayload.error, /exceeds inline limit/i);

    // > 8 MiB inline with path + include_content: true rejects WITHOUT overwriting existing destination
    currentSvg = hugeSvg;
    const hugeInlineRes = await client.callTool({
      name: "export_svg",
      arguments: { path: dest, include_content: true },
    });
    assert.equal(hugeInlineRes.isError, true);
    const hugeInlinePayload = JSON.parse((hugeInlineRes.content as { text: string }[])[0].text);
    assert.match(hugeInlinePayload.error, /exceeds inline limit/i);
    assert.equal(await readFile(dest, "utf8"), "SENTINEL");

    // Retrying disk-only (path set, include_content omitted) succeeds even when > 8 MiB
    const diskRes = await client.callTool({ name: "export_svg", arguments: { path: dest } });
    assert.notEqual(diskRes.isError, true);
    const diskPayload = JSON.parse((diskRes.content as { text: string }[])[0].text);
    assert.equal(diskPayload.success, true);
    assert.equal(diskPayload.data.byte_length, Buffer.byteLength(hugeSvg, "utf8"));
    assert.equal("content" in diskPayload.data, false);
    assert.equal(await readFile(dest, "utf8"), hugeSvg);

    // generate_svg (inline-only) also rejects > 8 MiB
    const genRes = await client.callTool({ name: "generate_svg", arguments: {} });
    assert.equal(genRes.isError, true);
    const genPayload = JSON.parse((genRes.content as { text: string }[])[0].text);
    assert.match(genPayload.error, /exceeds inline limit/i);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await client.close();
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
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
  // Disk metadata-only write is allowed even when buffer exceeds inline cap
  const largeDisk = buildBinaryExportPayload(buf, {
    base64Field: "base64",
    path: "/tmp/large.bin",
    maxInlineBytes: 4,
  });
  assert.deepEqual(largeDisk, { byte_length: 5, path: "/tmp/large.bin" });
  assert.equal(DEFAULT_MAX_INLINE_BINARY_BYTES, 8 * 1024 * 1024);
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
