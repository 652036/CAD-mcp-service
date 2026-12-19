import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CadSession } from "../src/session/index.js";
import { registerDrawingTools } from "../src/tools/drawingTools.js";
import { parseProjectFileJson, serializeProjectFile } from "../src/project/codec.js";

const SHA256_HEX = /^[a-f0-9]{64}$/;

async function createConnectedClient(session = new CadSession()) {
  const server = new McpServer({ name: "drawing-view-snapshots-test", version: "1.0.0" }, {});
  registerDrawingTools(server, session);
  const client = new Client({ name: "drawing-view-snapshots-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await client.callTool({ name, arguments: args });
    const [content] = res.content as Array<{ text: string }>;
    return JSON.parse(content.text);
  }

  return {
    session,
    callTool,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

test("drawing tools default to compact snapshots and support full snapshots when compact_snapshot is false", async () => {
  const session = new CadSession();
  const ctx = await createConnectedClient(session);
  try {
    const lineId = session.sceneGraph.createLine([0, 0, 50, 20]);
    const circleId = session.sceneGraph.createCircle([10, 15, 8]);
    const drv = await ctx.callTool("create_drawing", { name: "Digest Sheet" });
    assert.equal(drv.success, true);
    const drawingId = drv.data.drawing.id as string;

    const baseView = await ctx.callTool("add_view", {
      drawing_id: drawingId,
      view_type: "front",
      scale: 1,
      position: { x: 0, y: 0 },
    });
    assert.equal(baseView.success, true);

    const secView = await ctx.callTool("add_section_view", {
      drawing_id: drawingId,
      parent_view_id: baseView.data.view.id,
      cut_line: [{ x: 0, y: 10 }, { x: 50, y: 10 }],
    });
    const detailView = await ctx.callTool("add_detail_view", {
      drawing_id: drawingId,
      parent_view_id: baseView.data.view.id,
      center: { x: 10, y: 15 },
      scale: 2,
    });
    const auxView = await ctx.callTool("add_auxiliary_view", {
      drawing_id: drawingId,
      direction: "isometric",
    });

    for (const res of [baseView, secView, detailView, auxView]) {
      assert.equal(res.success, true);
      const opts = res.data.view.options as Record<string, unknown>;
      assert.equal("sourceCoordsSignature" in opts, false);
      assert.equal("projectedPreview" in opts, false);
      assert.equal("sourceEntityIds" in opts, false);
      assert.equal(opts.missingSource, false);
      assert.equal(opts.sourceEntityCount, 2);
      assert.equal(typeof opts.projectedEntityCount, "number");
      assert.ok(opts.projectedBounds);
      assert.equal(typeof opts.updatedAt, "string");
      assert.match(String(opts.sourceDigest), SHA256_HEX);
      assert.match(String(opts.projectedDigest), SHA256_HEX);
    }

    const beforeSync = await ctx.callTool("update_drawing_views", { drawing_id: drawingId });
    assert.equal(beforeSync.success, true);
    const beforeLayout = beforeSync.data.drawing.layoutOptions as Record<string, unknown>;
    assert.equal("sceneEntityIds" in beforeLayout, false);
    assert.equal(beforeLayout.viewRevision, 1);
    assert.equal(beforeLayout.sceneEntityCount, 2);
    assert.equal(typeof beforeLayout.lastSyncedAt, "string");
    assert.match(String(beforeLayout.sceneDigest), SHA256_HEX);

    const beforeViewOpts = beforeSync.data.drawing.views[0].options as Record<string, unknown>;
    assert.equal("sourceCoordsSignature" in beforeViewOpts, false);
    assert.equal("projectedPreview" in beforeViewOpts, false);
    assert.equal("sourceEntityIds" in beforeViewOpts, false);

    // Move an entity's coordinates without changing entity count
    const moved = session.sceneGraph.getEntity(lineId)!;
    session.sceneGraph.replaceEntity({ ...moved, coords: [5, 10, 80, 45] });
    assert.ok(session.sceneGraph.getEntity(circleId));

    const afterSync = await ctx.callTool("update_drawing_views", { drawing_id: drawingId });
    assert.equal(afterSync.success, true);
    const afterLayout = afterSync.data.drawing.layoutOptions as Record<string, unknown>;
    const afterViewOpts = afterSync.data.drawing.views[0].options as Record<string, unknown>;

    assert.equal(afterLayout.viewRevision, 2);
    assert.equal(afterLayout.sceneEntityCount, 2);
    assert.notEqual(afterLayout.sceneDigest, beforeLayout.sceneDigest);
    assert.notEqual(afterViewOpts.sourceDigest, beforeViewOpts.sourceDigest);
    assert.notEqual(afterViewOpts.projectedDigest, beforeViewOpts.projectedDigest);

    // Explicit compact_snapshot: false opts into full per-entity geometry snapshots
    const fullView = await ctx.callTool("add_view", {
      drawing_id: drawingId,
      view_type: "front",
      compact_snapshot: false,
    });
    assert.equal(fullView.success, true);
    assert.deepEqual(fullView.data.view.options.sourceEntityIds, [lineId, circleId]);
    assert.equal(fullView.data.view.options.sourceCoordsSignature.length, 2);
    assert.ok(fullView.data.view.options.projectedPreview.length > 0);
    assert.equal("sourceDigest" in fullView.data.view.options, false);

    const full = await ctx.callTool("update_drawing_views", {
      drawing_id: drawingId,
      compact_snapshot: false,
    });
    assert.equal(full.success, true);
    assert.deepEqual(full.data.drawing.layoutOptions.sceneEntityIds, [lineId, circleId]);
    assert.equal("sceneDigest" in full.data.drawing.layoutOptions, false);
    assert.deepEqual(full.data.drawing.views[0].options.sourceEntityIds, [lineId, circleId]);
    assert.equal("projectedDigest" in full.data.drawing.views[0].options, false);

    // Default call again strips legacy full-snapshot fields and restores compact digests
    const compact = await ctx.callTool("update_drawing_views", { drawing_id: drawingId });
    assert.equal(compact.success, true);
    assert.equal("sceneEntityIds" in compact.data.drawing.layoutOptions, false);
    assert.equal("sourceCoordsSignature" in compact.data.drawing.views[0].options, false);
    assert.equal("projectedPreview" in compact.data.drawing.views[0].options, false);
    assert.match(compact.data.drawing.views[0].options.sourceDigest, SHA256_HEX);
  } finally {
    await ctx.close();
  }
});

test("DrawingManager copy-on-write snapshots isolate undo, redo, and transactions from subsequent mutations", () => {
  const session = new CadSession();
  const sheetA = session.drawingManager.createDrawing("Sheet A", "iso-a3");
  const sheetB = session.drawingManager.createDrawing("Sheet B", "iso-a4");
  const viewA = session.drawingManager.addView(sheetA.id, "scene", "front", 1, [0, 0], {
    sourceDigest: "digest-v1",
    projectedDigest: "proj-v1",
  });

  // Capture undo checkpoint
  session.pushUndoCheckpoint();

  // Mutate sheet B first (triggers Map copy), then mutate sheet A (must still NOT corrupt checkpoint!)
  session.drawingManager.setSheetSize(sheetB.id, "A1");
  session.drawingManager.setTemplate(sheetB.id, "custom-tpl");
  session.drawingManager.setLayoutOptions(sheetB.id, { margin: 20 });
  session.drawingManager.setExportOptions(sheetB.id, { dpi: 300 });
  session.drawingManager.addAnnotation(sheetB.id, "ann-b1");

  session.drawingManager.updateViewOptions(sheetA.id, viewA.id, {
    sourceDigest: "digest-v2",
    projectedDigest: "proj-v2",
  });
  session.drawingManager.addView(sheetA.id, "scene", "top", 1, [100, 0], {
    sourceDigest: "digest-top",
  });
  session.drawingManager.refreshDrawingViews(
    sheetA.id,
    () => ({ refreshed: true }),
    { viewRevision: 99 },
  );

  assert.equal(session.drawingManager.getDrawing(sheetA.id)!.views.length, 2);
  assert.equal(session.drawingManager.getDrawing(sheetA.id)!.views[0].options?.sourceDigest, "digest-v2");
  assert.equal(session.drawingManager.getDrawing(sheetB.id)!.sheetSize, "A1");

  // Undo must restore exact prior state
  session.undo();
  const restoredA = session.drawingManager.getDrawing(sheetA.id)!;
  const restoredB = session.drawingManager.getDrawing(sheetB.id)!;
  assert.equal(restoredA.views.length, 1);
  assert.equal(restoredA.views[0].options?.sourceDigest, "digest-v1");
  assert.equal(restoredA.views[0].options?.projectedDigest, "proj-v1");
  assert.equal(restoredA.views[0].options?.refreshed, undefined);
  assert.equal(restoredA.layoutOptions?.viewRevision, undefined);
  assert.equal(restoredB.sheetSize, undefined);
  assert.equal(restoredB.template, "iso-a4");
  assert.deepEqual(restoredB.annotations, []);

  // Redo must restore mutated state
  session.redo();
  const redoneA = session.drawingManager.getDrawing(sheetA.id)!;
  assert.equal(redoneA.views.length, 2);
  assert.equal(redoneA.views[0].options?.sourceDigest, "digest-v2");
  assert.equal(redoneA.views[0].options?.refreshed, true);

  // Transaction rollback must also preserve COW snapshot isolation
  session.beginTransaction();
  session.drawingManager.updateViewOptions(sheetA.id, viewA.id, { sourceDigest: "digest-txn" });
  session.drawingManager.addAnnotation(sheetA.id, "ann-txn");
  assert.equal(session.drawingManager.getDrawing(sheetA.id)!.views[0].options?.sourceDigest, "digest-txn");
  session.rollbackTransaction();
  assert.equal(session.drawingManager.getDrawing(sheetA.id)!.views[0].options?.sourceDigest, "digest-v2");
  assert.deepEqual(session.drawingManager.getDrawing(sheetA.id)!.annotations, []);
});

test("formatVersion 1 preserves existing view snapshot arrays through save and load", () => {
  const session = new CadSession();
  const sheet = session.drawingManager.createDrawing("Legacy Sheet");
  const previousGeometry = [{ id: "e1", type: "line", coords: [0, 0, 10, 10] }];
  session.drawingManager.addView(sheet.id, "scene", "front", 1, [0, 0], {
    missingSource: false,
    sourceEntityCount: 2,
    projectedEntityCount: 2,
    projectedBounds: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    sourceCoordsSignature: previousGeometry,
    projectedPreview: previousGeometry,
    customFlag: "keep-me",
  });

  const legacyJson = serializeProjectFile(session.exportSnapshot());
  assert.ok(legacyJson.includes("sourceCoordsSignature"));
  assert.ok(legacyJson.includes("projectedPreview"));

  const parsed = parseProjectFileJson(legacyJson);
  assert.equal(parsed.format, "cad-mcp-project");
  assert.equal(parsed.formatVersion, 1);

  const restored = new CadSession();
  restored.loadSnapshot(parsed.snapshot);
  const restoredView = restored.drawingManager.getDrawing(sheet.id)!.views[0];
  assert.deepEqual(restoredView.options?.sourceCoordsSignature, previousGeometry);
  assert.deepEqual(restoredView.options?.projectedPreview, previousGeometry);
  assert.equal(restoredView.options?.missingSource, false);
  assert.equal(restoredView.options?.sourceEntityCount, 2);
  assert.equal(restoredView.options?.customFlag, "keep-me");
});

test("2,000-entity 4-view drawing stays compact and pushUndoCheckpoint stays O(1)", async () => {
  const session = new CadSession();
  for (let i = 0; i < 2000; i++) {
    session.sceneGraph.createLine([i * 2, i, i * 2 + 10, i + 5]);
  }
  const baseProjectBytes = Buffer.byteLength(serializeProjectFile(session.exportSnapshot()), "utf8");

  const ctx = await createConnectedClient(session);
  try {
    const drv = await ctx.callTool("create_drawing", { name: "Large Assembly Sheet" });
    const drawingId = drv.data.drawing.id as string;
    for (const viewType of ["top", "front", "right", "isometric"]) {
      const res = await ctx.callTool("add_view", { drawing_id: drawingId, view_type: viewType });
      assert.equal(res.success, true);
    }
    const sync = await ctx.callTool("update_drawing_views", { drawing_id: drawingId });
    assert.equal(sync.success, true);
    const syncResponseBytes = Buffer.byteLength(JSON.stringify(sync), "utf8");
    assert.ok(syncResponseBytes < 10_000, `Expected default 4-view update_drawing_views response < 10,000 B, got ${syncResponseBytes} B`);

    const drawingBytes = Buffer.byteLength(JSON.stringify(session.drawingManager.exportState()), "utf8");
    const withViewsProjectBytes = Buffer.byteLength(serializeProjectFile(session.exportSnapshot()), "utf8");
    const inflationRatio = withViewsProjectBytes / baseProjectBytes;

    assert.ok(drawingBytes < 10_000, `Expected drawing JSON < 10,000 B, got ${drawingBytes} B`);
    assert.ok(inflationRatio < 1.05, `Expected project inflation < 1.05x, got ${inflationRatio.toFixed(4)}x`);

    // Warmup then measure pushUndoCheckpoint latency
    for (let i = 0; i < 20; i++) session.pushUndoCheckpoint();
    session.clearUndoRedo();

    const iterations = 200;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      session.pushUndoCheckpoint();
    }
    const meanMs = (performance.now() - t0) / iterations;
    assert.ok(meanMs < 0.05, `Expected mean pushUndoCheckpoint < 0.05 ms, got ${meanMs.toFixed(5)} ms`);
  } finally {
    await ctx.close();
  }
});
