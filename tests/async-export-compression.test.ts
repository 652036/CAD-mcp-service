import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { export3mfBuffer, export3mfBufferAsync } from "../src/parsers/StlParser.js";
import { CadSession } from "../src/session/index.js";
import { registerTools } from "../src/tools/register.js";
import { buildStoreZip, buildStoreZipAsync, crc32 } from "../src/utils/common.js";
import { buildPdfFromSvg } from "../src/utils/pdfWriter.js";

function readZipEntries(buf: Buffer): Map<string, { method: number; crc: number; content: Buffer }> {
  const entries = new Map<string, { method: number; crc: number; content: Buffer }>();
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const crc = buf.readUInt32LE(offset + 14);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? inflateRawSync(compData) : Buffer.from(compData);
    entries.set(name, { method, crc, content });
    offset = dataStart + compSize;
  }
  return entries;
}

async function createMcpTestClient() {
  const server = new McpServer({ name: "async-export-compression-test", version: "1.0.0" }, {});
  const session = new CadSession();
  registerTools(server, session);
  const client = new Client({ name: "async-export-compression-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    session,
    async callTool(name: string, args: Record<string, unknown>) {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("");
      return JSON.parse(text);
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

test("buildStoreZipAsync matches synchronous buildStoreZip byte-for-byte for STORE and DEFLATE", async () => {
  const backing = Buffer.from("PREFIX-sliced-payload-for-offset-check-SUFFIX", "utf8");
  const slicedView = new Uint8Array(backing.buffer, backing.byteOffset + 7, 31);
  const fixtures = [
    { name: "empty.txt", data: Buffer.alloc(0) },
    { name: "utf8/零件-αβγ.txt", data: Buffer.from("Hello CAD 零件 12345\n".repeat(50), "utf8") },
    { name: "sliced.bin", data: slicedView },
    { name: "large.xml", data: Buffer.from("<vertex x=\"1\" y=\"2\" z=\"3\" />\n".repeat(400), "utf8") },
  ];

  for (const compress of [false, true]) {
    const syncZip = buildStoreZip(fixtures, compress);
    const asyncZip = await buildStoreZipAsync(fixtures, compress);
    assert.ok(
      asyncZip.equals(syncZip),
      `buildStoreZipAsync(compress=${compress}) must be byte-for-byte identical to buildStoreZip`,
    );

    const parsed = readZipEntries(asyncZip);
    assert.equal(parsed.size, fixtures.length);
    for (const fixture of fixtures) {
      const entry = parsed.get(fixture.name);
      assert.ok(entry, `Missing ZIP entry ${fixture.name}`);
      assert.equal(entry.method, compress ? 8 : 0);
      const expected = Buffer.isBuffer(fixture.data)
        ? fixture.data
        : Buffer.from(fixture.data.buffer, fixture.data.byteOffset, fixture.data.byteLength);
      assert.ok(entry.content.equals(expected), `Decompressed content mismatch for ${fixture.name}`);
    }
  }

  // Empty archive edge case
  assert.ok((await buildStoreZipAsync([], false)).equals(buildStoreZip([], false)));
  assert.ok((await buildStoreZipAsync([], true)).equals(buildStoreZip([], true)));
});

test("buildStoreZipAsync snapshots caller-owned entry names and bytes before deflating", async () => {
  const backing = Buffer.from("prefix[CAD drawing]suffix");
  const dataView = new Uint8Array(backing.buffer, backing.byteOffset + 7, 11);
  const entries = [
    { name: "notes.txt", data: Buffer.from("Original notes") },
    { name: "drawing.txt", data: dataView },
  ];
  const expected = buildStoreZip(entries, true);
  const result = buildStoreZipAsync(entries, true);

  for (const entry of entries) {
    entry.name = "renamed.txt";
    entry.data.fill(0x20);
  }

  const zip = await result;
  assert.deepEqual(zip, expected);
  for (const { crc, content } of readZipEntries(zip).values()) {
    assert.equal(crc, crc32(content));
  }
});

test("export3mfBufferAsync matches synchronous export3mfBuffer byte-for-byte on benign 3D fixtures", async () => {
  const session = new CadSession();
  const boxId = session.geometryEngine.createSolid({ type: "box", layer: "0", coords: [0, 0, 0, 10, 20, 30] });
  const cylId = session.geometryEngine.createSolid({ type: "cylinder", layer: "0", coords: [25, 0, 0, 5, 15] });
  const box = session.geometryEngine.getSolid(boxId)!;
  const cyl = session.geometryEngine.getSolid(cylId)!;
  const line2d = { id: "line-1", type: "line" as const, layer: "0", coords: [0, 0, 10, 10] };

  for (const entities of [[], [line2d], [box], [box, cyl, line2d]]) {
    const syncBuf = export3mfBuffer(entities);
    const asyncBuf = await export3mfBufferAsync(entities);
    assert.ok(asyncBuf.equals(syncBuf), "export3mfBufferAsync must be byte-for-byte identical to export3mfBuffer");
    assert.equal(asyncBuf.readUInt32LE(0), 0x04034b50, "3MF must start with ZIP local header signature");

    const parsed = readZipEntries(asyncBuf);
    assert.ok(parsed.has("[Content_Types].xml"));
    assert.ok(parsed.has("_rels/.rels"));
    assert.ok(parsed.has("3D/3dmodel.model"));
    assert.equal(parsed.get("3D/3dmodel.model")!.method, 8);
  }

  const multiEntries = readZipEntries(await export3mfBufferAsync([box, cyl]));
  const modelXml = multiEntries.get("3D/3dmodel.model")!.content.toString("utf8");
  assert.ok(modelXml.includes('<object id="1" type="model"'));
  assert.ok(modelXml.includes('<object id="2" type="model"'));
  assert.ok(modelXml.includes('<item objectid="1" />'));
  assert.ok(modelXml.includes('<item objectid="2" />'));
});

test("export_3mf MCP tool uses async compression and preserves output structure and path confinement", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-3mf-async-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  const ctx = await createMcpTestClient();
  try {
    const created = await ctx.callTool("create_box", {
      x: 0,
      y: 0,
      z: 0,
      width: 12,
      height: 8,
      depth: 6,
    });
    assert.equal(created.success, true);
    const boxId = created.entity_ids[0];
    const box = ctx.session.geometryEngine.getSolid(boxId)!;
    const expectedSync = export3mfBuffer([box]);

    // 1. In-memory export (no path)
    const memRes = await ctx.callTool("export_3mf", {});
    assert.equal(memRes.success, true);
    const memBuf = Buffer.from(memRes.data.base64, "base64");
    assert.equal(memRes.data.byte_length, expectedSync.byteLength);
    assert.ok(memBuf.equals(expectedSync), "export_3mf base64 payload must match export3mfBuffer");

    // 2. Disk export inside confined workspace
    const outPath = path.join(dir, "nested", "fixture.3mf");
    const fileRes = await ctx.callTool("export_3mf", { path: outPath });
    assert.equal(fileRes.success, true);
    const diskBuf = await readFile(outPath);
    assert.ok(diskBuf.equals(expectedSync), "export_3mf file output must match export3mfBuffer");

    // 3. Path confinement error preserved
    const escapedPath = path.join(dir, "..", "outside-escape.3mf");
    const errRes = await ctx.callTool("export_3mf", { path: escapedPath });
    assert.equal(errRes.success, false);
    assert.match(String(errRes.error), /outside|workspace|allowed/i);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await ctx.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildStoreZipAsync offloads raw deflate compression without stalling the event loop", async () => {
  // ~4 MB of benign repetitive XML-like text takes noticeable zlib time off-thread
  const chunk = '<vertex x="12.345" y="67.890" z="0.125" />\n';
  const largePayload = Buffer.from(chunk.repeat(90_000), "utf8");
  const entries = [
    { name: "3D/3dmodel.model", data: largePayload },
    { name: "3D/extra.model", data: largePayload },
  ];

  let immediateFiredBeforeResolve = false;
  let resolved = false;
  const zipPromise = buildStoreZipAsync(entries, true).then((buf) => {
    resolved = true;
    return buf;
  });

  setImmediate(() => {
    if (!resolved) immediateFiredBeforeResolve = true;
  });

  const zipBuf = await zipPromise;
  assert.equal(
    immediateFiredBeforeResolve,
    true,
    "Event loop should continue servicing setImmediate callbacks while buildStoreZipAsync compresses off-thread",
  );
  const parsed = readZipEntries(zipBuf);
  assert.equal(parsed.get("3D/3dmodel.model")!.content.byteLength, largePayload.byteLength);
  assert.equal(parsed.get("3D/extra.model")!.content.byteLength, largePayload.byteLength);
});

test("buildPdfFromSvg emits a valid FlateDecode PDF 1.4 buffer asynchronously", async () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="10" y="10" width="80" height="80" fill="none" stroke="#000" stroke-width="2"/></svg>';
  const pdf = await buildPdfFromSvg({
    title: "Async Deflate Check",
    svg,
    sheetSize: "A4",
    summaryLines: ["Fixture verification"],
  });
  const text = pdf.toString("latin1");
  assert.ok(text.startsWith("%PDF-1.4\n"), "PDF must start with %PDF-1.4 header");
  assert.ok(text.includes("/Filter /FlateDecode"), "PDF image stream must use FlateDecode");
  assert.ok(text.includes("xref\n0 7\n"), "PDF must include exact xref table");
  assert.ok(text.endsWith("%%EOF\n"), "PDF must end with %%EOF");
});
