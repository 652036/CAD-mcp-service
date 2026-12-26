import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as shapefile from "shapefile";
import { ZodError } from "zod";
import { DrawingManager } from "../src/core/DrawingManager.js";
import type { Entity2D } from "../src/core/types.js";
import {
  exportEntitiesToShapefileZip,
  exportEntitiesToShapefileZipWithReport,
  parseShapefileToEntities,
  writeShpShx,
} from "../src/parsers/ShapefileParser.js";
import {
  cadSessionSnapshotV1Schema,
  sceneSnapshotV1Schema,
} from "../src/project/codec.js";
import {
  cadProjectFileV1Schema,
  createProjectFile,
  readProjectFile,
  serializeProjectFile,
  writeProjectFile,
} from "../src/project/index.js";
import { CadSession } from "../src/session/index.js";
import { registerGisIoTools } from "../src/tools/gisIoTools.js";
import { registerGisTools } from "../src/tools/gisTools.js";
import { registerMapDrawingTools } from "../src/tools/mapDrawingTools.js";
import { registerProjectFileTools } from "../src/tools/projectFileTools.js";

async function withMcpClient<T>(
  register: (server: McpServer, session: CadSession) => void,
  fn: (
    session: CadSession,
    call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, any>>,
    dir: string,
  ) => Promise<T>,
): Promise<T> {
  const session = new CadSession();
  const server = new McpServer({ name: "perf-reg-test", version: "1.0.0" });
  const client = new Client({ name: "perf-reg-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cad-perf-reg-"));
  register(server, session);
  const previousWorkspace = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args });
      const [item] = res.content as Array<{ type: string; text?: string }>;
      assert(item && item.type === "text");
      return JSON.parse(item.text!) as Record<string, any>;
    };
    return await fn(session, call, dir);
  } finally {
    if (previousWorkspace === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = previousWorkspace;
    await client.close();
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("save_project leaves the existing file intact when the serialized snapshot cannot be read", async () => {
  await withMcpClient(registerProjectFileTools, async (session, call, dir) => {
    const filePath = path.join(dir, "valid.cad.json");
    session.sceneGraph.setProjectName("Initial");
    assert.equal((await call("save_project", { path: filePath })).success, true);
    const beforeBytes = await fs.readFile(filePath);
    session.sceneGraph.createLine([0, 0, 10, 20], {
      properties: { toJSON: () => "survey note" },
    });
    assert.equal((await call("save_project", { path: filePath })).success, false);
    assert.deepEqual(await fs.readFile(filePath), beforeBytes);
    assert.deepEqual(await fs.readdir(dir), ["valid.cad.json"]);
    assert.equal((await call("load_project", { path: filePath })).success, true);
    assert.equal(session.sceneGraph.listEntities().length, 0);
  });
});

test("writeProjectFile emits compact JSON by default, supports optional pretty output, and rejects nested custom toJSON hooks", async () => {
  await withMcpClient(registerProjectFileTools, async (session, _call, dir) => {
    const compactPath = path.join(dir, "compact.cad.json");
    const prettyPath = path.join(dir, "pretty.cad.json");
    session.sceneGraph.setProjectName("CompactCheck");
    session.sceneGraph.createPolyline([0, 0, 10, 0, 10, 10], { closed: true });

    const fixedDate = new Date("2026-01-01T00:00:00.000Z");
    const snapshot = session.exportSnapshot();
    const projectFile = createProjectFile(snapshot, fixedDate);

    const expectedLoaded = JSON.parse(serializeProjectFile(snapshot, fixedDate));
    await writeProjectFile(compactPath, projectFile);
    const compactDisk = await fs.readFile(compactPath, "utf8");
    assert.equal(compactDisk.includes("\n"), false, "default writeProjectFile must emit compact JSON");
    assert.equal(compactDisk, serializeProjectFile(snapshot, fixedDate));
    assert.deepEqual(await readProjectFile(compactPath), expectedLoaded);

    await writeProjectFile(prettyPath, projectFile, { pretty: true });
    const prettyDisk = await fs.readFile(prettyPath, "utf8");
    assert.equal(prettyDisk, JSON.stringify(projectFile, null, 2));
    assert.deepEqual(await readProjectFile(prettyPath), expectedLoaded);

    // Custom prototype toJSON nested in properties must be rejected atomically without touching disk
    class CustomHook {
      toJSON() {
        return "mutated";
      }
    }
    const beforeBytes = await fs.readFile(compactPath);
    const badSnapshot = session.exportSnapshot();
    badSnapshot.scene.entities[0].properties = { nested: { hook: new CustomHook() } };
    await assert.rejects(
      () => writeProjectFile(compactPath, createProjectFile(badSnapshot, fixedDate)),
      /toJSON/i,
    );
    assert.deepEqual(await fs.readFile(compactPath), beforeBytes);
    assert.deepEqual((await fs.readdir(dir)).sort(), ["compact.cad.json", "pretty.cad.json"]);
  });
});

test("scene-only project files reopen with the legacy schema's metadata normalization", async () => {
  await withMcpClient(registerProjectFileTools, async (session, call, dir) => {
    const filePath = path.join(dir, "legacy.cad.json");
    session.sceneGraph.setProjectName("Survey");
    session.sceneGraph.createLine([0, 0, 10, 20]);
    const scene = { ...session.sceneGraph.exportSnapshot(), scene: "survey notes" };
    await writeProjectFile(filePath, createProjectFile(scene));

    const { snapshot } = await readProjectFile(filePath);
    assert.ok("projectName" in snapshot);
    assert.equal(snapshot.projectName, "Survey");
    assert.equal("scene" in snapshot, false);
    assert.equal(snapshot.entities.length, 1);
    session.newEmptyScene("Other");
    assert.equal((await call("load_project", { path: filePath })).success, true);
    assert.equal(session.sceneGraph.getProjectMetadata().name, "Survey");
  });
});

test("reproject_points produces identical coordinates to reproject_point", async () => {
  await withMcpClient(registerGisTools, async (_session, call) => {
    const samplePoints = [
      { x: 114.3055, y: 30.5928 },
      { x: 116.4074, y: 39.9042, z: 43.5 },
      { x: 121.4737, y: 31.2304 },
    ];
    const batch = await call("reproject_points", {
      from: "EPSG:4326",
      to: "EPSG:4526",
      points: samplePoints,
    });
    assert.equal(batch.success, true);
    assert.equal(batch.data.count, samplePoints.length);

    for (let i = 0; i < samplePoints.length; i++) {
      const single = await call("reproject_point", {
        from: "EPSG:4326",
        to: "EPSG:4526",
        point: samplePoints[i],
      });
      assert.equal(single.success, true);
      assert.deepEqual(batch.data.points[i], single.data.point);
    }
  });
});

test("export_shapefile and exportEntitiesToShapefileZipWithReport produce byte-identical ZIPs and reports", async () => {
  await withMcpClient(registerGisIoTools, async (session, call, dir) => {
    const ptId = session.sceneGraph.createPoint([10, 20], { properties: { label: "P1" } });
    const lnId = session.sceneGraph.createLine([0, 0, 100, 50], { properties: { label: "L1" } });
    const polyId = session.sceneGraph.createPolygon([0, 0, 10, 0, 10, 10, 0, 10], { properties: { label: "A1" } });
    const textId = session.sceneGraph.addEntity({
      type: "text",
      coords: [5, 5],
      properties: { content: "note" },
    });

    const entities = session.sceneGraph.listEntities() as Entity2D[];
    const withReport = await exportEntitiesToShapefileZipWithReport(entities);
    const zipOnly = await exportEntitiesToShapefileZip(entities);

    assert.ok(Buffer.isBuffer(withReport.zip), "withReport.zip should be a Buffer directly");
    assert.equal(zipOnly.constructor, Uint8Array);
    assert.deepEqual(Buffer.from(zipOnly), withReport.zip);
    zipOnly.slice(0, 1)[0] = 0;
    assert.equal(zipOnly[0], withReport.zip[0]);
    assert.deepEqual(withReport.exportedIds, [ptId, lnId, polyId]);
    assert.deepEqual(withReport.skippedIds, [textId]);

    const outPath = path.join(dir, "out.zip");
    const toolRes = await call("export_shapefile", { path: outPath });
    assert.equal(toolRes.success, true);
    assert.deepEqual(toolRes.entity_ids, withReport.exportedIds);
    assert.deepEqual(toolRes.data.skipped_ids, withReport.skippedIds);
    assert.equal(toolRes.data.skipped_count, 1);
    assert.equal(toolRes.data.bytes, withReport.zip.byteLength);
    assert.equal(toolRes.data.zip_base64, undefined, "disk export should omit zip_base64 by default");
    assert.deepEqual(await fs.readFile(outPath), withReport.zip);

    const inlineRes = await call("export_shapefile", { path: outPath, include_content: true });
    assert.equal(inlineRes.success, true);
    assert.equal(inlineRes.data.zip_base64, withReport.zip.toString("base64"));
  });
});

test("DrawingManager.addAnnotations matches sequential addAnnotation and preserves copy-on-write snapshots", () => {
  const dmBatch = new DrawingManager();
  const dmSeq = new DrawingManager();
  const dBatch = dmBatch.createDrawing("Sheet");
  const dSeq = dmSeq.createDrawing("Sheet");

  const snapBefore = dmBatch.captureInternalSnapshot();
  const ids = Array.from({ length: 50 }, (_, i) => `ann-${i}`);

  const batchResult = dmBatch.addAnnotations(dBatch.id, ids);
  let seqResult = dSeq;
  for (const id of ids) seqResult = dmSeq.addAnnotation(dSeq.id, id);

  assert.deepEqual(batchResult.annotations, seqResult.annotations);
  assert.deepEqual(dmBatch.getDrawing(dBatch.id)!.annotations, ids);

  // Mutating returned object must not affect internal state
  batchResult.annotations.push("mutated-outside");
  assert.equal(dmBatch.getDrawing(dBatch.id)!.annotations.length, 50);

  // Restoring internal copy-on-write snapshot rolls back cleanly
  dmBatch.restoreInternalSnapshot(snapBefore);
  assert.deepEqual(dmBatch.getDrawing(dBatch.id)!.annotations, []);

  // Missing drawing still throws
  assert.throws(() => dmBatch.addAnnotations("nonexistent", ["a"]), /Drawing not found/);
});

test("batch_generate_svg and batch_generate_pdf match single-drawing selection with view extents, hidden layers, and per-drawing annotations", async () => {
  await withMcpClient(registerMapDrawingTools, async (session, call, dir) => {
    session.sceneGraph.createLayer("hidden_layer", { visible: false });
    session.sceneGraph.createLine([5, 5, 15, 15], { layer: "0" }); // inside extent A
    session.sceneGraph.createLine([200, 200, 220, 220], { layer: "0" }); // inside extent B
    session.sceneGraph.createLine([10, 10, 20, 20], { layer: "hidden_layer" }); // hidden

    const drawingA = session.drawingManager.createDrawing("MapA");
    session.drawingManager.addView(drawingA.id, "scene", "map_layout", 1, [0, 0], {
      extent: { minX: 0, minY: 0, maxX: 50, maxY: 50 },
    });
    const annA = session.sceneGraph.addEntity({
      type: "text",
      coords: [12, 12],
      properties: { content: "ONLY_IN_A" },
    });
    session.drawingManager.addAnnotations(drawingA.id, [annA]);

    const drawingB = session.drawingManager.createDrawing("MapB");
    session.drawingManager.addView(drawingB.id, "scene", "map_layout", 1, [0, 0], {
      extent: { minX: 180, minY: 180, maxX: 250, maxY: 250 },
    });
    const annB = session.sceneGraph.addEntity({
      type: "text",
      coords: [210, 210],
      properties: { content: "ONLY_IN_B" },
    });
    session.drawingManager.addAnnotations(drawingB.id, [annB]);

    // Single-drawing SVG exports as reference
    const singleDirA = path.join(dir, "single-a");
    const singleDirB = path.join(dir, "single-b");
    const singleA = await call("batch_generate_svg", { drawing_ids: [drawingA.id], output_dir: singleDirA });
    const singleB = await call("batch_generate_svg", { drawing_ids: [drawingB.id], output_dir: singleDirB });
    assert.equal(singleA.success, true);
    assert.equal(singleB.success, true);
    const svgSingleA = await fs.readFile(singleA.data.files[0], "utf8");
    const svgSingleB = await fs.readFile(singleB.data.files[0], "utf8");

    // Multi-drawing batch SVG export
    const batchSvgDir = path.join(dir, "batch-svg");
    const batchSvg = await call("batch_generate_svg", {
      drawing_ids: [drawingA.id, drawingB.id],
      output_dir: batchSvgDir,
    });
    assert.equal(batchSvg.success, true);
    assert.equal(batchSvg.data.count, 2);
    const svgBatchA = await fs.readFile(batchSvg.data.files[0], "utf8");
    const svgBatchB = await fs.readFile(batchSvg.data.files[1], "utf8");

    assert.equal(svgBatchA, svgSingleA);
    assert.equal(svgBatchB, svgSingleB);
    assert.ok(svgBatchA.includes("ONLY_IN_A"));
    assert.ok(!svgBatchA.includes("ONLY_IN_B"));
    assert.ok(svgBatchB.includes("ONLY_IN_B"));
    assert.ok(!svgBatchB.includes("ONLY_IN_A"));

    // Multi-drawing batch PDF export
    const batchPdfDir = path.join(dir, "batch-pdf");
    const batchPdf = await call("batch_generate_pdf", {
      drawing_ids: [drawingA.id, drawingB.id],
      output_dir: batchPdfDir,
    });
    assert.equal(batchPdf.success, true);
    assert.equal(batchPdf.data.count, 2);
    for (const pdfPath of batchPdf.data.files as string[]) {
      const pdfBytes = await fs.readFile(pdfPath);
      assert.ok(pdfBytes.subarray(0, 5).toString("ascii") === "%PDF-", `expected valid PDF header for ${pdfPath}`);
    }
  });
});

test("batch extent selection does not inspect annotations owned by an unrelated drawing", async () => {
  await withMcpClient(registerMapDrawingTools, async (session, call, dir) => {
    const selected = session.drawingManager.createDrawing("Selected");
    session.drawingManager.addView(selected.id, "scene", "map_layout", 1, [0, 0], {
      extent: { minX: 0, minY: 0, maxX: 50, maxY: 50 },
    });
    session.sceneGraph.createLine([5, 5, 15, 15]);
    const unrelated = session.drawingManager.createDrawing("Unrelated");
    const invalidTableId = session.sceneGraph.addEntity({
      type: "table", coords: [0, 0], properties: { rows: 0 },
    });
    session.drawingManager.addAnnotations(unrelated.id, [invalidTableId]);

    const batch = await call("batch_generate_svg", { drawing_ids: [selected.id], output_dir: dir });
    assert.equal(batch.success, true);
    assert.equal(batch.data.count, 1);
  });
});

function extractStoredZipEntries(zip: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const compSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.toString("utf8", offset + 30, offset + 30 + nameLen);
    const dataStart = offset + 30 + nameLen + extraLen;
    entries.set(name, zip.subarray(dataStart, dataStart + compSize));
    offset = dataStart + compSize;
  }
  return entries;
}

test("writeShpShx binary writer conforms to ESRI spec for points, polylines, multi-part polygons with holes, negative coords, and edge parts", async () => {
  // 1. Points with negative coordinates
  const pts = [[-122.4194, 37.7749], [0, 0], [114.3055, -30.5928]];
  const ptBin = writeShpShx("POINT", pts);
  const ptShpView = new DataView(ptBin.shp.buffer, ptBin.shp.byteOffset, ptBin.shp.byteLength);
  const ptShxView = new DataView(ptBin.shx.buffer, ptBin.shx.byteOffset, ptBin.shx.byteLength);
  assert.equal(ptShpView.getInt32(0, false), 9994);
  assert.equal(ptShpView.getInt32(24, false), ptBin.shp.byteLength / 2);
  assert.equal(ptShpView.getInt32(28, true), 1000);
  assert.equal(ptShpView.getInt32(32, true), 1);
  assert.equal(ptShpView.getFloat64(36, true), -122.4194);
  assert.equal(ptShpView.getFloat64(44, true), -30.5928);
  assert.equal(ptShpView.getFloat64(52, true), 114.3055);
  assert.equal(ptShpView.getFloat64(60, true), 37.7749);
  assert.equal(ptShxView.getInt32(24, false), (100 + pts.length * 8) / 2);
  assert.equal(ptShpView.getInt32(100, false), 1); // 1-based record number
  assert.equal(ptShpView.getInt32(128, false), 2);
  assert.equal(ptShpView.getInt32(156, false), 3);

  const ptFc = (await shapefile.read(ptBin.shp)) as { features: Array<{ geometry: { type: string; coordinates: number[] } }> };
  assert.equal(ptFc.features.length, 3);
  assert.deepEqual(ptFc.features.map((f) => f.geometry.coordinates), pts);

  // 2. Multi-part polylines + single-vertex and empty parts
  const lines = [
    [[[-10, -5], [0, 0], [10, 5]], [[20, 20], [30, 25]]],
    [[], [[5, 5]]], // empty part skipped + single-vertex part handled safely
    [[]], // all empty parts handled safely
  ];
  const lnBin = writeShpShx("POLYLINE", lines);
  const lnShpView = new DataView(lnBin.shp.buffer, lnBin.shp.byteOffset, lnBin.shp.byteLength);
  assert.equal(lnShpView.getInt32(0, false), 9994);
  assert.equal(lnShpView.getInt32(32, true), 3);
  assert.equal(lnShpView.getFloat64(36, true), -10);
  assert.equal(lnShpView.getFloat64(44, true), -5);
  assert.equal(lnShpView.getFloat64(52, true), 30);
  assert.equal(lnShpView.getFloat64(60, true), 25);
  const lnFc = (await shapefile.read(lnBin.shp)) as { features: Array<{ geometry: { type: string; coordinates: unknown } }> };
  assert.equal(lnFc.features.length, 3);
  assert.equal(lnFc.features[0].geometry.type, "MultiLineString");
  assert.deepEqual(lnFc.features[0].geometry.coordinates, lines[0]);

  // 3. Full ZIP export + parseShapefileToEntities round-trip with multi-ring polygon (outer + hole) and negative coords
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cad-shp-roundtrip-"));
  const prevWorkspace = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    const entities: Entity2D[] = [
      { id: "pt-1", type: "point", layer: "0", coords: [-50.5, 25.25], properties: { name: "Origin" } },
      { id: "ln-1", type: "polyline", layer: "0", coords: [-10, -10, 0, 15, 20, -5], properties: { name: "Path" } },
      {
        id: "poly-hole",
        type: "polygon",
        layer: "0",
        coords: [0, 0, 100, 0, 100, 100, 0, 100],
        closed: true,
        properties: {
          name: "Parcel",
          holes: [[20, 20, 80, 20, 80, 80, 20, 80]],
        },
      },
    ];
    const report = await exportEntitiesToShapefileZipWithReport(entities);
    assert.deepEqual(report.exportedIds, ["pt-1", "ln-1", "poly-hole"]);
    assert.deepEqual(report.skippedIds, []);

    const entries = extractStoredZipEntries(report.zip);
    for (const kind of ["points", "lines", "polygons"]) {
      for (const ext of ["shp", "shx", "dbf", "prj", "cpg"]) {
        const key = `cad-mcp-shapefile/${kind}.${ext}`;
        assert.ok(entries.has(key), `expected ${key} in ZIP`);
        await fs.writeFile(path.join(dir, `${kind}.${ext}`), entries.get(key)!);
      }
    }

    const roundTrippedPolys = await parseShapefileToEntities({ shpPath: path.join(dir, "polygons.shp") });
    assert.equal(roundTrippedPolys.length, 1);
    assert.equal(roundTrippedPolys[0].type, "polygon");
    assert.equal(roundTrippedPolys[0].properties?.name, "Parcel");
    assert.ok(Array.isArray(roundTrippedPolys[0].properties?.holes));
    assert.equal((roundTrippedPolys[0].properties!.holes as unknown[]).length, 1);

    const roundTrippedLines = await parseShapefileToEntities({ shpPath: path.join(dir, "lines.shp") });
    assert.equal(roundTrippedLines.length, 1);
    assert.deepEqual(roundTrippedLines[0].coords, [-10, -10, 0, 15, 20, -5]);

    const roundTrippedPoints = await parseShapefileToEntities({ shpPath: path.join(dir, "points.shp") });
    assert.equal(roundTrippedPoints.length, 1);
    assert.deepEqual(roundTrippedPoints[0].coords, [-50.5, 25.25]);
  } finally {
    if (prevWorkspace === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspace;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("writeShpShx scales linearly on large polygon batches", async () => {
  const count = 2000;
  const vertices = 20;
  const entities: Entity2D[] = [];
  for (let i = 0; i < count; i++) {
    const coords: number[] = [];
    const cx = (i % 50) * 10;
    const cy = Math.floor(i / 50) * 10;
    for (let v = 0; v < vertices; v++) {
      const a = (v / vertices) * Math.PI * 2;
      coords.push(cx + Math.cos(a) * 3, cy + Math.sin(a) * 3);
    }
    entities.push({ id: `p-${i}`, type: "polygon", layer: "0", coords, closed: true });
  }

  const start = performance.now();
  const report = await exportEntitiesToShapefileZipWithReport(entities);
  const elapsedMs = performance.now() - start;

  assert.equal(report.exportedIds.length, count);
  assert.ok(elapsedMs < 5000, `Expected linear-time shapefile export for ${count} polygons, took ${elapsedMs.toFixed(1)}ms`);

  const entries = extractStoredZipEntries(report.zip);
  const shpBytes = entries.get("cad-mcp-shapefile/polygons.shp")!;
  const shxBytes = entries.get("cad-mcp-shapefile/polygons.shx")!;
  assert.equal(shxBytes.byteLength, 100 + count * 8);
  const fc = (await shapefile.read(shpBytes)) as { features: unknown[] };
  assert.equal(fc.features.length, count);
});

test("cadProjectFileV1Schema imperative entity validator preserves zero-clone identity, passthrough keys, and full ZodError parity", () => {
  const session = new CadSession();
  session.sceneGraph.createLine([0, 0, 10, 20], { layer: "0", properties: { color: "#ff0000" } });
  const snap = session.exportSnapshot();
  // Attach an unknown passthrough key to verify .passthrough() behavior
  (snap.scene.entities[0] as unknown as Record<string, unknown>).customMeta = { tag: "keep-me" };
  snap.organization.blocks.push({
    name: "B1",
    entities: ["e-tpl"],
    entityTemplates: [
      Object.assign(
        { id: "e-tpl", type: "point" as const, layer: "0", coords: [1, 2], properties: { k: "v" } },
        { extraField: 42 },
      ),
    ],
    basePoint: { x: 0, y: 0 },
  });

  const file = createProjectFile(snap, new Date("2026-01-01T00:00:00.000Z"));
  const parsed = cadProjectFileV1Schema.parse(file);
  assert.ok("scene" in parsed.snapshot);
  const parsedSnap = parsed.snapshot as typeof snap;

  // Zero-clone identity checks for entities and entityTemplates
  assert.equal(parsedSnap.scene.entities, snap.scene.entities);
  assert.equal(parsedSnap.scene.entities[0], snap.scene.entities[0]);
  assert.equal(parsedSnap.scene.entities[0].coords, snap.scene.entities[0].coords);
  assert.equal(parsedSnap.scene.entities[0].properties, snap.scene.entities[0].properties);
  assert.deepEqual(
    (parsedSnap.scene.entities[0] as unknown as Record<string, unknown>).customMeta,
    { tag: "keep-me" },
  );
  assert.equal(parsedSnap.organization.blocks[0].entityTemplates, snap.organization.blocks[0].entityTemplates);
  assert.equal(parsedSnap.organization.blocks[0].entityTemplates![0], snap.organization.blocks[0].entityTemplates![0]);
  assert.equal(
    (parsedSnap.organization.blocks[0].entityTemplates![0] as unknown as Record<string, unknown>).extraField,
    42,
  );

  // Validation parity: every invalid entity shape throws ZodError
  const makeFileWithEntities = (entities: unknown) => ({
    format: "cad-mcp-project",
    formatVersion: 1,
    savedAt: "2026-01-01T00:00:00.000Z",
    snapshot: {
      version: 1,
      projectName: "Test",
      updatedAt: "2026-01-01T00:00:00.000Z",
      layers: [],
      entities,
    },
  });

  const invalidCases: Array<{ label: string; entities: unknown; expectedPath: Array<string | number> }> = [
    { label: "non-array entities", entities: "not-an-array", expectedPath: ["snapshot", "entities"] },
    { label: "null entity", entities: [null], expectedPath: ["snapshot", "entities", 0] },
    { label: "array entity", entities: [[]], expectedPath: ["snapshot", "entities", 0] },
    { label: "non-string id", entities: [{ id: 123, type: "line" }], expectedPath: ["snapshot", "entities", 0, "id"] },
    { label: "unsupported type", entities: [{ id: "e1", type: "unknown_type" }], expectedPath: ["snapshot", "entities", 0, "type"] },
    { label: "non-string layer", entities: [{ id: "e1", type: "line", layer: 5 }], expectedPath: ["snapshot", "entities", 0, "layer"] },
    { label: "non-boolean closed", entities: [{ id: "e1", type: "polyline", closed: "yes" }], expectedPath: ["snapshot", "entities", 0, "closed"] },
    { label: "array properties", entities: [{ id: "e1", type: "line", properties: [] }], expectedPath: ["snapshot", "entities", 0, "properties"] },
    { label: "null properties", entities: [{ id: "e1", type: "line", properties: null }], expectedPath: ["snapshot", "entities", 0, "properties"] },
    { label: "non-array coords", entities: [{ id: "e1", type: "line", coords: "0,0" }], expectedPath: ["snapshot", "entities", 0, "coords"] },
    { label: "NaN coord", entities: [{ id: "e1", type: "point", coords: [1, Number.NaN] }], expectedPath: ["snapshot", "entities", 0, "coords", 1] },
    { label: "string coord", entities: [{ id: "e1", type: "point", coords: [1, "2"] }], expectedPath: ["snapshot", "entities", 0, "coords", 1] },
    { label: "invalid table layout", entities: [{ id: "t1", type: "table", properties: { rows: 0, cols: 2 } }], expectedPath: ["snapshot", "entities", 0, "properties"] },
  ];

  for (const tc of invalidCases) {
    assert.throws(
      () => cadProjectFileV1Schema.parse(makeFileWithEntities(tc.entities)),
      (err: unknown) => {
        assert.ok(err instanceof ZodError, `${tc.label}: expected ZodError`);
        return true;
      },
      `Expected ${tc.label} to fail validation`,
    );
    assert.throws(
      () => sceneSnapshotV1Schema.parse(makeFileWithEntities(tc.entities).snapshot),
      (err: unknown) => {
        assert.ok(err instanceof ZodError, `${tc.label}: expected ZodError on sceneSnapshotV1Schema`);
        assert.deepEqual(err.issues[0].path, tc.expectedPath.slice(1), `${tc.label}: issue path mismatch`);
        return true;
      },
    );
  }

  // Invalid table inside organization.blocks[].entityTemplates reports path [..., "entityTemplates", 0, "properties"]
  const badBlockSnap = session.exportSnapshot();
  badBlockSnap.organization.blocks.push({
    name: "BadTableBlock",
    entities: ["t-bad"],
    entityTemplates: [{ id: "t-bad", type: "table", layer: "0", coords: [0, 0], properties: { rows: 0, cols: 2 } }],
    basePoint: { x: 0, y: 0 },
  });
  assert.throws(
    () => cadSessionSnapshotV1Schema.parse(badBlockSnap),
    (err: unknown) => {
      assert.ok(err instanceof ZodError);
      assert.deepEqual(err.issues[0].path, ["organization", "blocks", 0, "entityTemplates", 0, "properties"]);
      return true;
    },
  );
});
