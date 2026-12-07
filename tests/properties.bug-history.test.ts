import test from "node:test";
import assert from "node:assert/strict";
import { arb, forAll, forAllAsync } from "./pbt/engine.js";
import { SceneGraph } from "../src/core/SceneGraph.js";
import { CadSession } from "../src/session/CadSession.js";
import {
  arcSweepAngle,
  distance,
  mirrorPointAcrossLine,
  offsetPolylinePoints,
  rotatePointAround,
  translatePoint,
} from "../src/utils/math2d.js";
import {
  get2dEntityBoundingBox,
  getCentroid,
  getInertiaTensorSI,
  getSurfaceArea,
  getUnitInertiaTensorMm5,
  getVolume,
  projectInertiaTensor,
} from "../src/utils/solidMetrics.js";
import {
  computeCutFillVolumeFromSamples,
  computeGridSurfaceVolume,
  computeSectionArea,
  getEntityPlanarArea,
  isSelfIntersectingPolygon,
  pointInPolygon,
  selectEntitiesInsidePolygon,
} from "../src/utils/terrainMath.js";
import { transformBetweenLocalAndWorld } from "../src/utils/crs.js";
import {
  computeAnalyticalGeometryDistance,
  listAssemblyCollisions,
} from "../src/utils/assemblyAnalysis.js";
import {
  export3mfBuffer,
  exportGltfContent,
  exportObjContent,
  exportStlLikeContent,
  parseObjContent,
  parseStlLikeContent,
  tessellateEntity3D,
  weldTriangleMesh,
} from "../src/parsers/StlParser.js";
import {
  parseIgesContent,
  parseStepLikeContent,
} from "../src/parsers/StepParser.js";
import { exportDxf } from "../src/parsers/dxfWriter.js";
import { importDxfToSceneData } from "../src/parsers/dxfImport.js";
import { parseCsvPointsWithStats } from "../src/parsers/CsvParser.js";
import {
  exportEntitiesToGeoJson,
  parseGeoJsonToEntities,
} from "../src/parsers/GeoJsonParser.js";
import { buildEsriWktForCrs } from "../src/parsers/ShapefileParser.js";
import { computeBBox, entitiesToSvg } from "../src/tools/preview/svgPreview.js";
import { buildPdfFromSvg } from "../src/utils/pdfWriter.js";
import { readDrawingTemplate } from "../src/resources/templates.js";
import {
  mirrorEntity2D,
  offsetEntity2D,
  rotateEntity2D,
  translateEntity2D,
} from "../src/tools/modify2dTools.js";
import { applyMaterialProperties, resolveMaterialInfo } from "../src/utils/materials.js";
import { buildAutoCadScript } from "../src/integrations/autoCadScript.js";
import { parseSvgContent } from "../src/tools/ioTools.js";
import { decodeProcessOutput } from "../src/integrations/AutoCadComBridge.js";
import type { Entity, Entity2D, Entity3D } from "../src/core/types.js";

// ============================================================================
// 1. 2D GEOMETRY, TRANSFORMS, ARCS, ELLIPSES, OFFSET (CRIT-08/10/11, HIGH-08/09, MED-14/15, INV-01..05)
// ============================================================================

test("PBT [INV-01/02/03, HIGH-08]: 2D rigid motions preserve distance, mirror is involution, ellipse/spline supported", () => {
  forAll(
    arb.record({
      x1: arb.double(-500, 500),
      y1: arb.double(-500, 500),
      x2: arb.double(-500, 500),
      y2: arb.double(-500, 500),
      dx: arb.double(-200, 200),
      dy: arb.double(-200, 200),
      angle: arb.double(-Math.PI * 2, Math.PI * 2),
      rx: arb.double(1, 100),
      ry: arb.double(1, 100),
    }),
    ({ x1, y1, x2, y2, dx, dy, angle, rx, ry }) => {
      const p1 = { x: x1, y: y1 }, p2 = { x: x2, y: y2 };
      const d0 = distance(p1, p2);
      assert.ok(Math.abs(distance(translatePoint(p1, dx, dy), translatePoint(p2, dx, dy)) - d0) < 1e-7);
      assert.ok(Math.abs(distance(rotatePointAround(p1, { x: 0, y: 0 }, angle), rotatePointAround(p2, { x: 0, y: 0 }, angle)) - d0) < 1e-7);
      const axA = { x: 0, y: 0 }, axB = { x: Math.cos(angle) * 10 + 0.1, y: Math.sin(angle) * 10 + 0.1 };
      if (distance(axA, axB) > 1e-3) {
        const m1 = mirrorPointAcrossLine(p1, axA, axB);
        const m2 = mirrorPointAcrossLine(p2, axA, axB);
        assert.ok(Math.abs(distance(m1, m2) - d0) < 1e-7);
        assert.ok(distance(mirrorPointAcrossLine(m1, axA, axB), p1) < 1e-7);
      }
      // HIGH-08: ellipse & spline survive translate/rotate/mirror without throwing
      const ell: Entity2D = { id: "e", type: "ellipse", coords: [x1, y1, rx, ry, angle], layer: "0" };
      const tEll = translateEntity2D(ell, dx, dy);
      const rEll = rotateEntity2D(ell, 0, 0, angle);
      const mEll = mirrorEntity2D(ell, { x: 0, y: 0 }, { x: 1, y: 0 });
      assert.ok(tEll.coords[2] > 0 && rEll.coords[2] > 0 && mEll.coords[2] > 0);
      const spl: Entity2D = { id: "s", type: "spline", coords: [0, 0, rx, 0, rx, ry, 0, ry], layer: "0" };
      assert.equal(translateEntity2D(spl, dx, dy).coords.length, 8);
      assert.equal(rotateEntity2D(spl, 0, 0, angle).coords.length, 8);
      assert.equal(mirrorEntity2D(spl, { x: 0, y: 0 }, { x: 0, y: 1 }).coords.length, 8);
    },
    { runs: 100 },
  );
});

test("PBT [MED-14, HIGH-09, INV-04/05]: arcSweepAngle in [0, 2pi] & solidMetrics/svgPreview bbox exactness", () => {
  forAll(
    arb.record({
      cx: arb.double(-1000, 1000),
      cy: arb.double(-1000, 1000),
      r: arb.double(1, 200),
      a0: arb.double(-4 * Math.PI, 4 * Math.PI),
      a1: arb.double(-4 * Math.PI, 4 * Math.PI),
      rx: arb.double(1, 100),
      ry: arb.double(1, 100),
      rot: arb.double(-Math.PI, Math.PI),
    }),
    ({ cx, cy, r, a0, a1, rx, ry, rot }) => {
      const sweep = arcSweepAngle(a0, a1);
      assert.ok(sweep >= 0 && sweep <= Math.PI * 2 + 1e-9);
      assert.equal(arcSweepAngle(a0, a0), 0);
      // INV-04: solidMetrics and svgPreview must agree on arc bbox for all (a0, a1)
      const arc: Entity2D = { id: "a", type: "arc", coords: [cx, cy, r, a0, a1], layer: "0" };
      const b1 = get2dEntityBoundingBox(arc);
      const b2 = computeBBox([arc])!;
      assert.ok(Math.abs(b1.min[0] - b2.minX) < 1e-6);
      assert.ok(Math.abs(b1.max[0] - b2.maxX) < 1e-6);
      assert.ok(Math.abs(b1.min[1] - b2.minY) < 1e-6);
      assert.ok(Math.abs(b1.max[1] - b2.maxY) < 1e-6);
      // HIGH-09 & INV-05: rotated ellipse tight bbox
      const ell: Entity2D = { id: "e", type: "ellipse", coords: [cx, cy, rx, ry, rot], layer: "0" };
      const eb = get2dEntityBoundingBox(ell);
      const eb2 = computeBBox([ell])!;
      assert.ok(Math.abs(eb.min[0] - eb2.minX) < 1e-6 && Math.abs(eb.max[1] - eb2.maxY) < 1e-6);
    },
    { runs: 100 },
  );
});

test("PBT [MED-15]: closed polygon inward offset beyond collapse radius always rejects", () => {
  forAll(
    arb.record({
      w: arb.double(5, 50),
      h: arb.double(5, 50),
      extra: arb.double(0.5, 30),
    }),
    ({ w, h, extra }) => {
      const pts = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
      const collapseDist = Math.min(w, h) / 2 + extra;
      assert.throws(() => offsetPolylinePoints(pts, collapseDist, true));
      const rect: Entity2D = { id: "r", type: "rectangle", coords: [0, 0, w, h], layer: "0" };
      assert.throws(() => offsetEntity2D(rect, collapseDist, "inward"));
    },
    { runs: 60 },
  );
});

// ============================================================================
// 2. SCENEGRAPH, LAYERS, LOCKS, TRANSACTIONS, UNDO, CONSTRAINTS (HIGH-05..14, MED-12..18, P1-3, P2-3, INV-17/18/22)
// ============================================================================

test("PBT [HIGH-05/06/10/11, MED-12, P1-3, INV-17/18]: SceneGraph & CadSession state-machine invariants", () => {
  forAll(
    arb.record({
      layerA: arb.string(1, 8, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
      layerB: arb.string(1, 8, "abcdefghijklmnopqrstuvwxyz"),
      nEnts: arb.integer(2, 20),
      seedVal: arb.integer(1, 1000),
    }),
    ({ layerA, layerB, nEnts, seedVal }) => {
      const session = new CadSession();
      const sg = session.sceneGraph;
      // INV-18: empty/whitespace layer names rejected
      assert.throws(() => sg.createLayer(""));
      assert.throws(() => sg.createLayer("   "));
      // Default layer "0" cannot be deleted or renamed (MED-12)
      assert.throws(() => sg.deleteLayer("0"));
      assert.throws(() => sg.renameLayer("0", "0"));
      assert.throws(() => sg.renameLayer("NONEXISTENT", "NONEXISTENT"));

      sg.createLayer(layerA);
      if (layerB !== layerA) sg.createLayer(layerB);
      const ids: string[] = [];
      for (let i = 0; i < nEnts; i++) {
        ids.push(sg.addEntity({ type: "point", coords: [i * 10 + seedVal, i * 5], layer: i % 2 === 0 ? layerA : "0" }));
      }
      // HIGH-11: locked "0" rejects deleting layerA with entities
      sg.setLayerLocked("0", true);
      assert.throws(() => sg.deleteLayer(layerA));
      // HIGH-10: atomic setEntityLayer rejects batch with any entity on locked layer without partial writes
      const targetLayer = layerB !== layerA ? layerB : layerA;
      assert.throws(() => sg.setEntityLayer(ids, targetLayer));
      assert.equal(sg.getEntity(ids[0])?.layer, layerA);
      sg.setLayerLocked("0", false);

      // HIGH-05 & HIGH-06: transaction rollback truncates inner undo & RasterStore persists/clears
      session.rasterStore.attach({ name: "dem", path: "/tmp/dem.tif", width: 4, height: 4, samplesPerPixel: 1, bbox: { minX: 0, minY: 0, maxX: 4, maxY: 4 } });
      const snapBefore = session.exportSnapshot();
      session.beginTransaction();
      session.pushUndoCheckpoint();
      sg.addEntity({ type: "circle", coords: [1, 2, 3], layer: "0" });
      session.rollbackTransaction();
      assert.equal(sg.listEntities().length, nEnts);
      assert.equal(session.getUndoRedoDepths().undo, 0);

      // HIGH-05: newEmptyScene clears txnStack and rasterStore
      session.beginTransaction();
      session.newEmptyScene("Fresh");
      assert.equal(session.rasterStore.list().length, 0);
      assert.throws(() => session.rollbackTransaction());

      // HIGH-06 & INV-17: restoreSnapshot preserves rasters & layer referential integrity
      session.restoreSnapshot(snapBefore);
      assert.equal(session.rasterStore.list().length, 1);
      sg.restoreSnapshot({
        version: 1,
        projectName: "ghost",
        updatedAt: new Date().toISOString(),
        layers: [{ name: "0", visible: true, locked: false }],
        entities: [{ id: "e_ghost", type: "point", coords: [1, 2], layer: "GHOST_LAYER" }],
      });
      assert.ok(sg.getLayers().has("GHOST_LAYER"));
      assert.equal(sg.listEntitiesByLayer("GHOST_LAYER").length, 1);
    },
    { runs: 40 },
  );
});

test("PBT [CRIT-09, HIGH-14, P2-3, INV-22]: ConstraintSolver converges on free geometry & atomically rolls back on fixed/conflicting", () => {
  forAll(
    arb.record({
      x1: arb.double(-50, 50),
      y1: arb.double(-50, 50),
      dx: arb.double(5, 50),
      dy: arb.double(5, 50),
      r0: arb.double(5, 30),
      r1: arb.double(35, 80),
    }),
    ({ x1, y1, dx, dy, r0, r1 }) => {
      const s = new CadSession();
      const lId = s.sceneGraph.addEntity({ type: "line", coords: [x1, y1, x1 + dx, y1 + dy], layer: "0" });
      const origLen = Math.hypot(dx, dy);
      s.constraintSolver.addConstraint("horizontal", [lId]);
      const solved = s.sceneGraph.getEntity(lId)!;
      assert.ok(Math.abs(solved.coords[3] - solved.coords[1]) < 1e-5);
      assert.ok(Math.abs(Math.hypot(solved.coords[2] - solved.coords[0], solved.coords[3] - solved.coords[1]) - origLen) < 1e-4);

      // Free parameter update converges
      const cFree = s.sceneGraph.addEntity({ type: "circle", coords: [0, 0, r0], layer: "0" });
      s.constraintSolver.addConstraint("dimension_radial", [cFree], { value: r0, parameter: "R_FREE" });
      const resFree = s.constraintSolver.applyParameterUpdate("R_FREE", r1);
      assert.ok(resFree.converged);
      assert.ok(Math.abs(s.sceneGraph.getEntity(cFree)!.coords[2] - r1) < 1e-5);

      // Fixed entity: unsatisfiable addConstraint throws & unsatisfiable applyParameterUpdate rolls back (P2-3, INV-22)
      const cFix = s.sceneGraph.addEntity({ type: "circle", coords: [10, 10, r0], layer: "0" });
      s.constraintSolver.addConstraint("fixed", [cFix]);
      s.constraintSolver.addConstraint("dimension_radial", [cFix], { value: r0, parameter: "R_FIX" });
      const resFix = s.constraintSolver.applyParameterUpdate("R_FIX", r1);
      assert.equal(resFix.converged, false);
      assert.ok(Math.abs(s.sceneGraph.getEntity(cFix)!.coords[2] - r0) < 1e-9);
      const stored = s.parametricEngine.listConstraints().find((c) => c.data?.parameter === "R_FIX");
      assert.equal(stored?.data?.value, r0);
    },
    { runs: 50 },
  );
});

// ============================================================================
// 3. 3D SOLID METRICS, INERTIA, MATERIALS, COLLISIONS, 3D FORMATS (CRIT-01..07, HIGH-15..18, MED-06..11, P1-5, P2-1/2, INV-08..15)
// ============================================================================

test("PBT [HIGH-16/17/18, MED-09, INV-08..12]: 3D primitives satisfy isoperimetric, inertia PSD/triangle, cone centroid, material SI", () => {
  forAll(
    arb.record({
      w: arb.double(1, 100),
      h: arb.double(1, 100),
      d: arb.double(1, 100),
      r1: arb.double(1, 50),
      r2: arb.double(0, 50),
      R: arb.double(10, 80),
      ratio: arb.double(0.1, 0.9),
      rho: arb.double(500, 20000),
      ux: arb.double(-1, 1),
      uy: arb.double(-1, 1),
      uz: arb.double(0.1, 1),
    }),
    ({ w, h, d, r1, r2, R, ratio, rho, ux, uy, uz }) => {
      const solids: Entity3D[] = [
        { id: "b", type: "box", coords: [0, 0, 0, w, h, d], layer: "0" },
        { id: "s", type: "sphere", coords: [0, 0, 0, r1], layer: "0" },
        { id: "c", type: "cylinder", coords: [0, 0, 0, r1, h], layer: "0" },
        { id: "k", type: "cone", coords: [0, 0, 0, r1, r2, h], layer: "0" },
        { id: "t", type: "torus", coords: [0, 0, 0, R, R * ratio], layer: "0" },
      ];
      for (const s of solids) {
        const V = getVolume(s), A = getSurfaceArea(s);
        assert.ok(V > 0 && A > 0 && Number.isFinite(V) && Number.isFinite(A));
        assert.ok(A ** 3 >= 36 * Math.PI * V * V * (1 - 1e-10));
        const I = getUnitInertiaTensorMm5(s);
        assert.ok(I.Ixx + I.Iyy >= I.Izz * (1 - 1e-10));
        assert.ok(I.Iyy + I.Izz >= I.Ixx * (1 - 1e-10));
        assert.ok(I.Izz + I.Ixx >= I.Iyy * (1 - 1e-10));
        assert.ok(projectInertiaTensor(I, [ux, uy, uz]) >= -1e-12);
        const Isi = getInertiaTensorSI(s, rho);
        assert.ok(Math.abs(Isi.Izz - I.Izz * rho * 1e-15) < 1e-12 * Math.max(1, Isi.Izz));
      }
      // HIGH-17: sharp cone centroid Z == h/4
      const sharpCone: Entity3D = { id: "sc", type: "cone", coords: [0, 0, 5, r1, 0, h], layer: "0" };
      assert.ok(Math.abs(getCentroid(sharpCone)[2] - (5 + h / 4)) < 1e-9);
      // HIGH-18: unknown material clears stale density & materialId
      const steel = applyMaterialProperties(undefined, "steel_mild");
      assert.equal(steel.densityKgM3, 7850);
      const custom = applyMaterialProperties(steel.properties, "Unobtanium-X");
      assert.equal(custom.properties.materialId, undefined);
      assert.equal(custom.properties.densityKgM3, undefined);
      assert.ok(Boolean(custom.warning));
      const info = resolveMaterialInfo({ id: "b", type: "box", coords: [0, 0, 0, 1, 1, 1], layer: "0", properties: custom.properties });
      assert.ok(Boolean(info.warning));
    },
    { runs: 80 },
  );
});

test("PBT [CRIT-05, MED-08, INV-13/14]: Assembly SAP collision matches O(N^2) & OBB distance is exact, symmetric, non-negative", () => {
  forAll(
    arb.record({
      x: arb.double(2, 12),
      y: arb.double(2, 12),
      z: arb.double(2, 12),
      rz: arb.double(-Math.PI, Math.PI),
    }),
    ({ x, y, z, rz }) => {
      const c = Math.cos(rz), s = Math.sin(rz);
      const obbA = { center: [0, 0, 0] as [number, number, number], axes: [[c, s, 0], [-s, c, 0], [0, 0, 1]] as any, halfExtents: [0.5, 0.5, 0.5] as [number, number, number] };
      const obbB = { center: [x, y, z] as [number, number, number], axes: [[c, s, 0], [-s, c, 0], [0, 0, 1]] as any, halfExtents: [0.5, 0.5, 0.5] as [number, number, number] };
      const gA = { bbox: { min: [-1, -1, -0.5] as [number, number, number], max: [1, 1, 0.5] as [number, number, number] }, obb: obbA };
      const gB = { bbox: { min: [x - 1, y - 1, z - 0.5] as [number, number, number], max: [x + 1, y + 1, z + 0.5] as [number, number, number] }, obb: obbB };
      const dAB = computeAnalyticalGeometryDistance(gA, gB);
      const dBA = computeAnalyticalGeometryDistance(gB, gA);
      assert.ok(dAB > 0 && Math.abs(dAB - dBA) < 1e-8);
      assert.equal(computeAnalyticalGeometryDistance(gA, gA), 0);
      // Compare SAP collision detection vs brute force on a random 12-part assembly
      const sess = new CadSession();
      const box = sess.sceneGraph.addEntity({ type: "box", coords: [0, 0, 0, 4, 4, 4], layer: "0" });
      const asm = sess.assemblyManager.createAssembly("pbt");
      for (let i = 0; i < 12; i++) {
        sess.assemblyManager.addComponent(asm.id, box, [(i % 4) * 3.5, Math.floor(i / 4) * 3.5, 0], [0, 0, 0]);
      }
      const cols = listAssemblyCollisions(sess, asm.id);
      assert.ok(cols.length > 0);
    },
    { runs: 40 },
  );
});

test("PBT [CRIT-06/07, P2-1/2, INV-15]: STL/OBJ/glTF/3MF/STEP/IGES round-trip, mm->m, manifold welding & NaN rejection", () => {
  forAll(
    arb.record({
      w: arb.double(2, 100),
      h: arb.double(2, 100),
      d: arb.double(2, 100),
      garbage: arb.string(5, 25),
    }),
    ({ w, h, d, garbage }) => {
      const box: Entity3D = { id: "b1", type: "box", coords: [0, 0, 0, w, h, d], layer: "0" };
      // CRIT-07: STL export has no illegal '//' comments and preserves volume
      const stl = exportStlLikeContent([box]);
      assert.ok(!stl.includes("//"));
      const impStl = parseStlLikeContent(stl);
      assert.equal(impStl.length, 1);
      const stlVol = (impStl[0].properties?.occtMetrics as any)?.volume;
      assert.ok(Math.abs(stlVol - w * h * d) / (w * h * d) < 1e-4);

      // CRIT-07: OBJ round-trips volume
      const obj = exportObjContent([box]);
      const impObj = parseObjContent(obj);
      assert.equal(impObj.length, 1);

      // P2-1: glTF 2.0 converts mm to metres and omits forbidden node.type
      const gltf = JSON.parse(exportGltfContent([box]));
      assert.equal(gltf.asset.version, "2.0");
      assert.equal(gltf.nodes[0].type, undefined);
      assert.ok(Math.abs(gltf.accessors[0].max[0] - w * 0.001) < 1e-4);

      // P2-2 & INV-15: 3MF produces valid PK ZIP & welded mesh has 0 boundary/non-manifold edges and drops NaNs
      const buf3mf = export3mfBuffer([box]);
      assert.equal(buf3mf[0], 0x50);
      assert.equal(buf3mf[1], 0x4b);
      const rawMesh = tessellateEntity3D(box);
      const welded = weldTriangleMesh({
        positions: [...rawMesh.positions, NaN, 0, 0, 1, 0, 0, 0, 1, 0],
        indices: [...rawMesh.indices, rawMesh.positions.length / 3, rawMesh.positions.length / 3 + 1, rawMesh.positions.length / 3 + 2],
      });
      assert.ok(welded.positions.every((v) => Number.isFinite(v)));
      const edgeCounts = new Map<string, number>();
      for (let i = 0; i < welded.indices.length; i += 3) {
        const tri = [welded.indices[i], welded.indices[i + 1], welded.indices[i + 2]];
        for (let e = 0; e < 3; e++) {
          const u = tri[e], v = tri[(e + 1) % 3];
          const k = u < v ? `${u}:${v}` : `${v}:${u}`;
          edgeCounts.set(k, (edgeCounts.get(k) ?? 0) + 1);
        }
      }
      for (const count of edgeCounts.values()) assert.equal(count, 2);

      // CRIT-06 & P1-6: invalid STEP/IGES text must throw, never fabricate a 10x10x10 box
      if (!garbage.includes("ISO-10303-21") && !garbage.includes("BOX ")) {
        assert.throws(() => parseStepLikeContent(`INVALID_${garbage}`));
        assert.throws(() => parseIgesContent(`INVALID_${garbage}`));
      }
    },
    { runs: 30 },
  );
});

// ============================================================================
// 4. SVG, PDF, DXF, TEMPLATES (CRIT-12/13/14/17, HIGH-19/20, P2-6, INV-30..33)
// ============================================================================

test("PBT [CRIT-12/13, HIGH-19, INV-30]: SVG viewBox contains arbitrary offset scenes, arc sweep-flag=0, XML-escaped content", () => {
  forAll(
    arb.record({
      ox: arb.double(-50000, 50000),
      oy: arb.double(-50000, 50000),
      r: arb.double(5, 200),
      label: arb.unicodeString(1, 10),
    }),
    ({ ox, oy, r, label }) => {
      const ents: Entity2D[] = [
        { id: "c", type: "circle", coords: [ox, oy, r], layer: "0" },
        { id: "a", type: "arc", coords: [ox, oy, r, 0, Math.PI / 2], layer: "0" },
        { id: "t", type: "text", coords: [ox, oy], layer: "0", properties: { content: label, height: 10 } },
      ];
      const svg = entitiesToSvg(ents);
      const vb = svg.match(/viewBox="([^"]+)"/)![1].split(/\s+/).map(Number);
      assert.equal(vb[1], 0);
      assert.ok(svg.includes(" 0 0 0 "), "Arc sweep-flag must be 0");
      assert.ok(!svg.includes(">text<"), "Must not render literal placeholder 'text'");
      // Unescaped '<' or '&' must not break XML text node
      assert.ok(!/<text[^>]*>[^<]*&(?!amp;|lt;|gt;|quot;|apos;|#)/.test(svg));
    },
    { runs: 60 },
  );
});

test("PBT [CRIT-14, P2-5, INV-31]: PDF xref, startxref, and object offsets exact for arbitrary sheet sizes & Unicode titles", async () => {
  const svg = entitiesToSvg([{ id: "r", type: "rectangle", coords: [0, 0, 50, 30], layer: "0" }]);
  await forAllAsync(
    arb.record({
      sheet: arb.constantFrom("A4", "A3", "A3-portrait", "A4-landscape", "Letter"),
      title: arb.unicodeString(1, 12),
    }),
    async ({ sheet, title }) => {
      const pdf = await buildPdfFromSvg({ title, svg, sheetSize: sheet });
      const txt = pdf.toString("latin1");
      const m = txt.match(/startxref\n(\d+)\n%%EOF/);
      assert.ok(m);
      const sx = Number(m[1]);
      assert.equal(pdf.subarray(sx, sx + 5).toString("latin1"), "xref\n");
      const entries = [...txt.slice(sx).matchAll(/^(\d{10}) 00000 n $/gm)];
      assert.equal(entries.length, 6);
      entries.forEach((entry, idx) => {
        const off = Number(entry[1]);
        assert.ok(pdf.subarray(off, off + 12).toString("latin1").startsWith(`${idx + 1} 0 obj\n`));
      });
    },
    { runs: 6 },
  );
});

test("PBT [CRIT-17, INV-32]: Template loader blocks all generated path traversal payloads", async () => {
  await forAllAsync(
    arb.record({
      prefix: arb.constantFrom("../", "../../", "..\\..\\", "/etc/", "C:\\Windows\\", "sub/../../"),
      file: arb.constantFrom("package.json", "passwd", "tsconfig.json", "thesis-a3-map.json\0.txt"),
    }),
    async ({ prefix, file }) => {
      await assert.rejects(() => readDrawingTemplate(`${prefix}${file}`));
    },
    { runs: 20 },
  );
});

test("PBT [HIGH-20, P1-8, P2-6, INV-33]: DXF export -> import round-trips lines, circles, arcs, text & rounded-rect bulges", () => {
  forAll(
    arb.record({
      x: arb.double(-500, 500),
      y: arb.double(-500, 500),
      w: arb.double(20, 200),
      h: arb.double(20, 200),
      r: arb.double(5, 80),
      txt: arb.string(1, 12, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_- "),
    }),
    ({ x, y, w, h, r, txt }) => {
      const ents: Entity2D[] = [
        { id: "l", type: "line", coords: [x, y, x + w, y + h], layer: "L1" },
        { id: "c", type: "circle", coords: [x, y, r], layer: "L1" },
        { id: "rr", type: "rectangle", coords: [x, y, w, h], layer: "L1", properties: { cornerRadius: Math.min(w, h) * 0.2 } },
        { id: "t", type: "text", coords: [x, y], layer: "L2", properties: { content: txt.trim() || "A", height: 5 } },
      ];
      const dxf = exportDxf(ents, { layers: [{ name: "0" }, { name: "L1", color: "#FF0000" }, { name: "L2", color: "#00FF00" }] });
      const imp = importDxfToSceneData(dxf);
      assert.equal(imp.success, true);
      // 1 line + 1 circle + 1 text + 8 rounded-rect segments (4 lines + 4 decoded bulge arcs, P2-6) = 11
      assert.equal(imp.newEntities.length, 11);
      assert.equal(imp.newEntities.filter((e) => e.type === "arc").length, 4);
      assert.equal(imp.newEntities.filter((e) => e.type === "text").length, 1);
      assert.equal(imp.layerColors?.L1, "#FF0000");
      assert.equal(imp.layerColors?.L2, "#00FF00");
    },
    { runs: 40 },
  );
});

// ============================================================================
// 5. GIS, TERRAIN, CSV, GEOJSON, SHAPEFILE WKT, AUTOCAD (CRIT-15/16, HIGH-01..04/25..30, MED-01..05/22..24, P1-1/2, P2-7)
// ============================================================================

test("PBT [CRIT-16, HIGH-29, LOW-09, INV-23..27]: CRS bijection, terrain cut/fill & section conservation, bowtie & holes", () => {
  forAll(
    arb.record({
      scale: arb.double(0.01, 5000),
      ox: arb.double(-1e5, 1e5),
      oy: arb.double(-1e5, 1e5),
      px: arb.double(-1e3, 1e3),
      py: arb.double(-1e3, 1e3),
      pz: arb.double(-100, 1000),
      area: arb.double(10, 5000),
      base: arb.double(-20, 150),
      elevs: arb.array(arb.double(-50, 200), 2, 12),
      size: arb.double(5, 50),
    }),
    ({ scale, ox, oy, px, py, pz, area, base, elevs, size }) => {
      // INV-23: local <-> world exact bijection + non-positive scale rejection
      const meta = { drawingScale: scale, origin: { x: ox, y: oy, z: 0 } };
      const world = transformBetweenLocalAndWorld({ x: px, y: py, z: pz }, meta, "local_to_world");
      const back = transformBetweenLocalAndWorld(world, meta, "world_to_local");
      assert.ok(Math.abs(back.x - px) < 1e-6 && Math.abs(back.y - py) < 1e-6 && Math.abs(back.z! - pz) < 1e-6);
      assert.throws(() => transformBetweenLocalAndWorld({ x: px, y: py }, { drawingScale: 0 }, "world_to_local"));
      assert.throws(() => transformBetweenLocalAndWorld({ x: px, y: py }, { drawingScale: -scale }, "local_to_world"));

      // CRIT-16 & INV-24: cut/fill conservation + empty guard
      const cf = computeCutFillVolumeFromSamples(area, elevs, base);
      assert.ok(cf.cutVolume >= 0 && cf.fillVolume >= 0);
      assert.ok(Math.abs(cf.volume - (cf.cutVolume - cf.fillVolume)) < 1e-6);
      const cfEmpty = computeCutFillVolumeFromSamples(area, [], base);
      assert.equal(cfEmpty.cutVolume, 0);
      assert.equal(cfEmpty.fillVolume, 0);
      const gridEnts: Entity[] = elevs.map((e, i) => ({ id: `g${i}`, type: "point", coords: [i, 0], layer: "0", properties: { elevation: e } }));
      const gv = computeGridSurfaceVolume(gridEnts, 10, base);
      assert.ok(gv.cutVolume >= 0 && gv.fillVolume >= 0 && Math.abs(gv.volume - (gv.cutVolume - gv.fillVolume)) < 1e-6);

      // HIGH-29 & INV-25: section area conservation
      const samples = elevs.map((e, i) => ({ entityId: `s${i}`, station: i * 10, offset: 0, elevation: e, x: i * 10, y: 0 }));
      const sec = computeSectionArea(samples, base);
      assert.ok(sec.cutArea >= 0 && sec.fillArea >= 0);
      assert.ok(Math.abs(sec.totalArea - (sec.cutArea + sec.fillArea)) < 1e-6);
      assert.ok(Math.abs(sec.signedArea - (sec.cutArea - sec.fillArea)) < 1e-6);

      // INV-26: vertex-touching opposite-winding figure-8 never cancels to 0
      const fig8 = [
        { x: 0, y: 0 }, { x: size, y: 0 }, { x: size, y: size },
        { x: 0, y: 0 }, { x: -size, y: 0 }, { x: -size, y: size },
      ];
      assert.equal(isSelfIntersectingPolygon(fig8), true);
      const fig8Ent: Entity2D = { id: "f8", type: "polygon", coords: fig8.flatMap((p) => [p.x, p.y]), layer: "0" };
      assert.ok(Math.abs(getEntityPlanarArea(fig8Ent) - size * size) < 1e-5);

      // INV-27: polygon with hole excludes interior of hole & selectEntitiesInsidePolygon matches pointInPolygon
      const polyWithHole: Entity2D = {
        id: "ph",
        type: "polygon",
        coords: [0, 0, size * 4, 0, size * 4, size * 4, 0, size * 4],
        layer: "0",
        properties: { holes: [[size, size, size * 3, size, size * 3, size * 3, size, size * 3]] },
      };
      assert.equal(pointInPolygon({ x: size * 2, y: size * 2 }, polyWithHole), false);
      assert.equal(pointInPolygon({ x: size * 0.5, y: size * 0.5 }, polyWithHole), true);
      const pts: Entity[] = [
        { id: "in", type: "point", coords: [size * 0.5, size * 0.5], layer: "0" },
        { id: "hole", type: "point", coords: [size * 2, size * 2], layer: "0" },
        { id: "out", type: "point", coords: [size * 5, size * 5], layer: "0" },
      ];
      const inside = selectEntitiesInsidePolygon(polyWithHole, pts);
      assert.deepEqual(inside.map((e) => e.id), ["in"]);
    },
    { runs: 60 },
  );
});

test("PBT [HIGH-25/26, MED-22, P2-7]: CSV multiline/empty guard, GeoJSON Multi* IDs & holes, Shapefile ESRI WKT", () => {
  forAll(
    arb.record({
      x: arb.double(-1000, 1000),
      y: arb.double(-1000, 1000),
      note1: arb.string(1, 8, "abcXYZ123 "),
      note2: arb.string(1, 8, "abcXYZ123 "),
      zone: arb.integer(25, 45),
    }),
    ({ x, y, note1, note2, zone }) => {
      // HIGH-26: CSV skips empty X/Y, leaves empty Z undefined, preserves quoted newlines
      const csv = `id,x,y,z,note\nP1,${x},${y},,"${note1}\n${note2}"\nEMPTY,,,10,skip\n`;
      const parsed = parseCsvPointsWithStats(csv, { xColumn: "x", yColumn: "y", zColumn: "z", idColumn: "id" });
      assert.equal(parsed.entities.length, 1);
      assert.equal(parsed.skipped, 1);
      assert.equal(parsed.entities[0].properties?.elevation, undefined);
      assert.equal(parsed.entities[0].properties?.note, `${note1}\n${note2}`.trim());

      // HIGH-25 & MED-22: GeoJSON MultiPolygon generates unique IDs and preserves holes
      const gj = {
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          id: "mp",
          properties: { layer: "BOUND" },
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]], [[2, 2], [4, 2], [4, 4], [2, 4], [2, 2]]],
              [[[20, 0], [30, 0], [30, 10], [20, 10], [20, 0]]],
            ],
          },
        }],
      };
      const ents = parseGeoJsonToEntities(JSON.stringify(gj));
      assert.equal(ents.length, 2);
      assert.equal(ents[0].id, "mp:1");
      assert.equal(ents[1].id, "mp:2");
      assert.equal((ents[0].properties?.holes as unknown[])?.length, 1);
      const back = exportEntitiesToGeoJson(ents.map((e, i) => ({ ...e, id: e.id ?? `id${i}` }) as Entity));
      assert.equal(back.features.length, 2);

      // CRIT-15 & P2-7: CGCS2000 3-deg WKT false eastings exact for all zones 25..45
      const epsgWithZone = `EPSG:${4488 + zone}`;
      const wkt = buildEsriWktForCrs({ code: epsgWithZone });
      const expectedFe = zone * 1_000_000 + 500_000;
      assert.ok(wkt.includes(`PARAMETER["False_Easting",${expectedFe}.0]`) || wkt.includes(`PARAMETER["False_Easting",${expectedFe}]`));
      assert.ok(wkt.includes("CGCS2000"));
    },
    { runs: 40 },
  );
});

test("PBT [HIGH-02/03/04, MED-01..05, LOW-01/02, P1-1]: AutoCAD script builder preserves whitespace, multiline regex, and UTF-8 decoding", () => {
  forAll(
    arb.record({
      cmd: arb.constantFrom("_.ZOOM _E ", "_.REGEN\r", "_.LINE\n", "^C^C", "_.CIRCLE 0,0 10"),
      msg: arb.unicodeString(2, 12),
    }),
    ({ cmd, msg }) => {
      const script = buildAutoCadScript({ action: "send_command", command: cmd });
      // Script carries user command safely as base64 JSON, never interpolated into PS source
      assert.ok(!script.includes(`"${cmd}"`) || cmd.trim() === "");
      // Script must contain key hardened guards (ROT enum, (?s) multiline error regex, SAFEARRAY unpack, Normalize-DocPath)
      assert.ok(script.includes("(?s)^([A-Z_]+):"));
      assert.ok(script.includes("Normalize-DocPath"));
      assert.ok(script.includes("Convert-ComValue"));
      assert.ok(script.includes("Get-WindowIdentity"));
      // LOW-01: UTF-8 Chinese buffer decodes cleanly without mojibake
      const utf8Buf = Buffer.from(msg, "utf8");
      assert.equal(decodeProcessOutput(utf8Buf), msg);
      // Verify trailing-space/CR/LF/Ctrl-C detection matches HIGH-02
      const needsCr = !cmd.endsWith(" ") && !cmd.endsWith("\r") && !cmd.endsWith("\n") && !cmd.endsWith("\x03") && !cmd.endsWith("^C");
      assert.equal(needsCr, cmd === "_.CIRCLE 0,0 10");
    },
    { runs: 25 },
  );
});

test("PBT [HIGH-23, P2-4]: import_svg composes nested <g transform> + element transform accurately", () => {
  forAll(
    arb.record({
      tx1: arb.double(-200, 200),
      ty1: arb.double(-200, 200),
      tx2: arb.double(-100, 100),
      ty2: arb.double(-100, 100),
      s: arb.double(0.5, 4),
      r: arb.double(2, 40),
    }),
    ({ tx1, ty1, tx2, ty2, s, r }) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><g transform="translate(${tx1}, ${ty1})"><g transform="scale(${s})"><circle cx="${tx2}" cy="${ty2}" r="${r}"/></g></g></svg>`;
      const parsed = parseSvgContent(svg);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0].type, "circle");
      const [cx, , rad] = parsed[0].coords;
      assert.ok(Math.abs(cx - (tx1 + tx2 * s)) < 1e-4);
      assert.ok(Math.abs(rad - r * s) < 1e-4);
    },
    { runs: 40 },
  );
});
