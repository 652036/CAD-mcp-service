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

test("view creation tools and update_drawing_views emit digests and omit legacy per-entity arrays", async () => {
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

test("parseProjectFileJson remains formatVersion 1 compatible and strips legacy view snapshot arrays", () => {
  const session = new CadSession();
  const sheet = session.drawingManager.createDrawing("Legacy Sheet");
  session.drawingManager.addView(sheet.id, "scene", "front", 1, [0, 0], {
    missingSource: false,
    sourceEntityCount: 2,
    projectedEntityCount: 2,
    projectedBounds: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    sourceCoordsSignature: [{ id: "e1", type: "line", coords: [0, 0, 10, 10] }],
    projectedPreview: [{ id: "e1", type: "line", coords: [0, 0, 10, 10] }],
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
  assert.equal("sourceCoordsSignature" in (restoredView.options ?? {}), false);
  assert.equal("projectedPreview" in (restoredView.options ?? {}), false);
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
