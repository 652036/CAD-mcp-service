import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DRAWING_LIMITS, DrawingManager, MAX_DRAWING_VIEWS } from "../src/core/DrawingManager.js";
import type { DrawingRecord, DrawingViewRecord, Entity2D } from "../src/core/types.js";
import { parseProjectFileJson, serializeProjectFile } from "../src/project/codec.js";
import { CadSession } from "../src/session/index.js";
import {
  assertCompositeSvgByteBudget,
  MAX_COMPOSITE_SVG_BYTES,
  registerDrawingTools,
  renderDrawingCompositeSvg,
} from "../src/tools/drawingTools.js";
import {
  validateAggregateTableRenderBudgets,
  validateTableRenderBudgets,
} from "../src/tools/preview/svgPreview.js";
import { TABLE_RENDER_LIMITS } from "../src/utils/tableLimits.js";

type ToolPayload = {
  success: boolean;
  error?: string;
  data?: Record<string, unknown>;
};

async function createDrawingClient(session = new CadSession()) {
  const server = new McpServer({ name: "drawing-budget-limits-test", version: "1.0.0" }, {});
  registerDrawingTools(server, session);
  const client = new Client({ name: "drawing-budget-limits-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const callTool = async (name: string, args: Record<string, unknown> = {}): Promise<ToolPayload> => {
    const response = await client.callTool({ name, arguments: args });
    const [content] = response.content as Array<{ text?: string }>;
    if (response.isError) {
      return { success: false, error: content?.text ?? "Tool error" };
    }
    return JSON.parse(content?.text ?? "{}") as ToolPayload;
  };

  return {
    session,
    callTool,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function makeViewRecord(index: number): DrawingViewRecord {
  return {
    id: `view-${index}`,
    sourceId: "scene",
    viewType: "top",
    scale: 1,
    position: [index * 20, 0],
  };
}

function makeTableEntity(id: string, rows: number, cols: number, cells: unknown[][] = []): Entity2D {
  return {
    id,
    type: "table",
    coords: [0, 0],
    properties: { rows, cols, cells },
  };
}

test("DrawingManager.addView enforces MAX_DRAWING_VIEWS without mutating on rejection", () => {
  assert.equal(Object.isFrozen(DRAWING_LIMITS), true);
  assert.equal(DRAWING_LIMITS.maxViews, MAX_DRAWING_VIEWS);

  const manager = new DrawingManager();
  const drawing = manager.createDrawing("View Cap Sheet");

  for (let i = 0; i < MAX_DRAWING_VIEWS; i++) {
    manager.addView(drawing.id, "scene", "front", 1, [i * 10, 0]);
  }
  assert.equal(manager.getDrawing(drawing.id)?.views.length, MAX_DRAWING_VIEWS);

  assert.throws(
    () => manager.addView(drawing.id, "scene", "top", 1, [0, 0]),
    /exceeds maximum view limit/,
  );
  assert.equal(manager.getDrawing(drawing.id)?.views.length, MAX_DRAWING_VIEWS);
});

test("version 1 projects round-trip legacy drawings above MAX_DRAWING_VIEWS", () => {
  const session = new CadSession();
  const current = session.drawingManager.createDrawing("Current Sheet");
  session.drawingManager.addView(current.id, "scene", "top", 1, [0, 0]);
  const snapshot = session.exportSnapshot();
  const legacy: DrawingRecord = {
    id: "drw-legacy",
    name: "Legacy Sheet",
    views: Array.from({ length: MAX_DRAWING_VIEWS + 1 }, (_, i) => makeViewRecord(i)),
    annotations: [],
  };
  snapshot.drawings.drawings.push(legacy);

  const project = parseProjectFileJson(serializeProjectFile(snapshot));
  const restored = new CadSession();
  restored.loadSnapshot(project.snapshot);
  const loadedDrawing = restored.drawingManager.getDrawing(legacy.id)!;
  assert.deepEqual(loadedDrawing, legacy);
  assert.throws(
    () => restored.drawingManager.addView(legacy.id, "scene", "top", 1, [0, 0]),
    /exceeds maximum view limit/,
  );
  assert.throws(() => renderDrawingCompositeSvg(restored, loadedDrawing), /exceeds maximum view limit/);
  const currentDrawing = restored.drawingManager.getDrawing(current.id)!;
  assert.equal(renderDrawingCompositeSvg(restored, currentDrawing).viewSummaries.length, 1);

  const saved = parseProjectFileJson(serializeProjectFile(restored.exportSnapshot()));
  assert.ok("drawings" in saved.snapshot);
  assert.deepEqual(saved.snapshot.drawings, snapshot.drawings);
});

test("MCP view registration tools reject adding views past MAX_DRAWING_VIEWS", async () => {
  const session = new CadSession();
  session.sceneGraph.createLine([0, 0, 10, 10]);
  const drawing = session.drawingManager.createDrawing("Tool Cap Sheet");
  const firstView = session.drawingManager.addView(drawing.id, "scene", "front", 1, [0, 0]);
  for (let i = 1; i < MAX_DRAWING_VIEWS; i++) {
    session.drawingManager.addView(drawing.id, "scene", "top", 1, [i * 10, 0]);
  }

  const ctx = await createDrawingClient(session);
  try {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["add_view", { drawing_id: drawing.id, view_type: "top", compact_snapshot: true }],
      ["add_section_view", { drawing_id: drawing.id, parent_view_id: firstView.id, compact_snapshot: true }],
      ["add_detail_view", { drawing_id: drawing.id, parent_view_id: firstView.id, compact_snapshot: true }],
      ["add_auxiliary_view", { drawing_id: drawing.id, direction: "isometric", compact_snapshot: true }],
    ];
    for (const [toolName, args] of cases) {
      const res = await ctx.callTool(toolName, args);
      assert.equal(res.success, false, `${toolName} should fail at MAX_DRAWING_VIEWS`);
      assert.match(res.error ?? "", /exceeds maximum view limit/);
    }
    assert.equal(session.drawingManager.getDrawing(drawing.id)?.views.length, MAX_DRAWING_VIEWS);
  } finally {
    await ctx.close();
  }
});

test("validateTableRenderBudgets and validateAggregateTableRenderBudgets enforce cumulative budgets", () => {
  // Small pure-budget checks with tight custom limits
  const smallTable = makeTableEntity("t1", 4, 5, [["A", "B"], ["C", "D"]]);
  const singleUsage = validateTableRenderBudgets([smallTable]);
  assert.equal(singleUsage.logicalCells, 20);
  assert.equal(singleUsage.renderedPrimitives, 4 + 5 - 1 + 4);
  assert.ok(singleUsage.estimatedSvgBytes > 0);

  // Two groups each under a 30-cell limit fail cumulatively (20 + 20 = 40 > 30)
  assert.throws(
    () =>
      validateAggregateTableRenderBudgets([[smallTable], [smallTable]], undefined, {
        maxLogicalCells: 30,
        maxRenderedPrimitives: 1000,
        maxSvgBytes: 1_000_000,
      }),
    /logical cell count must not exceed 30/,
  );

  // Primitive limit enforced cumulatively (12 + 12 = 24 > 20)
  assert.throws(
    () =>
      validateAggregateTableRenderBudgets([[smallTable], [smallTable]], undefined, {
        maxLogicalCells: 1000,
        maxRenderedPrimitives: 20,
        maxSvgBytes: 1_000_000,
      }),
    /rendered primitive count must not exceed 20/,
  );

  // Estimated SVG byte limit enforced cumulatively
  assert.throws(
    () =>
      validateAggregateTableRenderBudgets([[smallTable], [smallTable]], undefined, {
        maxLogicalCells: 1000,
        maxRenderedPrimitives: 1000,
        maxSvgBytes: singleUsage.estimatedSvgBytes + 1,
      }),
    /estimated SVG output must not exceed/,
  );
});

test("assertCompositeSvgByteBudget enforces MAX_COMPOSITE_SVG_BYTES boundary", () => {
  assert.equal(MAX_COMPOSITE_SVG_BYTES, TABLE_RENDER_LIMITS.maxSvgBytes);
  assert.doesNotThrow(() => assertCompositeSvgByteBudget(0));
  assert.doesNotThrow(() => assertCompositeSvgByteBudget(MAX_COMPOSITE_SVG_BYTES));
  assert.throws(
    () => assertCompositeSvgByteBudget(MAX_COMPOSITE_SVG_BYTES + 1),
    /Composite drawing SVG output exceeds maximum budget/,
  );
  assert.throws(
    () => assertCompositeSvgByteBudget(101, 100),
    /Composite drawing SVG output exceeds maximum budget \(101 > 100 bytes\)/,
  );
});

test("generate_pdf enforces the UTF-8 SVG byte budget on zero-view drawings", async (t) => {
  const session = new CadSession();
  const drawing = session.drawingManager.createDrawing("Zero View Sheet");
  const caption = "图纸";
  const repeats = Math.floor(MAX_COMPOSITE_SVG_BYTES / Buffer.byteLength(caption, "utf8")) + 1;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"><desc>${caption.repeat(repeats)}</desc></svg>`;
  assert.ok(svg.length < MAX_COMPOSITE_SVG_BYTES);
  t.mock.method(session.renderer, "renderSvg", () => svg);

  const ctx = await createDrawingClient(session);
  try {
    const result = await ctx.callTool("generate_pdf", { drawing_id: drawing.id, paper_size: "A4" });
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /Composite drawing SVG output exceeds maximum budget/);
  } finally {
    await ctx.close();
  }
});

test("renderDrawingCompositeSvg rejects drawings over MAX_DRAWING_VIEWS and aggregate table budgets across views and annotations", async () => {
  const session = new CadSession();
  // Create 2 empty 100x50 tables (10,000 logical cells total — valid for a single view <= 20,000)
  for (let i = 0; i < 2; i++) {
    session.sceneGraph.addEntity({
      type: "table",
      coords: [i * 120, 0],
      properties: { rows: 100, cols: 50, cells: [] },
    });
  }

  // Direct drawing record with > MAX_DRAWING_VIEWS is rejected before projection
  const overCapDrawing: DrawingRecord = {
    id: "direct-over-cap",
    name: "Direct Over Cap",
    views: Array.from({ length: MAX_DRAWING_VIEWS + 1 }, (_, i) => makeViewRecord(i)),
    annotations: [],
  };
  assert.throws(
    () => renderDrawingCompositeSvg(session, overCapDrawing),
    /exceeds maximum view limit/,
  );

  // 3 views x 10,000 logical cells = 30,000 > TABLE_RENDER_LIMITS.maxLogicalCells (20,000)
  const drawing = session.drawingManager.createDrawing("Multi-View Table Budget");
  for (let i = 0; i < 3; i++) {
    session.drawingManager.addView(drawing.id, "scene", "top", 1, [i * 300, 0]);
  }
  const latest = session.drawingManager.getDrawing(drawing.id)!;
  assert.throws(
    () => renderDrawingCompositeSvg(session, latest),
    /logical cell count must not exceed/,
  );

  // generate_pdf rejects via MCP with the same aggregate budget error before rasterizing
  const ctx = await createDrawingClient(session);
  try {
    const pdfRes = await ctx.callTool("generate_pdf", { drawing_id: drawing.id, paper_size: "A4" });
    assert.equal(pdfRes.success, false);
    assert.match(pdfRes.error ?? "", /logical cell count must not exceed/);
  } finally {
    await ctx.close();
  }

  // View tables + annotation tables combined must also be counted together
  const annSession = new CadSession();
  // 3 scene tables (15,000 cells) + 2 annotation tables (10,000 cells) = 25,000 > 20,000
  for (let i = 0; i < 3; i++) {
    annSession.sceneGraph.addEntity({
      type: "table",
      coords: [i * 100, 0],
      properties: { rows: 100, cols: 50, cells: [] },
    });
  }
  const annDrawing = annSession.drawingManager.createDrawing("View Plus Annotation Tables");
  annSession.drawingManager.addView(annDrawing.id, "scene", "top", 1, [0, 0]);
  for (let i = 0; i < 2; i++) {
    const annTableId = annSession.sceneGraph.addEntity({
      type: "table",
      coords: [0, (i + 1) * 100],
      properties: { rows: 100, cols: 50, cells: [] },
    });
    annSession.drawingManager.addAnnotation(annDrawing.id, annTableId);
  }
  assert.throws(
    () => renderDrawingCompositeSvg(annSession, annSession.drawingManager.getDrawing(annDrawing.id)!),
    /logical cell count must not exceed/,
  );
});

test("zero-view and ordinary multi-view drawings continue to render SVG and PDF cleanly", async () => {
  const session = new CadSession();
  session.sceneGraph.createRectangle([0, 0, 40, 25]);
  session.sceneGraph.addEntity({
    type: "table",
    coords: [50, 25],
    properties: { rows: 2, cols: 2, cells: [["Part", "Qty"], ["Bracket", "2"]] },
  });

  // Zero-view drawing delegates cleanly to session.renderer.renderSvg
  const zeroViewDrawing = session.drawingManager.createDrawing("Zero View Sheet");
  const zeroComp = renderDrawingCompositeSvg(session, zeroViewDrawing);
  assert.equal(zeroComp.viewSummaries.length, 0);
  assert.equal(zeroComp.renderedEntityCount, 2);
  assert.match(zeroComp.svg, /<svg\b/);
  assert.match(zeroComp.svg, /class="cad-table"/);

  // Ordinary multi-view drawing with annotation renders composite SVG and valid PDF
  const multiDrawing = session.drawingManager.createDrawing("Standard Multi-View Sheet");
  session.drawingManager.addView(multiDrawing.id, "scene", "front", 1, [0, 0]);
  session.drawingManager.addView(multiDrawing.id, "scene", "top", 1, [120, 0]);
  const noteId = session.sceneGraph.addEntity({
    type: "text",
    coords: [0, -20],
    properties: { content: "REV A", height: 4 },
  });
  session.drawingManager.addAnnotation(multiDrawing.id, noteId);

  const comp = renderDrawingCompositeSvg(session, session.drawingManager.getDrawing(multiDrawing.id)!);
  assert.equal(comp.viewSummaries.length, 2);
  assert.equal(comp.annotationCount, 1);
  assert.match(comp.svg, /class="cad-drawing-view"/);
  assert.match(comp.svg, /class="cad-drawing-annotations"/);
  assert.match(comp.svg, /REV A/);

  const ctx = await createDrawingClient(session);
  try {
    const pdfRes = await ctx.callTool("generate_pdf", { drawing_id: multiDrawing.id, paper_size: "A4" });
    assert.equal(pdfRes.success, true, pdfRes.error);
    const pdfBase64 = String(pdfRes.data?.pdf_base64 ?? "");
    const pdfBuf = Buffer.from(pdfBase64, "base64");
    assert.equal(pdfBuf.subarray(0, 8).toString("ascii"), "%PDF-1.4");
  } finally {
    await ctx.close();
  }
});
