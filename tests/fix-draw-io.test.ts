import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import sharp from "sharp";
import { Renderer } from "../src/core/Renderer.js";
import type { Entity2D } from "../src/core/types.js";
import { importDxfToSceneData } from "../src/parsers/dxfImport.js";
import { exportDxf, exportDxfSelection } from "../src/parsers/dxfWriter.js";
import { listDrawingTemplates, readDrawingTemplate } from "../src/resources/templates.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { CadSession } from "../src/session/index.js";
import { renderDrawingCompositeSvg } from "../src/tools/drawingTools.js";
import { detectDwgTools, parsePdfUnderlayMetadata, parseSvgContent } from "../src/tools/ioTools.js";
import { computeBBox, entitiesToSvg } from "../src/tools/preview/svgPreview.js";
import { buildPdfFromSvg, resolveSheetMediaBox } from "../src/utils/pdfWriter.js";
import { TABLE_LIMITS } from "../src/utils/tableLimits.js";

function assertDwgBinaryPath(actual: string | null | undefined, expected: string, message?: string) {
  const normalizeCase = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  assert.equal(actual == null ? actual : normalizeCase(actual), normalizeCase(expected), message);
}

const REPO_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PARENT_DIR = path.resolve(REPO_DIR, "..");
const HIWIN_DXF = path.join(PARENT_DIR, "HIWIN-HGH25CA-HGR25R.dxf");
const SKF_DXF = path.join(PARENT_DIR, "SKF-FY20TF.dxf");

/**
 * Programmatic high-fidelity DXF fixture with negative coordinate offsets,
 * multiple ACI-colored layers, arcs, polylines, rounded rectangles, and TEXT/MTEXT.
 */
function buildSyntheticIndustrialDxf(): string {
  const entities: Entity2D[] = [];
  // Negative-offset housing profile + grid of lines/circles/arcs (ensures >100 SVG Y attrs)
  for (let i = 0; i < 30; i++) {
    const x0 = -240 + i * 6;
    const y0 = -180 + (i % 5) * 14;
    entities.push({
      id: `l-${i}`,
      type: "line",
      layer: i % 2 === 0 ? "OUTLINE" : "CENTER",
      coords: [x0, y0, x0 + 35, y0 + 22],
    });
  }
  for (let i = 0; i < 12; i++) {
    entities.push({
      id: `c-${i}`,
      type: "circle",
      layer: "BOLTS",
      coords: [-200 + i * 18, -140 + (i % 3) * 28, 4.5 + (i % 3)],
    });
    entities.push({
      id: `a-${i}`,
      type: "arc",
      layer: "FILLET",
      coords: [-190 + i * 16, -90, 8, 0, Math.PI / 2],
    });
  }
  entities.push({
    id: "pl-1",
    type: "polyline",
    layer: "OUTLINE",
    coords: [-250, -190, -40, -190, -40, -50, -250, -50],
    closed: true,
  });
  entities.push({
    id: "rr-1",
    type: "rectangle",
    layer: "OUTLINE",
    coords: [-220, -160, 80, 40],
    properties: { cornerRadius: 5 },
  });
  const textLabels = [
    "84", "35", "M8x1.25", "Ø20 H7", "R5", "A-A",
    "C1.5", "Ra1.6", "25", "48", "60", "12",
    "BEARING HOUSING", "SCALE 1:1", "UNIT: MM", "REV B", "ISO 2768-m",
  ];
  textLabels.forEach((label, idx) => {
    entities.push({
      id: `t-${idx}`,
      type: "text",
      layer: idx % 2 === 0 ? "DIM_TEXT" : "NOTES",
      coords: [-230 + (idx % 6) * 32, -175 + Math.floor(idx / 6) * 25],
      properties: { content: label, height: 3.5, rotation: 0 },
    });
  });
  entities.push({
    id: "mt-1",
    type: "mtext",
    layer: "NOTES",
    coords: [-230, -65],
    properties: { content: "NOTE 1: DEBURR ALL EDGES\nNOTE 2: HARDEN HRC 58", height: 3, width: 80 },
  });

  return exportDxf(entities, {
    layers: [
      { name: "0", color: "#FFFFFF", visible: true },
      { name: "OUTLINE", color: "#FF0000", visible: true },
      { name: "CENTER", color: "#00FF00", visible: true },
      { name: "BOLTS", color: "#0000FF", visible: true },
      { name: "FILLET", color: "#00FFFF", visible: true },
      { name: "DIM_TEXT", color: "#FFFF00", visible: true },
      { name: "NOTES", color: "#FF00FF", visible: true },
    ],
  });
}

async function createConnectedClient() {
  const server = await createCadMcpServer();
  const client = new Client({ name: "fix-draw-io-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await client.callTool({ name, arguments: args });
    const [content] = res.content as Array<{ text: string }>;
    return JSON.parse(content.text);
  }

  return {
    server,
    client,
    callTool,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

/** Verify PDF xref table, startxref offset, and every stream /Length to the exact byte. */
function assertValidPdfStructure(pdf: Buffer, expectedMediaBox: [number, number, number, number]) {
  assert.equal(pdf.subarray(0, 5).toString("ascii"), "%PDF-", "Must begin with %PDF-");

  const latin1 = pdf.toString("latin1");
  const startXrefMatch = latin1.match(/startxref\r?\n(\d+)\r?\n%%EOF/);
  assert.ok(startXrefMatch, "Must contain startxref + %%EOF");
  const startXref = Number(startXrefMatch[1]);
  assert.equal(
    pdf.subarray(startXref, startXref + 4).toString("ascii"),
    "xref",
    `startxref (${startXref}) must point directly to "xref"`,
  );

  // Validate every object entry in xref table
  const xrefSection = latin1.slice(startXref, latin1.indexOf("trailer", startXref));
  const lines = xrefSection.split(/\r?\n/).filter(Boolean);
  assert.equal(lines[0], "xref");
  const [firstObj, count] = lines[1].split(/\s+/).map(Number);
  assert.equal(firstObj, 0);
  assert.ok(count >= 6);
  for (let i = 1; i < count; i++) {
    const entry = lines[2 + i];
    const m = entry.match(/^(\d{10}) 00000 n $/);
    assert.ok(m, `Invalid xref entry for obj ${i}: "${entry}"`);
    const objOffset = Number(m[1]);
    const header = pdf.subarray(objOffset, objOffset + 16).toString("ascii");
    assert.ok(
      header.startsWith(`${i} 0 obj`),
      `Object ${i} offset ${objOffset} must point to "${i} 0 obj", got "${header}"`,
    );
  }

  // Validate MediaBox
  const mbMatch = latin1.match(/\/MediaBox\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/);
  assert.ok(mbMatch, "Must contain /MediaBox");
  const actualBox = [1, 2, 3, 4].map((i) => Number(mbMatch[i]));
  assert.deepEqual(actualBox, expectedMediaBox);

  // Validate exact /Length for every stream object
  const streamRe = /\/Length\s+(\d+)\s*>>\nstream\n/g;
  let sm: RegExpExecArray | null;
  let streamCount = 0;
  while ((sm = streamRe.exec(latin1)) !== null) {
    streamCount++;
    const declaredLen = Number(sm[1]);
    const streamStart = sm.index + sm[0].length;
    const afterStream = pdf.subarray(streamStart + declaredLen, streamStart + declaredLen + 10).toString("ascii");
    assert.equal(
      afterStream,
      "\nendstream",
      `Stream #${streamCount} /Length ${declaredLen} does not end cleanly at \\nendstream`,
    );
  }
  assert.ok(streamCount >= 2, "PDF should contain content stream and embedded image stream");
}

test("CRIT-12: SVG viewBox Y origin aligns with makeYFlip for offset geometry and SKF-FY20TF.dxf", async () => {
  const rect: Entity2D = {
    id: "r1",
    type: "rectangle",
    coords: [100, 200, 50, 40],
  };
  const svg = entitiesToSvg([rect]);
  const vbMatch = svg.match(/viewBox="([^"]+)"/);
  assert.ok(vbMatch);
  const [vx, vy, vw, vh] = vbMatch[1].split(/\s+/).map(Number);
  assert.equal(vy, 0, "viewBox Y origin must be 0");
  assert.ok(vx < 100 && vx + vw > 150);
  assert.ok(vh >= 40);

  // Render to PNG via sharp and verify non-white pixels exist (not blank white!)
  const { data, info } = await sharp(Buffer.from(svg, "utf8"))
    .resize(200, 200, { fit: "contain", background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let nonWhite = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) {
      nonWhite++;
    }
  }
  assert.ok(nonWhite > 100, `Expected non-white pixels for offset rectangle, got ${nonWhite}`);

  // Verify synthetic negative-offset multi-layer DXF has ZERO out-of-bounds Y coordinates in SVG
  const assertNoOutOfBoundsY = (rawDxf: string, label: string) => {
    const imported = importDxfToSceneData(rawDxf);
    assert.equal(imported.success, true, `${label}: DXF import must succeed`);
    const entities: Entity2D[] = imported.newEntities.map((e, i) => ({ ...e, id: `${label}-${i}` }) as Entity2D);
    const outSvg = entitiesToSvg(entities);
    const vb = outSvg.match(/viewBox="([^"]+)"/)![1].split(/\s+/).map(Number);
    const [, vyVal, , vhVal] = vb;
    assert.equal(vyVal, 0, `${label}: viewBox Y origin must be 0`);

    let yChecked = 0;
    for (const m of outSvg.matchAll(/\b(?:y|y1|y2|cy)="([-+]?\d*\.?\d+)"/g)) {
      const val = Number(m[1]);
      yChecked++;
      assert.ok(
        val >= vyVal - 1 && val <= vyVal + vhVal + 1,
        `${label} SVG Y coordinate ${val} escaped viewBox [${vyVal}, ${vyVal + vhVal}]`,
      );
    }
    assert.ok(yChecked > 80, `${label}: Should verify >80 Y attributes in SVG, got ${yChecked}`);
  };

  assertNoOutOfBoundsY(buildSyntheticIndustrialDxf(), "synthetic-offset-dxf");

  // Optional extra verification when external SKF DXF exists on workstation
  if (existsSync(SKF_DXF)) {
    assertNoOutOfBoundsY(await readFile(SKF_DXF, "utf8"), "SKF-FY20TF");
  }
});

test("HIGH-09: computeBBox handles rotated ellipse accurately", () => {
  const verticalEllipse: Entity2D = {
    id: "e1",
    type: "ellipse",
    coords: [0, 0, 20, 5, Math.PI / 2],
  };
  const bbox = computeBBox([verticalEllipse]);
  assert.ok(bbox);
  assert.ok(Math.abs(bbox.minX - -5) < 1e-6, `Expected minX=-5, got ${bbox.minX}`);
  assert.ok(Math.abs(bbox.maxX - 5) < 1e-6, `Expected maxX=5, got ${bbox.maxX}`);
  assert.ok(Math.abs(bbox.minY - -20) < 1e-6, `Expected minY=-20, got ${bbox.minY}`);
  assert.ok(Math.abs(bbox.maxY - 20) < 1e-6, `Expected maxY=20, got ${bbox.maxY}`);
});

test("SEC: extreme finite arc angles use bounded preview normalization", () => {
  const arc: Entity2D = {
    id: "extreme-angle-arc",
    type: "arc",
    coords: [0, 0, 10, 1e308, -1e308],
  };

  const bbox = computeBBox([arc]);
  assert.ok(bbox, "Extreme finite angles must produce bounded arc bounds");
  assert.ok(
    Object.values(bbox).every(Number.isFinite),
    "Extreme finite angles must not produce non-finite bounds",
  );

  const computedBoundsSvg = entitiesToSvg([arc]);
  assert.match(computedBoundsSvg, /<path\b/, "Extreme finite angles must remain renderable");
  assert.doesNotMatch(computedBoundsSvg, /(?:NaN|Infinity)/, "Computed preview must stay finite");

  const fixedBoundsSvg = entitiesToSvg([arc], {
    viewportBounds: { minX: -20, minY: -20, maxX: 20, maxY: 20 },
  });
  assert.match(fixedBoundsSvg, /<path\b/, "Viewport rendering must normalize the same arc");
  assert.doesNotMatch(fixedBoundsSvg, /(?:NaN|Infinity)/, "Viewport preview must stay finite");
});

test("HIGH-19: SVG arc uses sweep-flag=0 and bulges outward in PNG", async () => {
  const arc: Entity2D = {
    id: "a1",
    type: "arc",
    coords: [0, 0, 50, 0, Math.PI / 2],
  };
  const svg = entitiesToSvg([arc]);
  assert.match(svg, /A 50 50 0 0 0 /, "CCW quarter arc must use sweep-flag=0");

  const { data, info } = await sharp(Buffer.from(svg, "utf8"))
    .resize(200, 200, { fit: "contain", background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let sumX = 0;
  let sumY = 0;
  let count = 0;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const idx = (y * info.width + x) * info.channels;
      if (data[idx] < 240 || data[idx + 1] < 240 || data[idx + 2] < 240) {
        sumX += x;
        sumY += y;
        count++;
      }
    }
  }
  assert.ok(count > 20, "Arc must render visible pixels");
  const avgX = sumX / count;
  const avgY = sumY / count;
  // Quarter circle from (50,0) to (0,50) bulges toward upper-right -> avgX > 100, avgY < 100
  assert.ok(avgX > 100, `Expected outward arc avgX > 100, got ${avgX.toFixed(1)}`);
  assert.ok(avgY < 100, `Expected outward arc avgY < 100, got ${avgY.toFixed(1)}`);
});

test("CRIT-13 & MED-19: All 19 annotation tools + map elements validate inputs, resolve geometry, and render real SVG content", async () => {
  const ctx = await createConnectedClient();
  try {
    const circleRes = await ctx.callTool("create_circle", { cx: 60, cy: 150, radius: 25 });
    const circleId = circleRes.entity_ids[0];
    const arcRes = await ctx.callTool("create_arc", { cx: 120, cy: 150, radius: 18, startAngle: 0, endAngle: Math.PI / 2 });
    const arcId = arcRes.entity_ids[0];
    const l1 = (await ctx.callTool("create_line", { x1: 10, y1: 10, x2: 90, y2: 10 })).entity_ids[0];
    const l2 = (await ctx.callTool("create_line", { x1: 10, y1: 30, x2: 90, y2: 30 })).entity_ids[0];

    // MED-19: invalid entity IDs must fail
    const badRad = await ctx.callTool("add_radius_dimension", { arc_id: "nonexistent-arc", leader_point: { x: 10, y: 10 } });
    assert.equal(badRad.success, false);
    const badDia = await ctx.callTool("add_diameter_dimension", { circle_id: "nonexistent-circle", leader_point: { x: 10, y: 10 } });
    assert.equal(badDia.success, false);
    const badCm = await ctx.callTool("add_center_mark", { circle_id: "nonexistent-circle" });
    assert.equal(badCm.success, false);
    const badCl = await ctx.callTool("add_center_line", { entities: [l1, "nonexistent-line"] });
    assert.equal(badCl.success, false);

    // MED-19: center_mark and center_line resolve target geometry (not [0,0]) and support layer
    const cmRes = await ctx.callTool("add_center_mark", { circle_id: circleId, layer: "ANNOT" });
    assert.equal(cmRes.success, true);
    const clRes = await ctx.callTool("add_center_line", { entities: [l1, l2], layer: "ANNOT" });
    assert.equal(clRes.success, true);

    const listRes = await ctx.callTool("list_entities", { layer: "ANNOT" });
    assert.equal(listRes.success, true);
    const cmEnt = listRes.data.entities.find((e: { id: string }) => e.id === cmRes.entity_ids[0]);
    const clEnt = listRes.data.entities.find((e: { id: string }) => e.id === clRes.entity_ids[0]);
    assert.deepEqual(cmEnt.coords, [60, 150]);
    assert.deepEqual(clEnt.coords, [10, 20, 90, 20]);

    // MED-19: set_table_cell rejects out-of-bounds
    const oversizedTableRes = await ctx.callTool("create_table", {
      rows: TABLE_LIMITS.maxRows,
      cols: TABLE_LIMITS.maxColumns,
      position: { x: 10, y: 80 },
      layer: "ANNOT",
    });
    assert.equal(oversizedTableRes.success, false);
    const tblRes = await ctx.callTool("create_table", { rows: 3, cols: 3, position: { x: 10, y: 80 }, layer: "ANNOT" });
    const tableId = tblRes.entity_ids[0];
    const oobRes = await ctx.callTool("set_table_cell", { table_id: tableId, row: 99, col: 99, content: "BAD" });
    assert.equal(oobRes.success, false);
    assert.equal((await ctx.callTool("set_table_cell", { table_id: tableId, row: 0, col: 0, content: "序号" })).success, true);
    assert.equal((await ctx.callTool("set_table_cell", { table_id: tableId, row: 0, col: 1, content: "名称" })).success, true);

    // Create remaining annotations & map elements
    await ctx.callTool("add_linear_dimension", { p1: { x: 10, y: 10 }, p2: { x: 90, y: 10 }, offset: 12, layer: "DIM" });
    await ctx.callTool("add_aligned_dimension", { p1: { x: 10, y: 10 }, p2: { x: 50, y: 40 }, offset: 8, layer: "DIM" });
    await ctx.callTool("add_angular_dimension", { vertex: { x: 0, y: 0 }, p1: { x: 30, y: 0 }, p2: { x: 0, y: 30 }, layer: "DIM" });
    await ctx.callTool("add_radius_dimension", { arc_id: arcId, leader_point: { x: 140, y: 170 }, layer: "DIM" });
    await ctx.callTool("add_diameter_dimension", { circle_id: circleId, leader_point: { x: 95, y: 175 }, layer: "DIM" });
    await ctx.callTool("add_ordinate_dimension", { point: { x: 40, y: 20 }, datum_point: { x: 0, y: 0 }, axis: "x", layer: "DIM" });
    await ctx.callTool("add_baseline_dimension", { points: [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 75, y: 0 }], baseline: 10 });
    await ctx.callTool("add_continued_dimension", { points: [{ x: 0, y: -15 }, { x: 25, y: -15 }, { x: 60, y: -15 }] });
    await ctx.callTool("add_text", { content: "Shaft Ø50 <A&B>", position: { x: 15, y: 50 }, height: 4, layer: "TEXT" });
    await ctx.callTool("add_text", { content: "主轴零件图 粗糙度Ra1.6", position: { x: 15, y: 60 }, height: 4, layer: "TEXT" });
    await ctx.callTool("add_mtext", { content: "Line1: 技术要求\nLine2: 未注倒角C1", position: { x: 15, y: 110 }, width: 80, height: 3.5, layer: "TEXT" });
    await ctx.callTool("add_leader", { points: [{ x: 60, y: 150 }, { x: 100, y: 190 }, { x: 120, y: 190 }], annotation: "2x Ø10 通孔", layer: "ANNOT" });
    await ctx.callTool("add_multileader", { points: [{ x: 120, y: 150 }, { x: 150, y: 180 }], content: "倒角C2", layer: "ANNOT" });
    await ctx.callTool("add_surface_finish_symbol", { position: { x: 80, y: 50 }, roughness: "Ra1.6", layer: "ANNOT" });
    await ctx.callTool("add_weld_symbol", { position: { x: 110, y: 50 }, symbol: "fillet", layer: "ANNOT" });
    await ctx.callTool("add_gdt_frame", { position: { x: 140, y: 50 }, symbol: "⌖", tolerance: "0.02", datum: "A", layer: "ANNOT" });

    // Map drawing elements
    const drv = await ctx.callTool("create_drawing", { name: "MapSheet" });
    const drawingId = drv.data.drawing.id;
    await ctx.callTool("add_north_arrow", { drawing_id: drawingId, position: { x: 180, y: 180 }, size: 12 });
    await ctx.callTool("add_scale_bar", { drawing_id: drawingId, position: { x: 10, y: -40 }, segment_length: 20, segments: 4, label: "80 m" });
    await ctx.callTool("add_legend", { drawing_id: drawingId, position: { x: 170, y: 90 }, title: "图例", items: ["采样点", "研究边界"] });

    const svgRes = await ctx.callTool("render_preview_svg", {});
    assert.equal(svgRes.success, true);
    const svg: string = svgRes.data.svg;

    // Must contain real content & escaped XML
    assert.ok(svg.includes("Shaft Ø50 &lt;A&amp;B&gt;"), "ASCII + XML-escaped text must appear");
    assert.ok(svg.includes("主轴零件图 粗糙度Ra1.6"), "Chinese text must appear");
    assert.ok(svg.includes("Line1: 技术要求") && svg.includes("Line2: 未注倒角C1"), "MText lines must appear");
    assert.ok(svg.includes("2x Ø10 通孔"), "Leader annotation must appear");
    assert.ok(svg.includes("倒角C2"), "Multileader content must appear");
    assert.ok(svg.includes("序号") && svg.includes("名称"), "Table cells must appear");
    assert.ok(svg.includes("Ra1.6"), "Surface finish roughness must appear");
    assert.ok(svg.includes("fillet"), "Weld symbol text must appear");
    assert.ok(svg.includes("0.02"), "GD&T tolerance must appear");
    assert.ok(svg.includes("R18"), "Radius dimension value R18 must appear");
    assert.ok(svg.includes("Ø50"), "Diameter dimension value Ø50 must appear");
    assert.ok(svg.includes("90.0°"), "Angular dimension 90.0° must appear");
    assert.ok(svg.includes("80 m"), "Scale bar label must appear");
    assert.ok(svg.includes("采样点") && svg.includes("研究边界"), "Legend items must appear");
    assert.ok(svg.includes("cad-north-arrow"), "North arrow graphic group must appear");

    // Must NOT output literal placeholder text labels
    assert.ok(!svg.includes(">add_linear_dimension<"), "No literal subtype placeholder");
    assert.ok(!svg.includes(">add_surface_finish_symbol<"), "No literal symbol placeholder");
    assert.ok(!svg.includes(">table<"), "No literal table placeholder");
    assert.ok(!svg.includes(">mtext<"), "No literal mtext placeholder");
  } finally {
    await ctx.close();
  }
});

test("CRIT-14: buildPdfFromSvg and generate_pdf emit structurally valid PDF with exact MediaBox & xref", async () => {
  assert.deepEqual(
    [resolveSheetMediaBox("A3").widthPt, resolveSheetMediaBox("A3").heightPt],
    [1191, 842],
  );
  assert.deepEqual(
    [resolveSheetMediaBox("A4").widthPt, resolveSheetMediaBox("A4").heightPt],
    [595, 842],
  );
  assert.deepEqual(
    [resolveSheetMediaBox("Letter").widthPt, resolveSheetMediaBox("Letter").heightPt],
    [612, 792],
  );

  const ctx = await createConnectedClient();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-pdf-test-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    await ctx.callTool("create_rectangle", { x: 100, y: 200, width: 60, height: 40 });
    await ctx.callTool("add_text", { content: "主轴图_A3", position: { x: 105, y: 215 }, height: 5 });
    const drv = await ctx.callTool("create_drawing", { name: "主轴工程图_A3" });
    const pdfPath = path.join(dir, "drawing_cn.pdf");
    const res = await ctx.callTool("generate_pdf", {
      drawing_id: drv.data.drawing.id,
      paper_size: "A3",
      scale: 1,
      path: pdfPath,
      include_content: true,
    });
    assert.equal(res.success, true);
    const pdfBuf = await readFile(pdfPath);
    assert.equal(pdfBuf.byteLength, Buffer.from(res.data.pdf_base64, "base64").byteLength);
    assertValidPdfStructure(pdfBuf, [0, 0, 1191, 842]);

    // Also test A4 direct helper
    const a4Buf = await buildPdfFromSvg({
      title: "A4 Test",
      svg: entitiesToSvg([{ id: "c1", type: "circle", coords: [50, 50, 20] }]),
      sheetSize: "A4",
    });
    assertValidPdfStructure(a4Buf, [0, 0, 595, 842]);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await ctx.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CRIT-17: Template loader blocks path traversal and works from arbitrary cwd", async () => {
  await assert.rejects(() => readDrawingTemplate("../../package.json"), /path traversal|not allowed/i);
  await assert.rejects(() => readDrawingTemplate("..\\..\\package.json"), /path traversal|not allowed/i);
  await assert.rejects(() => readDrawingTemplate("nonexistent.json"), /not found/i);

  const origCwd = process.cwd();
  try {
    process.chdir(os.tmpdir());
    const list = await listDrawingTemplates();
    assert.ok(list.includes("a3-landscape.json"));
    assert.ok(list.includes("thesis-a3-map.json"));
    assert.ok(list.includes("thesis-a4-figure.json"));
    const tpl = await readDrawingTemplate("thesis-a3-map.json");
    assert.equal(tpl.name, "Thesis A3 Map");
    const tplNoExt = await readDrawingTemplate("a3-landscape");
    assert.equal(tplNoExt.paperSize, "A3");
  } finally {
    process.chdir(origCwd);
  }
});

test("HIGH-20 & P1-8: Programmatic multi-layer DXF import preserves all TEXT/MTEXT & ACI colors (plus optional HIWIN/SKF), and full round-trip", async () => {
  // Mandatory self-contained high-fidelity DXF fixture (zero external file dependency)
  const syntheticRes = importDxfToSceneData(buildSyntheticIndustrialDxf());
  assert.equal(syntheticRes.success, true);
  assert.equal(syntheticRes.imported.text, 17, "Synthetic DXF must import all 17 TEXT entities");
  assert.equal(syntheticRes.imported.mtext, 1, "Synthetic DXF must import MTEXT entity");
  assert.ok(!syntheticRes.skippedTypes.includes("TEXT"));
  assert.ok(syntheticRes.layerColors && Object.keys(syntheticRes.layerColors).length >= 6);
  assert.equal(syntheticRes.layerColors?.OUTLINE, "#FF0000");
  assert.equal(syntheticRes.layerColors?.CENTER, "#00FF00");
  assert.equal(syntheticRes.layerColors?.BOLTS, "#0000FF");
  const synthTexts = syntheticRes.newEntities
    .filter((e) => e.type === "text")
    .map((e) => e.properties?.content);
  assert.ok(synthTexts.includes("84") && synthTexts.includes("35") && synthTexts.includes("BEARING HOUSING"));
  assert.ok((syntheticRes.imported.arc ?? 0) >= 16, "Must preserve arcs including decoded rounded-rect corner arcs");

  // Optional extra verification if external industrial DXFs happen to exist outside the repo
  if (existsSync(HIWIN_DXF)) {
    const hiwinRes = importDxfToSceneData(await readFile(HIWIN_DXF, "utf8"));
    assert.equal(hiwinRes.success, true);
    assert.equal(hiwinRes.imported.text, 29, "HIWIN DXF must import all 29 TEXT entities");
    assert.ok(!hiwinRes.skippedTypes.includes("TEXT"));
    assert.ok(hiwinRes.layerColors && Object.keys(hiwinRes.layerColors).length >= 5);
    const hiwinTexts = hiwinRes.newEntities
      .filter((e) => e.type === "text")
      .map((e) => e.properties?.content);
    assert.ok(hiwinTexts.includes("84") && hiwinTexts.includes("35"));
  }
  if (existsSync(SKF_DXF)) {
    const skfRes = importDxfToSceneData(await readFile(SKF_DXF, "utf8"));
    assert.equal(skfRes.success, true);
    assert.equal(skfRes.imported.text, 17, "SKF DXF must import all 17 TEXT entities");
    assert.ok(!skfRes.skippedTypes.includes("TEXT"));
  }

  // Round-trip writer -> parser with new entity types, styles, and hidden layer filtering
  const entities: Entity2D[] = [
    { id: "e1", type: "ellipse", layer: "RED", coords: [20, 30, 15, 7.5, Math.PI / 6], properties: { color: "#FF0000", linetype: "DASHED", lineweight: 0.5 } },
    { id: "s1", type: "spline", layer: "RED", coords: [0, 0, 10, 20, 20, 20, 30, 0], properties: { degree: 3 } },
    { id: "r1", type: "rectangle", layer: "0", coords: [0, 0, 40, 20], properties: { cornerRadius: 4 } },
    { id: "m1", type: "mtext", layer: "0", coords: [5, 5], properties: { content: "Line A\nLine B", height: 3, width: 40 } },
    { id: "h1", type: "line", layer: "HIDDEN_L", coords: [0, 0, 100, 100] },
  ];

  const dxfStr = exportDxf(entities, {
    layers: [
      { name: "0", color: "#FFFFFF", visible: true },
      { name: "RED", color: "#FF0000", visible: true },
      { name: "HIDDEN_L", color: "#00FF00", visible: false },
    ],
    includeHidden: false,
  });

  // Verify rounded rect wrote bulge group code 42 and hidden layer entity was filtered out
  assert.ok(dxfStr.includes("\r\n42\r\n"), "Rounded rectangle should emit bulge (code 42)");
  const reimported = importDxfToSceneData(dxfStr);
  assert.equal(reimported.success, true);
  assert.equal(reimported.imported.ellipse, 1);
  assert.equal(reimported.imported.spline, 1);
  assert.equal(reimported.imported.mtext, 1);
  assert.equal(reimported.imported.arc, 4, "Rounded rectangle corners must decode to 4 arcs");
  assert.equal(reimported.imported.line, 4, "Rounded rectangle straight edges must decode to 4 lines");
  assert.equal(
    reimported.newEntities.filter((e) => e.layer === "HIDDEN_L").length,
    0,
    "Hidden layer line must be filtered out",
  );
  assert.equal(reimported.layerColors?.RED, "#FF0000");

  const reEllipse = reimported.newEntities.find((e) => e.type === "ellipse");
  assert.ok(reEllipse);
  assert.ok(Math.abs(reEllipse.coords[2] - 15) < 1e-4);
  assert.ok(Math.abs(reEllipse.coords[3] - 7.5) < 1e-4);
  assert.ok(Math.abs(reEllipse.coords[4] - Math.PI / 6) < 1e-4);

  const reMtext = reimported.newEntities.find((e) => e.type === "mtext");
  assert.equal(reMtext?.properties?.content, "Line A\nLine B");

  // Also test exportDxfSelection with includeHidden: true includes hidden line
  const withHidden = exportDxfSelection(entities, undefined, {
    layers: [{ name: "HIDDEN_L", visible: false }],
    includeHidden: true,
  });
  assert.equal(withHidden.entity_count, 5);
});

test("HIGH-21 & LOW-07: Real 3D view projection, revolution non-zero projection, add_view validation, update_drawing_views, viewport clipping, visual style", async () => {
  // Revolution non-zero projection
  const renderer = new Renderer();
  const revSvg = renderer.renderSvg([
    { id: "rev1", type: "revolution", coords: [0, 0, 0, 0, 360] },
  ]);
  assert.ok(!revSvg.includes('r="0"'), "Revolution must not project as zero-radius circle");

  const ctx = await createConnectedClient();
  try {
    const boxId = (await ctx.callTool("create_box", { width: 40, height: 20, depth: 60 })).entity_ids[0];
    const pTop = await ctx.callTool("render_preview", { view: "top", width: 160, height: 160, include_svg: true });
    const pFront = await ctx.callTool("render_preview", { view: "front", width: 160, height: 160, include_svg: true });
    const pIso = await ctx.callTool("render_preview", { view: "isometric", width: 160, height: 160, include_svg: true });

    assert.equal(pTop.success, true);
    assert.equal(pFront.success, true);
    assert.equal(pIso.success, true);
    assert.notEqual(pFront.data.svg, pIso.data.svg, "front and isometric SVGs must differ");
    assert.notEqual(pFront.data.imageBase64, pIso.data.imageBase64, "front and isometric PNGs must differ");
    assert.notEqual(pTop.data.svg, pFront.data.svg, "top and front SVGs must differ");

    // add_view rejects missing solid_id
    const drv = await ctx.callTool("create_drawing", { name: "Bracket" });
    const drawingId = drv.data.drawing.id;
    const badView = await ctx.callTool("add_view", { drawing_id: drawingId, solid_id: "ghost-solid", view_type: "front" });
    assert.equal(badView.success, false);

    // Valid add_view + update_drawing_views reflects newly added 3D solid
    const okView = await ctx.callTool("add_view", { drawing_id: drawingId, solid_id: boxId, view_type: "front" });
    assert.equal(okView.success, true);
    const sceneView = await ctx.callTool("add_view", { drawing_id: drawingId, view_type: "isometric" });
    assert.equal(sceneView.success, true);

    const beforeUpdate = await ctx.callTool("update_drawing_views", { drawing_id: drawingId });
    await ctx.callTool("create_cylinder", { radius: 12, height: 30 });
    const afterUpdate = await ctx.callTool("update_drawing_views", { drawing_id: drawingId });
    assert.notEqual(JSON.stringify(beforeUpdate.data.drawing), JSON.stringify(afterUpdate.data.drawing));
    assert.ok(
      afterUpdate.data.drawing.layoutOptions.sceneEntityCount >
        beforeUpdate.data.drawing.layoutOptions.sceneEntityCount,
    );

    // LOW-07: visual_style and viewport clipping
    await ctx.callTool("set_visual_style", { style: "shaded" });
    const shadedSvg = (await ctx.callTool("generate_svg", {})).data.svg as string;
    assert.ok(shadedSvg.includes("rgba(70,130,180"), "Shaded visual style should fill closed shapes");

    await ctx.callTool("create_viewport", {
      name: "VP_CLIP",
      view_type: "top",
      bounds: { x: 0, y: 0, width: 25, height: 15 },
    });
    const clippedRes = await ctx.callTool("generate_svg", { viewport: "VP_CLIP" });
    assert.ok(clippedRes.data.svg.includes('viewBox="0 0 25 15"'));
    assert.ok(clippedRes.data.svg.includes("clipPath"));
  } finally {
    await ctx.close();
  }
});

test("HIGH-22: Windows DWG tool detection finds binaries on PATH using where/PATHEXT", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-dwg-bin-"));
  const origPath = process.env.PATH;
  try {
    const ext = process.platform === "win32" ? ".exe" : "";
    const fakeDwg2dxf = path.join(dir, `dwg2dxf${ext}`);
    const fakeDxf2dwg = path.join(dir, `dxf2dwg${ext}`);
    await writeFile(fakeDwg2dxf, "dummy", { mode: 0o755 });
    await writeFile(fakeDxf2dwg, "dummy", { mode: 0o755 });

    process.env.PATH = `${dir}${path.delimiter}${origPath ?? ""}`;
    const detected = await detectDwgTools();
    assert.ok(detected.dwg2dxf?.toLowerCase().includes("dwg2dxf"), `Expected dwg2dxf detected, got ${detected.dwg2dxf}`);
    assert.ok(detected.dxf2dwg?.toLowerCase().includes("dxf2dwg"), `Expected dxf2dwg detected, got ${detected.dxf2dwg}`);
  } finally {
    process.env.PATH = origPath;
    await rm(dir, { recursive: true, force: true });
  }
});

test("HIGH-23: import_svg parses vector primitives and import_pdf_as_underlay validates PDF & stores structured metadata", async () => {
  const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">
    <line x1="0" y1="100" x2="50" y2="50" stroke="#ff0000"/>
    <rect x="10" y="20" width="40" height="30" rx="3"/>
    <circle cx="80" cy="50" r="15"/>
    <ellipse cx="120" cy="50" rx="20" ry="10" transform="rotate(-45 120 50)"/>
    <polygon points="0,0 10,0 5,10"/>
    <polyline points="0,10 20,10 20,30"/>
    <path d="M 10 10 L 30 10 L 30 30 Z"/>
    <text x="5" y="15" font-size="6">Hello SVG</text>
  </svg>`;
  const parsed = parseSvgContent(sampleSvg);
  const types = new Set(parsed.map((e) => e.type));
  for (const expected of ["line", "rectangle", "circle", "ellipse", "polygon", "polyline", "text"]) {
    assert.ok(types.has(expected as Entity2D["type"]), `Expected SVG parser to produce "${expected}"`);
  }

  // PDF underlay validation + structured metadata
  assert.throws(() => parsePdfUnderlayMetadata(Buffer.from("not a pdf", "utf8")), /%PDF-/);

  const realPdf = await buildPdfFromSvg({
    title: "Underlay Test",
    svg: sampleSvg,
    sheetSize: "A3",
  });
  const underlay = parsePdfUnderlayMetadata(realPdf, "floorplan.pdf");
  assert.equal(underlay.metadata.filename, "floorplan.pdf");
  assert.equal(underlay.metadata.pageCount, 1);
  assert.equal(underlay.metadata.byteLength, realPdf.byteLength);
  assert.deepEqual(underlay.metadata.mediaBox, [0, 0, 1191, 842]);
  assert.equal(underlay.entity.properties?.source, "pdf-underlay");
  assert.equal(underlay.entity.properties?.pdf, undefined, "Must not store truncated raw PDF text");
});

test("import_svg rejects numeric operands after close-path and preserves valid closed paths", async () => {
  for (const pathData of ["M 0 0 Z 1", "M0 0z1"]) {
    assert.throws(
      () => parseSvgContent(`<svg><path d="${pathData}"/></svg>`),
      /unexpected numeric token/i,
    );
  }

  const valid = parseSvgContent(
    `<svg><path d="M 0 0 L 10 0 L 10 10 Z M 20 20 L 30 20 L 30 30 Z"/></svg>`,
  );
  assert.equal(valid.length, 2);
  assert.ok(valid.every((entity) => entity.type === "polyline" && entity.closed === true));

  const ctx = await createConnectedClient();
  try {
    const malformed = await ctx.callTool("import_svg", {
      content: `<svg><path d="M 0 0 Z 1"/></svg>`,
    });
    assert.equal(malformed.success, false);
    assert.match(malformed.error, /unexpected numeric token/i);

    const listed = await ctx.callTool("list_entities", {});
    assert.equal(listed.data.entities.length, 0, "Rejected SVG must not add partial scene entities");
  } finally {
    await ctx.close();
  }
});

test("HIGH-24, LOW-06, MED-13, MED-21: Prompts tool names/intro, template resources, project extent, and hidden layer consistency", async () => {
  const ctx = await createConnectedClient();
  try {
    // Prompts check
    const promptsList = await ctx.client.listPrompts();
    assert.equal(promptsList.prompts.length, 13);
    for (const p of promptsList.prompts) {
      const got = await ctx.client.getPrompt({ name: p.name, arguments: {} });
      const text = got.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n");
      assert.ok(!text.includes("import_sampling_points_csv"), `Prompt ${p.name} must not reference nonexistent import_sampling_points_csv`);
      if (p.name === "cad-session-intro") {
        assert.ok(!text.includes("will be added in later iterations"), "cad-session-intro must not contain outdated MVP text");
      }
      if (
        p.name === "research_sampling_workflow" ||
        p.name === "profile_section_workflow" ||
        p.name === "georeferenced_basemap_setup"
      ) {
        assert.ok(text.includes("import_csv_points"), `Prompt ${p.name} should reference import_csv_points`);
      }
    }

    // MED-21: all templates listed in cad://templates/list have registered resources
    const templatesListRes = await ctx.client.readResource({ uri: "cad://templates/list" });
    const templatesList = JSON.parse((templatesListRes.contents[0] as { text: string }).text).templates as string[];
    const allResources = await ctx.client.listResources();
    const resourceUris = new Set(allResources.resources.map((r) => r.uri));
    for (const file of templatesList) {
      const uri = `cad://templates/${file.replace(/\.json$/, "")}`;
      assert.ok(resourceUris.has(uri), `Missing registered resource ${uri}`);
      const readRes = await ctx.client.readResource({ uri });
      const parsed = JSON.parse((readRes.contents[0] as { text: string }).text);
      assert.ok(parsed.name);
    }

    // MED-21: unset cad://project/extent returns {"extent":null}
    const extRes = await ctx.client.readResource({ uri: "cad://project/extent" });
    assert.equal((extRes.contents[0] as { text: string }).text, '{"extent":null}');

    // MED-13: Hidden layer consistency across render_preview, generate_svg, export_svg, preview/current vs entities/list
    await ctx.callTool("create_layer", { name: "HIDDEN" });
    await ctx.callTool("set_layer_visible", { name: "HIDDEN", visible: false });
    await ctx.callTool("create_line", { x1: 0, y1: 0, x2: 10, y2: 0, layer: "0" });
    await ctx.callTool("create_line", { x1: 0, y1: 10, x2: 10, y2: 10, layer: "HIDDEN" });

    const countLines = (svg: string) => (svg.match(/<line\b/g) ?? []).length;
    const svgPrev = (await ctx.callTool("render_preview_svg", {})).data.svg as string;
    const pngPrev = (await ctx.callTool("render_preview", { include_svg: true })).data.svg as string;
    const genSvg = (await ctx.callTool("generate_svg", {})).data.svg as string;
    const expSvg = (await ctx.callTool("export_svg", {})).data.content as string;
    const resPrev = (await ctx.client.readResource({ uri: "cad://preview/current" })).contents[0] as { text: string };

    assert.equal(countLines(svgPrev), 1);
    assert.equal(countLines(pngPrev), 1, "render_preview must filter hidden layers");
    assert.equal(countLines(genSvg), 1, "generate_svg must filter hidden layers");
    assert.equal(countLines(expSvg), 1, "export_svg must filter hidden layers");
    assert.equal(countLines(resPrev.text), 1, "cad://preview/current must filter hidden layers");

    const projCur = JSON.parse(
      ((await ctx.client.readResource({ uri: "cad://project/current" })).contents[0] as { text: string }).text,
    );
    const entList = JSON.parse(
      ((await ctx.client.readResource({ uri: "cad://entities/list" })).contents[0] as { text: string }).text,
    );
    assert.equal(entList.length, projCur.entityCount, "cad://entities/list must match cad://project/current entityCount");
  } finally {
    await ctx.close();
  }
});

test("ioTools 3D mesh export/import integration (STL/OBJ/glTF/3MF binary Buffer)", async () => {
  const ctx = await createConnectedClient();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-3d-io-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    await ctx.callTool("create_box", { width: 20, height: 15, depth: 10 });
    const stlRes = await ctx.callTool("export_stl", {});
    assert.equal(stlRes.success, true);
    assert.ok(!stlRes.data.content.includes("// solid"));
    assert.ok(stlRes.data.content.includes("facet normal"));

    const objRes = await ctx.callTool("export_obj", {});
    assert.equal(objRes.success, true);
    assert.ok(objRes.data.content.includes("\nv ") || objRes.data.content.startsWith("v "));
    assert.ok(objRes.data.content.includes("\nf "));

    const gltfRes = await ctx.callTool("export_gltf", {});
    assert.equal(gltfRes.success, true);
    const gltf = JSON.parse(gltfRes.data.content);
    assert.equal(gltf.asset.version, "2.0");
    assert.ok(Array.isArray(gltf.meshes) && gltf.meshes.length > 0);
    assert.equal(gltf.nodes[0]?.type, undefined);

    const out3mf = path.join(dir, "part.3mf");
    const mfRes = await ctx.callTool("export_3mf", { path: out3mf });
    assert.equal(mfRes.success, true);
    const mfBuf = await readFile(out3mf);
    assert.equal(mfBuf.subarray(0, 2).toString("ascii"), "PK", "3MF must be a valid ZIP archive starting with PK");
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await ctx.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("P2-4: import_svg composes ancestor <g transform> and element transform stack for all primitives", async () => {
  // 1. Direct group translation without viewBox: exact (110, 20, r=5)
  const translatedSvg = `<svg xmlns="http://www.w3.org/2000/svg">
    <g transform="translate(100,0)">
      <circle cx="10" cy="20" r="5"/>
    </g>
  </svg>`;
  const translated = parseSvgContent(translatedSvg);
  assert.equal(translated.length, 1);
  assert.equal(translated[0].type, "circle");
  assert.ok(Math.abs(translated[0].coords[0] - 110) < 1e-6, `Expected cx=110, got ${translated[0].coords[0]}`);
  assert.ok(Math.abs(translated[0].coords[1] - 20) < 1e-6, `Expected cy=20, got ${translated[0].coords[1]}`);
  assert.ok(Math.abs(translated[0].coords[2] - 5) < 1e-6, `Expected r=5, got ${translated[0].coords[2]}`);

  // 2. Nested <g> push/pop + non-uniform scale circle->ellipse + rotated/skewed rect->polygon + matrix/line/path/text
  const complexSvg = `<svg xmlns="http://www.w3.org/2000/svg">
    <g transform="translate(100, 0)" stroke="#0000ff">
      <g transform="translate(0, 50)">
        <circle cx="10" cy="20" r="5"/>
        <line x1="0" y1="0" x2="10" y2="0" transform="scale(2, 1)"/>
      </g>
      <circle cx="10" cy="20" r="5"/>
      <circle cx="10" cy="20" r="5" transform="scale(2, 3)"/>
      <rect x="0" y="0" width="20" height="10" transform="rotate(90)"/>
      <rect x="0" y="0" width="20" height="10" transform="skewX(45)"/>
      <polygon points="0,0 10,0 5,10" transform="matrix(1 0 0 1 5 5)"/>
      <path d="M 0 0 H 10 V 10" transform="translate(10, 10)"/>
      <text x="5" y="10" font-size="4" transform="translate(2, 3)">Label</text>
    </g>
    <circle cx="10" cy="20" r="5"/>
  </svg>`;
  const items = parseSvgContent(complexSvg);
  // First circle: inside nested translate(100,0) + translate(0,50) -> (110, 70)
  const cNested = items[0];
  assert.equal(cNested.type, "circle");
  assert.ok(Math.abs(cNested.coords[0] - 110) < 1e-6 && Math.abs(cNested.coords[1] - 70) < 1e-6);
  assert.equal(cNested.properties?.color, "#0000ff", "Should inherit group stroke");

  // Line inside nested group with scale(2,1): (0,0)->(10,0) becomes (100,50)->(120,50)
  const line = items[1];
  assert.equal(line.type, "line");
  assert.ok(Math.abs(line.coords[0] - 100) < 1e-6 && Math.abs(line.coords[1] - 50) < 1e-6);
  assert.ok(Math.abs(line.coords[2] - 120) < 1e-6 && Math.abs(line.coords[3] - 50) < 1e-6);

  // After inner </g> pop: circle should be at (110, 20)
  const cAfterInnerPop = items[2];
  assert.equal(cAfterInnerPop.type, "circle");
  assert.ok(Math.abs(cAfterInnerPop.coords[0] - 110) < 1e-6 && Math.abs(cAfterInnerPop.coords[1] - 20) < 1e-6);

  // Non-uniformly scaled circle inside translate(100,0): becomes ellipse at (120, 60) with rx=10, ry=15
  const nonUniform = items[3];
  assert.equal(nonUniform.type, "ellipse", "Non-uniformly scaled <circle> must convert to ellipse");
  assert.ok(Math.abs(nonUniform.coords[0] - 120) < 1e-6 && Math.abs(nonUniform.coords[1] - 60) < 1e-6);
  assert.ok(Math.abs(nonUniform.coords[2] - 10) < 1e-6 && Math.abs(nonUniform.coords[3] - 15) < 1e-6);

  // Rotated <rect> becomes polygon
  const rotRect = items[4];
  assert.equal(rotRect.type, "polygon", "Rotated <rect> must convert to polygon");
  assert.equal(rotRect.coords.length, 8);
  assert.ok(Math.abs(rotRect.coords[0] - 100) < 1e-6 && Math.abs(rotRect.coords[1] - 0) < 1e-6);
  assert.ok(Math.abs(rotRect.coords[2] - 100) < 1e-6 && Math.abs(rotRect.coords[3] - 20) < 1e-6);

  // Skewed <rect> becomes polygon
  const skewRect = items[5];
  assert.equal(skewRect.type, "polygon", "Skewed <rect> must convert to polygon");
  assert.equal(skewRect.coords.length, 8);
  // Corner (0, 10) with skewX(45) -> x = 0 + 10*tan(45) = 10, plus group translate(100,0) -> x = 110
  assert.ok(Math.abs(skewRect.coords[6] - 110) < 1e-5 && Math.abs(skewRect.coords[7] - 10) < 1e-5);

  // Polygon with matrix(1 0 0 1 5 5) inside translate(100,0) -> (105, 5), (115, 5), (110, 15)
  const poly = items[6];
  assert.equal(poly.type, "polygon");
  assert.ok(Math.abs(poly.coords[0] - 105) < 1e-6 && Math.abs(poly.coords[1] - 5) < 1e-6);

  // Path M 0 0 H 10 V 10 with translate(10,10) inside translate(100,0) -> (110,10), (120,10), (120,20)
  const pathEnt = items[7];
  assert.equal(pathEnt.type, "polyline");
  assert.ok(Math.abs(pathEnt.coords[0] - 110) < 1e-6 && Math.abs(pathEnt.coords[1] - 10) < 1e-6);
  assert.ok(Math.abs(pathEnt.coords[4] - 120) < 1e-6 && Math.abs(pathEnt.coords[5] - 20) < 1e-6);

  // Text at (5,10) + translate(2,3) + translate(100,0) -> (107, 13)
  const txt = items[8];
  assert.equal(txt.type, "text");
  assert.ok(Math.abs(txt.coords[0] - 107) < 1e-6 && Math.abs(txt.coords[1] - 13) < 1e-6);

  // After outer </g> pop: circle back at (10, 20)
  const cRoot = items[9];
  assert.equal(cRoot.type, "circle");
  assert.ok(Math.abs(cRoot.coords[0] - 10) < 1e-6 && Math.abs(cRoot.coords[1] - 20) < 1e-6);

  // End-to-end via MCP import_svg tool
  const ctx = await createConnectedClient();
  try {
    const imp = await ctx.callTool("import_svg", { content: translatedSvg });
    assert.equal(imp.success, true);
    assert.equal(imp.entity_ids.length, 1);
    const listed = await ctx.callTool("list_entities", {});
    const circle = listed.data.entities.find((e: { id: string }) => e.id === imp.entity_ids[0]);
    assert.ok(Math.abs(circle.coords[0] - 110) < 1e-6);
    assert.ok(Math.abs(circle.coords[1] - 20) < 1e-6);
    assert.ok(Math.abs(circle.coords[2] - 5) < 1e-6);
  } finally {
    await ctx.close();
  }
});

test("P2-5: generate_pdf renders configured multi-view layout, target solids, positions, scales, and drawing annotations", async () => {
  // 1. Direct composite SVG verification via CadSession
  const session = new CadSession();
  const boxA = session.sceneGraph.addEntity({ type: "box", coords: [0, 0, 0, 30, 20, 40] });
  const cylB = session.sceneGraph.addEntity({ type: "cylinder", coords: [0, 0, 0, 12, 50] });
  const unrelatedBox = session.sceneGraph.addEntity({ type: "box", coords: [-500, -500, 0, 80, 80, 80] });

  const drawing = session.drawingManager.createDrawing("MultiView Part");
  const v1 = session.drawingManager.addView(drawing.id, boxA, "front", 1, [0, 0]);
  const v2 = session.drawingManager.addView(drawing.id, cylB, "isometric", 2, [140, 0]);
  const annTextId = session.sceneGraph.addEntity({
    type: "text",
    coords: [20, -40],
    properties: { content: "DRAWING_NOTE_A", height: 4 },
  });
  session.drawingManager.addAnnotation(drawing.id, annTextId);

  // Add another drawing with its own annotation to ensure annotation isolation
  const otherDrawing = session.drawingManager.createDrawing("Other Sheet");
  const otherAnnId = session.sceneGraph.addEntity({
    type: "text",
    coords: [20, -60],
    properties: { content: "OTHER_SHEET_ONLY", height: 4 },
  });
  session.drawingManager.addAnnotation(otherDrawing.id, otherAnnId);

  const latest = session.drawingManager.getDrawing(drawing.id)!;
  const comp = renderDrawingCompositeSvg(session, latest);
  assert.equal(comp.viewSummaries.length, 2, "Must render both configured views");
  assert.equal(comp.annotationCount, 1, "Must include drawing-specific annotation");
  assert.ok(comp.svg.includes(`data-view-id="${v1.id}"`), "Must include view 1 group");
  assert.ok(comp.svg.includes(`data-view-id="${v2.id}"`), "Must include view 2 group");
  assert.ok(comp.svg.includes(`data-source-id="${boxA}"`), "View 1 must target boxA");
  assert.ok(comp.svg.includes(`data-source-id="${cylB}"`), "View 2 must target cylB");
  assert.ok(!comp.svg.includes(unrelatedBox), "Unrelated scene entity must not be rendered into targeted views");
  assert.ok(comp.svg.includes("FRONT (Scale 1)"), "View 1 label must appear");
  assert.ok(comp.svg.includes("ISOMETRIC (Scale 2)"), "View 2 label must appear");
  assert.ok(comp.svg.includes("cad-view-border"), "View borders must appear");
  assert.ok(comp.svg.includes("DRAWING_NOTE_A"), "Drawing annotation must be rendered");
  assert.ok(!comp.svg.includes("OTHER_SHEET_ONLY"), "Other drawing annotation must be excluded");

  // Unrelated box is at (-500, -500); verify viewBox does NOT expand to -500
  const vbNums = comp.svg.match(/viewBox="([^"]+)"/)![1].split(/\s+/).map(Number);
  assert.ok(vbNums[0] > -200, `Composite viewBox minX (${vbNums[0]}) must not include unrelated solid at x=-500`);

  // 2. End-to-end via MCP generate_pdf comparing single-view vs multi-view drawings
  const ctx = await createConnectedClient();
  try {
    const idBox = (await ctx.callTool("create_box", { width: 40, height: 25, depth: 30 })).entity_ids[0];
    const idCyl = (await ctx.callTool("create_cylinder", { radius: 15, height: 45 })).entity_ids[0];
    await ctx.callTool("create_box", { x: 400, y: 400, z: 0, width: 50, height: 50, depth: 50 });

    const dSingle = (await ctx.callTool("create_drawing", { name: "SingleView" })).data.drawing.id;
    await ctx.callTool("add_view", {
      drawing_id: dSingle,
      solid_id: idBox,
      view_type: "front",
      position: { x: 0, y: 0 },
      scale: 1,
    });

    const dMulti = (await ctx.callTool("create_drawing", { name: "MultiView" })).data.drawing.id;
    await ctx.callTool("add_view", {
      drawing_id: dMulti,
      solid_id: idBox,
      view_type: "front",
      position: { x: 0, y: 0 },
      scale: 1,
    });
    await ctx.callTool("add_view", {
      drawing_id: dMulti,
      solid_id: idCyl,
      view_type: "isometric",
      position: { x: 120, y: 0 },
      scale: 1.5,
    });
    await ctx.callTool("add_legend", {
      drawing_id: dMulti,
      position: { x: 0, y: -40 },
      title: "Parts",
      items: ["Box", "Cylinder"],
    });

    const pdfSingle = await ctx.callTool("generate_pdf", { drawing_id: dSingle, paper_size: "A3" });
    const pdfMulti = await ctx.callTool("generate_pdf", { drawing_id: dMulti, paper_size: "A3" });

    assert.equal(pdfSingle.success, true);
    assert.equal(pdfMulti.success, true);
    assert.equal(pdfSingle.data.rendered_views.length, 1);
    assert.equal(pdfMulti.data.rendered_views.length, 2);
    assert.equal(pdfMulti.data.annotation_count, 1);

    const bufSingle = Buffer.from(pdfSingle.data.pdf_base64, "base64");
    const bufMulti = Buffer.from(pdfMulti.data.pdf_base64, "base64");
    assertValidPdfStructure(bufSingle, [0, 0, 1191, 842]);
    assertValidPdfStructure(bufMulti, [0, 0, 1191, 842]);
    assert.notEqual(
      pdfSingle.data.pdf_base64,
      pdfMulti.data.pdf_base64,
      "Multi-view PDF must differ from single-view PDF",
    );
  } finally {
    await ctx.close();
  }
});

test("P2-6: LWPOLYLINE bulge decoding preserves rounded rectangle arcs and negative/semicircle bulges on DXF round-trip", async () => {
  // 1. End-to-end MCP round-trip: create_rectangle(corner_radius > 0) -> export_dxf -> import_dxf
  const ctx = await createConnectedClient();
  try {
    const rectRes = await ctx.callTool("create_rectangle", {
      x: 10,
      y: 20,
      width: 60,
      height: 30,
      cornerRadius: 5,
    });
    assert.equal(rectRes.success, true);
    const exp = await ctx.callTool("export_dxf", {});
    assert.equal(exp.success, true);
    assert.ok(exp.data.dxf.includes("\r\n42\r\n0.414"), "Exported rounded rect must contain quarter-circle bulge group 42");

    // Reimport into a fresh client to inspect exact decoded entities
    const ctx2 = await createConnectedClient();
    try {
      const imp = await ctx2.callTool("import_dxf", { content: exp.data.dxf });
      assert.equal(imp.success, true);
      assert.equal(imp.data.imported.arc, 4, "Must import 4 quarter-circle corner arcs");
      assert.equal(imp.data.imported.line, 4, "Must import 4 straight side lines");
      assert.ok(
        !(imp.warnings ?? []).some((w: string) => /bulge.*ignored/i.test(w)),
        "Must not warn about ignored bulge values",
      );

      const list = await ctx2.callTool("list_entities", {});
      const arcs = list.data.entities.filter((e: { type: string }) => e.type === "arc");
      assert.equal(arcs.length, 4);
      const expectedCenters = [
        [65, 25], // bottom-right
        [65, 45], // top-right
        [15, 45], // top-left
        [15, 25], // bottom-left
      ];
      for (const [ex, ey] of expectedCenters) {
        const match = arcs.find(
          (a: { coords: number[] }) =>
            Math.abs(a.coords[0] - ex) < 1e-4 &&
            Math.abs(a.coords[1] - ey) < 1e-4 &&
            Math.abs(a.coords[2] - 5) < 1e-4,
        );
        assert.ok(match, `Expected corner arc centered at (${ex}, ${ey}) with r=5`);
        // Verify quarter-circle CCW sweep = PI/2
        let delta = match.coords[4] - match.coords[3];
        while (delta <= 0) delta += Math.PI * 2;
        assert.ok(Math.abs(delta - Math.PI / 2) < 1e-4, `Expected PI/2 arc sweep, got ${delta}`);
      }
    } finally {
      await ctx2.close();
    }
  } finally {
    await ctx.close();
  }

  // 2. Direct test for CW (negative bulge) and semicircle (bulge = -1) in LWPOLYLINE
  const cwBulgeDxf = [
    "0", "SECTION", "2", "ENTITIES",
    "0", "LWPOLYLINE", "8", "0", "90", "2", "70", "0",
    "10", "0", "20", "0", "42", "-1",
    "10", "20", "20", "0",
    "0", "ENDSEC", "0", "EOF",
  ].join("\r\n") + "\r\n";
  const cwRes = importDxfToSceneData(cwBulgeDxf);
  assert.equal(cwRes.success, true);
  assert.equal(cwRes.imported.arc, 1, "Semicircle bulge=-1 must import as 1 arc");
  const semiArc = cwRes.newEntities[0];
  assert.equal(semiArc.type, "arc");
  // Center (10, 0), radius 10; CW from (0,0) to (20,0) goes through (10, +10), so CCW from (20,0) [0] to (0,0) [PI]
  assert.ok(Math.abs(semiArc.coords[0] - 10) < 1e-6);
  assert.ok(Math.abs(semiArc.coords[1] - 0) < 1e-6);
  assert.ok(Math.abs(semiArc.coords[2] - 10) < 1e-6);
  assert.ok(Math.abs(semiArc.coords[3] - 0) < 1e-6);
  assert.ok(Math.abs(semiArc.coords[4] - Math.PI) < 1e-6);
});

test("P1-7: import_step, export_step, import_iges, export_iges use async OCCT reader/writer in fresh session", async () => {
  const ctx = await createConnectedClient();
  try {
    await ctx.callTool("create_cylinder", { cx: 0, cy: 0, cz: 0, radius: 15, height: 40 });
    const stepExp = await ctx.callTool("export_step", {});
    assert.equal(stepExp.success, true, `export_step failed: ${stepExp.error}`);
    assert.ok(stepExp.data.content.includes("ISO-10303-21"));

    const igesExp = await ctx.callTool("export_iges", {});
    assert.equal(igesExp.success, true, `export_iges failed: ${igesExp.error}`);
    assert.ok(igesExp.data.content.includes("G0000001"));

    // Import into a completely fresh session
    const ctx2 = await createConnectedClient();
    try {
      const stepImp = await ctx2.callTool("import_step", { content: stepExp.data.content });
      assert.equal(stepImp.success, true, `import_step failed: ${stepImp.error}`);
      assert.equal(stepImp.entity_ids.length, 1);

      const igesImp = await ctx2.callTool("import_iges", { content: igesExp.data.content });
      assert.equal(igesImp.success, true, `import_iges failed: ${igesImp.error}`);
      assert.equal(igesImp.entity_ids.length, 1);

      // External ISO-10303-21 STEP containing only loose CARTESIAN_POINTs (no valid solid/B-Rep, no CAD-MCP metadata)
      // must be rejected rather than collapsing into a single bounding box
      const loosePointStep = [
        "ISO-10303-21;",
        "HEADER;",
        "FILE_DESCRIPTION(('loose points'),'2;1');",
        "FILE_NAME('loose.step','2026-01-01T00:00:00',(''),(''),'','','');",
        "FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));",
        "ENDSEC;",
        "DATA;",
        "#1=CARTESIAN_POINT('P1',(0.,0.,0.));",
        "#2=CARTESIAN_POINT('P2',(100.,50.,25.));",
        "ENDSEC;",
        "END-ISO-10303-21;",
      ].join("\n");
      const badStepImp = await ctx2.callTool("import_step", { content: loosePointStep });
      assert.equal(
        badStepImp.success,
        false,
        "External unparseable STEP with only CARTESIAN_POINTs must not collapse into a bounding box",
      );
    } finally {
      await ctx2.close();
    }
  } finally {
    await ctx.close();
  }
});

test("SEC: import_dwg validates paths and delimits dwg2dxf positional input with --", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-dwg-sec-"));
  const binDir = path.join(dir, "bin");
  const argsLogPath = path.join(dir, "dwg2dxf-args.jsonl");
  const canaryFile = path.join(dir, "canary.dxf");
  const origPath = process.env.PATH;
  const origCwd = process.cwd();
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  const ctx = await createConnectedClient();

  try {
    await writeFile(path.join(dir, "sample.dwg"), "stub-dwg", "utf8");
    await writeFile(path.join(dir, "-dash-file.dwg"), "stub-dwg", "utf8");

    // Create stub dwg2dxf that mimics getopt_long (-o <out> or -o<out>, stopping at --)
    const { mkdir, realpath } = await import("node:fs/promises");
    await mkdir(binDir, { recursive: true });
    const minimalDxf = [
      "0", "SECTION", "2", "ENTITIES",
      "0", "LINE", "8", "0",
      "10", "0", "20", "0", "11", "10", "21", "0",
      "0", "ENDSEC", "0", "EOF",
    ].join("\r\n") + "\r\n";

    const stubScript = [
      `const fs = require("node:fs");`,
      `const argv = process.argv.slice(2);`,
      `fs.appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(argv) + "\\n");`,
      `let outPath = null;`,
      `let parsingOpts = true;`,
      `for (let i = 0; i < argv.length; i++) {`,
      `  const a = argv[i];`,
      `  if (parsingOpts && a === "--") { parsingOpts = false; continue; }`,
      `  if (parsingOpts && a === "-o" && i + 1 < argv.length) { outPath = argv[++i]; continue; }`,
      `  if (parsingOpts && a.startsWith("-o") && a.length > 2) { outPath = a.slice(2); continue; }`,
      `}`,
      `if (!outPath) { process.stderr.write("missing -o"); process.exit(2); }`,
      `fs.writeFileSync(outPath, ${JSON.stringify(minimalDxf)}, "utf8");`,
    ].join("\n");

    if (process.platform !== "win32") {
      const stubBin = path.join(binDir, "dwg2dxf");
      await writeFile(stubBin, `#!${process.execPath}\n${stubScript}\n`, { mode: 0o755 });
      process.env.PATH = `${binDir}${path.delimiter}${origPath ?? ""}`;
    }

    // 1. Leading-hyphen option injection payloads must be rejected without invoking dwg2dxf
    for (const badPath of [`-o${canaryFile}`, "--help", "-", "", "   ", `bad\0path.dwg`]) {
      const res = await ctx.callTool("import_dwg", { path: badPath });
      assert.equal(res.success, false, `Expected import_dwg to reject path ${JSON.stringify(badPath)}`);
      assert.match(res.error, /invalid dwg input path/i);
    }
    assert.equal(existsSync(canaryFile), false, "Canary output file must not be created");
    assert.equal(existsSync(argsLogPath), false, "Stub dwg2dxf must not be invoked for rejected paths");

    // Windows cannot spawn a batch stub directly. Exercise the native tools if installed.
    if (process.platform === "win32") {
      const converters = await detectDwgTools();
      if (!converters.dwg2dxf || !converters.dxf2dwg) return;

      const line = await ctx.callTool("create_line", { x1: 0, y1: 0, x2: 10, y2: 0 });
      assert.equal(line.success, true, line.error);
      const drawing = path.join(dir, "Sample drawing.dwg");
      const exported = await ctx.callTool("export_dwg", { path: drawing, entity_ids: line.entity_ids });
      assert.equal(exported.success, true, exported.error);

      const importedFile = await ctx.callTool("import_dwg", { path: drawing });
      assert.equal(importedFile.success, true, importedFile.error);
      assert.equal(importedFile.entity_ids.length, 1);
      const importedBytes = await ctx.callTool("import_dwg", {
        content: (await readFile(drawing)).toString("base64"), encoding: "base64",
      });
      assert.equal(importedBytes.success, true, importedBytes.error);
      assert.equal(importedBytes.entity_ids.length, 1);
      return;
    }

    // 2. Valid relative path and ./-prefixed filename resolve to absolute paths and are delimited by --
    process.chdir(dir);
    const relRes = await ctx.callTool("import_dwg", { path: "sample.dwg" });
    assert.equal(relRes.success, true, `Expected relative DWG import to succeed: ${relRes.error}`);
    assert.equal(relRes.entity_ids.length, 1);

    const dashRes = await ctx.callTool("import_dwg", { path: "./-dash-file.dwg" });
    assert.equal(dashRes.success, true, `Expected ./-prefixed DWG import to succeed: ${dashRes.error}`);
    assert.equal(dashRes.entity_ids.length, 1);

    // 3. Base64 content import continues to work and passes --
    const b64Res = await ctx.callTool("import_dwg", {
      content: Buffer.from("stub-dwg", "utf8").toString("base64"),
      encoding: "base64",
    });
    assert.equal(b64Res.success, true, `Expected base64 DWG import to succeed: ${b64Res.error}`);
    assert.equal(b64Res.entity_ids.length, 1);

    const calls = (await readFile(argsLogPath, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(calls.length, 3, "Expected exactly 3 valid dwg2dxf invocations");

    for (const argv of calls) {
      assert.equal(argv.length, 4, `Expected ['-o', out, '--', in], got ${JSON.stringify(argv)}`);
      assert.equal(argv[0], "-o");
      assert.equal(path.isAbsolute(argv[1]), true, `Expected absolute output path, got ${argv[1]}`);
      assert.equal(argv[2], "--");
      assert.equal(path.isAbsolute(argv[3]), true, `Expected absolute input path, got ${argv[3]}`);
    }
    assert.equal(calls[0][3], await realpath(path.join(dir, "sample.dwg")));
    assert.equal(calls[1][3], await realpath(path.join(dir, "-dash-file.dwg")));
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    process.chdir(origCwd);
    process.env.PATH = origPath;
    await ctx.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("PERF: detectDwgTools caches PATH lookups, deduplicates dirs, skips directories, invalidates on env change, and spawns zero subprocesses", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cad-dwg-cache-"));
  const dirA = path.join(root, "a");
  const dirB = path.join(root, "b");
  const dirC = path.join(root, "c");
  const origPath = process.env.PATH;
  const origPathext = process.env.PATHEXT;
  const ext = process.platform === "win32" ? ".exe" : "";

  const origAccess = fsPromises.access;
  let accessCount = 0;
  const accessMock = t.mock.method(fsPromises, "access", (...args: Parameters<typeof fsPromises.access>) => {
    accessCount++;
    return origAccess(...args);
  });
  const spawnMock = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();

  try {
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    await mkdir(dirC, { recursive: true });

    // On POSIX, a directory with mode 0o755 passes access(X_OK) and must be rejected via stat().isFile()
    if (process.platform !== "win32") {
      await mkdir(path.join(dirA, "dwg2dxf"), { recursive: true });
    }
    const binBDwg2dxf = path.join(dirB, `dwg2dxf${ext}`);
    const binBDxf2dwg = path.join(dirB, `dxf2dwg${ext}`);
    const binCDwg2dxf = path.join(dirC, `dwg2dxf${ext}`);
    await writeFile(binBDwg2dxf, "stub", { mode: 0o755 });
    await writeFile(binBDxf2dwg, "stub", { mode: 0o755 });
    await writeFile(binCDwg2dxf, "stub", { mode: 0o755 });

    // Duplicate directories in PATH should be deduplicated while preserving first-seen order
    process.env.PATH = [dirA, dirA, dirB, dirB].join(path.delimiter);
    accessCount = 0;
    const cold = await detectDwgTools();
    assertDwgBinaryPath(cold.dwg2dxf, binBDwg2dxf, "Should skip directory match in dirA and find file in dirB");
    assertDwgBinaryPath(cold.dxf2dwg, binBDxf2dwg);
    assert.equal(spawnMock.mock.callCount(), 0, "detectDwgTools must not spawn which/where subprocesses");
    const coldAccessCount = accessCount;
    assert.ok(coldAccessCount > 0, "Cold lookup should probe filesystem");
    if (process.platform !== "win32") {
      // Only 2 unique dirs (dirA, dirB) x 2 binaries = 4 access calls
      assert.equal(coldAccessCount, 4, `Expected deduplicated PATH to perform 4 access calls, got ${coldAccessCount}`);
    }

    // Benchmark 9 subsequent warm calls (10 total) — zero spawns, zero extra access calls, sub-ms average
    const warmStart = performance.now();
    for (let i = 0; i < 9; i++) {
      const hit = await detectDwgTools();
      assertDwgBinaryPath(hit.dwg2dxf, binBDwg2dxf);
      assertDwgBinaryPath(hit.dxf2dwg, binBDxf2dwg);
    }
    const warmElapsedMs = performance.now() - warmStart;
    assert.equal(accessCount, coldAccessCount, "Warm cache hits must not call fs.access");
    assert.equal(spawnMock.mock.callCount(), 0, "Warm cache hits must not spawn subprocesses");
    assert.ok(warmElapsedMs / 9 < 1, `Expected sub-millisecond cached lookup, got ${(warmElapsedMs / 9).toFixed(3)} ms`);

    // Mutating PATH must immediately use a new cache key
    process.env.PATH = [dirC, dirB].join(path.delimiter);
    const updated = await detectDwgTools();
    assertDwgBinaryPath(updated.dwg2dxf, binCDwg2dxf);
    assertDwgBinaryPath(updated.dxf2dwg, binBDxf2dwg);
    assert.ok(accessCount > coldAccessCount, "PATH change must trigger fresh probe");

    // Mutating PATHEXT must also produce a new cache key
    const beforePathextCount = accessCount;
    process.env.PATHEXT = `${origPathext ?? ".EXE"};.CUSTOM`;
    await detectDwgTools();
    assert.ok(accessCount > beforePathextCount, "PATHEXT change must trigger fresh probe");
  } finally {
    accessMock.mock.restore();
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    process.env.PATH = origPath;
    if (origPathext === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = origPathext;
    await rm(root, { recursive: true, force: true });
  }
});

test("PERF: detectDwgTools runs binary lookups in parallel, deduplicates in-flight calls, and caps cache at 32 entries", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cad-dwg-parallel-"));
  const origPath = process.env.PATH;
  const origAccess = fsPromises.access;

  let activeAccess = 0;
  let maxConcurrentAccess = 0;
  let accessCount = 0;
  const accessMock = t.mock.method(fsPromises, "access", async (...args: Parameters<typeof fsPromises.access>) => {
    accessCount++;
    activeAccess++;
    maxConcurrentAccess = Math.max(maxConcurrentAccess, activeAccess);
    await new Promise((r) => setTimeout(r, 5));
    try {
      return await origAccess(...args);
    } finally {
      activeAccess--;
    }
  });
  syncBuiltinESMExports();

  try {
    const emptyDirs = await Promise.all(
      Array.from({ length: 4 }, async (_, i) => {
        const d = path.join(root, `d${i}`);
        await mkdir(d, { recursive: true });
        return d;
      }),
    );

    // Concurrent detectDwgTools calls on same PATH should deduplicate in-flight probes and run in parallel
    process.env.PATH = emptyDirs.join(path.delimiter);
    accessCount = 0;
    const [r1, r2] = await Promise.all([detectDwgTools(), detectDwgTools()]);
    assert.deepEqual(r1, {});
    assert.deepEqual(r2, {});
    assert.ok(maxConcurrentAccess >= 2, `Expected parallel probing (maxConcurrentAccess >= 2), got ${maxConcurrentAccess}`);
    if (process.platform !== "win32") {
      // 4 dirs x 2 binaries = 8 total probes across both concurrent calls (in-flight dedup)
      assert.equal(accessCount, 8, `Expected 8 deduplicated access calls, got ${accessCount}`);
    }

    // Fill cache with > 32 entries (17 unique PATHs x 2 binaries = 34 entries) so oldest PATH is evicted
    const firstPath = process.env.PATH;
    for (let i = 0; i < 17; i++) {
      process.env.PATH = path.join(root, `cap-${i}`);
      await detectDwgTools();
    }
    const beforeRequery = accessCount;
    process.env.PATH = firstPath;
    await detectDwgTools();
    assert.ok(accessCount > beforeRequery, "Oldest entry should have been evicted once cache exceeded 32 entries");
  } finally {
    accessMock.mock.restore();
    syncBuiltinESMExports();
    process.env.PATH = origPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("PERF: withDwgTool probes only the required binary, expires negative-miss TTL, and evicts cache on ENOENT", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cad-dwg-single-"));
  const binDir = path.join(root, "bin");
  const origPath = process.env.PATH;
  const origNow = Date.now;
  const origAccess = fsPromises.access;
  const probedPaths: string[] = [];

  const accessMock = t.mock.method(fsPromises, "access", (...args: Parameters<typeof fsPromises.access>) => {
    probedPaths.push(String(args[0]));
    return origAccess(...args);
  });
  syncBuiltinESMExports();

  const ctx = await createConnectedClient();
  try {
    await mkdir(binDir, { recursive: true });
    process.env.PATH = binDir;

    // 1. import_dwg only probes dwg2dxf (not dxf2dwg)
    probedPaths.length = 0;
    const impMissing = await ctx.callTool("import_dwg", {
      content: Buffer.from("stub", "utf8").toString("base64"),
      encoding: "base64",
    });
    assert.equal(impMissing.success, false);
    assert.match(impMissing.error, /dwg2dxf binary not found/i);
    assert.ok(probedPaths.some((p) => path.basename(p).startsWith("dwg2dxf")));
    assert.equal(probedPaths.some((p) => path.basename(p).startsWith("dxf2dwg")), false, "import_dwg must not probe dxf2dwg");

    // 2. export_dwg only probes dxf2dwg (not dwg2dxf)
    probedPaths.length = 0;
    const expMissing = await ctx.callTool("export_dwg", {});
    assert.equal(expMissing.success, false);
    assert.match(expMissing.error, /dxf2dwg binary not found/i);
    assert.ok(probedPaths.some((p) => path.basename(p).startsWith("dxf2dwg")));
    assert.equal(probedPaths.some((p) => path.basename(p).startsWith("dwg2dxf")), false, "export_dwg must not probe dwg2dxf");

    // 3. Negative-miss TTL: newly installed binary is not seen before 30s, but is detected after 30s TTL expires
    const ext = process.platform === "win32" ? ".exe" : "";
    const installedBin = path.join(binDir, `dwg2dxf${ext}`);
    await writeFile(installedBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const cachedMiss = await detectDwgTools();
    assert.equal(cachedMiss.dwg2dxf, undefined, "Negative miss should remain cached within 30s TTL");

    const baseNow = origNow();
    Date.now = () => baseNow + 31_000;
    const afterTtl = await detectDwgTools();
    assertDwgBinaryPath(afterTtl.dwg2dxf, installedBin, "Expired negative miss should re-probe and find newly installed binary");

    // 4. ENOENT eviction: removing a cached binary evicts its cache entry when runConverter fails with ENOENT
    if (process.platform !== "win32") {
      await rm(installedBin);
      const enoentRes = await ctx.callTool("import_dwg", {
        content: Buffer.from("stub", "utf8").toString("base64"),
        encoding: "base64",
      });
      assert.equal(enoentRes.success, false);
      assert.match(enoentRes.error, /ENOENT/i);

      const afterEvict = await detectDwgTools();
      assert.equal(afterEvict.dwg2dxf, undefined, "ENOENT in runConverter must evict stale cached binary path");
      await writeFile(installedBin, "stub", { mode: 0o755 });
      await detectDwgTools({ refresh: true });
    }

    await rm(installedBin);
    const cachedHit = await detectDwgTools();
    assertDwgBinaryPath(cachedHit.dwg2dxf, installedBin, "The warm path should retain the cached hit until expiry");
    Date.now = () => baseNow + 62_000;
    assert.equal((await detectDwgTools()).dwg2dxf, undefined, "Expired positive hits must recheck the filesystem");
  } finally {
    Date.now = origNow;
    accessMock.mock.restore();
    syncBuiltinESMExports();
    process.env.PATH = origPath;
    await ctx.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("dwg_tools_status refreshes installed converters in PATH order without an environment change", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cad-dwg-status-"));
  const originalPath = process.env.PATH;
  const ctx = await createConnectedClient();
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    await Promise.all([mkdir(first), mkdir(second)]);
    process.env.PATH = [first, second].join(path.delimiter);
    const ext = process.platform === "win32" ? ".exe" : "";
    const preferredImporter = path.join(first, `dwg2dxf${ext}`);
    const fallbackImporter = path.join(second, `dwg2dxf${ext}`);
    const exporter = path.join(second, `dxf2dwg${ext}`);
    const status = async () => (await ctx.callTool("dwg_tools_status", {})).data;

    assert.equal((await status()).available, false);
    await writeFile(fallbackImporter, "stub", { mode: 0o755 });
    await writeFile(exporter, "stub", { mode: 0o755 });
    const installed = await status();
    assert.equal(installed.available, true);
    assertDwgBinaryPath(installed.dwg2dxf, fallbackImporter);
    assertDwgBinaryPath(installed.dxf2dwg, exporter);

    await writeFile(preferredImporter, "stub", { mode: 0o755 });
    assertDwgBinaryPath((await status()).dwg2dxf, preferredImporter);
    await rm(preferredImporter);
    assertDwgBinaryPath((await status()).dwg2dxf, fallbackImporter);
    await rm(fallbackImporter);
    const removed = await status();
    assert.equal(removed.available, false);
    assert.equal(removed.dwg2dxf, null);
    assert.equal((await detectDwgTools()).dwg2dxf, undefined);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await ctx.close();
    await rm(root, { recursive: true, force: true });
  }
});
