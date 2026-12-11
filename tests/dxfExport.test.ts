import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    assert.equal(data.dxf_base64, undefined, "default inline export_dxf should emit utf8 only");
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

test("DXF serialization is byte-for-byte identical across all 2D entity types, colors, linetypes, and layers", () => {
  const fullScene: Entity[] = [
    { id: "pt1", type: "point", coords: [1.5, -2.25], properties: { color: "#ff0000" } },
    { id: "ln1", type: "line", layer: "Walls", coords: [0, 0, 100, 50], properties: { color: "#0f0", linetype: "DASHED", lineweight: 0.35 } },
    { id: "ci1", type: "circle", layer: "WALLS", coords: [10, 20, 15.5], properties: { color: "  #0000FF  ", linetype: "CENTER" } },
    { id: "ar1", type: "arc", coords: [5, 5, 10, 0, Math.PI / 2], properties: { color: "invalid-color", lineweight: 0.5 } },
    { id: "rc1", type: "rectangle", coords: [0, 0, 40, 20] },
    { id: "rc2", type: "rectangle", coords: [10, 10, 40, 20], properties: { cornerRadius: 5, color: "#ff7f00" } },
    { id: "pl1", type: "polyline", coords: [0, 0, 10, 0, 10, 10, 0, 10], closed: true, properties: { color: "#808080", linetype: "DASHED" } },
    { id: "pl2", type: "polyline", coords: [1, 2, 3, 4, 5, 6], closed: false },
    { id: "pg1", type: "polygon", coords: [0, 0, 5, 0, 5, 5], properties: { closed: true, color: "#333333" } },
    { id: "el1", type: "ellipse", coords: [0, 0, 20, 10, 0.5] },
    { id: "el2", type: "ellipse", coords: [5, 5, 10, 25, 0.25], properties: { color: "#abc" } },
    { id: "sp1", type: "spline", coords: [0, 0, 10, 20, 30, 10, 40, 30, 50, 0], properties: { degree: 3, closed: false } },
    { id: "sp2", type: "spline", coords: [0, 0, 10, 20, 30, 10], properties: { degree: 5, closed: true } },
    { id: "tx1", type: "text", layer: "Notes", coords: [10, 20], properties: { content: "Hello DXF", height: 3.5, rotation: 15, color: "#ffffff" } },
    { id: "mt0", type: "mtext", coords: [0, 0], properties: { content: "", height: 2.5, width: 50 } },
    { id: "mt250", type: "mtext", coords: [1, 2], properties: { content: "A".repeat(250), height: 3, width: 60, rotation: 45 } },
    { id: "mt251", type: "mtext", coords: [3, 4], properties: { content: "B".repeat(251), height: 3, width: 60 } },
    { id: "mt501", type: "mtext", coords: [5, 6], properties: { content: "Line1\r\n" + "C".repeat(500) + "\x01end", height: 4, width: 80 } },
    { id: "dm1", type: "dimension", coords: [0, 0, 30, 40], properties: { subtype: "add_linear_dimension" } },
    { id: "dm2", type: "dimension", coords: [10, 10], properties: { subtype: "add_radius_dimension", radius: 12.345 } },
    { id: "dm3", type: "dimension", coords: [10, 10], properties: { subtype: "add_diameter_dimension", radius: 6.5 } },
    { id: "dm4", type: "dimension", coords: [0, 0, 10, 0, 0, 10], properties: { subtype: "add_angular_dimension" } },
    { id: "dm5", type: "dimension", coords: [0, 0, 10, 10], properties: { text: "Custom Dim" } },
    { id: "ld1", type: "leader", coords: [0, 0, 5, 5, 10, 5] },
    { id: "ml1", type: "multileader", coords: [1, 1, 6, 6, 12, 6] },
    { id: "tb1", type: "table", coords: [20, 20], properties: { cells: [["A", "B"], ["1", "2"], ["", ""]] } },
    { id: "sy1", type: "symbol", coords: [0, 0, 10, 0], properties: { subtype: "add_center_line" } },
    { id: "sy2", type: "symbol", coords: [5, 5], properties: { roughness: "Ra 1.6" } },
    { id: "hid", type: "line", layer: "HiddenLayer", coords: [0, 0, 1, 1] },
  ];

  const options = {
    layers: [
      { name: "0", color: "#ffffff", visible: true },
      { name: "Walls", color: "#ff0000", visible: true },
      { name: "Notes", color: "invalid", visible: true },
      { name: "HiddenLayer", color: "#00ff00", visible: false },
    ],
  };

  const first = exportDxfSelection(fullScene, undefined, options);
  const second = exportDxfSelection(fullScene, undefined, options);

  assert.equal(first.entity_count, 28);
  assert.deepEqual(first.skipped_entities, []);
  assert.equal(first.dxf, second.dxf);

  // Exact byte-for-byte match against pre-optimization golden DXF output
  assert.equal(Buffer.byteLength(first.dxf, "utf8"), 8807);
  assert.equal(
    createHash("sha256").update(first.dxf, "utf8").digest("hex"),
    "a085e8099e15bdff997a0f2c582b0ae985ab955bbbc1128b106f4392264d7da4",
  );

  // Verify CRLF line endings exclusively
  assert.equal(first.dxf.replace(/\r\n/g, "").includes("\n"), false);
  assert.equal(first.dxf.replace(/\r\n/g, "").includes("\r"), false);

  // Verify edge cases: rounded rectangle zero-bulge omission, clamped spline knots, mtext 250-char chunks
  assert.ok(first.dxf.includes("10\r\n15\r\n20\r\n10\r\n10\r\n45\r\n20\r\n10\r\n42\r\n"));
  assert.ok(first.dxf.includes("100\r\nAcDbSpline\r\n70\r\n9\r\n71\r\n2\r\n72\r\n6\r\n73\r\n3\r\n74\r\n0\r\n40\r\n0\r\n40\r\n0\r\n40\r\n0\r\n40\r\n1\r\n40\r\n1\r\n40\r\n1\r\n"));
  assert.ok(first.dxf.includes(`1\r\n${"A".repeat(250)}\r\n7\r\nStandard\r\n`));
  assert.ok(first.dxf.includes(`3\r\n${"B".repeat(250)}\r\n1\r\nB\r\n7\r\nStandard\r\n`));

  // Verify bounded color cache handles > 1,024 unique valid and invalid colors consistently
  const manyColors: Entity[] = [];
  for (let i = 0; i < 1200; i++) {
    const hex = `#${i.toString(16).padStart(6, "0")}`;
    manyColors.push({ id: `v${i}`, type: "point", coords: [i, 0], properties: { color: hex } });
    manyColors.push({ id: `inv${i}`, type: "point", coords: [i, 1], properties: { color: `bad-${i}` } });
  }
  const colorRes = exportDxfSelection(manyColors);
  assert.equal(colorRes.entity_count, 2400);
  assert.ok(colorRes.dxf.includes("62\r\n5\r\n420\r\n1199\r\n"));
  assert.ok(colorRes.dxf.includes("62\r\n7\r\n100\r\nAcDbPoint\r\n"));
});

test("DXF exports a 65,000-vertex polyline without throwing RangeError", () => {
  const vertexCount = 65_000;
  const coords = new Array<number>(vertexCount * 2);
  for (let i = 0; i < vertexCount; i++) {
    coords[i * 2] = i;
    coords[i * 2 + 1] = i % 100;
  }
  const result = exportDxfSelection([{ id: "large-poly", type: "polyline", coords, closed: false }]);
  assert.equal(result.entity_count, 1);
  assert.deepEqual(result.skipped_entities, []);
  assert.ok(result.dxf.includes(`100\r\nAcDbPolyline\r\n90\r\n${vertexCount}\r\n70\r\n0\r\n`));
  assert.ok(result.dxf.includes("10\r\n0\r\n20\r\n0\r\n"));
  assert.ok(result.dxf.includes("10\r\n64999\r\n20\r\n99\r\n"));
  assert.match(result.dxf, /\r\n0\r\nEOF\r\n$/);
});

test("DXF exports a 35,000-point spline without throwing RangeError", () => {
  const pointCount = 35_000;
  const coords = new Array<number>(pointCount * 2);
  for (let i = 0; i < pointCount; i++) {
    coords[i * 2] = i;
    coords[i * 2 + 1] = (i % 50) * 0.5;
  }
  const result = exportDxfSelection([{ id: "large-spline", type: "spline", coords, properties: { degree: 3, closed: false } }]);
  assert.equal(result.entity_count, 1);
  assert.deepEqual(result.skipped_entities, []);
  assert.ok(result.dxf.includes(`100\r\nAcDbSpline\r\n70\r\n8\r\n71\r\n3\r\n72\r\n${pointCount + 4}\r\n73\r\n${pointCount}\r\n74\r\n0\r\n`));
  assert.ok(result.dxf.includes("10\r\n0\r\n20\r\n0\r\n30\r\n0\r\n"));
  assert.ok(result.dxf.includes("10\r\n34999\r\n20\r\n24.5\r\n30\r\n0\r\n"));
  assert.match(result.dxf, /\r\n0\r\nEOF\r\n$/);
});
