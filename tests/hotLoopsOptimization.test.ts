import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SceneGraph } from "../src/core/SceneGraph.js";
import type { Entity, Entity2D } from "../src/core/types.js";
import {
  parseCsvPointsToEntities,
  parseCsvPointsWithStats,
  parseCsvRows,
} from "../src/parsers/CsvParser.js";
import { weldTriangleMesh, type TriangleMesh } from "../src/parsers/StlParser.js";
import { CadSession } from "../src/session/CadSession.js";
import { registerAdvanced2dTools } from "../src/tools/advanced2dTools.js";
import { registerGisIoTools } from "../src/tools/gisIoTools.js";
import { registerTerrainAnalysisTools } from "../src/tools/terrainAnalysisTools.js";
import { snapZero } from "../src/utils/common.js";
import {
  distance,
  evaluateBSpline,
  offsetPolylinePoints,
  sampleBSpline,
  segmentIntersection,
  splineArcLength,
  type Point2D,
} from "../src/utils/math2d.js";
import {
  getEntityPlanarArea,
  isSelfIntersectingPolygon,
  pointInPolygon,
  selectEntitiesInsidePolygon,
} from "../src/utils/terrainMath.js";

async function withMcpClient(
  register: (server: McpServer, session: CadSession) => void,
  fn: (client: Client, session: CadSession) => Promise<void>,
): Promise<void> {
  const session = new CadSession();
  const server = new McpServer({ name: "hot-loops-test", version: "1.0.0" });
  const client = new Client({ name: "hot-loops-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  register(server, session);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await fn(client, session);
  } finally {
    await client.close();
    await server.close();
  }
}

/** Reference unindexed mesh welder matching the original algorithm semantics. */
function referenceWeldTriangleMesh(mesh: TriangleMesh, tolerance = 1e-5): TriangleMesh {
  const pos = mesh.positions;
  const idx = mesh.indices;
  const vertCount = Math.floor(pos.length / 3);
  if (vertCount === 0 || idx.length < 3) return { positions: [], indices: [] };
  const tol = Math.max(tolerance, 1e-9);
  const tolSq = tol * tol;
  const weldedPos: number[] = [];
  const remap = new Int32Array(vertCount).fill(-1);
  for (let i = 0; i < vertCount; i++) {
    const rx = pos[i * 3], ry = pos[i * 3 + 1], rz = pos[i * 3 + 2];
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz)) continue;
    const x = snapZero(rx), y = snapZero(ry), z = snapZero(rz);
    let matched = -1;
    const wCount = weldedPos.length / 3;
    for (let c = 0; c < wCount; c++) {
      const dx = x - weldedPos[c * 3];
      const dy = y - weldedPos[c * 3 + 1];
      const dz = z - weldedPos[c * 3 + 2];
      if (dx * dx + dy * dy + dz * dz <= tolSq) {
        matched = c;
        break;
      }
    }
    if (matched !== -1) {
      remap[i] = matched;
    } else {
      remap[i] = wCount;
      weldedPos.push(x, y, z);
    }
  }
  const rawIndices: number[] = [];
  const seen = new Set<string>();
  const triCount = Math.floor(idx.length / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = idx[t * 3], i1 = idx[t * 3 + 1], i2 = idx[t * 3 + 2];
    if (i0 < 0 || i0 >= vertCount || i1 < 0 || i1 >= vertCount || i2 < 0 || i2 >= vertCount) continue;
    const a = remap[i0], b = remap[i1], c = remap[i2];
    if (a < 0 || b < 0 || c < 0 || a === b || b === c || a === c) continue;
    const ax = weldedPos[a * 3], ay = weldedPos[a * 3 + 1], az = weldedPos[a * 3 + 2];
    const abx = weldedPos[b * 3] - ax, aby = weldedPos[b * 3 + 1] - ay, abz = weldedPos[b * 3 + 2] - az;
    const acx = weldedPos[c * 3] - ax, acy = weldedPos[c * 3 + 1] - ay, acz = weldedPos[c * 3 + 2] - az;
    const cx = aby * acz - abz * acy, cy = abz * acx - abx * acz, cz = abx * acy - aby * acx;
    if (cx * cx + cy * cy + cz * cz <= 1e-24) continue;
    let k0: number, k1: number, k2: number;
    if (a < b && a < c) { k0 = a; k1 = b; k2 = c; }
    else if (b < a && b < c) { k0 = b; k1 = c; k2 = a; }
    else { k0 = c; k1 = a; k2 = b; }
    const key = `${k0}:${k1}:${k2}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rawIndices.push(a, b, c);
  }
  const compactMap = new Int32Array(weldedPos.length / 3).fill(-1);
  const finalPositions: number[] = [];
  const finalIndices: number[] = [];
  for (const oldIdx of rawIndices) {
    let newIdx = compactMap[oldIdx];
    if (newIdx === -1) {
      newIdx = finalPositions.length / 3;
      compactMap[oldIdx] = newIdx;
      finalPositions.push(weldedPos[oldIdx * 3], weldedPos[oldIdx * 3 + 1], weldedPos[oldIdx * 3 + 2]);
    }
    finalIndices.push(newIdx);
  }
  return { positions: finalPositions, indices: finalIndices };
}

/** Brute-force reference ray-casting point-in-ring check. */
function bruteForcePointInRing(px: number, py: number, coords: readonly number[], includeBoundary: boolean): boolean {
  const EPS = 1e-9;
  const n = coords.length >>> 1;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = coords[i * 2], ay = coords[i * 2 + 1];
    const bx = coords[j * 2], by = coords[j * 2 + 1];
    const dx = bx - ax, dy = by - ay;
    const cross = (py - ay) * dx - (px - ax) * dy;
    if (Math.abs(cross) <= EPS) {
      const dot = (px - ax) * dx + (py - ay) * dy;
      if (dot >= -EPS && dot <= dx * dx + dy * dy + EPS) return includeBoundary;
    }
    if ((ay > py) !== (by > py) && px < (dx * (py - ay)) / dy + ax) {
      inside = !inside;
    }
  }
  return inside;
}

/** Brute-force O(N^3) reference scanline area for self-intersecting polygons. */
function referenceScanlineArea(coords: readonly number[]): number {
  const EPS = 1e-9;
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i + 1 < coords.length; i += 2) pts.push({ x: coords[i], y: coords[i + 1] });
  const n = pts.length;
  const edges: Array<[{ x: number; y: number }, { x: number; y: number }]> = [];
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    edges.push([pts[i], pts[(i + 1) % n]]);
    xs.push(pts[i].x);
  }
  for (let i = 0; i < n; i++) {
    const [a, b] = edges[i];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const [c, d] = edges[j];
      const denom = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
      if (Math.abs(denom) <= EPS) continue;
      const t = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / denom;
      const u = ((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) / denom;
      if (t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS) {
        xs.push(a.x + t * (b.x - a.x));
      }
    }
  }
  xs.sort((a, b) => a - b);
  const uniqueXs: number[] = [];
  for (const x of xs) {
    if (uniqueXs.length === 0 || x - uniqueXs[uniqueXs.length - 1] > EPS) uniqueXs.push(x);
  }
  let area = 0;
  for (let i = 0; i + 1 < uniqueXs.length; i++) {
    const dx = uniqueXs[i + 1] - uniqueXs[i];
    if (dx <= EPS) continue;
    const xm = (uniqueXs[i] + uniqueXs[i + 1]) * 0.5;
    const ys: number[] = [];
    for (const [a, b] of edges) {
      if (Math.abs(b.x - a.x) <= EPS) continue;
      if (xm > Math.min(a.x, b.x) && xm < Math.max(a.x, b.x)) {
        ys.push(a.y + ((xm - a.x) / (b.x - a.x)) * (b.y - a.y));
      }
    }
    ys.sort((a, b) => a - b);
    for (let k = 0; k + 1 < ys.length; k += 2) area += (ys[k + 1] - ys[k]) * dx;
  }
  return area;
}

test("weldTriangleMesh matches reference on shared vertices, NaN/Infinity, degenerates, and cyclic duplicates", () => {
  const positions = [
    // Triangle 0: (0,0,0), (1,0,0), (0,1,0)
    -0, 0, 0,
    1, 0, 0,
    0, 1, 0,
    // Triangle 1: cyclic duplicate of Triangle 0 with slight jitter within tolerance
    1 + 1e-7, 0, 0,
    0, 1 - 1e-7, 0,
    1e-7, 0, 0,
    // Triangle 2: opposite winding of Triangle 0 (must be kept!)
    0, 0, 0,
    0, 1, 0,
    1, 0, 0,
    // Triangle 3: contains NaN / Infinity (must be dropped)
    NaN, 0, 0,
    1, 0, 0,
    0, Infinity, 0,
    // Triangle 4: collinear degenerate triangle (must be dropped)
    0, 0, 0,
    2, 0, 0,
    4, 0, 0,
    // Triangle 5: valid adjacent triangle sharing edge (1,0,0)-(0,1,0)
    1, 0, 0,
    1, 1, 0,
    0, 1, 0,
  ];
  const indices = [
    0, 1, 2,
    3, 4, 5,
    6, 7, 8,
    9, 10, 11,
    12, 13, 14,
    15, 16, 17,
    // Out-of-bounds index triangle (must be dropped)
    0, 1, 999,
  ];

  const actual = weldTriangleMesh({ positions, indices }, 1e-5);
  const expected = referenceWeldTriangleMesh({ positions, indices }, 1e-5);
  assert.deepEqual(actual, expected);
  // 3 unique valid triangles: tri 0, tri 2 (reversed winding), tri 5
  assert.equal(actual.indices.length, 9);
  // 4 unique compacted vertices: (0,0,0), (1,0,0), (0,1,0), (1,1,0)
  assert.equal(actual.positions.length, 12);
  // -0 normalized to +0 via snapZero
  assert.equal(Object.is(actual.positions[0], -0), false);
});

test("weldTriangleMesh keeps distinct triangles when neighboring cells share a hash bucket", () => {
  const positions = [
    -39.5, -48.5, -43.5,
    -40.5, -47.5, -44.5,
    -40, -48, -44,
    100, 100, 100,
    100, 103, 100,
  ];
  const indices = [0, 3, 4, 2, 3, 4];

  assert.deepEqual(weldTriangleMesh({ positions, indices }, 1), {
    positions: [...positions.slice(0, 3), ...positions.slice(9), ...positions.slice(3, 6)],
    indices: [0, 1, 2, 3, 1, 2],
  });
});

test("parseCsvPointsWithStats and parseCsvRows handle BOM, quoted commas, escaped quotes, CRLF, and invalid rows", () => {
  const csv = [
    "\ufeffid, x , y , z , note , kind",
    'SP-1, 10.5 , 20.25 , 100.5 , "Site ""A"", North" , soil',
    'SP-2,"30.0","40.0",  , "Multi, ""quoted"" field" , water',
    "SP-BAD,not-a-number,50.0,12,bad x,soil",
    "SP-EMPTY,,60.0,12,empty x,soil",
    "",
    "  ,70.5,80.5,bad-z,missing id,monitoring",
  ].join("\r\n") + "\r\n";

  const rows = parseCsvRows(csv);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].id, "SP-1");
  assert.equal(rows[0].note, 'Site "A", North');
  assert.equal(rows[1].note, 'Multi, "quoted" field');

  const res = parseCsvPointsWithStats(csv, {
    xColumn: "x",
    yColumn: "y",
    zColumn: "z",
    idColumn: "id",
  });
  assert.equal(res.totalRows, 5);
  assert.equal(res.skipped, 2);
  assert.equal(res.entities.length, 3);

  assert.equal(res.entities[0].id, "SP-1");
  assert.deepEqual(res.entities[0].coords, [10.5, 20.25]);
  assert.equal(res.entities[0].properties?.elevation, 100.5);
  assert.equal(res.entities[0].properties?.note, 'Site "A", North');
  assert.equal(res.entities[0].properties?.kind, "soil");

  assert.equal(res.entities[1].id, "SP-2");
  assert.deepEqual(res.entities[1].coords, [30, 40]);
  assert.equal(res.entities[1].properties?.elevation, undefined);
  assert.equal(res.entities[1].properties?.note, 'Multi, "quoted" field');

  assert.equal(res.entities[2].id, undefined);
  assert.deepEqual(res.entities[2].coords, [70.5, 80.5]);
  assert.equal(res.entities[2].properties?.elevation, undefined);
  assert.equal(res.entities[2].properties?.label, "");
  assert.equal(res.entities[2].properties?.kind, "monitoring");

  // Explicit kind option overrides CSV kind column
  const explicitKind = parseCsvPointsToEntities(csv, {
    xColumn: "x",
    yColumn: "y",
    idColumn: "id",
    kind: "well",
  });
  assert.equal(explicitKind[0].properties?.kind, "well");
});

test("parseCsvPointsWithStats supports shared columns and ignores empty optional column names", () => {
  const shared = parseCsvPointsWithStats('value\n002\n"003"', {
    xColumn: "value",
    yColumn: "value",
    zColumn: "value",
    idColumn: "value",
  });
  assert.equal(shared.skipped, 0);
  assert.deepEqual(shared.entities.map(({ id, coords, properties }) => ({
    id, coords, elevation: properties?.elevation, label: properties?.label,
  })), [
    { id: "002", coords: [2, 2], elevation: 2, label: "002" },
    { id: "003", coords: [3, 3], elevation: 3, label: "003" },
  ]);

  const [emptyOptionalNames] = parseCsvPointsToEntities("x,y,\n2,3,4", {
    zColumn: "",
    idColumn: "",
  });
  assert.equal(emptyOptionalNames.id, undefined);
  assert.deepEqual(emptyOptionalNames.properties, { kind: "sampling_point", source: "csv-points", "": "4" });
});

test("import_csv_points enforces duplicate IDs, locked layers, and SceneGraph.addEntities CoW snapshot isolation", async () => {
  await withMcpClient(registerGisIoTools, async (client, session) => {
    const csvOk = "\ufeffid,x,y,z,note\r\nP1,1,2,10,\"A, \"\"1\"\"\"\r\nP2,3,4,20,B\r\n";
    session.pushUndoCheckpoint();
    const okRes = await client.callTool({
      name: "import_csv_points",
      arguments: {
        content: csvOk,
        x_column: "x",
        y_column: "y",
        z_column: "z",
        id_column: "id",
        layer: "survey",
        unit: "m",
      },
    });
    assert.equal(okRes.isError, undefined);
    const okPayload = JSON.parse((okRes.content as Array<{ text: string }>)[0].text);
    assert.equal(okPayload.success, true);
    assert.deepEqual(okPayload.entity_ids, ["P1", "P2"]);
    assert.deepEqual(session.sceneGraph.getEntity("P1")?.coords, [1000, 2000]);
    assert.equal(session.sceneGraph.getEntity("P1")?.properties?.sourceUnit, "m");

    // Undo restores pre-import snapshot cleanly (verifies CoW isolation in addEntities)
    session.undo();
    assert.equal(session.sceneGraph.getEntityRef("P1"), undefined);
    session.redo();
    assert.ok(session.sceneGraph.getEntityRef("P1"));

    // Duplicate ID against existing SceneGraph entity fails atomically
    const dupExisting = await client.callTool({
      name: "import_csv_points",
      arguments: {
        content: "id,x,y\nP3,5,6\nP1,7,8\n",
        id_column: "id",
        layer: "survey",
      },
    });
    assert.equal(dupExisting.isError, true);
    assert.equal(session.sceneGraph.getEntityRef("P3"), undefined);

    // Duplicate ID within batch fails atomically
    const dupBatch = await client.callTool({
      name: "import_csv_points",
      arguments: {
        content: "id,x,y\nP4,5,6\nP4,7,8\n",
        id_column: "id",
        layer: "survey",
      },
    });
    assert.equal(dupBatch.isError, true);
    assert.equal(session.sceneGraph.getEntityRef("P4"), undefined);

    // Locked layer fails atomically
    session.sceneGraph.createLayer("locked_layer", { locked: true });
    const lockedRes = await client.callTool({
      name: "import_csv_points",
      arguments: {
        content: "id,x,y\nP5,5,6\n",
        id_column: "id",
        layer: "locked_layer",
      },
    });
    assert.equal(lockedRes.isError, true);
    assert.equal(session.sceneGraph.getEntityRef("P5"), undefined);
  });

  // Direct SceneGraph.addEntities isolation when takeOwnership is false (default)
  const sg = new SceneGraph();
  const input = { type: "point" as const, coords: [1, 2], properties: { tag: "orig" } };
  const [id] = sg.addEntities([input]);
  input.coords[0] = 999;
  (input.properties as Record<string, unknown>).tag = "mutated";
  assert.deepEqual(sg.getEntityRef(id)?.coords, [1, 2]);
  assert.equal(sg.getEntityRef(id)?.properties?.tag, "orig");
});

test("import_geojson isolates multipart entity properties and normalizes default millimetre coordinates", async () => {
  await withMcpClient(registerGisIoTools, async (client, session) => {
    const result = await client.callTool({
      name: "import_geojson",
      arguments: {
        content: JSON.stringify({
          type: "Feature",
          id: "sites",
          properties: { survey: { tag: "phase A" } },
          geometry: { type: "MultiPoint", coordinates: [[1, 2], ["3.25", "4.5"]] },
        }),
      },
    });
    assert.equal(result.isError, undefined);

    const first = session.sceneGraph.getEntityRef("sites:1");
    const second = session.sceneGraph.getEntityRef("sites:2");
    assert.deepEqual(first?.coords, [1, 2]);
    assert.deepEqual(second?.coords, [3.25, 4.5]);
    assert.deepEqual(first?.properties?.survey, { tag: "phase A" });
    assert.deepEqual(second?.properties?.survey, { tag: "phase A" });
    assert.notEqual(first?.properties?.survey, second?.properties?.survey);
  });
});

test("selectEntitiesInsidePolygon and pointInPolygon match brute-force on 32+ vertex rings, holes, and boundaries", () => {
  const outerCoords: number[] = [];
  const outerN = 128;
  for (let i = 0; i < outerN; i++) {
    const a = (i / outerN) * Math.PI * 2;
    const r = 100 + 20 * Math.sin(a * 5);
    outerCoords.push(200 + Math.cos(a) * r, 200 + Math.sin(a) * r);
  }
  const holeCoords: number[] = [];
  const holeN = 40;
  for (let i = 0; i < holeN; i++) {
    const a = (i / holeN) * Math.PI * 2;
    holeCoords.push(200 + Math.cos(a) * 30, 200 + Math.sin(a) * 30);
  }
  const poly: Entity2D = {
    id: "poly-yband",
    type: "polygon",
    coords: outerCoords,
    layer: "0",
    properties: { holes: [holeCoords] },
  };

  const candidates: Entity[] = [];
  // Deterministic grid + exact outer vertex + outer edge midpoint + hole vertex + hole edge midpoint + hole center
  for (let gx = 60; gx <= 340; gx += 14) {
    for (let gy = 60; gy <= 340; gy += 14) {
      candidates.push({ id: `g-${gx}-${gy}`, type: "point", coords: [gx, gy], layer: "0" });
    }
  }
  candidates.push(
    { id: "outer-v0", type: "point", coords: [outerCoords[0], outerCoords[1]], layer: "0" },
    {
      id: "outer-mid",
      type: "point",
      coords: [(outerCoords[0] + outerCoords[2]) * 0.5, (outerCoords[1] + outerCoords[3]) * 0.5],
      layer: "0",
    },
    { id: "hole-v0", type: "point", coords: [holeCoords[0], holeCoords[1]], layer: "0" },
    {
      id: "hole-mid",
      type: "point",
      coords: [(holeCoords[0] + holeCoords[2]) * 0.5, (holeCoords[1] + holeCoords[3]) * 0.5],
      layer: "0",
    },
    { id: "hole-center", type: "point", coords: [200, 200], layer: "0" },
  );

  const selected = selectEntitiesInsidePolygon(poly, candidates);
  const selectedIds = new Set(selected.map((e) => e.id));

  for (const pt of candidates) {
    const [px, py] = pt.coords;
    const expected =
      bruteForcePointInRing(px, py, outerCoords, true) &&
      !bruteForcePointInRing(px, py, holeCoords, false);
    assert.equal(selectedIds.has(pt.id), expected, `selectEntitiesInsidePolygon mismatch for ${pt.id}`);
    assert.equal(pointInPolygon({ x: px, y: py }, poly), expected, `pointInPolygon mismatch for ${pt.id}`);
  }
  assert.equal(selectedIds.has("outer-v0"), true);
  assert.equal(selectedIds.has("outer-mid"), true);
  assert.equal(selectedIds.has("hole-v0"), true);
  assert.equal(selectedIds.has("hole-mid"), true);
  assert.equal(selectedIds.has("hole-center"), false);
});

test("pointInPolygon preserves short-edge boundary tolerance across Y-bands", () => {
  const hole = [0, 0, 10, 0, 10, 4.99, 5, 4.99, 5, 5 - 2e-9, 10, 5 - 2e-9, 10, 10];
  for (let i = 24; i >= 1; i--) hole.push(i * 10 / 25, 10);
  hole.push(0, 10);

  const polygon: Entity2D = {
    id: "polygon-short-hole-edge",
    type: "polygon",
    coords: [-1, -1, 11, -1, 11, 11, -1, 11],
    layer: "0",
    properties: { holes: [hole] },
  };
  const point = { x: 5, y: 5 + 2e-9 };
  assert.equal(bruteForcePointInRing(point.x, point.y, hole, false), false);
  assert.equal(pointInPolygon(point, polygon), true);
});

test("getEntityPlanarArea and measure_polygon_area_stats match reference on simple, figure-8, and 200-vertex self-intersecting polygons", async () => {
  // 1. Figure-8 bowtie: two triangles of area 25 each => total 50
  const bowtie: Entity2D = {
    id: "bowtie",
    type: "polygon",
    coords: [0, 0, 10, 10, 10, 0, 0, 10],
    layer: "0",
  };
  assert.ok(Math.abs(getEntityPlanarArea(bowtie) - 50) < 1e-9);
  assert.ok(Math.abs(getEntityPlanarArea(bowtie, { selfIntersecting: true }) - 50) < 1e-9);

  const wideBowtie: Entity2D = {
    ...bowtie,
    coords: [0, 0, 1e200, 1e-200, 1e200, 0, 0, 1e-200],
  };
  assert.equal(getEntityPlanarArea(wideBowtie), 0.5);

  // 2. Multi-crossing 200-vertex self-intersecting polygon
  const self200Coords: number[] = [];
  for (let i = 0; i < 200; i++) {
    const x = i % 2 === 0 ? i * 2 : (200 - i) * 2;
    const y = Math.floor(i / 4) * 5 + (i % 4) * 2;
    self200Coords.push(x, y);
  }
  const self200: Entity2D = {
    id: "self-200",
    type: "polygon",
    coords: self200Coords,
    layer: "0",
  };
  const expectedArea200 = referenceScanlineArea(self200Coords);
  const actualArea200 = getEntityPlanarArea(self200);
  assert.ok(
    Math.abs(actualArea200 - expectedArea200) < 1e-6,
    `200-vertex self-intersecting area mismatch: actual=${actualArea200}, expected=${expectedArea200}`,
  );
  assert.equal(isSelfIntersectingPolygon(
    Array.from({ length: 200 }, (_, i) => ({ x: self200Coords[i * 2], y: self200Coords[i * 2 + 1] })),
  ), true);

  // 3. measure_polygon_area_stats MCP tool end-to-end
  await withMcpClient(registerTerrainAnalysisTools, async (client, session) => {
    const simpleId = session.sceneGraph.createPolygon([0, 0, 10, 0, 10, 10, 0, 10], {
      properties: { zone: "A" },
    });
    const bowtieId = session.sceneGraph.createPolygon(bowtie.coords, {
      properties: { zone: "B" },
    });
    const self200Id = session.sceneGraph.createPolygon(self200Coords, {
      properties: { zone: "B" },
    });

    const res = await client.callTool({
      name: "measure_polygon_area_stats",
      arguments: { entity_ids: [simpleId, bowtieId, self200Id], group_by: "zone" },
    });
    assert.equal(res.isError, undefined);
    const payload = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    assert.equal(payload.success, true);
    assert.equal(payload.data.rows.length, 3);
    assert.equal(payload.data.rows[0].area, 100);
    assert.equal(payload.data.rows[0].self_intersecting, undefined);
    assert.ok(Math.abs(payload.data.rows[1].area - 50) < 1e-9);
    assert.equal(payload.data.rows[1].self_intersecting, true);
    assert.ok(Math.abs(payload.data.rows[2].area - expectedArea200) < 1e-6);
    assert.equal(payload.data.rows[2].self_intersecting, true);
    assert.equal(payload.data.warnings.length, 2);
    assert.ok(Math.abs(payload.data.grouped.B - (50 + expectedArea200)) < 1e-6);
  });
});

function referenceEvaluateBSpline(controlPoints: readonly Point2D[], degree: number, t: number): Point2D {
  const n = controlPoints.length;
  if (n === 0) return { x: 0, y: 0 };
  if (n === 1) return { ...controlPoints[0] };
  const u = Math.max(0, Math.min(1, t));
  if (u <= 0) return { ...controlPoints[0] };
  if (u >= 1) return { ...controlPoints[n - 1] };
  const p = Math.max(1, Math.min(Math.floor(degree), n - 1));
  const m = n + p + 1;
  const interior = n - p;
  const knots = Array.from({ length: m }, (_, i) => (i <= p ? 0 : i >= m - 1 - p ? 1 : (i - p) / interior));
  let k = p;
  for (let i = p; i < n; i++) {
    if (u >= knots[i] && u < knots[i + 1]) { k = i; break; }
  }
  const d = Array.from({ length: p + 1 }, (_, j) => ({ ...controlPoints[k - p + j] }));
  for (let r = 1; r <= p; r++) {
    for (let j = p; j >= r; j--) {
      const denom = knots[j + 1 + k - r] - knots[j + k - p];
      const alpha = denom <= 1e-9 ? 0 : (u - knots[j + k - p]) / denom;
      d[j] = { x: (1 - alpha) * d[j - 1].x + alpha * d[j].x, y: (1 - alpha) * d[j - 1].y + alpha * d[j].y };
    }
  }
  return d[p];
}

function referenceHasProperSelfIntersection(pts: readonly Point2D[]): boolean {
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 2; j < pts.length; j++) {
      if (i === 0 && j === pts.length - 1) continue;
      const hit = segmentIntersection(pts[i], pts[(i + 1) % pts.length], pts[j], pts[(j + 1) % pts.length]);
      if (hit !== null && hit.t > 1e-7 && hit.t < 1 - 1e-7 && hit.u > 1e-7 && hit.u < 1 - 1e-7) {
        return true;
      }
    }
  }
  return false;
}

test("offsetPolylinePoints SAP self-intersection check matches brute-force on convex, concave, near-touching, and 2000-vertex polygons", () => {
  // 1. Simple square outward/inward offset matches exact expected coordinates
  const sq: Point2D[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }];
  const inward = offsetPolylinePoints(sq, 10, true);
  assert.equal(inward.length, 4);
  assert.ok(Math.abs(inward[0].x - 10) < 1e-12 && Math.abs(inward[0].y - 10) < 1e-12);
  assert.equal(referenceHasProperSelfIntersection(inward), false);

  // 2. Concave U-shape that self-intersects when offset too far inward
  const uShape: Point2D[] = [
    { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 70, y: 100 },
    { x: 70, y: 20 }, { x: 30, y: 20 }, { x: 30, y: 100 }, { x: 0, y: 100 },
  ];
  // Small inward offset succeeds
  const uSmall = offsetPolylinePoints(uShape, 5, true);
  assert.equal(uSmall.length, uShape.length);
  assert.equal(referenceHasProperSelfIntersection(uSmall), false);
  // Large outward offset causes inner channel walls to cross (self-intersection)
  assert.throws(
    () => offsetPolylinePoints(uShape, -25, true),
    /self-intersection|collapses/i,
  );

  // 3. 2,000-vertex regular polygon scales near O(N log N) and finishes quickly
  const n = 2000;
  const circlePoly: Point2D[] = Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    return { x: Math.cos(a) * 1000, y: Math.sin(a) * 1000 };
  });
  const t0 = performance.now();
  const offset2000 = offsetPolylinePoints(circlePoly, -5, true);
  const elapsedMs = performance.now() - t0;
  assert.equal(offset2000.length, n);
  assert.ok(elapsedMs < 150, `2000-vertex offset took too long (${elapsedMs.toFixed(2)}ms)`);
});

test("evaluateBSpline, sampleBSpline, and splineArcLength match reference within 1e-12 and run fast on 2000 control points", () => {
  const controlPts: Point2D[] = Array.from({ length: 64 }, (_, i) => ({
    x: i * 3.5 + Math.sin(i * 0.4) * 5,
    y: Math.cos(i * 0.25) * 20 + i * 0.5,
  }));

  for (const deg of [1, 2, 3, 5]) {
    for (const u of [0, 0.001, 0.137, 0.5, 0.789, 0.999, 1]) {
      const actual = evaluateBSpline(controlPts, deg, u);
      const expected = referenceEvaluateBSpline(controlPts, deg, u);
      assert.ok(Math.abs(actual.x - expected.x) < 1e-12, `x mismatch at deg=${deg}, u=${u}`);
      assert.ok(Math.abs(actual.y - expected.y) < 1e-12, `y mismatch at deg=${deg}, u=${u}`);
    }
    const sampled = sampleBSpline(controlPts, deg, 64);
    assert.equal(sampled.length, 65);
    let refLen = 0;
    for (let i = 0; i <= 64; i++) {
      const exp = referenceEvaluateBSpline(controlPts, deg, i / 64);
      assert.ok(Math.abs(sampled[i].x - exp.x) < 1e-12);
      assert.ok(Math.abs(sampled[i].y - exp.y) < 1e-12);
      if (i > 0) refLen += distance(sampled[i - 1], sampled[i]);
    }
    const fastLen = splineArcLength(controlPts, deg, 64);
    assert.ok(Math.abs(fastLen - refLen) < 1e-12, `arcLength mismatch: ${fastLen} vs ${refLen}`);
  }

  // 2,000-control-point scaling check
  const densePts: Point2D[] = Array.from({ length: 2000 }, (_, i) => ({
    x: i * 1.25,
    y: Math.sin(i * 0.05) * 50,
  }));
  const t0 = performance.now();
  const len2000 = splineArcLength(densePts, 3, 256);
  const elapsedMs = performance.now() - t0;
  assert.ok(len2000 > 2000, "spline arc length should exceed chord length");
  assert.ok(elapsedMs < 50, `2000-point splineArcLength took too long (${elapsedMs.toFixed(2)}ms)`);
});

test("trim with hoisted AABBs and extend with infinite-line rays produce exact hits across segments, circles, arcs, and dense polylines", async () => {
  await withMcpClient(registerAdvanced2dTools, async (client, session) => {
    // 1. Trim a line against a circle and an arc
    const lineId = session.sceneGraph.addEntity({ type: "line", coords: [0, 0, 100, 0], layer: "0" });
    const circleId = session.sceneGraph.addEntity({ type: "circle", coords: [50, 0, 10], layer: "0" });
    const trimLineRes = await client.callTool({
      name: "trim",
      arguments: { entity_id: lineId, cutting_entities: [circleId] },
    });
    const trimLinePayload = JSON.parse((trimLineRes.content as Array<{ text: string }>)[0].text);
    assert.equal(trimLinePayload.success, true);
    assert.ok(Math.abs(trimLinePayload.data.intersection.x - 60) < 1e-9);
    assert.ok(Math.abs(trimLinePayload.data.intersection.y - 0) < 1e-9);

    // 2. Extend a line along infinite ray to a distant boundary (must NOT be AABB-pruned!)
    const shortLineId = session.sceneGraph.addEntity({ type: "line", coords: [0, 0, 10, 0], layer: "0" });
    const farCutterId = session.sceneGraph.addEntity({ type: "line", coords: [500, -50, 500, 50], layer: "0" });
    const extendRes = await client.callTool({
      name: "extend",
      arguments: { entity_id: shortLineId, boundary_entities: [farCutterId] },
    });
    const extendPayload = JSON.parse((extendRes.content as Array<{ text: string }>)[0].text);
    assert.equal(extendPayload.success, true);
    assert.ok(Math.abs(extendPayload.data.intersection.x - 500) < 1e-9);
    assert.ok(Math.abs(extendPayload.data.intersection.y - 0) < 1e-9);

    // 3. Extend an open polyline along its ray to a distant circle
    const openPolyId = session.sceneGraph.addEntity({
      type: "polyline", coords: [0, 100, 10, 100, 20, 100], closed: false, layer: "0",
    });
    const farCircleId = session.sceneGraph.addEntity({ type: "circle", coords: [300, 100, 20], layer: "0" });
    const extPolyRes = await client.callTool({
      name: "extend",
      arguments: { entity_id: openPolyId, boundary_entities: [farCircleId] },
    });
    const extPolyPayload = JSON.parse((extPolyRes.content as Array<{ text: string }>)[0].text);
    assert.equal(extPolyPayload.success, true);
    assert.ok(Math.abs(extPolyPayload.data.intersection.x - 280) < 1e-9);

    // 4. Trim a 1,000-segment polyline against a 500-segment polygon cutter (hits near segment 0)
    const polyCoords: number[] = [];
    for (let i = 0; i <= 1000; i++) polyCoords.push(i * 10, 0);
    const densePolyId = session.sceneGraph.addEntity({
      type: "polyline", coords: polyCoords, closed: false, layer: "0",
    });
    const cutterCoords: number[] = [];
    for (let i = 0; i < 500; i++) {
      const a = (i / 500) * Math.PI * 2;
      cutterCoords.push(5 + Math.cos(a) * 3, Math.sin(a) * 3);
    }
    const denseCutterId = session.sceneGraph.addEntity({
      type: "polygon", coords: cutterCoords, layer: "0",
    });

    const t0 = performance.now();
    const denseTrimRes = await client.callTool({
      name: "trim",
      arguments: { entity_id: densePolyId, cutting_entities: [denseCutterId] },
    });
    const elapsedMs = performance.now() - t0;
    const denseTrimPayload = JSON.parse((denseTrimRes.content as Array<{ text: string }>)[0].text);
    assert.equal(denseTrimPayload.success, true);
    assert.ok(Math.abs(denseTrimPayload.data.intersection.x - 8) < 1e-3);
    assert.ok(elapsedMs < 100, `1000x500 polyline trim took too long (${elapsedMs.toFixed(2)}ms)`);
  });
});
