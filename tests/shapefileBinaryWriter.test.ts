import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import * as shapefile from "shapefile";
import type { Entity2D } from "../src/core/types.js";
import {
  exportEntitiesToShapefileZipWithReport,
  parseShapefileToEntities,
} from "../src/parsers/ShapefileParser.js";

function parseStoreZip(zipBytes: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(zipBytes);
  const out = new Map<string, Buffer>();
  let off = 0;
  while (off + 30 <= buf.byteLength) {
    const sig = buf.readUInt32LE(off);
    if (sig !== 0x04034b50) break;
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString("utf8");
    const dataStart = off + 30 + nameLen + extraLen;
    out.set(name, Buffer.from(buf.subarray(dataStart, dataStart + compSize)));
    off = dataStart + compSize;
  }
  return out;
}

function assertEsriHeaderAndIndex(
  shp: Buffer,
  shx: Buffer,
  expectedShapeType: number,
  expectedCount: number,
  expectedBbox: [number, number, number, number],
): void {
  assert.equal(shp.byteLength % 2, 0, ".shp byte length must be even");
  assert.equal(shx.byteLength, 100 + expectedCount * 8, ".shx byte length must be 100 + 8*N");

  for (const [label, buf] of [["shp", shp], ["shx", shx]] as const) {
    assert.equal(buf.readInt32BE(0), 9994, `${label} file code must be 9994`);
    assert.equal(buf.readInt32BE(24), buf.byteLength / 2, `${label} file length in 16-bit words`);
    assert.equal(buf.readInt32LE(28), 1000, `${label} version must be 1000`);
    assert.equal(buf.readInt32LE(32), expectedShapeType, `${label} shape type`);
    assert.equal(buf.readDoubleLE(36), expectedBbox[0], `${label} xmin`);
    assert.equal(buf.readDoubleLE(44), expectedBbox[1], `${label} ymin`);
    assert.equal(buf.readDoubleLE(52), expectedBbox[2], `${label} xmax`);
    assert.equal(buf.readDoubleLE(60), expectedBbox[3], `${label} ymax`);
  }

  let shpOff = 100;
  for (let i = 0; i < expectedCount; i++) {
    const shxRecOffWords = shx.readInt32BE(100 + i * 8);
    const shxContentWords = shx.readInt32BE(100 + i * 8 + 4);
    assert.equal(shxRecOffWords * 2, shpOff, `shx offset for record ${i + 1}`);

    const recNum = shp.readInt32BE(shpOff);
    const contentWords = shp.readInt32BE(shpOff + 4);
    assert.equal(recNum, i + 1, `1-based record number for record ${i + 1}`);
    assert.equal(contentWords, shxContentWords, `content length match for record ${i + 1}`);
    assert.equal(shp.readInt32LE(shpOff + 8), expectedShapeType, `record ${i + 1} shape type`);

    shpOff += 8 + contentWords * 2;
  }
  assert.equal(shpOff, shp.byteLength, ".shp cursor must end exactly at byteLength");
}

test("direct binary writer produces ESRI-conformant .shp/.shx for POINT, POLYLINE, and multi-hole POLYGON with negative coordinates", async () => {
  const entities: Entity2D[] = [
    {
      id: "pt-1",
      type: "point",
      coords: [-122.4, -37.8],
      layer: "stations",
      properties: { name: "南站-1", elevation: 12.5 },
    },
    {
      id: "pt-2",
      type: "point",
      coords: [-120.1, -35.2],
      layer: "stations",
      properties: { name: "南站-2", elevation: 18.0 },
    },
    {
      id: "ln-1",
      type: "polyline",
      coords: [-50, -20, -40, -10, -30, -15],
      layer: "roads",
      properties: { name: "路线A", code: 101 },
    },
    {
      id: "pg-holes",
      type: "polygon",
      // Counter-clockwise outer ring (will be oriented clockwise for ESRI Shapefile)
      coords: [-100, -100, 0, -100, 0, 0, -100, 0],
      layer: "parcels",
      properties: {
        name: "地块含双孔",
        holes: [
          // Clockwise hole 1 (will be oriented counter-clockwise)
          [-90, -90, -90, -60, -60, -60, -60, -90],
          // Counter-clockwise hole 2 (already counter-clockwise)
          [-40, -40, -10, -40, -10, -10, -40, -10],
        ],
      },
    },
  ];

  const report = await exportEntitiesToShapefileZipWithReport(entities);
  assert.deepEqual(report.exportedIds, ["pt-1", "pt-2", "ln-1", "pg-holes"]);
  assert.deepEqual(report.skippedIds, []);

  const entries = parseStoreZip(report.zip);
  const ptsShp = entries.get("cad-mcp-shapefile/points.shp")!;
  const ptsShx = entries.get("cad-mcp-shapefile/points.shx")!;
  const ptsDbf = entries.get("cad-mcp-shapefile/points.dbf")!;
  const lnsShp = entries.get("cad-mcp-shapefile/lines.shp")!;
  const lnsShx = entries.get("cad-mcp-shapefile/lines.shx")!;
  const lnsDbf = entries.get("cad-mcp-shapefile/lines.dbf")!;
  const pgsShp = entries.get("cad-mcp-shapefile/polygons.shp")!;
  const pgsShx = entries.get("cad-mcp-shapefile/polygons.shx")!;
  const pgsDbf = entries.get("cad-mcp-shapefile/polygons.dbf")!;

  assertEsriHeaderAndIndex(ptsShp, ptsShx, 1, 2, [-122.4, -37.8, -120.1, -35.2]);
  assertEsriHeaderAndIndex(lnsShp, lnsShx, 3, 1, [-50, -20, -30, -10]);
  assertEsriHeaderAndIndex(pgsShp, pgsShx, 5, 1, [-100, -100, 0, 0]);

  // Verify polygon Parts array for 1 outer ring + 2 hole rings (5 vertices each)
  const pgRecOff = 100;
  assert.equal(pgsShp.readInt32LE(pgRecOff + 44), 3, "polygon NumParts must be 3");
  assert.equal(pgsShp.readInt32LE(pgRecOff + 48), 15, "polygon NumPoints must be 15");
  assert.equal(pgsShp.readInt32LE(pgRecOff + 52), 0, "part 0 vertex offset");
  assert.equal(pgsShp.readInt32LE(pgRecOff + 56), 5, "part 1 vertex offset");
  assert.equal(pgsShp.readInt32LE(pgRecOff + 60), 10, "part 2 vertex offset");

  // Parse via shapefile.read directly
  const parsedPts = (await shapefile.read(ptsShp, ptsDbf, { encoding: "utf-8" })) as {
    features: Array<{ geometry: { type: string; coordinates: number[] }; properties: Record<string, unknown> }>;
  };
  assert.equal(parsedPts.features.length, 2);
  assert.deepEqual(parsedPts.features[0].geometry.coordinates, [-122.4, -37.8]);
  assert.equal(parsedPts.features[0].properties.name, "南站-1");
  assert.equal(parsedPts.features[0].properties.elevation, 12.5);

  const parsedLns = (await shapefile.read(lnsShp, lnsDbf, { encoding: "utf-8" })) as {
    features: Array<{ geometry: { type: string; coordinates: number[][] }; properties: Record<string, unknown> }>;
  };
  assert.equal(parsedLns.features.length, 1);
  assert.deepEqual(parsedLns.features[0].geometry.coordinates, [[-50, -20], [-40, -10], [-30, -15]]);
  assert.equal(parsedLns.features[0].properties.name, "路线A");

  const parsedPgs = (await shapefile.read(pgsShp, pgsDbf, { encoding: "utf-8" })) as {
    features: Array<{ geometry: { type: string; coordinates: number[][][] }; properties: Record<string, unknown> }>;
  };
  assert.equal(parsedPgs.features.length, 1);
  assert.equal(parsedPgs.features[0].geometry.type, "Polygon");
  assert.equal(parsedPgs.features[0].geometry.coordinates.length, 3, "outer ring + 2 holes preserved");
  assert.equal(parsedPgs.features[0].properties.name, "地块含双孔");

  // Round-trip via parseShapefileToEntities from disk
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-shp-bin-"));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    for (const [entryName, data] of entries) {
      await writeFile(path.join(dir, path.basename(entryName)), data);
    }
    const impPts = await parseShapefileToEntities({ shpPath: path.join(dir, "points.shp") });
    const impLns = await parseShapefileToEntities({ shpPath: path.join(dir, "lines.shp") });
    const impPgs = await parseShapefileToEntities({ shpPath: path.join(dir, "polygons.shp") });

    assert.equal(impPts.length, 2);
    assert.deepEqual(impPts[0].coords, [-122.4, -37.8]);
    assert.equal(impPts[0].properties?.name, "南站-1");

    assert.equal(impLns.length, 1);
    assert.deepEqual(impLns[0].coords, [-50, -20, -40, -10, -30, -15]);
    assert.equal(impLns[0].properties?.name, "路线A");

    assert.equal(impPgs.length, 1);
    assert.equal(impPgs[0].type, "polygon");
    assert.equal(impPgs[0].properties?.name, "地块含双孔");
    assert.ok(Array.isArray(impPgs[0].properties?.holes));
    assert.equal((impPgs[0].properties?.holes as unknown[]).length, 2);
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("direct binary writer handles degenerate single-vertex and empty polyline parts safely", async () => {
  const entities: Entity2D[] = [
    {
      id: "ln-single",
      type: "polyline",
      coords: [-7.5, -2.25],
      layer: "0",
      properties: { tag: "single" },
    },
    {
      id: "ln-empty",
      type: "polyline",
      coords: [],
      layer: "0",
      properties: { tag: "empty" },
    },
  ];

  const report = await exportEntitiesToShapefileZipWithReport(entities);
  const entries = parseStoreZip(report.zip);
  const lnsShp = entries.get("cad-mcp-shapefile/lines.shp")!;
  const lnsShx = entries.get("cad-mcp-shapefile/lines.shx")!;

  assertEsriHeaderAndIndex(lnsShp, lnsShx, 3, 2, [-7.5, -2.25, -7.5, -2.25]);
  // Empty polyline record bbox must be finite zeros, not Infinity/-Infinity
  const emptyRecOff = lnsShx.readInt32BE(108) * 2;
  assert.equal(lnsShp.readDoubleLE(emptyRecOff + 12), 0);
  assert.equal(lnsShp.readDoubleLE(emptyRecOff + 20), 0);
  assert.equal(lnsShp.readDoubleLE(emptyRecOff + 28), 0);
  assert.equal(lnsShp.readDoubleLE(emptyRecOff + 36), 0);
  assert.equal(lnsShp.readInt32LE(emptyRecOff + 48), 0);
});

test("exportEntitiesToShapefileZipWithReport scales linearly on 10,000 polylines and polygons", async () => {
  const makePolylines = (n: number): Entity2D[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `ln-${i}`,
      type: "polyline",
      coords: [i, 0, i + 1, 1, i + 2, 0.5],
      layer: "roads",
      properties: { name: `Road ${i}`, code: i, active: i % 2 === 0 },
    }));

  const makePolygons = (n: number): Entity2D[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `pg-${i}`,
      type: "polygon",
      coords: [i, 0, i + 1, 0, i + 1, 1, i, 1],
      layer: "parcels",
      properties: { name: `Parcel ${i}`, area: i * 1.5, active: i % 2 === 0 },
    }));

  // Warmup
  await exportEntitiesToShapefileZipWithReport(makePolylines(200));

  const tPolyLineStart = performance.now();
  const lnReport = await exportEntitiesToShapefileZipWithReport(makePolylines(10_000));
  const lnMs = performance.now() - tPolyLineStart;

  const tPolygonStart = performance.now();
  const pgReport = await exportEntitiesToShapefileZipWithReport(makePolygons(10_000));
  const pgMs = performance.now() - tPolygonStart;

  assert.equal(lnReport.exportedIds.length, 10_000);
  assert.equal(lnReport.skippedIds.length, 0);
  assert.equal(pgReport.exportedIds.length, 10_000);
  assert.equal(pgReport.skippedIds.length, 0);

  const lnEntries = parseStoreZip(lnReport.zip);
  // 100 header + 10000 * (8 rec hdr + 44 shape hdr + 4*1 part + 16*3 pts) = 100 + 10000 * 104
  assert.equal(lnEntries.get("cad-mcp-shapefile/lines.shp")!.byteLength, 100 + 10_000 * 104);
  assert.equal(lnEntries.get("cad-mcp-shapefile/lines.shx")!.byteLength, 100 + 10_000 * 8);

  const pgEntries = parseStoreZip(pgReport.zip);
  // 100 header + 10000 * (8 rec hdr + 44 shape hdr + 4*1 part + 16*5 closed ring pts) = 100 + 10000 * 136
  assert.equal(pgEntries.get("cad-mcp-shapefile/polygons.shp")!.byteLength, 100 + 10_000 * 136);
  assert.equal(pgEntries.get("cad-mcp-shapefile/polygons.shx")!.byteLength, 100 + 10_000 * 8);

  // Guard against quadratic regression (baseline shp-write was ~2,300 ms polylines / ~4,100 ms polygons)
  assert.ok(lnMs < 500, `Expected 10,000 polylines export < 500 ms, took ${lnMs.toFixed(1)} ms`);
  assert.ok(pgMs < 600, `Expected 10,000 polygons export < 600 ms, took ${pgMs.toFixed(1)} ms`);
});
