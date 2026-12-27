import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import shpwrite from "shp-write";
import { GeoTIFF } from "geotiff";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MAX_PREVIEW_DIMENSION } from "../src/core/Renderer.js";
import { CadSession } from "../src/session/CadSession.js";
import { buildEsriWktForCrs } from "../src/parsers/ShapefileParser.js";
import { registerGisTools } from "../src/tools/gisTools.js";
import { registerGisIoTools } from "../src/tools/gisIoTools.js";
import { registerFieldSurveyTools } from "../src/tools/fieldSurveyTools.js";
import { registerTerrainAnalysisTools } from "../src/tools/terrainAnalysisTools.js";
import { encodeRasterBandsToRgba, PIXEL_YIELD_CHUNK, registerRasterTools } from "../src/tools/rasterTools.js";
import { registerMapDrawingTools } from "../src/tools/mapDrawingTools.js";
import { validateGeoTiffPreviewRead, withGeoTiffImage } from "../src/utils/geoTiffRead.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
}>;

function createToolHarness() {
  const session = new CadSession();
  const tools = new Map<string, ToolHandler>();
  const mockServer = {
    registerTool(
      name: string,
      _meta: unknown,
      handler: ToolHandler,
    ) {
      tools.set(name, handler);
    },
  } as unknown as McpServer;

  registerGisTools(mockServer, session);
  registerGisIoTools(mockServer, session);
  registerFieldSurveyTools(mockServer, session);
  registerTerrainAnalysisTools(mockServer, session);
  registerRasterTools(mockServer, session);
  registerMapDrawingTools(mockServer, session);

  async function call<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{
    success: boolean;
    error?: string;
    entity_ids?: string[];
    data?: T;
  }> {
    const handler = tools.get(name);
    assert.ok(handler, `Tool not registered: ${name}`);
    const res = await handler(args);
    return JSON.parse(res.content[0].text);
  }

  return { session, call };
}

/** Parse a STORE ZIP archive into a map of entry name -> Buffer. */
function parseStoreZip(zipBytes: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(zipBytes);
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= buf.byteLength) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    files.set(name, buf.subarray(dataStart, dataEnd));
    offset = dataEnd;
  }
  return files;
}

/** Build a minimal uncompressed 8x8 Float32 GeoTIFF with GDAL_NODATA tag (42113). */
function buildFloat32DemGeoTiff(
  width: number,
  height: number,
  values: number[],
  noDataStr: string,
  rowsPerStrip = height,
): Buffer {
  const pixelBytes = width * height * 4;
  const noDataBuf = Buffer.from(`${noDataStr}\0`, "ascii");
  const stripCount = Math.ceil(height / rowsPerStrip);

  // Tags (sorted ascending by tag ID):
  // 256 ImageWidth (LONG)
  // 257 ImageLength (LONG)
  // 258 BitsPerSample (SHORT = 32)
  // 259 Compression (SHORT = 1)
  // 262 PhotometricInterpretation (SHORT = 1)
  // 273 StripOffsets (LONG)
  // 277 SamplesPerPixel (SHORT = 1)
  // 278 RowsPerStrip (LONG)
  // 279 StripByteCounts (LONG)
  // 339 SampleFormat (SHORT = 3 IEEE float)
  // 42113 GDAL_NODATA (ASCII)
  const tagCount = 11;
  const ifdOffset = 8;
  const ifdSize = 2 + tagCount * 12 + 4;
  const noDataOffset = ifdOffset + ifdSize;
  const stripOffsetsOffset = noDataOffset + ((noDataBuf.length + 3) & ~3);
  const stripCountsOffset = stripOffsetsOffset + stripCount * 4;
  const dataOffset = stripCount === 1 ? stripOffsetsOffset : stripCountsOffset + stripCount * 4;
  const totalSize = dataOffset + pixelBytes;

  const buf = Buffer.alloc(totalSize, 0);
  // Header: II 42 ifdOffset
  buf.write("II", 0, "ascii");
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(ifdOffset, 4);

  let pos = ifdOffset;
  buf.writeUInt16LE(tagCount, pos);
  pos += 2;

  const writeTag = (tag: number, type: number, count: number, valueOrOffset: number) => {
    buf.writeUInt16LE(tag, pos);
    buf.writeUInt16LE(type, pos + 2);
    buf.writeUInt32LE(count, pos + 4);
    if (type === 3 && count === 1) {
      buf.writeUInt16LE(valueOrOffset, pos + 8);
    } else {
      buf.writeUInt32LE(valueOrOffset, pos + 8);
    }
    pos += 12;
  };

  writeTag(256, 4, 1, width);
  writeTag(257, 4, 1, height);
  writeTag(258, 3, 1, 32);
  writeTag(259, 3, 1, 1);
  writeTag(262, 3, 1, 1);
  writeTag(273, 4, stripCount, stripCount === 1 ? dataOffset : stripOffsetsOffset);
  writeTag(277, 3, 1, 1);
  writeTag(278, 4, 1, rowsPerStrip);
  writeTag(279, 4, stripCount, stripCount === 1 ? pixelBytes : stripCountsOffset);
  writeTag(339, 3, 1, 3);
  writeTag(42113, 2, noDataBuf.length, noDataOffset);
  buf.writeUInt32LE(0, pos); // next IFD = 0

  noDataBuf.copy(buf, noDataOffset);
  if (stripCount > 1) {
    const rowBytes = width * 4;
    for (let strip = 0; strip < stripCount; strip++) {
      const firstRow = strip * rowsPerStrip;
      buf.writeUInt32LE(dataOffset + firstRow * rowBytes, stripOffsetsOffset + strip * 4);
      buf.writeUInt32LE(Math.min(rowsPerStrip, height - firstRow) * rowBytes, stripCountsOffset + strip * 4);
    }
  }
  for (let i = 0; i < values.length; i++) {
    buf.writeFloatLE(values[i], dataOffset + i * 4);
  }
  return buf;
}

test("CRIT-15: CGCS2000 3-deg GK EPSG:4513-4533 have zone-prefixed easting and EPSG:4534-4554 have 500000 easting", async () => {
  const { call } = createToolHarness();

  // EPSG:4527 is Zone 39 (CM 117E) with zone prefix -> false easting 39,500,000
  const r4527 = await call<{ point: { x: number; y: number } }>("reproject_point", {
    from: "EPSG:4326",
    to: "EPSG:4527",
    point: { x: 117.0, y: 40.0 },
  });
  assert.equal(r4527.success, true);
  assert.ok(Math.abs(r4527.data!.point.x - 39_500_000) < 0.01, `Expected ~39500000, got ${r4527.data!.point.x}`);
  assert.ok(r4527.data!.point.y > 4_400_000 && r4527.data!.point.y < 4_500_000);

  // EPSG:4513 is Zone 25 (CM 75E) -> 25,500,000
  const r4513 = await call<{ point: { x: number; y: number } }>("reproject_point", {
    from: "EPSG:4326",
    to: "EPSG:4513",
    point: { x: 75.0, y: 40.0 },
  });
  assert.equal(r4513.success, true);
  assert.ok(Math.abs(r4513.data!.point.x - 25_500_000) < 0.01);

  // EPSG:4548 is Zone 39 (CM 117E) WITHOUT zone prefix -> 500,000
  const r4548 = await call<{ point: { x: number; y: number } }>("reproject_point", {
    from: "EPSG:4326",
    to: "EPSG:4548",
    point: { x: 117.0, y: 40.0 },
  });
  assert.equal(r4548.success, true);
  assert.ok(Math.abs(r4548.data!.point.x - 500_000) < 0.01);

  // Verify EPSG:4534-4554 appear in list_known_crs
  const known = await call<{ codes: string[] }>("list_known_crs");
  assert.equal(known.success, true);
  assert.ok(known.data!.codes.includes("EPSG:4534"));
  assert.ok(known.data!.codes.includes("EPSG:4548"));
  assert.ok(known.data!.codes.includes("EPSG:4554"));
});

test("HIGH-28 & MED-23: 3D reprojection preserves transformed Z (EPSG:4479) and rejects non-finite pole projection", async () => {
  const { call } = createToolHarness();

  const r4479 = await call<{ point: { x: number; y: number; z?: number } }>("reproject_point", {
    from: "EPSG:4326",
    to: "EPSG:4479",
    point: { x: 116.4, y: 39.9, z: 100 },
  });
  assert.equal(r4479.success, true);
  assert.ok(
    typeof r4479.data!.point.z === "number" && Math.abs(r4479.data!.point.z - 4_069_800) < 500,
    `Expected geocentric Z ~4069800, got ${r4479.data!.point.z}`,
  );

  const batch = await call<{ points: Array<{ x: number; y: number; z?: number }> }>("reproject_points", {
    from: "EPSG:4326",
    to: "EPSG:4479",
    points: [{ x: 116.4, y: 39.9, z: 100 }],
  });
  assert.equal(batch.success, true);
  assert.ok(Math.abs((batch.data!.points[0].z ?? 0) - 4_069_800) < 500);

  // Pole in Web Mercator (y=90 -> Infinity/NaN) must fail instead of returning null coords
  const pole = await call("reproject_point", {
    from: "EPSG:4326",
    to: "EPSG:3857",
    point: { x: 0, y: 90 },
  });
  assert.equal(pole.success, false);
});

test("CRIT-16: grid volume and cut/fill volume accumulate cut and fill separately and guard 0-sample polygons", async () => {
  const { session, call } = createToolHarness();

  // Grid surface volume: [15, 15, 5, 5], cell_area=10, base=10 -> cut=100, fill=100, net=0
  const gridIds = [15, 15, 5, 5].map((elev, idx) =>
    session.sceneGraph.createPoint([idx * 10, 0], {
      properties: { kind: "sampling_point", elevation: elev },
    }),
  );
  const gridRes = await call<{
    cutVolume: number;
    fillVolume: number;
    volume: number;
    sampleCount: number;
  }>("compute_grid_surface_volume", {
    sample_point_ids: gridIds,
    cell_area: 10,
    base_elevation: 10,
  });
  assert.equal(gridRes.success, true);
  assert.equal(gridRes.data!.cutVolume, 100);
  assert.equal(gridRes.data!.fillVolume, 100);
  assert.equal(gridRes.data!.volume, 0);

  // Empty polygon (0 sample points) must NOT report fillVolume=10000
  const emptyPolyId = session.sceneGraph.createPolygon([100, 100, 110, 100, 110, 110, 100, 110], {
    properties: { closed: true },
  });
  const emptyRes = await call<{ cutVolume: number; fillVolume: number; sample_count: number }>(
    "compute_cut_fill_volume",
    {
      boundary_id: emptyPolyId,
      base_elevation: 100,
    },
  );
  assert.equal(emptyRes.success, false);
  assert.equal(emptyRes.data?.sample_count, 0);
  assert.equal(emptyRes.data?.fillVolume, 0);
  assert.equal(emptyRes.data?.cutVolume, 0);

  // Mixed cut/fill inside 10x10 polygon: z=20 and z=0 vs base=10 -> cut=500, fill=500, net=0
  const mixPolyId = session.sceneGraph.createPolygon([0, 0, 10, 0, 10, 10, 0, 10], {
    properties: { closed: true },
  });
  const pHigh = session.sceneGraph.createPoint([2, 2], { properties: { elevation: 20 } });
  const pLow = session.sceneGraph.createPoint([8, 8], { properties: { elevation: 0 } });
  const mixRes = await call<{ cutVolume: number; fillVolume: number; volume: number }>(
    "compute_cut_fill_volume",
    {
      boundary_id: mixPolyId,
      sample_point_ids: [pHigh, pLow],
      base_elevation: 10,
    },
  );
  assert.equal(mixRes.success, true);
  assert.equal(mixRes.data!.cutVolume, 500);
  assert.equal(mixRes.data!.fillVolume, 500);
  assert.equal(mixRes.data!.volume, 0);
});

test("HIGH-25 & MED-22: GeoJSON Multi* IDs, atomic conflict rollback, holes area, closed polyline, layer, skipped_ids", async () => {
  const { session, call } = createToolHarness();

  const multiGeoJson = JSON.stringify({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: "mp_feat",
        properties: { layer: "zones" },
        geometry: {
          type: "MultiPolygon",
          coordinates: [
            [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]],
            [[[20, 0], [30, 0], [30, 10], [20, 10], [20, 0]]],
          ],
        },
      },
      {
        type: "Feature",
        id: "mls_1",
        properties: { layer: "lines" },
        geometry: {
          type: "MultiLineString",
          coordinates: [
            [[0, 0], [5, 5]],
            [[10, 0], [15, 5], [20, 5]],
          ],
        },
      },
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "MultiPolygon",
          coordinates: [[[[40, 0], [50, 0], [50, 10], [40, 10], [40, 0]]]],
        },
      },
      {
        type: "Feature",
        properties: {},
        geometry: {
          type: "MultiPolygon",
          coordinates: [[[[60, 0], [70, 0], [70, 10], [60, 10], [60, 0]]]],
        },
      },
    ],
  });

  const imp = await call("import_geojson", { content: multiGeoJson });
  assert.equal(imp.success, true);
  assert.equal(imp.entity_ids?.length, 6);
  assert.ok(imp.entity_ids?.includes("mp_feat:1"));
  assert.ok(imp.entity_ids?.includes("mp_feat:2"));
  assert.ok(imp.entity_ids?.includes("mls_1:1"));
  assert.ok(imp.entity_ids?.includes("mls_1:2"));
  assert.equal(session.sceneGraph.getEntity("mp_feat:1")?.layer, "zones");

  // Atomic conflict check: second feature conflicts with existing "mp_feat:1" -> first must NOT remain
  const countBefore = session.sceneGraph.listEntities().length;
  const conflict = await call("import_geojson", {
    content: JSON.stringify({
      type: "FeatureCollection",
      features: [
        { type: "Feature", id: "should_not_leak", properties: {}, geometry: { type: "Point", coordinates: [1, 1] } },
        { type: "Feature", id: "mp_feat:1", properties: {}, geometry: { type: "Point", coordinates: [2, 2] } },
      ],
    }),
  });
  assert.equal(conflict.success, false);
  assert.equal(session.sceneGraph.listEntities().length, countBefore);
  assert.equal(session.sceneGraph.getEntity("should_not_leak"), undefined);

  // Polygon with hole: 100x100 outer minus 20x20 hole = 9600
  const holeImp = await call("import_geojson", {
    content: JSON.stringify({
      type: "Feature",
      id: "holed_poly",
      properties: { layer: "study_area" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]],
          [[40, 40], [60, 40], [60, 60], [40, 60], [40, 40]],
        ],
      },
    }),
  });
  assert.equal(holeImp.success, true);
  const areaRes = await call<{ total_area: number }>("measure_polygon_area_stats", {
    entity_ids: ["holed_poly"],
  });
  assert.equal(areaRes.success, true);
  assert.equal(areaRes.data!.total_area, 9600);

  // Export GeoJSON: closed polyline, holed polygon, unsupported circle -> skipped_ids
  session.sceneGraph.createLayer("closed_layer", {});
  const closedPl = session.sceneGraph.createPolyline([0, 0, 10, 0, 10, 10, 0, 10], {
    closed: true,
    layer: "closed_layer",
  });
  const circleId = session.sceneGraph.createCircle([5, 5, 3], { layer: "0" });
  const exp = await call<{ content: string; skipped_ids: string[] }>("export_geojson", {
    entity_ids: ["holed_poly", closedPl, circleId],
  });
  assert.equal(exp.success, true);
  assert.deepEqual(exp.entity_ids, ["holed_poly", closedPl]);
  assert.deepEqual(exp.data!.skipped_ids, [circleId]);
  const parsed = JSON.parse(exp.data!.content);
  assert.equal(parsed.features.length, 2);
  assert.equal(parsed.features[0].geometry.coordinates.length, 2); // outer + hole ring
  assert.equal(parsed.features[1].properties.closed, true);
  assert.equal(parsed.features[1].properties.layer, "closed_layer");
  assert.equal(parsed.features[1].geometry.coordinates.length, 5); // closed vertex appended
});

test("HIGH-26 & MED-23: CSV empty cells, multiline quoted fields, and atomic duplicate ID rollback", async () => {
  const { session, call } = createToolHarness();

  const csv = [
    "id,x,y,z,note",
    "EMPTY-XY,,,,no coords",
    "EMPTY-X,,50,10,missing x",
    "EMPTY-Z,10,20,,missing z",
    'ML1,30,40,12.5,"line1\nline2"',
  ].join("\n");

  const imp = await call<{ imported: number; skipped: number }>("import_csv_points", {
    content: csv,
    id_column: "id",
    x_column: "x",
    y_column: "y",
    z_column: "z",
  });
  assert.equal(imp.success, true);
  assert.equal(imp.data!.imported, 2);
  assert.equal(imp.data!.skipped, 2);
  assert.deepEqual(imp.entity_ids, ["EMPTY-Z", "ML1"]);

  const emptyZ = session.sceneGraph.getEntity("EMPTY-Z");
  assert.ok(emptyZ);
  assert.equal(emptyZ.properties?.elevation, undefined);

  const ml1 = session.sceneGraph.getEntity("ML1");
  assert.ok(ml1);
  assert.equal(ml1.properties?.elevation, 12.5);
  assert.equal(ml1.properties?.note, "line1\nline2");

  // Atomic rollback on duplicate ID inside CSV
  const countBefore = session.sceneGraph.listEntities().length;
  const dup = await call("import_csv_points", {
    content: "id,x,y\nNEW_OK,1,2\nNEW_OK,3,4",
    id_column: "id",
  });
  assert.equal(dup.success, false);
  assert.equal(session.sceneGraph.listEntities().length, countBefore);
  assert.equal(session.sceneGraph.getEntity("NEW_OK"), undefined);
});

test("HIGH-27 & LOW-09: Shapefile UTF-8 Chinese roundtrip, .cpg, real CRS .prj, lines filename, elevation & source='shapefile'", async () => {
  const { session, call } = createToolHarness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-fix-shp-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;

  try {
    await call("set_project_crs", { code: "EPSG:4527", name: "CGCS2000 Zone 39", units: "m" });
    const ptId = session.sceneGraph.createPoint([39500100, 4429500], {
      properties: { name: "北京点", elevation: 43.5 },
    });
    const lnId = session.sceneGraph.createPolyline([39500000, 4429000, 39500200, 4429200, 39500400, 4429400], {
      properties: { name: "剖面1" },
    });
    const polyId = session.sceneGraph.createPolygon(
      [39500000, 4429000, 39500500, 4429000, 39500500, 4429500, 39500000, 4429500],
      { properties: { name: "研究区" } },
    );

    const zipPath = path.join(dir, "export.zip");
    const exp = await call<{ zip_base64: string }>("export_shapefile", {
      entity_ids: [ptId, lnId, polyId],
      path: zipPath,
      include_content: true,
    });
    assert.equal(exp.success, true);

    const entries = parseStoreZip(Buffer.from(exp.data!.zip_base64, "base64"));
    // Verify polyline layer uses `lines.*` instead of `POLYLINE.*`
    assert.ok(entries.has("cad-mcp-shapefile/points.shp"));
    assert.ok(entries.has("cad-mcp-shapefile/lines.shp"));
    assert.ok(entries.has("cad-mcp-shapefile/polygons.shp"));
    assert.ok(entries.has("cad-mcp-shapefile/points.cpg"));
    assert.equal(entries.get("cad-mcp-shapefile/points.cpg")!.toString("utf8").trim(), "UTF-8");

    // Verify .prj matches EPSG:4527 (not hardcoded WGS84)
    const prjText = entries.get("cad-mcp-shapefile/points.prj")!.toString("utf8");
    assert.ok(prjText.includes("CGCS2000"), `Expected CGCS2000 in PRJ, got: ${prjText}`);
    assert.ok(prjText.includes("39500000"), `Expected False_Easting 39500000 in PRJ, got: ${prjText}`);

    // Extract to disk and re-import via import_shapefile
    for (const [entryName, content] of entries) {
      const outPath = path.join(dir, path.basename(entryName));
      await writeFile(outPath, content);
    }

    const h2 = createToolHarness();
    const impPts = await h2.call("import_shapefile", { shp_path: path.join(dir, "points.shp") });
    const impLines = await h2.call("import_shapefile", { shp_path: path.join(dir, "lines.shp") });
    const impPolys = await h2.call("import_shapefile", { shp_path: path.join(dir, "polygons.shp") });

    assert.equal(impPts.success, true);
    assert.equal(impLines.success, true);
    assert.equal(impPolys.success, true);

    const pt = h2.session.sceneGraph.getEntity(impPts.entity_ids![0])!;
    const ln = h2.session.sceneGraph.getEntity(impLines.entity_ids![0])!;
    const pl = h2.session.sceneGraph.getEntity(impPolys.entity_ids![0])!;

    assert.equal(pt.properties?.name, "北京点");
    assert.equal(pt.properties?.elevation, 43.5);
    assert.equal(pt.properties?.source, "shapefile");
    assert.equal(ln.properties?.name, "剖面1");
    assert.equal(ln.properties?.source, "shapefile");
    assert.equal(pl.properties?.name, "研究区");
    assert.equal(pl.properties?.source, "shapefile");

    // Also verify external legacy DBF with truncated `elevatio` field maps back to `elevation`
    const legacyShape = await new Promise<{ shp: DataView; shx: DataView; dbf: DataView }>((resolve, reject) => {
      shpwrite.write([{ elevation: 88.5, label: "legacy" }], "POINT", [[10, 20]], (err: unknown, res: { shp: DataView; shx: DataView; dbf: DataView }) => {
        if (err) reject(err);
        else resolve(res);
      });
    });
    const legacyShp = path.join(dir, "legacy.shp");
    const legacyDbf = path.join(dir, "legacy.dbf");
    await writeFile(legacyShp, Buffer.from(legacyShape.shp.buffer));
    await writeFile(path.join(dir, "legacy.shx"), Buffer.from(legacyShape.shx.buffer));
    await writeFile(legacyDbf, Buffer.from(legacyShape.dbf.buffer));

    const legacyImp = await h2.call("import_shapefile", { shp_path: legacyShp, dbf_path: legacyDbf });
    assert.equal(legacyImp.success, true);
    const legacyPt = h2.session.sceneGraph.getEntity(legacyImp.entity_ids![0])!;
    assert.equal(legacyPt.properties?.elevation, 88.5);
    assert.equal(legacyPt.properties?.source, "shapefile");
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});


test("HIGH-29, MED-22, LOW-08 & LOW-09: section crossing baseline, unit:'m' volume, rect/circle boundaries, closed polygon perimeter, bowtie area+warning, kind protection, well validation", async () => {
  const { session, call } = createToolHarness();

  // 1. Section area crossing baseline: 20 -> 10 -> 0 over [0, 5, 10], baseline=10
  const profId = session.sceneGraph.createPolyline([0, 0, 10, 0]);
  const s1 = session.sceneGraph.createPoint([0, 0], { properties: { elevation: 20 } });
  const s2 = session.sceneGraph.createPoint([5, 0], { properties: { elevation: 10 } });
  const s3 = session.sceneGraph.createPoint([10, 0], { properties: { elevation: 0 } });
  const secRes = await call<{
    area: number;
    totalArea: number;
    cutArea: number;
    fillArea: number;
    signedArea: number;
  }>("compute_section_area", {
    profile_line_id: profId,
    sample_point_ids: [s1, s2, s3],
    baseline_elevation: 10,
  });
  assert.equal(secRes.success, true);
  assert.equal(secRes.data!.totalArea, 50);
  assert.equal(secRes.data!.area, 50);
  assert.equal(secRes.data!.cutArea, 25);
  assert.equal(secRes.data!.fillArea, 25);
  assert.equal(secRes.data!.signedArea, 0);

  // Direct crossing without midpoint sample: (0, z=20) -> (10, z=0), baseline=10
  const directSec = await call<{ totalArea: number; cutArea: number; fillArea: number }>(
    "compute_section_area",
    {
      profile_line_id: profId,
      sample_point_ids: [s1, s3],
      baseline_elevation: 10,
    },
  );
  assert.equal(directSec.success, true);
  assert.equal(directSec.data!.cutArea, 25);
  assert.equal(directSec.data!.fillArea, 25);
  assert.equal(directSec.data!.totalArea, 50);

  // 2. unit:"m" consistency: 10m x 10m boundary + elevation 15 vs base 10 -> area=100 m^2, cutVolume=500 m^3
  const mPoly = await call("create_boundary_polygon", {
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ],
    unit: "m",
    name: "StudyM",
  });
  const mPt = await call("create_sampling_point", {
    x: 5,
    y: 5,
    elevation: 15,
    unit: "m",
    attributes: { kind: "hacked_kind", ph: 7.2 },
  });
  assert.equal(mPoly.success, true);
  assert.equal(mPt.success, true);

  // Verify `kind` protection (LOW-08)
  const spList = await call("list_entities_by_domain_kind", { kind: "sampling_point" });
  assert.ok(spList.entity_ids?.includes(mPt.entity_ids![0]));

  const mVol = await call<{
    area: number;
    cutVolume: number;
    fillVolume: number;
    unit: string;
    volume_unit: string;
  }>("compute_cut_fill_volume", {
    boundary_id: mPoly.entity_ids![0],
    sample_point_ids: [mPt.entity_ids![0]],
    base_elevation: 10,
  });
  assert.equal(mVol.success, true);
  assert.equal(mVol.data!.area, 100);
  assert.equal(mVol.data!.cutVolume, 500);
  assert.equal(mVol.data!.fillVolume, 0);
  assert.equal(mVol.data!.unit, "m");
  assert.equal(mVol.data!.volume_unit, "m^3");

  // 3. rectangle and circle boundaries in compute_cut_fill_volume (MED-22)
  const rectId = session.sceneGraph.createRectangle([200, 200, 10, 20]);
  const rPt = session.sceneGraph.createPoint([205, 210], { properties: { elevation: 14 } });
  const rectVol = await call<{ area: number; cutVolume: number }>("compute_cut_fill_volume", {
    boundary_id: rectId,
    sample_point_ids: [rPt],
    base_elevation: 10,
  });
  assert.equal(rectVol.success, true);
  assert.equal(rectVol.data!.area, 200);
  assert.equal(rectVol.data!.cutVolume, 800);

  const circId = session.sceneGraph.createCircle([300, 300, 10]);
  const cPt = session.sceneGraph.createPoint([303, 304], { properties: { elevation: 12 } });
  const circVol = await call<{ area: number; cutVolume: number }>("compute_cut_fill_volume", {
    boundary_id: circId,
    sample_point_ids: [cPt],
    base_elevation: 10,
  });
  assert.equal(circVol.success, true);
  assert.ok(Math.abs(circVol.data!.area - Math.PI * 100) < 1e-6);
  assert.ok(Math.abs(circVol.data!.cutVolume - Math.PI * 200) < 1e-6);

  // 4. measure_profile_length on polygon includes closing edge
  const sqPoly = session.sceneGraph.createPolygon([0, 0, 10, 0, 10, 10, 0, 10]);
  const perim = await call<{ length: number }>("measure_profile_length", {
    profile_line_id: sqPoly,
  });
  assert.equal(perim.success, true);
  assert.equal(perim.data!.length, 40);

  // 5. Self-intersecting bowtie polygon area = 50 + warning
  const bowtie = session.sceneGraph.createPolygon([0, 0, 10, 10, 10, 0, 0, 10]);
  const bowtieRes = await call<{ total_area: number; warnings: string[] }>(
    "measure_polygon_area_stats",
    { entity_ids: [bowtie] },
  );
  assert.equal(bowtieRes.success, true);
  assert.ok(Math.abs(bowtieRes.data!.total_area - 50) < 1e-6);
  assert.ok(bowtieRes.data!.warnings.length >= 1);

  // 6. create_monitoring_well depth & screen validation (LOW-08)
  const negDepth = await call("create_monitoring_well", { x: 0, y: 0, depth: -5 });
  assert.equal(negDepth.success, false);

  const invertedScreen = await call("create_monitoring_well", {
    x: 0,
    y: 0,
    depth: 50,
    screen_from: 30,
    screen_to: 10,
  });
  assert.equal(invertedScreen.success, false);

  const screenExceedsDepth = await call("create_monitoring_well", {
    x: 0,
    y: 0,
    depth: 20,
    screen_from: 10,
    screen_to: 25,
  });
  assert.equal(screenExceedsDepth.success, false);

  const validWell = await call("create_monitoring_well", {
    x: 0,
    y: 0,
    depth: 50,
    screen_from: 10,
    screen_to: 30,
    attributes: { kind: "hacked" },
  });
  assert.equal(validWell.success, true);
  assert.equal(session.sceneGraph.getEntity(validWell.entity_ids![0])?.properties?.kind, "monitoring_well");
});

test("HIGH-30 (Raster): render_raster_layer_png excludes GDAL_NODATA from stretch and renders NoData as transparent", async () => {
  const { call } = createToolHarness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-dem-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    const values: number[] = [];
    // 8 NoData pixels (-9999) + 56 valid elevation pixels spanning 100..200
    for (let i = 0; i < 64; i++) {
      if (i < 8) {
        values.push(-9999);
      } else {
        values.push(100 + ((i - 8) / 55) * 100);
      }
    }
    const tiffPath = path.join(dir, "dem_nodata.tif");
    await writeFile(tiffPath, buildFloat32DemGeoTiff(8, 8, values, "-9999"));

    const res = await call<{
      png_base64: string;
      no_data: number | null;
      nodata_pixel_count: number;
    }>("render_raster_layer_png", { path: tiffPath });
    assert.equal(res.success, true);
    assert.equal(res.data!.no_data, -9999);
    assert.equal(res.data!.nodata_pixel_count, 8);

    const pngBuf = Buffer.from(res.data!.png_base64, "base64");
    const decoded = await sharp(pngBuf)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    let transparentCount = 0;
    let minValid = 255;
    let maxValid = 0;
    for (let i = 0; i < decoded.info.width * decoded.info.height; i++) {
      const r = decoded.data[i * 4];
      const a = decoded.data[i * 4 + 3];
      if (a === 0) {
        transparentCount++;
      } else {
        assert.equal(a, 255);
        if (r < minValid) minValid = r;
        if (r > maxValid) maxValid = r;
      }
    }
    assert.equal(transparentCount, 8);
    assert.equal(minValid, 0, `Expected full stretch min=0, got ${minValid}`);
    assert.equal(maxValid, 255, `Expected full stretch max=255, got ${maxValid}`);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("GeoTIFF previews accept bounded dimensions and preserve aspect ratio", async () => {
  const { call } = createToolHarness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-raster-preview-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    const tiffPath = path.join(dir, "preview.tif");
    await writeFile(tiffPath, buildFloat32DemGeoTiff(8, 4, Array.from({ length: 32 }, (_, i) => i), "-9999"));

    const thumbnail = await call<{ width: number; height: number }>("render_raster_layer_png", {
      path: tiffPath, max_width: 4, max_height: 4,
    });
    assert.equal(thumbnail.success, true);
    assert.equal(thumbnail.data?.width, 4);
    assert.equal(thumbnail.data?.height, 2);

    const fullSize = await call<{ width: number; height: number }>("render_raster_layer_png", {
      path: tiffPath, max_width: MAX_PREVIEW_DIMENSION, max_height: MAX_PREVIEW_DIMENSION,
    });
    assert.equal(fullSize.success, true);
    assert.equal(fullSize.data?.width, 8);
    assert.equal(fullSize.data?.height, 4);

    const rejected = await call("render_raster_layer_png", { path: tiffPath, max_width: MAX_PREVIEW_DIMENSION + 1 });
    assert.equal(rejected.success, false);
    assert.match(rejected.error ?? "", /maximum dimension/i);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("CRS registration accepts normalized EPSG numbers and qualified custom identifiers", async () => {
  const { call } = createToolHarness();
  const definition = "+proj=longlat +datum=WGS84 +no_defs";
  const epsg = await call<{ code: string }>("register_crs_definition", { code: " 999998 ", definition });
  assert.equal(epsg.success, true);
  assert.equal(epsg.data?.code, "EPSG:999998");

  const custom = await call<{ code: string }>("register_crs_definition", { code: "CUSTOM:REVIEW_GRID", definition });
  assert.equal(custom.success, true);
  assert.equal(custom.data?.code, "CUSTOM:REVIEW_GRID");
  const reprojected = await call("reproject_point", {
    from: "epsg:999998", to: "CUSTOM:REVIEW_GRID", point: { x: 30, y: 20 },
  });
  assert.equal(reprojected.success, true);

  const malformed = await call("register_crs_definition", { code: "EPSG:local-grid", definition });
  assert.equal(malformed.success, false);
  assert.match(malformed.error ?? "", /positive EPSG number or a qualified identifier/i);
});

test("restored raster paths require explicit reattachment before render by id", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-raster-approval-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    const tiffPath = path.join(dir, "restored.tif");
    await writeFile(
      tiffPath,
      buildFloat32DemGeoTiff(2, 2, [1, 2, 3, 4], "-9999"),
    );

    const source = new CadSession();
    const persistedLayer = source.rasterStore.attach({
      id: "persisted-raster",
      name: "restored.tif",
      path: tiffPath,
      width: 2,
      height: 2,
      samplesPerPixel: 1,
      bbox: { minX: 0, minY: 0, maxX: 2, maxY: 2 },
    });
    const { session, call } = createToolHarness();
    session.loadSnapshot(source.exportSnapshot());

    const blocked = await call("render_raster_layer_png", { id: persistedLayer.id });
    assert.equal(blocked.success, false);
    assert.match(blocked.error ?? "", /not approved.*Reattach/i);

    const attached = await call<{ id: string; path: string }>("attach_raster_layer", {
      id: persistedLayer.id,
      path: tiffPath,
    });
    assert.equal(attached.success, true);
    assert.equal(attached.data!.path, await realpath(tiffPath));

    const rendered = await call("render_raster_layer_png", { id: persistedLayer.id });
    assert.equal(rendered.success, true);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("GeoTIFF source budgets account for every strip and the full decoded window", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-tiff-budget-"));
  try {
    const file = path.join(dir, "three-strips.tif");
    const values = Array.from({ length: 20 }, (_, i) => i);
    await writeFile(file, buildFloat32DemGeoTiff(4, 5, values, "-9999", 2));
    await withGeoTiffImage(file, async (image, source) => {
      const limits = { encodedBytes: 80, decodedBytes: 160, blockReads: 3 };
      assert.deepEqual(await validateGeoTiffPreviewRead(image, source, limits), [0]);
      await assert.rejects(validateGeoTiffPreviewRead(image, source, { ...limits, encodedBytes: 79 }), /encoded source window/i);
      await assert.rejects(validateGeoTiffPreviewRead(image, source, { ...limits, decodedBytes: 159 }), /decoded source window/i);
      await assert.rejects(validateGeoTiffPreviewRead(image, source, { ...limits, blockReads: 2 }), /source block work/i);
      const raster = await image.readRasters({ samples: [0], interleave: false });
      assert.deepEqual(Array.from(raster[0] as Float32Array), values);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GeoTIFF source budgets include padded RGB tiles and share their encoded storage across bands", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-tiff-tiles-"));
  try {
    const file = path.join(dir, "rgb-tiles.tif");
    const width = 17;
    const height = 18;
    const tileSize = 16;
    const rgba = { r: 12, g: 34, b: 56 };
    await sharp({ create: { width, height, channels: 3, background: rgba } })
      .tiff({ compression: "none", tile: true, tileWidth: tileSize, tileHeight: tileSize })
      .toFile(file);
    await withGeoTiffImage(file, async (image, source) => {
      const tileBytes = 4 * tileSize * tileSize * 3;
      const limits = { encodedBytes: tileBytes, decodedBytes: tileBytes + width * height * 3, blockReads: 12 };
      assert.deepEqual(await validateGeoTiffPreviewRead(image, source, limits), [0, 1, 2]);
      await assert.rejects(validateGeoTiffPreviewRead(image, source, { ...limits, encodedBytes: tileBytes - 1 }), /encoded source window/i);
      await assert.rejects(validateGeoTiffPreviewRead(image, source, { ...limits, decodedBytes: limits.decodedBytes - 1 }), /decoded source window/i);
      const raster = await image.readRasters({ samples: [0, 1, 2], interleave: false });
      const lastPixel = width * height - 1;
      assert.deepEqual(raster.map((band) => band[lastPixel]), [rgba.r, rgba.g, rgba.b]);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Raster tools use scoped positional file reads and close their file handles", async () => {
  // 1. Source regression guard: do not fall back to reading the entire file.
  const rasterToolsSrc = await readFile(
    path.resolve(process.cwd(), "src/utils/geoTiffRead.ts"),
    "utf8",
  );
  assert.match(rasterToolsSrc, /GeoTIFF\.fromSource\(/, "GeoTIFF reads must use the bounded local source");
  assert.ok(rasterToolsSrc.includes(".close()"), "GeoTIFF file handles must be closed");
  assert.doesNotMatch(
    rasterToolsSrc,
    /\breadFile\b/,
    "GeoTIFF reads must use positional I/O",
  );
  assert.doesNotMatch(
    rasterToolsSrc,
    /\bfromArrayBuffer\b/,
    "GeoTIFF reads must use the local file-backed source",
  );

  // 2. Functional parity for import_geotiff_metadata, attach_raster_layer, render_raster_layer_png, and error paths
  const { call } = createToolHarness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-fromfile-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    const values: number[] = [];
    for (let i = 0; i < 64; i++) {
      values.push(i < 4 ? -9999 : 200 + i);
    }
    const tiffPath = path.join(dir, "scoped.tif");
    await writeFile(tiffPath, buildFloat32DemGeoTiff(8, 8, values, "-9999"));

    const meta = await call<{
      path: string;
      width: number;
      height: number;
      samplesPerPixel: number;
      bitsPerSample?: number;
      sampleFormat?: number;
      noData: number | null;
      bbox: { minX: number; minY: number; maxX: number; maxY: number };
    }>("import_geotiff_metadata", { path: tiffPath });
    assert.equal(meta.success, true);
    assert.equal(meta.data!.path, await realpath(tiffPath));
    assert.equal(meta.data!.width, 8);
    assert.equal(meta.data!.height, 8);
    assert.equal(meta.data!.samplesPerPixel, 1);
    assert.equal(meta.data!.noData, -9999);
    assert.deepEqual(meta.data!.bbox, { minX: 0, minY: 0, maxX: 8, maxY: 8 });

    const attached = await call<{
      id: string;
      path: string;
      width: number;
      height: number;
      samplesPerPixel: number;
    }>("attach_raster_layer", { path: tiffPath, name: "scoped_dem" });
    assert.equal(attached.success, true);
    assert.equal(attached.data!.path, await realpath(tiffPath));
    assert.equal(attached.data!.width, 8);
    assert.equal(attached.data!.height, 8);
    assert.equal(attached.data!.samplesPerPixel, 1);

    const rendered = await call<{
      png_base64: string;
      width: number;
      height: number;
      no_data: number | null;
      nodata_pixel_count: number;
    }>("render_raster_layer_png", { id: attached.data!.id });
    assert.equal(rendered.success, true);
    assert.equal(rendered.data!.width, 8);
    assert.equal(rendered.data!.height, 8);
    assert.equal(rendered.data!.no_data, -9999);
    assert.equal(rendered.data!.nodata_pixel_count, 4);

    const decoded = await sharp(Buffer.from(rendered.data!.png_base64, "base64"))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.equal(decoded.info.width, 8);
    assert.equal(decoded.info.height, 8);
    let transparent = 0;
    let minVal = 255;
    let maxVal = 0;
    for (let i = 0; i < 64; i++) {
      const r = decoded.data[i * 4];
      const a = decoded.data[i * 4 + 3];
      if (a === 0) {
        transparent++;
      } else {
        assert.equal(a, 255);
        if (r < minVal) minVal = r;
        if (r > maxVal) maxVal = r;
      }
    }
    assert.equal(transparent, 4);
    assert.equal(minVal, 0);
    assert.equal(maxVal, 255);

    // Preserved error messages for missing and non-regular paths
    const missingPath = path.join(dir, "does-not-exist.tif");
    const missingMeta = await call("import_geotiff_metadata", { path: missingPath });
    assert.equal(missingMeta.success, false);
    assert.match(missingMeta.error ?? "", /File not found:/);

    const dirAttach = await call("attach_raster_layer", { path: dir });
    assert.equal(dirAttach.success, false);
    assert.match(dirAttach.error ?? "", /not a regular file/i);

    // 3. Repeated calls must not leak open file descriptors
    const countOpenFds = async (): Promise<number | null> => {
      try {
        return (await readdir("/proc/self/fd")).length;
      } catch {
        return null;
      }
    };

    // Warm up once before measuring baseline open FDs
    await call("import_geotiff_metadata", { path: tiffPath });
    await call("render_raster_layer_png", { path: tiffPath, max_width: 4, max_height: 4 });
    const fdsBefore = await countOpenFds();

    const iterations = 40;
    for (let i = 0; i < iterations; i++) {
      const m = await call("import_geotiff_metadata", { path: tiffPath });
      assert.equal(m.success, true);
      const r = await call("render_raster_layer_png", { path: tiffPath, max_width: 4, max_height: 4 });
      assert.equal(r.success, true);
    }

    const fdsAfter = await countOpenFds();
    if (fdsBefore !== null && fdsAfter !== null) {
      assert.ok(
        fdsAfter - fdsBefore < 10,
        `Expected no file descriptor leak across ${iterations * 2} GeoTIFF opens (before=${fdsBefore}, after=${fdsAfter})`,
      );
    }
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("HIGH-30, CRIT-12, CRIT-14, CRIT-17, MED-23, MED-24: map drawing layouts, templates, atomic annotations, coordinate grid, Chinese SVG & PDF batch export", async () => {
  const { session, call } = createToolHarness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-map-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;

  try {
    await call("set_map_extent", { minX: 1000, minY: 500, maxX: 1100, maxY: 600 });
    session.sceneGraph.createLayer("study", {});
    session.sceneGraph.createLayer("remote", {});
    session.sceneGraph.createPolygon([1010, 510, 1090, 510, 1090, 590, 1010, 590], {
      layer: "study",
    });
    // Out-of-extent entity in a different area
    session.sceneGraph.createPolygon([2000, 2000, 2100, 2000, 2100, 2100, 2000, 2100], {
      layer: "remote",
    });

    // create_map_layout returns latest drawing with views populated (M8)
    const layout1 = await call<{ drawing: { id: string; views: unknown[]; sheetSize: string } }>(
      "create_map_layout",
      { name: "研究区分布图", sheet_size: "A3" },
    );
    assert.equal(layout1.success, true);
    assert.equal(layout1.data!.drawing.views.length, 1);
    const d1 = layout1.data!.drawing.id;

    // apply_thesis_template: rejects path traversal (CRIT-17)
    const traversal = await call("apply_thesis_template", {
      drawing_id: d1,
      template_name: "../../package.json",
    });
    assert.equal(traversal.success, false);

    // apply_thesis_template: auto-appends .json and syncs sheetSize (M5)
    const applied = await call<{ drawing: { sheetSize: string; template: string } }>(
      "apply_thesis_template",
      {
        drawing_id: d1,
        template_name: "thesis-a4-figure",
        title: "图1 研究区",
      },
    );
    assert.equal(applied.success, true);
    assert.equal(applied.data!.drawing.sheetSize, "A4");
    assert.equal(applied.data!.drawing.template, "thesis-a4-figure.json");

    // Atomic pre-validation for nonexistent drawing_id leaves zero orphan entities (M3)
    const countBeforeInvalid = session.sceneGraph.listEntities().length;
    const badArrow = await call("add_north_arrow", {
      drawing_id: "nonexistent-drawing",
      position: { x: 1080, y: 580 },
    });
    assert.equal(badArrow.success, false);
    assert.equal(session.sceneGraph.listEntities().length, countBeforeInvalid);

    // Add valid annotations to d1
    const arrow = await call("add_north_arrow", { drawing_id: d1, position: { x: 1085, y: 580 }, size: 8 });
    const bar = await call("add_scale_bar", {
      drawing_id: d1,
      position: { x: 1010, y: 505 },
      segment_length: 10,
      segments: 4,
      label: "40 km",
    });
    const legend = await call("add_legend", {
      drawing_id: d1,
      position: { x: 1070, y: 530 },
      title: "图例",
      items: ["采样点", "研究区"],
    });
    assert.equal(arrow.success, true);
    assert.equal(bar.success, true);
    assert.equal(legend.success, true);

    // Reversed extent in add_coordinate_grid is normalized and generates lines + tick labels (M9)
    const grid = await call<{ count: number; line_count: number; label_count: number }>(
      "add_coordinate_grid",
      {
        drawing_id: d1,
        extent: { minX: 1100, minY: 600, maxX: 1000, maxY: 500 },
        spacing: 50,
      },
    );
    assert.equal(grid.success, true);
    assert.equal(grid.data!.line_count, 6); // 3 x-lines + 3 y-lines
    assert.equal(grid.data!.label_count, 6);

    // Excessive grid line count is rejected cleanly without orphans
    const beforeHugeGrid = session.sceneGraph.listEntities().length;
    const hugeGrid = await call("add_coordinate_grid", {
      drawing_id: d1,
      extent: { minX: 0, minY: 0, maxX: 100000, maxY: 100000 },
      spacing: 1,
    });
    assert.equal(hugeGrid.success, false);
    assert.equal(session.sceneGraph.listEntities().length, beforeHugeGrid);

    // Create two more drawings with Chinese name & XML special chars
    await call("set_map_extent", { minX: 1950, minY: 1950, maxX: 2150, maxY: 2150 });
    const layout2 = await call<{ drawing: { id: string } }>("create_map_layout", {
      name: "剖面示意图",
      sheet_size: "A3",
    });
    const d2 = layout2.data!.drawing.id;
    await call("add_legend", {
      drawing_id: d2,
      position: { x: 2050, y: 2050 },
      title: "Drawing2Only",
      items: ["OnlyInD2"],
    });

    const layout3 = await call<{ drawing: { id: string } }>("create_map_layout", {
      name: "Map A & B <Test>",
      sheet_size: "A3",
    });
    const d3 = layout3.data!.drawing.id;

    // Batch SVG export: 3 distinct non-colliding files, XML-escaped summary inside viewBox, per-drawing filtering
    const svgOut = await call<{ files: string[]; count: number }>("batch_generate_svg", {
      drawing_ids: [d1, d2, d3],
      output_dir: dir,
    });
    assert.equal(svgOut.success, true);
    assert.equal(svgOut.data!.count, 3);
    assert.equal(new Set(svgOut.data!.files).size, 3);
    assert.ok(path.basename(svgOut.data!.files[0]).includes("研究区分布图"));
    assert.ok(path.basename(svgOut.data!.files[1]).includes("剖面示意图"));

    const svg1 = await readFile(svgOut.data!.files[0], "utf8");
    const svg3 = await readFile(svgOut.data!.files[2], "utf8");
    // Per-drawing filter: d1 must NOT include d2's legend text
    assert.ok(!svg1.includes("Drawing2Only"), "Drawing 1 SVG should not contain Drawing 2's annotations");
    // Summary positioned inside viewBox (not hardcoded x="4" y="12")
    const vb = /viewBox="([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)"/.exec(svg1);
    assert.ok(vb, "SVG must have viewBox");
    const ox = Number(vb[1]);
    const oy = Number(vb[2]);
    const summaryText = /<text x="([+-]?[\d.eE+-]+)" y="([+-]?[\d.eE+-]+)"[^>]*>Drawing:/.exec(svg1);
    assert.ok(summaryText, "SVG must include summary text");
    assert.ok(Number(summaryText[1]) >= ox, "Summary x must be inside viewBox");
    assert.ok(Number(summaryText[2]) >= oy, "Summary y must be inside viewBox");
    // XML escaping for & and <
    assert.ok(svg3.includes("Map A &amp; B &lt;Test&gt;"));

    // Batch PDF export: 3 distinct non-colliding valid PDFs with accurate xref/startxref
    const pdfOut = await call<{ files: string[]; count: number }>("batch_generate_pdf", {
      drawing_ids: [d1, d2, d3],
      output_dir: dir,
    });
    assert.equal(pdfOut.success, true);
    assert.equal(pdfOut.data!.count, 3);
    assert.equal(new Set(pdfOut.data!.files).size, 3);

    for (const pdfFile of pdfOut.data!.files) {
      const pdfBuf = await readFile(pdfFile);
      const pdfLatin1 = pdfBuf.toString("latin1");
      assert.ok(pdfLatin1.startsWith("%PDF-1.4"), "PDF must start with %PDF-1.4");
      assert.ok(pdfLatin1.includes("/Im1 Do"), "PDF must embed rendered graphic XObject");
      const startxrefMatch = /startxref\s+(\d+)\s+%%EOF/.exec(pdfLatin1);
      assert.ok(startxrefMatch, "PDF must contain startxref");
      const declaredXrefOffset = Number(startxrefMatch[1]);
      assert.equal(
        pdfBuf.subarray(declaredXrefOffset, declaredXrefOffset + 4).toString("ascii"),
        "xref",
        "startxref offset must point exactly to xref keyword",
      );
    }
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("batch_generate_svg and batch_generate_pdf preserve order, deduplicate filenames, and produce valid outputs", async () => {
  const { session, call } = createToolHarness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-batch-order-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;

  try {
    session.sceneGraph.createLine([0, 0, 100, 100]);
    const layoutA = await call<{ drawing: { id: string } }>("create_map_layout", {
      name: "Duplicate Sheet",
      sheet_size: "A3",
    });
    const layoutB = await call<{ drawing: { id: string } }>("create_map_layout", {
      name: "Duplicate Sheet",
      sheet_size: "A4",
    });
    const layoutC = await call<{ drawing: { id: string } }>("create_map_layout", {
      name: "Duplicate Sheet",
      sheet_size: "A4",
    });
    const dA = layoutA.data!.drawing.id;
    const dB = layoutB.data!.drawing.id;
    const dC = layoutC.data!.drawing.id;

    await call("add_legend", {
      drawing_id: dA,
      position: { x: 10, y: 10 },
      title: "LegendAlpha",
      items: ["AlphaItem"],
    });
    await call("add_legend", {
      drawing_id: dB,
      position: { x: 20, y: 20 },
      title: "LegendBeta",
      items: ["BetaItem"],
    });
    await call("add_legend", {
      drawing_id: dC,
      position: { x: 30, y: 30 },
      title: "LegendGamma",
      items: ["GammaItem"],
    });

    // Duplicate drawing_ids must be rejected upfront for both batch_generate_svg and batch_generate_pdf
    for (const toolName of ["batch_generate_svg", "batch_generate_pdf"] as const) {
      const dupRes = await call(toolName, {
        drawing_ids: [dA, dB, dA],
        output_dir: dir,
      });
      assert.equal(dupRes.success, false, `${toolName} must reject duplicate drawing_ids`);
      assert.match(dupRes.error ?? "", /duplicate drawing_ids/i);
    }

    const requestedIds = [dA, dB, dC];
    const svgOut = await call<{ files: string[]; count: number }>("batch_generate_svg", {
      drawing_ids: requestedIds,
      output_dir: dir,
    });
    assert.equal(svgOut.success, true);
    assert.equal(svgOut.data!.count, 3);
    assert.equal(svgOut.data!.files.length, 3);
    assert.equal(new Set(svgOut.data!.files).size, 3);

    // Verify deterministic order matching requestedIds ([dA, dB, dC])
    const svgBasenames = svgOut.data!.files.map((f) => path.basename(f));
    assert.ok(svgBasenames[0].startsWith(`Duplicate_Sheet_1_${dA.slice(0, 8)}`));
    assert.ok(svgBasenames[1].startsWith(`Duplicate_Sheet_2_${dB.slice(0, 8)}`));
    assert.ok(svgBasenames[2].startsWith(`Duplicate_Sheet_3_${dC.slice(0, 8)}`));

    const [svg0, svg1, svg2] = await Promise.all(svgOut.data!.files.map((f) => readFile(f, "utf8")));
    assert.ok(svg0.includes("LegendAlpha") && !svg0.includes("LegendBeta") && !svg0.includes("LegendGamma"));
    assert.ok(svg1.includes("LegendBeta") && !svg1.includes("LegendAlpha") && !svg1.includes("LegendGamma"));
    assert.ok(svg2.includes("LegendGamma") && !svg2.includes("LegendAlpha") && !svg2.includes("LegendBeta"));

    const pdfOut = await call<{ files: string[]; count: number }>("batch_generate_pdf", {
      drawing_ids: requestedIds,
      output_dir: dir,
    });
    assert.equal(pdfOut.success, true);
    assert.equal(pdfOut.data!.count, 3);
    assert.equal(pdfOut.data!.files.length, 3);
    assert.equal(new Set(pdfOut.data!.files).size, 3);

    const pdfBasenames = pdfOut.data!.files.map((f) => path.basename(f));
    assert.ok(pdfBasenames[0].startsWith(`Duplicate_Sheet_1_${dA.slice(0, 8)}`));
    assert.ok(pdfBasenames[1].startsWith(`Duplicate_Sheet_2_${dB.slice(0, 8)}`));
    assert.ok(pdfBasenames[2].startsWith(`Duplicate_Sheet_3_${dC.slice(0, 8)}`));

    for (const pdfFile of pdfOut.data!.files) {
      const pdfBuf = await readFile(pdfFile);
      const pdfLatin1 = pdfBuf.toString("latin1");
      assert.ok(pdfLatin1.startsWith("%PDF-1.4"), "PDF must start with %PDF-1.4");
      assert.ok(pdfLatin1.includes("/Im1 Do"), "PDF must embed rendered graphic XObject");
      const startxrefMatch = /startxref\s+(\d+)\s+%%EOF/.exec(pdfLatin1);
      assert.ok(startxrefMatch, "PDF must contain startxref");
      const declaredXrefOffset = Number(startxrefMatch[1]);
      assert.equal(
        pdfBuf.subarray(declaredXrefOffset, declaredXrefOffset + 4).toString("ascii"),
        "xref",
        "startxref offset must point exactly to xref keyword",
      );
    }
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("batch_generate_pdf runs with bounded concurrency and stops claiming jobs on failure", async () => {
  const { session, call } = createToolHarness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-batch-conc-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  const missingDir = path.join(dir, "should-not-be-created");
  const failDir = path.join(dir, "fail-out");
  const pdfDir = path.join(dir, "pdf-out");

  try {
    session.sceneGraph.createLine([0, 0, 50, 50]);
    const drawingIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const layout = await call<{ drawing: { id: string } }>("create_map_layout", {
        name: `Sheet ${i + 1}`,
        sheet_size: "A4",
      });
      drawingIds.push(layout.data!.drawing.id);
    }

    const origRenderSvg = session.renderer.renderSvg.bind(session.renderer);

    // 1. Missing drawing ID fails upfront before mkdir or any render starts
    let missingRenderCalls = 0;
    session.renderer.renderSvg = (...args) => {
      missingRenderCalls++;
      return origRenderSvg(...args);
    };
    const missingRes = await call("batch_generate_pdf", {
      drawing_ids: [drawingIds[0], "missing-drawing-id"],
      output_dir: missingDir,
    });
    assert.equal(missingRes.success, false);
    assert.equal(missingRenderCalls, 0);
    assert.equal(existsSync(missingDir), false);

    // 2. Concurrent overlap: multiple workers begin rendering before the first PDF lands on disk
    let rendersBeforeFirstFile = 0;
    let totalRenderCalls = 0;
    session.renderer.renderSvg = (...args) => {
      totalRenderCalls++;
      if (readdirSync(pdfDir).length === 0) {
        rendersBeforeFirstFile++;
      }
      return origRenderSvg(...args);
    };

    const expectedWorkers = Math.min(drawingIds.length, Math.max(1, Math.min(os.availableParallelism(), 4)));
    const pdfRes = await call<{ files: string[]; count: number }>("batch_generate_pdf", {
      drawing_ids: drawingIds,
      output_dir: pdfDir,
    });
    assert.equal(pdfRes.success, true);
    assert.equal(pdfRes.data!.count, 6);
    assert.equal(totalRenderCalls, 6);
    if (expectedWorkers > 1) {
      assert.ok(
        rendersBeforeFirstFile >= 2,
        `Expected concurrent overlap (>=2 renders before first file written), got ${rendersBeforeFirstFile}`,
      );
    }
    assert.ok(
      rendersBeforeFirstFile <= 4,
      `Expected bounded concurrency (<=4 renders before first file written), got ${rendersBeforeFirstFile}`,
    );

    // 3. Worker failure stops claiming remaining jobs and propagates error
    let failRenderCalls = 0;
    session.renderer.renderSvg = (...args) => {
      failRenderCalls++;
      if (failRenderCalls === 1) {
        throw new Error("Simulated render failure");
      }
      return origRenderSvg(...args);
    };
    const failRes = await call("batch_generate_pdf", {
      drawing_ids: drawingIds,
      output_dir: failDir,
    });
    assert.equal(failRes.success, false);
    assert.ok(failRes.error?.includes("Simulated render failure"));
    assert.ok(
      failRenderCalls < drawingIds.length,
      `Expected workers to stop claiming jobs after failure, got ${failRenderCalls}/${drawingIds.length}`,
    );
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1-2: export_shapefile applies project georeference local_to_world transform matching transform_coords", async () => {
  const { session, call } = createToolHarness();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-p1-2-shp-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;

  try {
    await call("set_project_crs", {
      code: "EPSG:3857",
      origin: { x: 10000, y: 20000 },
    });
    await call("set_drawing_scale", { scale: 0.001 });

    // Confirm transform_coords baseline: (1000, 2000) -> (10001, 20002)
    const tx = await call<{ point: { x: number; y: number } }>("transform_coords", {
      point: { x: 1000, y: 2000 },
      direction: "local_to_world",
    });
    assert.equal(tx.success, true);
    assert.equal(tx.data!.point.x, 10001);
    assert.equal(tx.data!.point.y, 20002);

    const ptId = session.sceneGraph.createPoint([1000, 2000], {
      properties: { name: "local_pt" },
    });
    const lnId = session.sceneGraph.createLine([0, 0, 1000, 2000], {
      properties: { name: "local_line" },
    });
    const polyId = session.sceneGraph.createPolygon(
      [0, 0, 1000, 0, 1000, 2000, 0, 2000],
      {
        properties: {
          name: "local_poly",
          holes: [[200, 200, 800, 200, 800, 800, 200, 800]],
        },
      },
    );
    const rectId = session.sceneGraph.createRectangle([1000, 2000, 500, 1000], {
      properties: { name: "local_rect" },
    });

    const exp = await call<{ zip_base64: string }>("export_shapefile", {
      entity_ids: [ptId, lnId, polyId, rectId],
    });
    assert.equal(exp.success, true);

    // Original local entities in SceneGraph must remain untouched
    assert.deepEqual(session.sceneGraph.getEntity(ptId)?.coords, [1000, 2000]);
    assert.deepEqual(session.sceneGraph.getEntity(rectId)?.coords, [1000, 2000, 500, 1000]);

    const entries = parseStoreZip(Buffer.from(exp.data!.zip_base64, "base64"));
    const prjText = entries.get("cad-mcp-shapefile/points.prj")!.toString("utf8");
    assert.ok(prjText.includes("Mercator_Auxiliary_Sphere"), `Expected EPSG:3857 PRJ, got: ${prjText}`);

    for (const [entryName, content] of entries) {
      await writeFile(path.join(dir, path.basename(entryName)), content);
    }

    const h2 = createToolHarness();
    const impPts = await h2.call("import_shapefile", { shp_path: path.join(dir, "points.shp") });
    const impLines = await h2.call("import_shapefile", { shp_path: path.join(dir, "lines.shp") });
    const impPolys = await h2.call("import_shapefile", { shp_path: path.join(dir, "polygons.shp") });
    assert.equal(impPts.success, true);
    assert.equal(impLines.success, true);
    assert.equal(impPolys.success, true);

    const exportedPt = h2.session.sceneGraph.getEntity(impPts.entity_ids![0])!;
    assert.ok(Math.abs(exportedPt.coords[0] - 10001) < 1e-9, `Expected x=10001, got ${exportedPt.coords[0]}`);
    assert.ok(Math.abs(exportedPt.coords[1] - 20002) < 1e-9, `Expected y=20002, got ${exportedPt.coords[1]}`);

    const exportedLine = h2.session.sceneGraph.getEntity(impLines.entity_ids![0])!;
    assert.deepEqual(
      exportedLine.coords.map((v) => Number(v.toFixed(6))),
      [10000, 20000, 10001, 20002],
    );

    const exportedPolys = impPolys.entity_ids!.map((id) => h2.session.sceneGraph.getEntity(id)!);
    const polyOut = exportedPolys.find((e) => e.properties?.name === "local_poly")!;
    const rectOut = exportedPolys.find((e) => e.properties?.name === "local_rect")!;
    assert.ok(polyOut, "Expected exported polygon");
    assert.ok(rectOut, "Expected exported rectangle polygon");

    // Polygon outer ring bbox: [10000..10001, 20000..20002], hole bbox: [10000.2..10000.8, 20000.2..20000.8]
    const xs = polyOut.coords.filter((_, i) => i % 2 === 0);
    const ys = polyOut.coords.filter((_, i) => i % 2 === 1);
    assert.ok(Math.abs(Math.min(...xs) - 10000) < 1e-9);
    assert.ok(Math.abs(Math.max(...xs) - 10001) < 1e-9);
    assert.ok(Math.abs(Math.min(...ys) - 20000) < 1e-9);
    assert.ok(Math.abs(Math.max(...ys) - 20002) < 1e-9);
    const holes = polyOut.properties?.holes as number[][];
    assert.equal(holes.length, 1);
    const hxs = holes[0].filter((_, i) => i % 2 === 0);
    const hys = holes[0].filter((_, i) => i % 2 === 1);
    assert.ok(Math.abs(Math.min(...hxs) - 10000.2) < 1e-9);
    assert.ok(Math.abs(Math.max(...hxs) - 10000.8) < 1e-9);
    assert.ok(Math.abs(Math.min(...hys) - 20000.2) < 1e-9);
    assert.ok(Math.abs(Math.max(...hys) - 20000.8) < 1e-9);

    // Rectangle [1000, 2000, 500, 1000] * 0.001 + (10000, 20000) -> [10001..10001.5, 20002..20003]
    const rxs = rectOut.coords.filter((_, i) => i % 2 === 0);
    const rys = rectOut.coords.filter((_, i) => i % 2 === 1);
    assert.ok(Math.abs(Math.min(...rxs) - 10001) < 1e-9);
    assert.ok(Math.abs(Math.max(...rxs) - 10001.5) < 1e-9);
    assert.ok(Math.abs(Math.min(...rys) - 20002) < 1e-9);
    assert.ok(Math.abs(Math.max(...rys) - 20003) < 1e-9);
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("P2-7: buildEsriWktForCrs and export_shapefile preserve accurate datums and reject unrepresentable CRSes", async () => {
  const { session, call } = createToolHarness();
  const ptId = session.sceneGraph.createPoint([-75.0, 40.0], { properties: { name: "pt" } });

  // 1. EPSG:4269 (NAD83) must emit NAD83 / GRS_1980, NEVER CGCS2000 or WGS_1984
  await call("set_project_crs", { code: "EPSG:4269" });
  const exp4269 = await call<{ zip_base64: string }>("export_shapefile", { entity_ids: [ptId] });
  assert.equal(exp4269.success, true);
  const prj4269 = parseStoreZip(Buffer.from(exp4269.data!.zip_base64, "base64"))
    .get("cad-mcp-shapefile/points.prj")!
    .toString("utf8");
  assert.ok(prj4269.includes("NAD83"), `Expected NAD83 in EPSG:4269 PRJ, got: ${prj4269}`);
  assert.ok(prj4269.includes("GRS_1980"), `Expected GRS_1980 in EPSG:4269 PRJ, got: ${prj4269}`);
  assert.ok(!prj4269.includes("CGCS2000"), `EPSG:4269 PRJ must not mention CGCS2000: ${prj4269}`);
  assert.ok(!prj4269.includes("WGS_1984"), `EPSG:4269 PRJ must not mention WGS_1984: ${prj4269}`);

  // 2. Standard NAD27 (EPSG:4267) and ETRS89 (EPSG:4258)
  const wkt4267 = buildEsriWktForCrs({ code: "EPSG:4267" });
  assert.ok(wkt4267.includes("NAD27") && wkt4267.includes("Clarke_1866"));
  assert.ok(!wkt4267.includes("CGCS2000") && !wkt4267.includes("WGS_1984"));

  const wkt4258 = buildEsriWktForCrs({ code: "EPSG:4258" });
  assert.ok(wkt4258.includes("ETRS89") && wkt4258.includes("GRS_1980"));
  assert.ok(!wkt4258.includes("CGCS2000") && !wkt4258.includes("WGS_1984"));

  // 3. Registered custom tmerc on Krasovsky 1940 ellipsoid must NOT hardcode WGS84 datum
  await call("register_crs_definition", {
    code: "CUSTOM:KRASS_TMERC",
    definition: "+proj=tmerc +lat_0=0 +lon_0=117 +k=1 +x_0=500000 +y_0=0 +ellps=krass +units=m +no_defs",
  });
  const wktKrass = buildEsriWktForCrs({ code: "CUSTOM:KRASS_TMERC", name: "Krass_TM_117E" });
  assert.ok(wktKrass.includes("Krasovsky_1940"), `Expected Krasovsky_1940, got: ${wktKrass}`);
  assert.ok(wktKrass.includes("6378245") && wktKrass.includes("298.3"));
  assert.ok(!wktKrass.includes("WGS_1984"), `Custom Krasovsky tmerc must not use WGS_1984: ${wktKrass}`);
  assert.ok(!wktKrass.includes("CGCS2000"), `Custom Krasovsky tmerc must not use CGCS2000: ${wktKrass}`);

  // 4. Registered custom UTM on NAD83 datum must NOT hardcode WGS84 datum
  await call("register_crs_definition", {
    code: "CUSTOM:NAD83_UTM18N",
    definition: "+proj=utm +zone=18 +datum=NAD83 +units=m +no_defs",
  });
  const wktUtmNad83 = buildEsriWktForCrs({ code: "CUSTOM:NAD83_UTM18N" });
  assert.ok(wktUtmNad83.includes("NAD83") && wktUtmNad83.includes("GRS_1980"));
  assert.ok(wktUtmNad83.includes('PARAMETER["Central_Meridian",-75]'));
  assert.ok(!wktUtmNad83.includes("WGS_1984"), `NAD83 UTM must not use WGS_1984: ${wktUtmNad83}`);

  // 5. Registered custom a/rf geographic CRS must NOT get mislabeled as WGS84 or CGCS2000
  await call("register_crs_definition", {
    code: "CUSTOM:XIAN80_GEOG",
    definition: "+proj=longlat +a=6378140 +rf=298.257 +no_defs",
  });
  const wktXian = buildEsriWktForCrs({ code: "CUSTOM:XIAN80_GEOG" });
  assert.ok(wktXian.includes("6378140") && wktXian.includes("298.257"));
  assert.ok(!wktXian.includes("WGS_1984") && !wktXian.includes("CGCS2000"), `Unexpected datum label: ${wktXian}`);

  // 6. Registered CRS lacking explicit datum/ellipsoid must throw (even after proj4 touches it)
  await call("register_crs_definition", {
    code: "CUSTOM:BARE_NO_DATUM",
    definition: "+proj=tmerc +lon_0=117 +x_0=500000 +y_0=0 +no_defs",
  });
  await call("reproject_point", {
    from: "EPSG:4326",
    to: "CUSTOM:BARE_NO_DATUM",
    point: { x: 117, y: 40 },
  });
  assert.throws(
    () => buildEsriWktForCrs({ code: "CUSTOM:BARE_NO_DATUM" }),
    /set_project_crs|crs\.wkt/i,
  );

  // 7. Unregistered CRS must fail explicitly instead of silently writing WGS84
  await call("set_project_crs", { code: "EPSG:999999" });
  const expUnknown = await call("export_shapefile", { entity_ids: [ptId] });
  assert.equal(expUnknown.success, false);
  assert.match(expUnknown.error ?? "", /EPSG:999999/);
  assert.match(expUnknown.error ?? "", /crs\.wkt|set_project_crs/i);

  // 8. Unsupported projection (geocentric EPSG:4479) must throw rather than silently writing WGS84
  assert.throws(
    () => buildEsriWktForCrs({ code: "EPSG:4479" }),
    /crs\.wkt|set_project_crs/i,
  );

  // 9. Explicit crs.wkt always works even for custom/unregistered CRS codes
  const customWkt =
    'GEOGCS["Custom_Local",DATUM["D_Custom",SPHEROID["Custom",6378140.0,298.257]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';
  await call("set_project_crs", { code: "EPSG:999999", wkt: customWkt });
  const expCustomWkt = await call<{ zip_base64: string }>("export_shapefile", { entity_ids: [ptId] });
  assert.equal(expCustomWkt.success, true);
  const prjCustom = parseStoreZip(Buffer.from(expCustomWkt.data!.zip_base64, "base64"))
    .get("cad-mcp-shapefile/points.prj")!
    .toString("utf8");
  assert.equal(prjCustom, customWkt);

  // 10. Undefined CRS maintains backward-compatible WGS84 default
  assert.ok(buildEsriWktForCrs(undefined).includes("GCS_WGS_1984"));
});

test("batch_generate_svg preserves literal $ replacement patterns without SVG amplification", async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-svg-dollar-")));
  const previousWorkspace = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    const { call } = createToolHarness();
    const repeatedBacktick = "$`".repeat(5);
    const layout1 = await call<{ drawing: { id: string } }>("create_map_layout", {
      name: repeatedBacktick,
      template: "tpl-$&-$$",
      sheet_size: "A3-$'-$$",
    });
    assert.equal(layout1.success, true);

    const layout2 = await call<{ drawing: { id: string } }>("create_map_layout", {
      name: "Map $` $& $' $$",
      template: "$`$&$'$$",
      sheet_size: "A4-$`-$$",
    });
    assert.equal(layout2.success, true);

    const svgOut = await call<{ files: string[]; count: number }>("batch_generate_svg", {
      drawing_ids: [layout1.data!.drawing.id, layout2.data!.drawing.id],
      output_dir: dir,
    });
    assert.equal(svgOut.success, true, svgOut.error);
    assert.equal(svgOut.data!.count, 2);

    const svg1 = await readFile(svgOut.data!.files[0], "utf8");
    assert.equal((svg1.match(/<svg\b/g) || []).length, 1, "SVG must not duplicate <svg> tags");
    assert.equal((svg1.match(/<\/svg>/g) || []).length, 1, "SVG must have exactly one closing </svg> tag");
    const text1 = /<text\b[^>]*>(Drawing:[\s\S]*?)<\/text>/.exec(svg1);
    assert.ok(text1, "SVG must contain a summary <text> element");
    assert.ok(text1[1].includes(`Drawing: ${repeatedBacktick}`), "Summary text must preserve repeated $`");
    assert.ok(text1[1].includes("Template: tpl-$&amp;-$$"), "Summary text must preserve $& and $$");
    assert.ok(text1[1].includes("Sheet: A3-$&apos;-$$"), "Summary text must preserve $' and $$");

    const svg2 = await readFile(svgOut.data!.files[1], "utf8");
    assert.equal((svg2.match(/<svg\b/g) || []).length, 1, "SVG must not duplicate <svg> tags");
    assert.equal((svg2.match(/<\/svg>/g) || []).length, 1, "SVG must have exactly one closing </svg> tag");
    const text2 = /<text\b[^>]*>(Drawing:[\s\S]*?)<\/text>/.exec(svg2);
    assert.ok(text2, "SVG must contain a summary <text> element");
    assert.ok(text2[1].includes("Drawing: Map $` $&amp; $&apos; $$"), "Summary text must preserve all $ patterns in name");
    assert.ok(text2[1].includes("Template: $`$&amp;$&apos;$$"), "Summary text must preserve all $ patterns in template");
    assert.ok(text2[1].includes("Sheet: A4-$`-$$"), "Summary text must preserve $ patterns in sheet_size");
  } finally {
    if (previousWorkspace === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = previousWorkspace;
    await rm(dir, { recursive: true, force: true });
  }
});

/** Build an uncompressed 3-band RGB GeoTIFF with PlanarConfiguration = 2 (separate planes). */
function buildPlanarSeparatedRgbGeoTiff(
  width: number,
  height: number,
  rowsPerStrip: number,
  options?: {
    omitOffsets?: boolean;
    omitByteCounts?: boolean;
    truncateOffsetsBy?: number;
    corruptOffset?: number;
  },
): Buffer {
  const stripsPerPlane = Math.ceil(height / rowsPerStrip);
  const totalStrips = stripsPerPlane * 3;
  const bitsPerSampleBytes = 3 * 2; // 3 SHORTs (8, 8, 8)
  const tagDefs: Array<{ tag: number; type: number; count: number; valueOrOffset: number }> = [];
  const ifdOffset = 8;

  // Determine tag count dynamically so we can test missing StripOffsets / StripByteCounts
  const hasOffsets = !options?.omitOffsets;
  const hasByteCounts = !options?.omitByteCounts;
  const tagCount = 8 + (hasOffsets ? 1 : 0) + (hasByteCounts ? 1 : 0);
  const ifdSize = 2 + tagCount * 12 + 4;
  const bpsOffset = ifdOffset + ifdSize;
  const offsetsCount = Math.max(0, totalStrips - (options?.truncateOffsetsBy ?? 0));
  const stripOffsetsOffset = bpsOffset + ((bitsPerSampleBytes + 3) & ~3);
  const stripCountsOffset = stripOffsetsOffset + totalStrips * 4;
  const dataOffset = stripCountsOffset + totalStrips * 4;
  const pixelBytes = width * height * 3;
  const buf = Buffer.alloc(dataOffset + pixelBytes, 0);

  buf.write("II", 0, "ascii");
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(ifdOffset, 4);

  tagDefs.push({ tag: 256, type: 4, count: 1, valueOrOffset: width });
  tagDefs.push({ tag: 257, type: 4, count: 1, valueOrOffset: height });
  tagDefs.push({ tag: 258, type: 3, count: 3, valueOrOffset: bpsOffset });
  tagDefs.push({ tag: 259, type: 3, count: 1, valueOrOffset: 1 }); // Compression = none
  tagDefs.push({ tag: 262, type: 3, count: 1, valueOrOffset: 2 }); // Photometric = RGB
  if (hasOffsets) {
    tagDefs.push({ tag: 273, type: 4, count: offsetsCount, valueOrOffset: stripOffsetsOffset });
  }
  tagDefs.push({ tag: 277, type: 3, count: 1, valueOrOffset: 3 }); // SamplesPerPixel = 3
  tagDefs.push({ tag: 278, type: 4, count: 1, valueOrOffset: rowsPerStrip });
  if (hasByteCounts) {
    tagDefs.push({ tag: 279, type: 4, count: totalStrips, valueOrOffset: stripCountsOffset });
  }
  tagDefs.push({ tag: 284, type: 3, count: 1, valueOrOffset: 2 }); // PlanarConfiguration = 2

  let pos = ifdOffset;
  buf.writeUInt16LE(tagDefs.length, pos);
  pos += 2;
  for (const t of tagDefs) {
    buf.writeUInt16LE(t.tag, pos);
    buf.writeUInt16LE(t.type, pos + 2);
    buf.writeUInt32LE(t.count, pos + 4);
    if (t.type === 3 && t.count === 1) {
      buf.writeUInt16LE(t.valueOrOffset, pos + 8);
    } else {
      buf.writeUInt32LE(t.valueOrOffset, pos + 8);
    }
    pos += 12;
  }
  buf.writeUInt32LE(0, pos);

  buf.writeUInt16LE(8, bpsOffset);
  buf.writeUInt16LE(8, bpsOffset + 2);
  buf.writeUInt16LE(8, bpsOffset + 4);

  let cursor = dataOffset;
  for (let plane = 0; plane < 3; plane++) {
    for (let s = 0; s < stripsPerPlane; s++) {
      const idx = plane * stripsPerPlane + s;
      const rows = Math.min(rowsPerStrip, height - s * rowsPerStrip);
      const byteCount = width * rows;
      const stripOff = options?.corruptOffset !== undefined && idx === totalStrips - 1
        ? options.corruptOffset
        : cursor;
      buf.writeUInt32LE(stripOff, stripOffsetsOffset + idx * 4);
      buf.writeUInt32LE(byteCount, stripCountsOffset + idx * 4);
      cursor += byteCount;
    }
  }
  return buf;
}

function createCountingBufferSource(buf: Buffer, maxBytes = 128 * 1024 * 1024) {
  let remainingBytes = maxBytes;
  let fetchSliceCalls = 0;
  const source = {
    fileSize: buf.byteLength,
    get remainingBytes() {
      return remainingBytes;
    },
    get fetchSliceCalls() {
      return fetchSliceCalls;
    },
    resetSliceCount() {
      fetchSliceCalls = 0;
    },
    async fetch(slices: Array<{ offset: number; length: number }>, signal?: AbortSignal) {
      return Promise.all(slices.map(async (slice) => (await source.fetchSlice(slice, signal)).data));
    },
    async fetchSlice({ offset, length }: { offset: number; length: number }, signal?: AbortSignal) {
      signal?.throwIfAborted();
      fetchSliceCalls++;
      const readable = Math.min(length, buf.byteLength - offset);
      remainingBytes -= readable;
      const slice = buf.subarray(offset, offset + readable);
      const copy = new Uint8Array(readable);
      copy.set(slice);
      return { offset, length: readable, data: copy.buffer };
    },
    async close() {},
  };
  return source;
}

test("validateGeoTiffPreviewRead bulk-loads strip/tile tag tables in <= 2 fetchSlice calls and validates planar/corrupt tables", async () => {
  // 1. Multi-strip GeoTIFF (64 strips, 1 row per strip): <= 2 fetchSlice calls during validation
  const stripBuf = buildFloat32DemGeoTiff(8, 64, Array.from({ length: 8 * 64 }, (_, i) => i), "-9999", 1);
  const stripSource = createCountingBufferSource(stripBuf);
  const stripTiff = await GeoTIFF.fromSource(stripSource);
  const stripImage = await stripTiff.getImage();
  stripSource.resetSliceCount();
  const stripSamples = await validateGeoTiffPreviewRead(stripImage, stripSource);
  assert.deepEqual(stripSamples, [0]);
  assert.ok(
    stripSource.fetchSliceCalls <= 2,
    `Expected <= 2 fetchSlice calls for 64-strip validation, got ${stripSource.fetchSliceCalls}`,
  );

  // 2. Multi-tile RGB GeoTIFF (64x64 with 16x16 tiles = 16 tiles): <= 2 fetchSlice calls during validation
  const dir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-tiff-bulk-"));
  try {
    const tiledPath = path.join(dir, "tiled-64.tif");
    await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 20, b: 30 } } })
      .tiff({ compression: "none", tile: true, tileWidth: 16, tileHeight: 16 })
      .toFile(tiledPath);
    const tiledBuf = await readFile(tiledPath);
    const tiledSource = createCountingBufferSource(tiledBuf);
    const tiledTiff = await GeoTIFF.fromSource(tiledSource);
    const tiledImage = await tiledTiff.getImage();
    tiledSource.resetSliceCount();
    const tiledSamples = await validateGeoTiffPreviewRead(tiledImage, tiledSource);
    assert.deepEqual(tiledSamples, [0, 1, 2]);
    assert.ok(
      tiledSource.fetchSliceCalls <= 2,
      `Expected <= 2 fetchSlice calls for 16-tile validation, got ${tiledSource.fetchSliceCalls}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 3. PlanarConfiguration = 2 (3 planes x 8 strips/plane = 24 strips): <= 2 fetchSlice calls + budget enforcement
  const planarBuf = buildPlanarSeparatedRgbGeoTiff(8, 16, 2);
  const planarSource = createCountingBufferSource(planarBuf);
  const planarTiff = await GeoTIFF.fromSource(planarSource);
  const planarImage = await planarTiff.getImage();
  assert.equal(planarImage.planarConfiguration, 2);
  planarSource.resetSliceCount();
  const totalPlanarBytes = 8 * 16 * 3;
  const planarLimits = { encodedBytes: totalPlanarBytes, decodedBytes: totalPlanarBytes * 4, blockReads: 64 };
  assert.deepEqual(await validateGeoTiffPreviewRead(planarImage, planarSource, planarLimits), [0, 1, 2]);
  assert.ok(
    planarSource.fetchSliceCalls <= 2,
    `Expected <= 2 fetchSlice calls for planar-separated validation, got ${planarSource.fetchSliceCalls}`,
  );
  await assert.rejects(
    validateGeoTiffPreviewRead(planarImage, planarSource, { ...planarLimits, encodedBytes: totalPlanarBytes - 1 }),
    /GeoTIFF preview exceeds the encoded source window limit\./,
  );
  // Rejection when remainingBytes < total encoded bytes
  await assert.rejects(
    validateGeoTiffPreviewRead(planarImage, { fileSize: planarBuf.byteLength, remainingBytes: totalPlanarBytes - 1 }, planarLimits),
    /GeoTIFF preview exceeds the encoded source window limit\./,
  );

  // 4. Missing StripByteCounts tag table (and missing StripOffsets table via loadValue)
  const missingBcBuf = buildPlanarSeparatedRgbGeoTiff(4, 4, 2, { omitByteCounts: true });
  const missingBcSource = createCountingBufferSource(missingBcBuf);
  const missingBcImg = await (await GeoTIFF.fromSource(missingBcSource)).getImage();
  await assert.rejects(
    validateGeoTiffPreviewRead(missingBcImg, missingBcSource),
    /Invalid GeoTIFF source block range\./,
  );
  const origLoadValue = planarImage.fileDirectory.loadValue.bind(planarImage.fileDirectory);
  planarImage.fileDirectory.loadValue = (async (tag: unknown) =>
    tag === "StripOffsets" ? undefined : origLoadValue(tag as never)) as typeof planarImage.fileDirectory.loadValue;
  try {
    await assert.rejects(
      validateGeoTiffPreviewRead(planarImage, planarSource, planarLimits),
      /Invalid GeoTIFF source block range\./,
    );
  } finally {
    planarImage.fileDirectory.loadValue = origLoadValue;
  }

  // 5. Truncated StripOffsets table
  const truncBuf = buildPlanarSeparatedRgbGeoTiff(4, 4, 2, { truncateOffsetsBy: 1 });
  const truncSource = createCountingBufferSource(truncBuf);
  const truncImg = await (await GeoTIFF.fromSource(truncSource)).getImage();
  await assert.rejects(
    validateGeoTiffPreviewRead(truncImg, truncSource),
    /Invalid GeoTIFF source block range\./,
  );

  // 6. Out-of-range block offset (offset + length > fileSize)
  const badOffBuf = buildPlanarSeparatedRgbGeoTiff(4, 4, 2, { corruptOffset: 999_999 });
  const badOffSource = createCountingBufferSource(badOffBuf);
  const badOffImg = await (await GeoTIFF.fromSource(badOffSource)).getImage();
  await assert.rejects(
    validateGeoTiffPreviewRead(badOffImg, badOffSource),
    /Invalid GeoTIFF source block range\./,
  );
});

test("encodeRasterBandsToRgba preserves byte-for-byte RGBA parity, edge cases, and multi-chunk yielding", async () => {
  // Reference implementation matching the original per-pixel NoData + closure stretch semantics
  const referenceEncode = (
    raster: ArrayLike<number>[],
    pixelCount: number,
    samplesPerPixel: number,
    noData: number | null,
  ) => {
    const isNoDataRef = (v: number) => {
      if (!Number.isFinite(v)) return true;
      if (noData === null || !Number.isFinite(noData)) return false;
      return Math.abs(v - noData) <= Math.max(1e-6, Math.abs(noData) * 1e-6);
    };
    const makeStretchRef = (band: ArrayLike<number>) => {
      let min = Infinity, max = -Infinity;
      for (let i = 0; i < pixelCount; i += 1) {
        const v = band[i];
        if (!isNoDataRef(v)) {
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
      if (!Number.isFinite(min) || !Number.isFinite(max)) return () => 0;
      if (max === min) {
        const c = min >= 0 && min <= 255 ? Math.round(min) : 128;
        return () => c;
      }
      const range = max - min;
      return (v: number) => Math.max(0, Math.min(255, Math.round(((v - min) / range) * 255)));
    };
    const rgba = new Uint8Array(pixelCount * 4);
    let noDataPixelCount = 0;
    const isRgb = Math.min(samplesPerPixel, 3) >= 3;
    const stretches = isRgb
      ? [makeStretchRef(raster[0]), makeStretchRef(raster[1]), makeStretchRef(raster[2])]
      : [makeStretchRef(raster[0])];
    for (let i = 0; i < pixelCount; i += 1) {
      if (isRgb) {
        const v0 = raster[0][i], v1 = raster[1][i], v2 = raster[2][i];
        const invalid = !Number.isFinite(v0) || !Number.isFinite(v1) || !Number.isFinite(v2) ||
          (noData !== null && isNoDataRef(v0) && isNoDataRef(v1) && isNoDataRef(v2));
        if (invalid) { noDataPixelCount += 1; continue; }
        const o = i * 4;
        rgba[o] = stretches[0](v0); rgba[o + 1] = stretches[1](v1); rgba[o + 2] = stretches[2](v2); rgba[o + 3] = 255;
      } else {
        const raw = raster[0][i];
        if (isNoDataRef(raw)) { noDataPixelCount += 1; continue; }
        const v = stretches[0](raw), o = i * 4;
        rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255;
      }
    }
    return { rgba, noDataPixelCount };
  };

  // 1. Single-band grayscale with NoData, tolerance boundary, and non-finite pixels
  const grayBand = new Float32Array([-9999, -9999.005, 10, 50, 90, NaN, Infinity, -Infinity]);
  const grayActual = await encodeRasterBandsToRgba([grayBand], grayBand.length, 1, -9999);
  const grayExpected = referenceEncode([grayBand], grayBand.length, 1, -9999);
  assert.deepEqual(grayActual.rgba, grayExpected.rgba);
  assert.equal(grayActual.noDataPixelCount, grayExpected.noDataPixelCount);
  assert.equal(grayActual.noDataPixelCount, 5); // -9999, -9999.005 (within tol ~0.01), NaN, +Inf, -Inf

  // 2. Three-band RGB with partial-band NoData, full NoData, and non-finite pixels
  const rgb0 = new Float32Array([-9999, -9999, 10, 50, 90, NaN, 30, 70]);
  const rgb1 = new Float32Array([-9999, 20, -9999, 60, 100, 40, Infinity, 80]);
  const rgb2 = new Float32Array([-9999, 30, 40, -9999, 110, 50, 60, -Infinity]);
  const rgbActual = await encodeRasterBandsToRgba([rgb0, rgb1, rgb2], rgb0.length, 3, -9999);
  const rgbExpected = referenceEncode([rgb0, rgb1, rgb2], rgb0.length, 3, -9999);
  assert.deepEqual(rgbActual.rgba, rgbExpected.rgba);
  assert.equal(rgbActual.noDataPixelCount, rgbExpected.noDataPixelCount);
  assert.equal(rgbActual.noDataPixelCount, 4); // idx 0 (all NoData), idx 5 (NaN), idx 6 (+Inf), idx 7 (-Inf)
  // Partial-band NoData pixels (idx 1, 2, 3) remain opaque while excluded from their own band's min-max
  assert.equal(rgbActual.rgba[1 * 4 + 3], 255);
  assert.equal(rgbActual.rgba[2 * 4 + 3], 255);
  assert.equal(rgbActual.rgba[3 * 4 + 3], 255);

  // 3. All-NoData single-band and RGB rasters
  const allNoData = new Float32Array([-9999, -9999, NaN, -9999]);
  const allNdGray = await encodeRasterBandsToRgba([allNoData], 4, 1, -9999);
  assert.equal(allNdGray.noDataPixelCount, 4);
  assert.ok(allNdGray.rgba.every((b) => b === 0));
  const allNdRgb = await encodeRasterBandsToRgba([allNoData, allNoData, allNoData], 4, 3, -9999);
  assert.equal(allNdRgb.noDataPixelCount, 4);
  assert.ok(allNdRgb.rgba.every((b) => b === 0));

  // 4. Constant-value bands: in-range [0..255] -> Math.round(min), out-of-range -> 128
  const constIn = new Float32Array([42.6, 42.6, -9999, 42.6]);
  const constOut = new Float32Array([1000, 1000, 1000, 1000]);
  const constNeg = new Float32Array([-5, -5, -5, -5]);
  const constRgb = await encodeRasterBandsToRgba([constIn, constOut, constNeg], 4, 3, -9999);
  const constExpected = referenceEncode([constIn, constOut, constNeg], 4, 3, -9999);
  assert.deepEqual(constRgb.rgba, constExpected.rgba);
  assert.equal(constRgb.rgba[0], 43);
  assert.equal(constRgb.rgba[1], 128);
  assert.equal(constRgb.rgba[2], 128);
  assert.equal(constRgb.rgba[3], 255);

  // 5. Null noData (only non-finite pixels are transparent)
  const nullNdBand = new Float32Array([0, 127.5, 255, NaN]);
  const nullNdRes = await encodeRasterBandsToRgba([nullNdBand], 4, 1, null);
  const nullNdExp = referenceEncode([nullNdBand], 4, 1, null);
  assert.deepEqual(nullNdRes.rgba, nullNdExp.rgba);
  assert.equal(nullNdRes.noDataPixelCount, 1);

  // 6. Multi-chunk RGB image (> PIXEL_YIELD_CHUNK) verifies exact RGBA parity and event-loop yielding
  const multiCount = PIXEL_YIELD_CHUNK + 137;
  const mb0 = new Float32Array(multiCount);
  const mb1 = new Float32Array(multiCount);
  const mb2 = new Float32Array(multiCount);
  for (let i = 0; i < multiCount; i += 1) {
    if (i % 997 === 0) {
      mb0[i] = -9999; mb1[i] = -9999; mb2[i] = -9999;
    } else if (i % 1511 === 0) {
      mb0[i] = -9999; mb1[i] = (i % 256) * 0.5; mb2[i] = (i % 128) * 1.25;
    } else {
      mb0[i] = (i * 0.013) % 500;
      mb1[i] = (i * 0.029) % 300 - 50;
      mb2[i] = (i * 0.041) % 1000;
    }
  }
  let yields = 0;
  const multiActual = await encodeRasterBandsToRgba([mb0, mb1, mb2], multiCount, 3, -9999, async () => {
    yields += 1;
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
  const multiExpected = referenceEncode([mb0, mb1, mb2], multiCount, 3, -9999);
  assert.equal(yields, 2, "Expected 1 yield during fused RGB bounds scan and 1 during RGBA packing");
  assert.equal(multiActual.noDataPixelCount, multiExpected.noDataPixelCount);
  assert.deepEqual(multiActual.rgba, multiExpected.rgba);
});
