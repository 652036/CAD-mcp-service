import { performance } from "node:perf_hooks";
import { CadSession } from "../src/session/CadSession.js";
import { listAssemblyCollisions } from "../src/utils/assemblyAnalysis.js";
import {
  isSelfIntersectingPolygon,
  selectEntitiesInsidePolygon,
} from "../src/utils/terrainMath.js";
import { weldTriangleMesh } from "../src/parsers/StlParser.js";
import { parseCsvPointsWithStats } from "../src/parsers/CsvParser.js";
import { entitiesToSvg, computeBBox } from "../src/tools/preview/svgPreview.js";
import { exportDxf } from "../src/parsers/dxfWriter.js";
import { is2dEntity } from "../src/utils/entityKinds.js";
import type { Entity, Entity2D } from "../src/core/types.js";

function bench(name: string, iters: number, fn: () => void): { name: string; totalMs: number; avgMs: number; opsPerSec: number } {
  // Warmup
  fn();
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    fn();
  }
  const totalMs = performance.now() - t0;
  const avgMs = totalMs / iters;
  const opsPerSec = 1000 / Math.max(avgMs, 1e-9);
  return { name, totalMs, avgMs, opsPerSec };
}

// 1. Build a 5,000-entity CAD scene across 50 layers
const session = new CadSession();
for (let l = 1; l <= 50; l++) {
  session.sceneGraph.createLayer(`L${l}`, { color: "#336699" });
}
const sampleIds: string[] = [];
for (let i = 0; i < 5000; i++) {
  const layer = `L${(i % 50) + 1}`;
  const x = (i % 100) * 100;
  const y = Math.floor(i / 100) * 100;
  const id = session.sceneGraph.addEntity({
    type: i % 3 === 0 ? "circle" : i % 3 === 1 ? "line" : "rectangle",
    coords:
      i % 3 === 0
        ? [x, y, 25]
        : i % 3 === 1
          ? [x, y, x + 50, y + 30]
          : [x, y, 40, 20],
    layer,
    properties: { tag: `E-${i}`, elevation: i * 0.1, meta: { group: i % 10, note: "CAD feature" } },
  });
  if (i % 50 === 0) sampleIds.push(id);
}

// 2. Build a 300-component assembly
const asmSession = new CadSession();
const boxId = asmSession.sceneGraph.addEntity({
  type: "box",
  coords: [0, 0, 0, 10, 10, 10],
  layer: "0",
});
const asm = asmSession.assemblyManager.createAssembly("LargeAsm");
for (let i = 0; i < 300; i++) {
  asmSession.assemblyManager.addComponent(
    asm.id,
    boxId,
    [i * 25, (i % 10) * 30, 0],
    [0, 0, (i % 6) * 0.1],
  );
}

// 3. Build a 128-vertex polygon with 2 holes + 5,000 points
const ringCoords: number[] = [];
for (let i = 0; i < 128; i++) {
  const a = (i / 128) * Math.PI * 2;
  ringCoords.push(500 + Math.cos(a) * 400, 500 + Math.sin(a) * 400);
}
const hole1: number[] = [];
const hole2: number[] = [];
for (let i = 0; i < 32; i++) {
  const a = (i / 32) * Math.PI * 2;
  hole1.push(350 + Math.cos(a) * 50, 500 + Math.sin(a) * 50);
  hole2.push(650 + Math.cos(a) * 50, 500 + Math.sin(a) * 50);
}
const polyEntity: Entity2D = {
  id: "poly-bench",
  type: "polygon",
  coords: ringCoords,
  layer: "0",
  properties: { holes: [hole1, hole2] },
};
const testPoints: Entity[] = [];
for (let i = 0; i < 5000; i++) {
  testPoints.push({
    id: `pt-${i}`,
    type: "point",
    coords: [(i * 73) % 1000, (i * 137) % 1000],
    layer: "0",
  });
}

// 4. 500-vertex simple polygon
const bigSimplePoly: Array<{ x: number; y: number }> = [];
for (let i = 0; i < 500; i++) {
  const a = (i / 500) * Math.PI * 2;
  const r = 100 + 20 * Math.sin(a * 7);
  bigSimplePoly.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
}

// 5. 10,000-triangle un-welded mesh (30,000 vertices)
const meshPos: number[] = [];
const meshIdx: number[] = [];
const gridN = 71; // 70*70*2 = 9,800 triangles, 29,400 un-welded vertices
for (let gy = 0; gy < gridN - 1; gy++) {
  for (let gx = 0; gx < gridN - 1; gx++) {
    const base = meshPos.length / 3;
    const x0 = gx, y0 = gy, x1 = gx + 1, y1 = gy + 1;
    const z00 = Math.sin(x0 * 0.2) * Math.cos(y0 * 0.2);
    const z10 = Math.sin(x1 * 0.2) * Math.cos(y0 * 0.2);
    const z11 = Math.sin(x1 * 0.2) * Math.cos(y1 * 0.2);
    const z01 = Math.sin(x0 * 0.2) * Math.cos(y1 * 0.2);
    meshPos.push(x0, y0, z00, x1, y0, z10, x1, y1, z11);
    meshIdx.push(base, base + 1, base + 2);
    meshPos.push(x0, y0, z00, x1, y1, z11, x0, y1, z01);
    meshIdx.push(base + 3, base + 4, base + 5);
  }
}
const rawMesh = { positions: meshPos, indices: meshIdx };

// 6. 10,000-row CSV
const csvLines = ['id,x,y,z,note'];
for (let i = 0; i < 10000; i++) {
  csvLines.push(`SP-${i},${(i * 1.5).toFixed(2)},${(i * 0.75).toFixed(2)},${(10 + (i % 20)).toFixed(1)},"Site ""${i}"", Sector A"`);
}
const csvText = csvLines.join("\n");

// 7. 2,000 2D entities for SVG & DXF export
const render2d = session.sceneGraph.listEntities().slice(0, 2000).filter(is2dEntity);

const results = [
  bench("CadSession.pushUndoCheckpoint (5k entities)", 20, () => {
    session.pushUndoCheckpoint();
    session.clearUndoRedo();
  }),
  bench("CadSession.begin+rollbackTransaction (5k entities)", 10, () => {
    session.beginTransaction();
    session.rollbackTransaction();
  }),
  bench("SceneGraph.listEntities (5k entities)", 20, () => {
    session.sceneGraph.listEntities();
  }),
  bench("Query: findByLayer L25 (5k entities)", 30, () => {
    const sg = session.sceneGraph;
    if (typeof (sg as any).listEntitiesByLayer === "function") {
      (sg as any).listEntitiesByLayer("L25");
    } else {
      sg.listEntities().filter((e) => (e.layer ?? "0") === "L25");
    }
  }),
  bench("Query: findInRegion small box (5k entities)", 30, () => {
    const sg = session.sceneGraph;
    if (typeof (sg as any).findEntitiesInRegion === "function") {
      (sg as any).findEntitiesInRegion(500, 500, 750, 750, false);
    } else {
      sg.listEntities().filter((e) => {
        if (!is2dEntity(e)) return false;
        const b = computeBBox([e]);
        return b !== null && b.maxX >= 500 && b.minX <= 750 && b.maxY >= 500 && b.minY <= 750;
      });
    }
  }),
  bench("listAssemblyCollisions (300 components)", 10, () => {
    listAssemblyCollisions(asmSession, asm.id);
  }),
  bench("selectEntitiesInsidePolygon (5k pts x 128v+2holes)", 10, () => {
    selectEntitiesInsidePolygon(polyEntity, testPoints);
  }),
  bench("isSelfIntersectingPolygon (500 vertices)", 20, () => {
    isSelfIntersectingPolygon(bigSimplePoly);
  }),
  bench("weldTriangleMesh (9.8k tris / 29.4k verts)", 5, () => {
    weldTriangleMesh(rawMesh);
  }),
  bench("parseCsvPointsWithStats (10k rows)", 5, () => {
    parseCsvPointsWithStats(csvText, { xColumn: "x", yColumn: "y", zColumn: "z", idColumn: "id" });
  }),
  bench("entitiesToSvg (2k entities)", 10, () => {
    entitiesToSvg(render2d);
  }),
  bench("exportDxf (2k entities)", 10, () => {
    exportDxf(render2d);
  }),
];

console.log("\n=== BENCHMARK RESULTS ===");
console.log(`${"Benchmark".padEnd(54)} | ${"Avg (ms)".padStart(10)} | ${"Ops/s".padStart(12)}`);
console.log("-".repeat(82));
for (const r of results) {
  console.log(`${r.name.padEnd(54)} | ${r.avgMs.toFixed(3).padStart(10)} | ${r.opsPerSec.toFixed(1).padStart(12)}`);
}
console.log("\nJSON:" + JSON.stringify(results));
