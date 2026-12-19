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
import {
  export3mfBuffer,
  exportGltfContent,
  exportObjContent,
  exportStlLikeContent,
  parseObjContent,
  parseStlLikeContent,
  weldTriangleMesh,
  type CadEntityLike,
  type TriangleMesh,
} from "../src/parsers/StlParser.js";
import { CadSession } from "../src/session/CadSession.js";
import { registerAdvanced2dTools } from "../src/tools/advanced2dTools.js";
import { registerGisIoTools } from "../src/tools/gisIoTools.js";
import { registerTerrainAnalysisTools } from "../src/tools/terrainAnalysisTools.js";
import { snapZero } from "../src/utils/common.js";
import {
  distance,
  dot,
  evaluateBSpline,
  lineIntersection,
  offsetPolylinePoints,
  offsetSegment,
  sampleBSpline,
  segmentIntersection,
  signedPolygonArea,
  splineArcLength,
  sub,
  type Line2D,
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

/** Brute-force O(N^2) reference for offsetPolylinePoints matching the original implementation. */
function referenceOffsetPolylinePoints(points: readonly Point2D[], distanceMm: number, closed: boolean): Point2D[] {
  const EPSILON = 1e-9;
  if (points.length < 2) throw new Error("At least two points are required");
  const segments: Line2D[] = [];
  const segCount = closed ? points.length : points.length - 1;
  for (let i = 0; i < segCount; i++) {
    const [start, end] = [points[i], points[(i + 1) % points.length]];
    if (distance(start, end) <= EPSILON) throw new Error("Offset does not support zero-length segments");
    segments.push(offsetSegment(start, end, distanceMm));
  }
  if (!closed) {
    const out: Point2D[] = [segments[0].a];
    for (let i = 1; i < segments.length; i++) out.push(lineIntersection(segments[i - 1], segments[i]) ?? segments[i].a);
    out.push(segments[segments.length - 1].b);
    return out;
  }
  const out = segments.map((cur, i) => lineIntersection(segments[(i - 1 + segments.length) % segments.length], cur) ?? cur.a);
  const [origArea, newArea] = [signedPolygonArea(points), signedPolygonArea(out)];
  if (Math.abs(origArea) > EPSILON && (Math.abs(newArea) <= EPSILON || newArea * origArea <= 0)) {
    throw new Error("Offset collapses or inverts closed polygon");
  }
  for (let i = 0; i < points.length; i++) {
    const origEdge = sub(points[(i + 1) % points.length], points[i]);
    const newEdge = sub(out[(i + 1) % out.length], out[i]);
    if (dot(origEdge, newEdge) <= EPSILON) throw new Error("Offset collapses or inverts closed polygon");
  }
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 2; j < out.length; j++) {
      if (i === 0 && j === out.length - 1) continue;
      const hit = segmentIntersection(out[i], out[(i + 1) % out.length], out[j], out[(j + 1) % out.length]);
      if (hit !== null && hit.t > 1e-7 && hit.t < 1 - 1e-7 && hit.u > 1e-7 && hit.u < 1 - 1e-7) {
        throw new Error("Offset causes closed polygon self-intersection");
      }
    }
  }
  return out;
}

/** Brute-force reference for evaluateBSpline matching the original O(N) knot array implementation. */
function referenceEvaluateBSpline(controlPoints: readonly Point2D[], degree: number, t: number): Point2D {
  const EPSILON = 1e-9;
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
      const alpha = denom <= EPSILON ? 0 : (u - knots[j + k - p]) / denom;
      d[j] = { x: (1 - alpha) * d[j - 1].x + alpha * d[j].x, y: (1 - alpha) * d[j - 1].y + alpha * d[j].y };
    }
  }
  return d[p];
}

function assertPointsClose(actual: readonly Point2D[], expected: readonly Point2D[], tol = 1e-12, label = "points"): void {
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
  for (let i = 0; i < actual.length; i++) {
    assert.ok(
      Math.abs(actual[i].x - expected[i].x) <= tol && Math.abs(actual[i].y - expected[i].y) <= tol,
      `${label}[${i}]: actual=(${actual[i].x},${actual[i].y}) expected=(${expected[i].x},${expected[i].y})`,
    );
  }
}

test("offsetPolylinePoints matches brute-force reference on convex, concave, collinear, near-touching, and self-intersecting polygons", () => {
  // 1. Convex & star polygons (inward and outward)
  const star: Point2D[] = [];
  for (let i = 0; i < 64; i++) {
    const a = (i / 64) * Math.PI * 2;
    const r = 100 + 15 * Math.sin(a * 5);
    star.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
  }
  assertPointsClose(offsetPolylinePoints(star, 4, true), referenceOffsetPolylinePoints(star, 4, true), 1e-12, "star-inward");
  assertPointsClose(offsetPolylinePoints(star, -4, true), referenceOffsetPolylinePoints(star, -4, true), 1e-12, "star-outward");

  // 2. Collinear edges on a closed polygon (subdivided rectangle)
  const collinearRect: Point2D[] = [
    { x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 },
    { x: 10, y: 5 }, { x: 10, y: 10 },
    { x: 5, y: 10 }, { x: 0, y: 10 },
    { x: 0, y: 5 },
  ];
  assertPointsClose(
    offsetPolylinePoints(collinearRect, 1, true),
    referenceOffsetPolylinePoints(collinearRect, 1, true),
    1e-12,
    "collinear-rect",
  );

  // 3. Near-touching / exact vertex-touching offset (must NOT falsely reject since no strict interior crossing)
  // Two lobes pinched to a narrow neck of width 2: exact miter distance to meet at (0,0) is 1 / hypot(1, 0.4)
  const pinched: Point2D[] = [
    { x: -10, y: -5 }, { x: 0, y: -1 }, { x: 10, y: -5 },
    { x: 10, y: 5 }, { x: 0, y: 1 }, { x: -10, y: 5 },
  ];
  const exactTouchDist = 1 / Math.hypot(1, 0.4);
  const refPinch = referenceOffsetPolylinePoints(pinched, exactTouchDist - 1e-6, true);
  const actPinch = offsetPolylinePoints(pinched, exactTouchDist - 1e-6, true);
  assertPointsClose(actPinch, refPinch, 1e-12, "near-touching");

  // Exact neck touch at offset distance where vertices touch (no strict interior crossing)
  let refThrew = false;
  let refExact: Point2D[] = [];
  try {
    refExact = referenceOffsetPolylinePoints(pinched, exactTouchDist, true);
  } catch {
    refThrew = true;
  }
  if (refThrew) {
    assert.throws(() => offsetPolylinePoints(pinched, exactTouchDist, true), /Offset/);
  } else {
    assertPointsClose(offsetPolylinePoints(pinched, exactTouchDist, true), refExact, 1e-12, "exact-touch");
  }

  // 4. Strict interior self-intersection (inward offset beyond neck width causes non-adjacent edges to cross)
  assert.throws(
    () => referenceOffsetPolylinePoints(pinched, 1.5, true),
    /Offset causes closed polygon self-intersection/,
  );
  assert.throws(
    () => offsetPolylinePoints(pinched, 1.5, true),
    /Offset causes closed polygon self-intersection/,
  );

  // 5. Open polyline equivalence
  const openPoly: Point2D[] = [
    { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 10, y: 15 },
  ];
  assertPointsClose(
    offsetPolylinePoints(openPoly, 2.5, false),
    referenceOffsetPolylinePoints(openPoly, 2.5, false),
    1e-12,
    "open-polyline",
  );
});

test("trim and extend match exact geometry across line, polyline, rectangle, circle, arc, and near-endpoint EPS cases", async () => {
  await withMcpClient(registerAdvanced2dTools, async (client, session) => {
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as Array<{ text: string }>)[0].text;
      return { isError: res.isError, payload: JSON.parse(text) };
    };

    // 1. Trim polyline against circle cutter:
    // Circle at (25,0) r=5 hits only at vertices x=20 (t=0) and x=30 (t=1), so no interior hit in (EPS, 1-EPS)
    const circleCutter = session.sceneGraph.addEntity({ type: "circle", coords: [25, 0, 5], layer: "0" });
    const poly1 = session.sceneGraph.addEntity({
      type: "polyline",
      coords: [0, 0, 10, 0, 20, 0, 30, 0, 40, 0],
      closed: false,
      layer: "0",
    });
    const r1 = await callTool("trim", { entity_id: poly1, cutting_entities: [circleCutter] });
    assert.equal(r1.payload.success, false);
    // With radius 4: hits at x=21 and x=29 on segment (20,0)-(30,0), last hit is (29,0)
    const circleCutter2 = session.sceneGraph.addEntity({ type: "circle", coords: [25, 0, 4], layer: "0" });
    const poly2 = session.sceneGraph.addEntity({
      type: "polyline",
      coords: [0, 0, 10, 0, 20, 0, 30, 0, 40, 0],
      closed: false,
      layer: "0",
    });
    const r2 = await callTool("trim", { entity_id: poly2, cutting_entities: [circleCutter2] });
    assert.equal(r2.isError, undefined);
    assert.equal(r2.payload.success, true);
    assert.ok(Math.abs(r2.payload.data.intersection.x - 29) <= 1e-12);
    assert.ok(Math.abs(r2.payload.data.intersection.y - 0) <= 1e-12);

    // 2. Trim polyline against arc cutter (only upper semicircle)
    const arcCutter = session.sceneGraph.addEntity({
      type: "arc",
      coords: [25, 0, 4, 0, Math.PI],
      layer: "0",
    });
    const polyArc = session.sceneGraph.addEntity({
      type: "polyline",
      coords: [0, 2, 20, 2, 30, 2, 50, 2],
      closed: false,
      layer: "0",
    });
    const rArc = await callTool("trim", { entity_id: polyArc, cutting_entities: [arcCutter] });
    assert.equal(rArc.payload.success, true);
    const expectedX = 25 + Math.sqrt(16 - 4);
    assert.ok(Math.abs(rArc.payload.data.intersection.x - expectedX) <= 1e-12);
    assert.ok(Math.abs(rArc.payload.data.intersection.y - 2) <= 1e-12);

    // 3. Trim rectangle against polygon cutter
    const rectId = session.sceneGraph.addEntity({ type: "rectangle", coords: [0, 0, 20, 10], layer: "0" });
    const cutterLine = session.sceneGraph.addEntity({ type: "line", coords: [-5, 4, 25, 4], layer: "0" });
    const rRect = await callTool("trim", { entity_id: rectId, cutting_entities: [cutterLine] });
    assert.equal(rRect.payload.success, true);
    // Rectangle vertices: (0,0)-(20,0)-(20,10)-(0,10)-(0,0). Last segment is (0,10)-(0,0), hit at (0,4).
    assert.ok(Math.abs(rRect.payload.data.intersection.x - 0) <= 1e-12);
    assert.ok(Math.abs(rRect.payload.data.intersection.y - 4) <= 1e-12);

    // 4. Near-endpoint u in [-EPS, 1 + EPS] padded AABB edge case:
    // Cutter segment ends at y = -5e-7 (so u = 1 + 5e-7 on a length-1 segment, inside u <= 1 + EPS = 1 + 1e-6)
    const nearCutter = session.sceneGraph.addEntity({ type: "line", coords: [5, -1, 5, -5e-7], layer: "0" });
    const targetLine = session.sceneGraph.addEntity({ type: "line", coords: [0, 0, 10, 0], layer: "0" });
    const rNear = await callTool("trim", { entity_id: targetLine, cutting_entities: [nearCutter] });
    assert.equal(rNear.payload.success, true, "Padded AABB must not miss u in [-EPS, 1 + EPS] hit");
    assert.ok(Math.abs(rNear.payload.data.intersection.x - 5) <= 1e-12);
    assert.ok(Math.abs(rNear.payload.data.intersection.y - 0) <= 1e-12);

    // 5. Extend line and open polyline toward distant boundaries (must NOT be finite-AABB pruned)
    const farBoundary = session.sceneGraph.addEntity({ type: "line", coords: [1000, -50, 1000, 50], layer: "0" });
    const shortLine = session.sceneGraph.addEntity({ type: "line", coords: [0, 0, 10, 0], layer: "0" });
    const rExtLine = await callTool("extend", { entity_id: shortLine, boundary_entities: [farBoundary] });
    assert.equal(rExtLine.payload.success, true);
    assert.ok(Math.abs(rExtLine.payload.data.intersection.x - 1000) <= 1e-12);
    assert.ok(Math.abs(rExtLine.payload.data.intersection.y - 0) <= 1e-12);

    const bwdBoundary = session.sceneGraph.addEntity({ type: "circle", coords: [-500, 0, 10], layer: "0" });
    const openPoly = session.sceneGraph.addEntity({
      type: "polyline",
      coords: [0, 0, 10, 0, 10, 5],
      closed: false,
      layer: "0",
    });
    const rExtPoly = await callTool("extend", { entity_id: openPoly, boundary_entities: [bwdBoundary] });
    assert.equal(rExtPoly.payload.success, true);
    // Forward segment (10,0)-(10,5) misses circle at (-500,0); backward segment (0,0)-(10,0) hits circle at (-490, 0)
    assert.ok(Math.abs(rExtPoly.payload.data.intersection.x - (-490)) <= 1e-12);
    assert.ok(Math.abs(rExtPoly.payload.data.intersection.y - 0) <= 1e-12);
  });
});

test("trim retains near-tangent hits on small circular cutters", async () => {
  await withMcpClient(registerAdvanced2dTools, async (client, session) => {
    const y = 0.0100011;
    const circle = session.sceneGraph.addEntity({ type: "circle", coords: [0, 0, 0.01], layer: "0" });
    const arc = session.sceneGraph.addEntity({ type: "arc", coords: [0, 0, 0.01, 0, Math.PI], layer: "0" });

    for (const cutter of [circle, arc]) {
      const target = session.sceneGraph.addEntity({ type: "line", coords: [-1, y, 1, y], layer: "0" });
      const res = await client.callTool({ name: "trim", arguments: { entity_id: target, cutting_entities: [cutter] } });
      const { success, data, error } = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      assert.equal(success, true, error);
      assertPointsClose([data.intersection], [{ x: 0, y }]);
    }
  });
});

test("fractional B-spline sample counts preserve the original parameter grid", () => {
  const pts = [{ x: 0, y: 0 }, { x: 8.5, y: 0 }];
  const count = 8.5;
  const expected = Array.from({ length: count + 1 }, (_, i) => referenceEvaluateBSpline(pts, 1, i / count));
  assertPointsClose(sampleBSpline(pts, 1, count), expected);
  assert.ok(Math.abs(splineArcLength(pts, 1, count) - 8) <= 1e-12);
});

test("fractional B-spline grids include an endpoint when the array length rounds up", () => {
  const points = [{ x: 0, y: 0 }, { x: 16, y: 0 }];
  const steps = 16 - 2 ** -49;
  const expected = Array.from({ length: steps + 1 }, (_, i) => referenceEvaluateBSpline(points, 1, i / steps));

  assert.equal(expected.length, 17);
  assertPointsClose(sampleBSpline(points, 1, steps), expected);
  assert.equal(splineArcLength(points, 1, steps), 16);
});

test("evaluateBSpline, sampleBSpline, and splineArcLength match brute-force reference within 1e-12", () => {
  const datasets: Array<{ name: string; pts: Point2D[]; degrees: number[] }> = [
    {
      name: "small-4",
      pts: [{ x: 0, y: 0 }, { x: 10, y: 20 }, { x: 30, y: -10 }, { x: 40, y: 5 }],
      degrees: [1, 2, 3],
    },
    {
      name: "medium-25",
      pts: Array.from({ length: 25 }, (_, i) => ({ x: i * 4.5, y: Math.sin(i * 0.4) * 30 + Math.cos(i * 0.17) * 10 })),
      degrees: [1, 2, 3, 4],
    },
    {
      name: "dense-200",
      pts: Array.from({ length: 200 }, (_, i) => ({ x: i * 2, y: Math.sin(i * 0.1) * 50 })),
      degrees: [3],
    },
  ];

  for (const ds of datasets) {
    for (const deg of ds.degrees) {
      const testTs = [-0.25, 0, 1e-12, 0.1, 0.25, 0.5, 1 / 3, 0.75, 1 - 1e-12, 1, 1.5];
      for (const t of testTs) {
        const act = evaluateBSpline(ds.pts, deg, t);
        const exp = referenceEvaluateBSpline(ds.pts, deg, t);
        assert.ok(
          Math.abs(act.x - exp.x) <= 1e-12 && Math.abs(act.y - exp.y) <= 1e-12,
          `evaluateBSpline mismatch on ${ds.name} deg=${deg} t=${t}`,
        );
      }

      const samples = 64;
      const actSamples = sampleBSpline(ds.pts, deg, samples);
      const expSamples = Array.from({ length: samples + 1 }, (_, i) => referenceEvaluateBSpline(ds.pts, deg, i / samples));
      assertPointsClose(actSamples, expSamples, 1e-12, `sampleBSpline-${ds.name}-deg${deg}`);

      const actLen = splineArcLength(ds.pts, deg, 128);
      const refPts = Array.from({ length: 129 }, (_, i) => referenceEvaluateBSpline(ds.pts, deg, i / 128));
      let expLen = 0;
      for (let i = 1; i < refPts.length; i++) expLen += distance(refPts[i - 1], refPts[i]);
      assert.ok(
        Math.abs(actLen - expLen) <= 1e-12,
        `splineArcLength mismatch on ${ds.name} deg=${deg}: actual=${actLen}, expected=${expLen}`,
      );
    }
  }
});

test("regression guards: offsetPolylinePoints sub-quadratic scaling, trim single-extraction, splineArcLength single-knot allocation", async () => {
  // 1. offsetPolylinePoints: 2,000-vertex closed polygon must complete well under O(N^2) runtime
  const poly2000: Point2D[] = [];
  for (let i = 0; i < 2000; i++) {
    const a = (i / 2000) * Math.PI * 2;
    const r = 1000 + 30 * Math.sin(a * 7);
    poly2000.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
  }
  offsetPolylinePoints(poly2000, 5, true); // warmup
  const t0 = performance.now();
  const out2000 = offsetPolylinePoints(poly2000, 5, true);
  const offsetMs = performance.now() - t0;
  assert.equal(out2000.length, 2000);
  assert.ok(offsetMs < 80, `offsetPolylinePoints(2000) took ${offsetMs.toFixed(2)} ms (expected < 80 ms, O(N^2) regression?)`);

  // 2. trim: cutter primitives must be extracted once per call, not once per target segment
  await withMcpClient(registerAdvanced2dTools, async (client, session) => {
    const cutterCoords: number[] = [];
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2;
      cutterCoords.push(5 + Math.cos(a) * 12, Math.sin(a) * 12);
    }
    const cutterId = session.sceneGraph.addEntity({ type: "polygon", coords: cutterCoords, layer: "0" });
    const polyCoords: number[] = [];
    for (let i = 0; i <= 200; i++) polyCoords.push(i * 10, (i % 2) * 4);
    const targetId = session.sceneGraph.addEntity({ type: "polyline", coords: polyCoords, closed: false, layer: "0" });

    let cutterCoordsReads = 0;
    const origGetEntity = session.sceneGraph.getEntity.bind(session.sceneGraph);
    session.sceneGraph.getEntity = ((id: string) => {
      const ent = origGetEntity(id);
      if (ent && id === cutterId) {
        const rawCoords = ent.coords;
        Object.defineProperty(ent, "coords", {
          get() {
            cutterCoordsReads += 1;
            return rawCoords;
          },
          enumerable: true,
          configurable: true,
        });
      }
      return ent;
    }) as typeof session.sceneGraph.getEntity;

    const res = await client.callTool({
      name: "trim",
      arguments: { entity_id: targetId, cutting_entities: [cutterId] },
    });
    assert.equal(res.isError, undefined);
    const payload = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    assert.equal(payload.success, true);
    assert.equal(
      cutterCoordsReads,
      1,
      `Expected cutter coords to be extracted once per trim call, got ${cutterCoordsReads} reads`,
    );
  });

  // 3. splineArcLength / sampleBSpline / evaluateBSpline: no per-sample knot array rebuilds
  const splinePts: Point2D[] = Array.from({ length: 500 }, (_, i) => ({ x: i * 5, y: Math.sin(i * 0.1) * 20 }));
  const OrigFloat64Array = globalThis.Float64Array;
  const origArrayFrom = Array.from;
  let largeFloat64Allocations = 0;
  let arrayFromCalls = 0;

  globalThis.Float64Array = new Proxy(OrigFloat64Array, {
    construct(target, args, newTarget) {
      if (typeof args[0] === "number" && args[0] >= splinePts.length) {
        largeFloat64Allocations += 1;
      }
      return Reflect.construct(target, args, newTarget);
    },
  });
  Array.from = ((...args: Parameters<typeof Array.from>) => {
    arrayFromCalls += 1;
    return origArrayFrom.apply(Array, args as never);
  }) as typeof Array.from;

  try {
    const len = splineArcLength(splinePts, 3, 256);
    assert.ok(len > 0);
    assert.equal(arrayFromCalls, 0, "splineArcLength must not allocate knot arrays via Array.from");
    assert.equal(largeFloat64Allocations, 1, `splineArcLength must build knot Float64Array once, got ${largeFloat64Allocations}`);

    largeFloat64Allocations = 0;
    const sampled = sampleBSpline(splinePts, 3, 128);
    assert.equal(sampled.length, 129);
    assert.equal(arrayFromCalls, 0, "sampleBSpline must not allocate knot arrays via Array.from");
    assert.equal(largeFloat64Allocations, 1, `sampleBSpline must build knot Float64Array once, got ${largeFloat64Allocations}`);

    largeFloat64Allocations = 0;
    const pt = evaluateBSpline(splinePts, 3, 0.37);
    assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y));
    assert.equal(arrayFromCalls, 0, "evaluateBSpline must not allocate knot arrays via Array.from");
    assert.equal(largeFloat64Allocations, 0, `evaluateBSpline must use O(1) closed-form knots without O(N) allocations, got ${largeFloat64Allocations}`);
  } finally {
    globalThis.Float64Array = OrigFloat64Array;
    Array.from = origArrayFrom;
  }
});

test("StlParser hot loops: fmtNum, STL/OBJ/3MF export exact string parity and glTF compatibility", () => {
  const refFmt = (n: number): string => {
    const v = !Number.isFinite(n) || Math.abs(n) < 1e-11 ? 0 : n;
    return Number.isInteger(v) ? String(v) : Number(v.toFixed(6)).toString();
  };

  // Mesh containing integers, -0, tiny <1e-11 values, midpoint ties, >1e9 values, and a degenerate triangle
  const trickyMesh: TriangleMesh = {
    positions: [
      0, -0, 1e-12,
      5e-7, -5e-7, 0.1234565,
      -0.1234565, 1.0000005, 1e9 + 0.1234567,
      10, 20, 30,
      10, 20, 30,
      10, 20, 30,
    ],
    indices: [0, 1, 2, 3, 4, 5],
  };

  const trickyEntity: CadEntityLike = {
    id: "tricky_1",
    type: "boolean_result",
    coords: [0, 0, 0, 10, 20, 30],
    properties: {
      occtMetrics: {
        volume: 1,
        surfaceArea: 1,
        centroid: [0, 0, 0],
        bbox: { min: [0, 0, 0], max: [10, 20, 30] },
        mesh: trickyMesh,
      },
    },
  };

  const boxEntity: CadEntityLike = { id: "box_1", type: "box", coords: [0, 0, 0, 10, 20, 30] };
  const sphereEntity: CadEntityLike = { id: "sph_1", type: "sphere", coords: [5.1234567, -2.5, 0, 3.3333333] };

  // Build reference STL for trickyEntity
  const stlOut = exportStlLikeContent([trickyEntity]);
  const p = trickyMesh.positions;
  const ax = p[3] - p[0], ay = p[4] - p[1], az = p[5] - p[2];
  const bx = p[6] - p[0], by = p[7] - p[1], bz = p[8] - p[2];
  const cnx = ay * bz - az * by, cny = az * bx - ax * bz, cnz = ax * by - ay * bx;
  const nLen = Math.hypot(cnx, cny, cnz);
  const expectedStl = [
    "solid cad_mcp",
    `  facet normal ${refFmt(cnx / nLen)} ${refFmt(cny / nLen)} ${refFmt(cnz / nLen)}`,
    "    outer loop",
    `      vertex ${refFmt(p[0])} ${refFmt(p[1])} ${refFmt(p[2])}`,
    `      vertex ${refFmt(p[3])} ${refFmt(p[4])} ${refFmt(p[5])}`,
    `      vertex ${refFmt(p[6])} ${refFmt(p[7])} ${refFmt(p[8])}`,
    "    endloop",
    "  endfacet",
    "  facet normal 0 0 1",
    "    outer loop",
    "      vertex 10 20 30",
    "      vertex 10 20 30",
    "      vertex 10 20 30",
    "    endloop",
    "  endfacet",
    "endsolid cad_mcp",
  ].join("\n");
  assert.equal(stlOut, expectedStl);

  // Verify exact midpoint ties and >1e9 fallback in OBJ output
  const objOut = exportObjContent([trickyEntity]);
  assert.ok(objOut.includes(`v ${refFmt(p[0])} ${refFmt(p[1])} ${refFmt(p[2])}\n`));
  assert.ok(objOut.includes(`v ${refFmt(p[3])} ${refFmt(p[4])} ${refFmt(p[5])}\n`));
  assert.ok(objOut.includes(`v ${refFmt(p[6])} ${refFmt(p[7])} ${refFmt(p[8])}\n`));
  assert.ok(objOut.includes("vn 0 0 1\nf 4//2 5//2 6//2"));

  // Verify 3MF and glTF exports remain intact
  const buf3mf = export3mfBuffer([boxEntity, sphereEntity]);
  assert.ok(buf3mf.byteLength > 100);
  const gltfJson = JSON.parse(exportGltfContent([boxEntity, sphereEntity]));
  assert.equal(gltfJson.meshes.length, 2);
});

test("StlParser hot loops: parseStlLikeContent edge cases and Latin-1 Buffer guard", () => {
  assert.deepEqual(parseStlLikeContent("   \r\n\t  "), []);

  // Multi-solid ASCII STL with CRLF, mixed case, solid_ prefix exclusion, quad fan triangulation, and leading whitespace
  const asciiStl = [
    "   ",
    "  SOLID part_a",
    "    solid_ignored_line",
    "    Facet Normal 0 0 1",
    "      outer loop",
    "        Vertex 0 0 0",
    "        Vertex 10 0 0",
    "        Vertex 10 10 0",
    "        Vertex 0 10 0",
    "      ENDLOOP",
    "    ENDFACET",
    "  ENDSOLID part_a",
    "  facet normal 0 1 0",
    "    outer loop",
    "      vertex 0 0 0",
    "      vertex 5 0 0",
    "      vertex 0 0 5",
    "    endloop",
    "  endfacet",
  ].join("\r\n");

  // Guard check: ASCII STL starting with optional whitespace + solid must NOT call Buffer.from(..., "latin1")
  const origBufferFrom = Buffer.from;
  let latin1Calls = 0;
  Buffer.from = ((...args: unknown[]) => {
    if (args[1] === "latin1") latin1Calls++;
    return (origBufferFrom as (...a: unknown[]) => Buffer).apply(Buffer, args);
  }) as typeof Buffer.from;

  let parsedAscii: ReturnType<typeof parseStlLikeContent>;
  try {
    parsedAscii = parseStlLikeContent(asciiStl);
  } finally {
    Buffer.from = origBufferFrom;
  }
  assert.equal(latin1Calls, 0, "ASCII STL starting with whitespace + solid must skip Buffer.from(..., 'latin1')");
  assert.equal(parsedAscii.length, 2);
  assert.equal(parsedAscii[0].properties?.name, "part_a");
  assert.equal(parsedAscii[0].properties?.source, "stl-ascii-import");
  assert.equal(parsedAscii[0].properties?.triangleCount, 2); // quad fanned into 2 triangles
  assert.equal(parsedAscii[1].properties?.name, "stl_solid_2"); // facet normal without solid header
  assert.equal(parsedAscii[1].properties?.triangleCount, 1);

  // Empty facet header -> stl-empty-mesh
  const emptyMesh = parseStlLikeContent("solid empty_part\nfacet normal 0 0 1\nendsolid empty_part");
  assert.equal(emptyMesh.length, 1);
  assert.equal(emptyMesh[0].properties?.source, "stl-empty-mesh");
  assert.equal(emptyMesh[0].properties?.name, "empty_part");

  // Binary STL as Buffer and as non-solid Latin-1 string (>= 84 bytes)
  const binBuf = Buffer.alloc(84 + 50, 0);
  binBuf.write("binary_mesh_header", 0, "ascii");
  binBuf.writeUInt32LE(1, 80);
  // normal (0,0,1) + 3 vertices (0,0,0), (2,0,0), (0,3,0)
  binBuf.writeFloatLE(1, 92);
  binBuf.writeFloatLE(2, 108);
  binBuf.writeFloatLE(3, 124);
  const fromBuf = parseStlLikeContent(binBuf);
  assert.equal(fromBuf.length, 1);
  assert.equal(fromBuf[0].properties?.source, "stl-binary-import");
  assert.equal(fromBuf[0].properties?.triangleCount, 1);

  const fromLatin1Str = parseStlLikeContent(binBuf.toString("latin1"));
  assert.equal(fromLatin1Str.length, 1);
  assert.equal(fromLatin1Str[0].properties?.source, "stl-binary-import");
  assert.equal(fromLatin1Str[0].properties?.triangleCount, 1);

  assert.throws(
    () => parseStlLikeContent("not valid stl"),
    /^Error: Invalid STL content: no ASCII STL facets\/vertices or valid binary STL triangles found$|Invalid STL content: no ASCII STL facets\/vertices or valid binary STL triangles found/,
  );
});

test("StlParser hot loops: parseObjContent edge cases, negative indices, n-gons, and Int32Array compaction", () => {
  assert.deepEqual(parseObjContent("  \n\t "), []);

  const objText = [
    "# Leading comment",
    "mtllib test.mtl",
    "o   First   Group  ",
    "v 0 0 0",
    "v 10 0 0",
    "v 10 10 0",
    "v 0 10 0",
    "vt 0.0 0.0",
    "vn 0 0 1",
    "# Quad face with v/vt/vn and extra whitespace",
    "f 1/1/1   2/1/1 3/1/1 4/1/1",
    "g",
    "v 20 0 0",
    "v 30 0 0",
    "v 30 10 0",
    "v 20 10 0",
    "v 25 15 0",
    "# Pentagon with negative relative indices and v//vn format",
    "f -5//1 -4//1 -3//1 -2//1 -1//1",
  ].join("\r\n");

  const parsed = parseObjContent(objText);
  assert.equal(parsed.length, 2);

  assert.equal(parsed[0].properties?.name, "First Group");
  assert.equal(parsed[0].properties?.source, "obj-import");
  assert.equal(parsed[0].properties?.triangleCount, 2);
  assert.equal(parsed[0].properties?.vertexCount, 4); // compacted to only its 4 vertices

  assert.equal(parsed[1].properties?.name, "obj_mesh_2");
  assert.equal(parsed[1].properties?.triangleCount, 3); // pentagon -> 3 fan triangles
  assert.equal(parsed[1].properties?.vertexCount, 5); // compacted to only its 5 vertices
  assert.deepEqual(parsed[1].coords, [20, 0, 0, 10, 15, 0]);

  assert.throws(
    () => parseObjContent("# only comments\nv 1 2 3\n"),
    /Invalid OBJ content: no valid vertices and faces found/,
  );
});

test("exportGltfContent emits compact non-indexed TRIANGLES with byte-accurate POSITION/NORMAL buffers and degenerate fallback", () => {
  // 1. Mesh with one valid right triangle (XY plane, normal +Z) and one degenerate collinear triangle (fallback [0,0,1])
  //    plus one triangle with normal -Y to verify exact cross-product orientation
  const mesh: TriangleMesh = {
    positions: [
      // Tri 0: (0,0,0), (1000,0,0), (0,500,0) -> metres: (0,0,0), (1,0,0), (0,0.5,0), normal (0,0,1)
      0, 0, 0,
      1000, 0, 0,
      0, 500, 0,
      // Tri 1: (0,0,0), (0,0,250), (1000,0,0) -> metres: (0,0,0), (0,0,0.25), (1,0,0), normal (0,1,0)
      0, 0, 250,
      // Tri 2: degenerate collinear triangle at (100,200,300)
      100, 200, 300,
      100, 200, 300,
      100, 200, 300,
    ],
    indices: [
      0, 1, 2,
      0, 3, 1,
      4, 5, 6,
    ],
  };
  const solid: CadEntityLike = {
    id: "gltf_reg_1",
    type: "boolean_result",
    coords: [0, 0, 0, 1000, 500, 300],
    properties: {
      occtMetrics: {
        volume: 1,
        surfaceArea: 1,
        centroid: [0, 0, 0],
        bbox: { min: [0, 0, 0], max: [1000, 500, 300] },
        mesh,
      },
    },
  };

  const gltfText = exportGltfContent([solid]);
  // Compact JSON (no pretty-print newlines/indentation)
  assert.equal(gltfText.includes("\n"), false, "exportGltfContent must emit compact JSON");
  const gltf = JSON.parse(gltfText) as Record<string, any>;
  assert.equal(gltfText, JSON.stringify(gltf));

  // Non-indexed TRIANGLES primitive with only POSITION and NORMAL accessors/bufferViews
  assert.equal(gltf.accessors.length, 2);
  assert.equal(gltf.bufferViews.length, 2);
  assert.equal(gltf.meshes.length, 1);
  const prim = gltf.meshes[0].primitives[0];
  assert.equal(prim.mode, 4);
  assert.equal("indices" in prim, false);
  assert.deepEqual(prim.attributes, { POSITION: 0, NORMAL: 1 });

  // Verify min/max bounds in metres
  const posAcc = gltf.accessors[0];
  const normAcc = gltf.accessors[1];
  assert.equal(posAcc.count, 9);
  assert.equal(normAcc.count, 9);
  assert.deepEqual(posAcc.min, [0, 0, 0]);
  assert.deepEqual(posAcc.max, [1, 0.5, 0.3]);

  // Decode binary buffer and verify byte-accurate Float32 POSITION and NORMAL arrays
  const b64 = String(gltf.buffers[0].uri).replace(/^data:application\/octet-stream;base64,/, "");
  const bin = Buffer.from(b64, "base64");
  const posView = gltf.bufferViews[posAcc.bufferView];
  const normView = gltf.bufferViews[normAcc.bufferView];
  assert.equal(posView.target, 34962);
  assert.equal(normView.target, 34962);
  assert.equal(bin.byteLength, posView.byteLength + normView.byteLength);

  const posFloats = new Float32Array(bin.buffer, bin.byteOffset + posView.byteOffset, posView.byteLength / 4);
  const normFloats = new Float32Array(bin.buffer, bin.byteOffset + normView.byteOffset, normView.byteLength / 4);

  const expectedPos = new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 0.5, 0,
    0, 0, 0, 0, 0, 0.25, 1, 0, 0,
    0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3,
  ]);
  const expectedNorm = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1,
    0, 1, 0, 0, 1, 0, 0, 1, 0,
    0, 0, 1, 0, 0, 1, 0, 0, 1,
  ]);
  assert.deepEqual(Array.from(posFloats), Array.from(expectedPos));
  assert.deepEqual(Array.from(normFloats), Array.from(expectedNorm));

  // Empty entity list and degenerate/too-small meshes produce buffers: [] and empty scenes
  const emptyGltf = JSON.parse(exportGltfContent([]));
  assert.deepEqual(emptyGltf.buffers, []);
  assert.deepEqual(emptyGltf.meshes, []);
  assert.deepEqual(emptyGltf.scenes[0].nodes, []);

  const tinySolid: CadEntityLike = {
    id: "tiny",
    type: "box",
    coords: [0, 0, 0, 0, 0, 0],
  };
  const tinyGltf = JSON.parse(exportGltfContent([tinySolid]));
  assert.deepEqual(tinyGltf.buffers, []);
  assert.deepEqual(tinyGltf.meshes, []);
});
