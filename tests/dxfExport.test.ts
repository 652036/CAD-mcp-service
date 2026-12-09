import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import DxfParser, { type IDxf, type ITextEntity } from "dxf-parser";
import type { Entity } from "../src/core/types.js";
import { importDxfToSceneData } from "../src/parsers/dxfImport.js";
import { exportDxfSelection } from "../src/parsers/dxfWriter.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";

function parse(dxf: string): IDxf {
  const Parser = DxfParser as unknown as new () => { parseSync(input: string): IDxf | null };
  const parsed = new Parser().parseSync(dxf);
  assert.ok(parsed);
  return parsed;
}

const scene: Entity[] = [
  { id: "p", type: "point", coords: [2, 3] },
  { id: "l", type: "line", layer: "部件", coords: [10, 20, 110, 20] },
  { id: "c", type: "circle", layer: "部件", coords: [30, 35, 7.5] },
  { id: "a", type: "arc", coords: [50, 40, 9, Math.PI / 2, Math.PI] },
  { id: "r", type: "rectangle", coords: [20, 20, 30, 20] },
  { id: "pl", type: "polyline", coords: [1, 2, 3, 4], closed: false },
  { id: "pg", type: "polygon", coords: [0, 0, 1, 0, 1, 1], properties: { closed: true } },
  { id: "t", type: "text", layer: "部件", coords: [10, 30], properties: { content: "尺寸标注", height: 2, rotation: 30 } },
];

test("DXF writes AC1024 tables, mm geometry, and single-line text", () => {
  const { dxf, entity_count, skipped_entities } = exportDxfSelection(scene);
  assert.equal(entity_count, scene.length);
  assert.deepEqual(skipped_entities, []);
  assert.match(dxf, /\r\n0\r\nEOF\r\n$/);
  for (const table of ["APPID", "LAYER", "STYLE", "VIEW", "BLOCK_RECORD"]) {
    assert.ok(dxf.includes(`0\r\nTABLE\r\n2\r\n${table}\r\n`));
  }
  assert.ok(dxf.includes("100\r\nAcDbEntity\r\n8\r\n部件\r\n100\r\nAcDbLine\r\n"));
  assert.ok(dxf.includes("390\r\n") && dxf.includes("0\r\nACDBPLACEHOLDER\r\n"));
  const result = parse(dxf);
  assert.equal(result.header.$ACADVER, "AC1024");
  assert.equal(result.header.$INSUNITS, 4);
  assert.deepEqual(Object.keys(result.tables.layer.layers).sort(), ["0", "部件"]);
  assert.deepEqual(result.entities.map(({ type }) => type), ["POINT", "LINE", "CIRCLE", "ARC", "LWPOLYLINE", "LWPOLYLINE", "LWPOLYLINE", "TEXT"]);
  const text = result.entities.at(-1) as ITextEntity;
  assert.equal(text.text, "尺寸标注");
  assert.equal(text.textHeight, 2);
  assert.equal(text.rotation, 30);
  assert.equal(text.layer, "部件");
  assert.deepEqual(text.startPoint, { x: 10, y: 30, z: 0 });
  const imported = importDxfToSceneData(dxf);
  assert.equal(imported.success, true);
  const geometry = imported.newEntities;
  assert.deepEqual(geometry.map(({ coords }) => coords), [
    ...scene.slice(0, 4).map(({ coords }) => coords),
    [20, 20, 50, 20, 50, 40, 20, 40],
    [1, 2, 3, 4],
    [0, 0, 1, 0, 1, 1],
    [10, 30],
  ]);
  assert.deepEqual(geometry.slice(4, 7).map((e) => e.type === "polyline" && e.closed), [true, false, true]);
  assert.equal(geometry[7]?.type, "text");
  assert.equal(geometry[7]?.properties?.content, "尺寸标注");
});

test("DXF handles empty scenes and rejects invalid records without corrupting the file", () => {
  const empty = exportDxfSelection([]);
  assert.equal(empty.entity_count, 0);
  assert.deepEqual(parse(empty.dxf).entities, []);
  const result = exportDxfSelection([
    { id: "invalid-layer", type: "line", layer: "bad\r\n0", coords: [1, 2, 3, 4] },
    { id: "invalid-line", type: "line", coords: [1, 2, 3] },
    { id: "invalid-text", type: "text", coords: [1, 2], properties: { content: "a\nb", height: 1 } },
    { id: "invalid-circle", type: "circle", coords: [1, 2, Number.POSITIVE_INFINITY] },
    { id: "one-vertex", type: "polyline", coords: [1, 2] },
  ]);
  assert.equal(result.entity_count, 0);
  assert.deepEqual(result.skipped_entities.map(({ id }) => id), ["invalid-layer", "invalid-line", "invalid-text", "invalid-circle", "one-vertex"]);
  assert.deepEqual(parse(result.dxf).entities, []);
});

test("export_dxf counts actual selected records and identifies unsupported/missing IDs", async () => {
  const server = await createCadMcpServer();
  const client = new Client({ name: "dxf-export-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    async function call(name: string, args: Record<string, unknown>) {
      const response = await client.callTool({ name, arguments: args });
      const [content] = response.content as { text: string }[];
      const payload = JSON.parse(content.text);
      assert.equal(payload.success, true, payload.error);
      return payload;
    }
    const text = (await call("add_text", { content: "标注", position: { x: 1, y: 2 }, height: 2 })).entity_ids[0];
    const mtext = (await call("add_mtext", { content: "多行", position: { x: 1, y: 2 }, width: 10, height: 2 })).entity_ids[0];
    const box = (await call("create_box", { width: 1, height: 1, depth: 1 })).entity_ids[0];
    await call("create_point", { x: 123, y: 456 });
    const { data, warnings } = await call("export_dxf", { entity_ids: [text, mtext, box, "missing", text] });
    assert.equal(data.entity_count, 2);
    assert.deepEqual(data.skipped_entities, [
      { id: box, type: "box", reason: "unsupported entity type" },
      { id: "missing", reason: "entity not found" },
    ]);
    assert.ok(warnings.length);
    assert.equal(data.byte_length, Buffer.byteLength(data.dxf, "utf8"));
    assert.equal(data.dxf_base64, undefined, "default inline export_dxf should omit dxf_base64");
    assert.deepEqual(parse(data.dxf).entities.map(({ type }) => type), ["TEXT", "MTEXT"]);

    const base64Only = (await call("export_dxf", { entity_ids: [text, mtext], encoding: "base64" })).data;
    assert.equal(base64Only.dxf, undefined, "encoding: 'base64' should omit raw dxf text");
    assert.equal(Buffer.from(base64Only.dxf_base64, "base64").toString("utf8"), data.dxf);
    assert.equal(base64Only.byte_length, data.byte_length);

    const bothEnc = (await call("export_dxf", { entity_ids: [text, mtext], encoding: "both" })).data;
    assert.equal(bothEnc.dxf, data.dxf);
    assert.equal(Buffer.from(bothEnc.dxf_base64, "base64").toString("utf8"), data.dxf);
    assert.equal(bothEnc.byte_length, data.byte_length);
  } finally {
    await client.close();
    await server.close();
  }
});
