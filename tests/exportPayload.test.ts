import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { buildTextExportPayload } from "../src/tools/exportPayload.js";

test("buildTextExportPayload preserves the default payload and supports smaller responses", () => {
  const sample = "hello 尺寸\nworld";
  const expectedBytes = Buffer.byteLength(sample, "utf8");
  const expectedBase64 = Buffer.from(sample, "utf8").toString("base64");

  const inlineDefault = buildTextExportPayload(sample);
  assert.deepEqual(inlineDefault, { content: sample, base64: expectedBase64, byte_length: expectedBytes });

  const inlineUtf8 = buildTextExportPayload(sample, { encoding: "utf8" });
  assert.deepEqual(inlineUtf8, { content: sample, byte_length: expectedBytes });

  // Inline explicit base64 -> base64 only
  const inlineBase64 = buildTextExportPayload(sample, { encoding: "base64" });
  assert.deepEqual(inlineBase64, { base64: expectedBase64, byte_length: expectedBytes });
  assert.equal("content" in inlineBase64, false);

  // Inline explicit both -> both fields
  const inlineBoth = buildTextExportPayload(sample, { encoding: "both" });
  assert.deepEqual(inlineBoth, { content: sample, base64: expectedBase64, byte_length: expectedBytes });

  const diskDefault = buildTextExportPayload(sample, { path: "/tmp/out.txt" });
  assert.deepEqual(diskDefault, { ...inlineDefault, path: "/tmp/out.txt" });

  const diskMetadata = buildTextExportPayload(sample, { path: "/tmp/out.txt", includeContent: false });
  assert.deepEqual(diskMetadata, { byte_length: expectedBytes, path: "/tmp/out.txt" });

  const diskUtf8 = buildTextExportPayload(sample, { path: "/tmp/out.txt", encoding: "utf8" });
  assert.deepEqual(diskUtf8, { content: sample, byte_length: expectedBytes, path: "/tmp/out.txt" });
  assert.equal("base64" in diskUtf8, false);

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
  assert.deepEqual(svgDefault, { svg: "<svg/>", svg_base64: Buffer.from("<svg/>").toString("base64"), byte_length: 6 });
});

test("all nine text export tools preserve default content and allow smaller responses", async () => {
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
      // Existing callers receive both fields even when saving to disk.
      const inlineRes = await call(tool.name, {});
      const inlineData = inlineRes.data!;
      assert.equal(typeof inlineData[tool.textField], "string", `${tool.name} inline should include ${tool.textField}`);
      const inlineText = inlineData[tool.textField] as string;
      assert.ok(inlineText.length > 0, `${tool.name} inline text should be non-empty`);
      assert.equal(Buffer.from(inlineData[tool.base64Field] as string, "base64").toString("utf8"), inlineText);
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

      // Save to disk with the existing response fields, then verify explicit metadata-only mode.
      const outPath = path.join(tmpDir, `${tool.name}.${tool.ext}`);
      const diskRes = await call(tool.name, { path: outPath });
      const diskData = diskRes.data!;
      assert.equal(diskData.path, outPath);
      const written = await readFile(outPath, "utf8");
      assert.equal(diskData[tool.textField], written);
      assert.equal(Buffer.from(diskData[tool.base64Field] as string, "base64").toString("utf8"), written);
      assert.equal(diskData.byte_length, Buffer.byteLength(written, "utf8"), `${tool.name} disk byte_length must match file`);
      if (tool.deterministic) assert.equal(written, inlineText, `${tool.name} written file must match inline UTF-8 output`);

      const metadataPath = path.join(tmpDir, `${tool.name}-meta.${tool.ext}`);
      const metadata = (await call(tool.name, { path: metadataPath, include_content: false })).data!;
      assert.equal(metadata.path, metadataPath);
      assert.equal(tool.textField in metadata, false);
      assert.equal(tool.base64Field in metadata, false);
      assert.equal(metadata.byte_length, (await readFile(metadataPath)).byteLength);

      // 5. Disk write with path + include_content: true + encoding: "base64"
      const outPathOpt = path.join(tmpDir, `${tool.name}-opt.${tool.ext}`);
      const diskOptRes = await call(tool.name, { path: outPathOpt, include_content: true, encoding: "base64" });
      const diskOptData = diskOptRes.data!;
      assert.equal(diskOptData.path, outPathOpt);
      assert.equal(tool.textField in diskOptData, false);
      const writtenOpt = await readFile(outPathOpt, "utf8");
      assert.equal(Buffer.from(diskOptData[tool.base64Field] as string, "base64").toString("utf8"), writtenOpt);
      assert.equal(diskOptData.byte_length, Buffer.byteLength(writtenOpt, "utf8"));
    }

    // 6. generate_svg (inline-only tool)
    const genDefault = (await call("generate_svg", {})).data!;
    assert.equal(typeof genDefault.svg, "string");
    assert.ok((genDefault.svg as string).length > 0);
    const svgText = genDefault.svg as string;
    assert.equal(Buffer.from(genDefault.svg_base64 as string, "base64").toString("utf8"), svgText);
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
