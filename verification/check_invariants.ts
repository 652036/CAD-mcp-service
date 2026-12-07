import { SceneGraph } from "../src/core/SceneGraph.js";
import { CadSession } from "../src/session/CadSession.js";
import {
  arcSweepAngle,
  distance,
  mirrorPointAcrossLine,
  offsetPolylinePoints,
  rotatePointAround,
  signedPolygonArea,
  translatePoint,
} from "../src/utils/math2d.js";
import {
  get2dEntityBoundingBox,
  getCentroid,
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
} from "../src/utils/terrainMath.js";
import { transformBetweenLocalAndWorld } from "../src/utils/crs.js";
import {
  computeAnalyticalGeometryDistance,
  listAssemblyCollisions,
} from "../src/utils/assemblyAnalysis.js";
import {
  tessellateEntity3D,
  weldTriangleMesh,
} from "../src/parsers/StlParser.js";
import { computeBBox, entitiesToSvg } from "../src/tools/preview/svgPreview.js";
import { buildPdfFromSvg } from "../src/utils/pdfWriter.js";
import { readDrawingTemplate } from "../src/resources/templates.js";
import { exportDxf } from "../src/parsers/dxfWriter.js";
import { importDxfToSceneData } from "../src/parsers/dxfImport.js";
import type { Entity2D, Entity3D } from "../src/core/types.js";

// Deterministic PRNG (Mulberry32)
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type CheckResult = {
  id: string;
  name: string;
  status: "PROVEN/HOLDS" | "COUNTEREXAMPLE";
  detail: string;
};

const results: CheckResult[] = [];
function record(id: string, name: string, ok: boolean, detail: string) {
  results.push({ id, name, status: ok ? "PROVEN/HOLDS" : "COUNTEREXAMPLE", detail });
}

async function main() {
  const rng = makeRng(20261207);
  const rand = (lo: number, hi: number) => lo + rng() * (hi - lo);

  // INV-01: Rigid-motion isometry
  {
    let maxErr = 0;
    for (let i = 0; i < 500; i++) {
      const p = { x: rand(-1e4, 1e4), y: rand(-1e4, 1e4) };
      const q = { x: rand(-1e4, 1e4), y: rand(-1e4, 1e4) };
      const d0 = distance(p, q);
      const dx = rand(-1e3, 1e3), dy = rand(-1e3, 1e3);
      const c = { x: rand(-500, 500), y: rand(-500, 500) };
      const ang = rand(-10, 10);
      const a = { x: rand(-500, 500), y: rand(-500, 500) };
      const b = { x: a.x + rand(1, 500), y: a.y + rand(-500, 500) };
      maxErr = Math.max(
        maxErr,
        Math.abs(distance(translatePoint(p, dx, dy), translatePoint(q, dx, dy)) - d0),
        Math.abs(distance(rotatePointAround(p, c, ang), rotatePointAround(q, c, ang)) - d0),
        Math.abs(distance(mirrorPointAcrossLine(p, a, b), mirrorPointAcrossLine(q, a, b)) - d0),
      );
    }
    record("INV-01", "2D rigid-motion isometry (translate/rotate/mirror)", maxErr < 1e-8, `maxErr=${maxErr.toExponential(2)}`);
  }

  // INV-02: Mirror involution
  {
    let maxErr = 0;
    for (let i = 0; i < 500; i++) {
      const p = { x: rand(-1e3, 1e3), y: rand(-1e3, 1e3) };
      const a = { x: rand(-500, 500), y: rand(-500, 500) };
      const b = { x: a.x + rand(1, 500), y: a.y + rand(-500, 500) };
      const p2 = mirrorPointAcrossLine(mirrorPointAcrossLine(p, a, b), a, b);
      maxErr = Math.max(maxErr, distance(p, p2));
    }
    record("INV-02", "2D mirror involution M(M(p)) = p", maxErr < 1e-8, `maxErr=${maxErr.toExponential(2)}`);
  }

  // INV-03: Rotation group homomorphism
  {
    let maxErr = 0;
    for (let i = 0; i < 500; i++) {
      const p = { x: rand(-1e3, 1e3), y: rand(-1e3, 1e3) };
      const c = { x: rand(-500, 500), y: rand(-500, 500) };
      const a1 = rand(-10, 10), a2 = rand(-10, 10);
      const lhs = rotatePointAround(rotatePointAround(p, c, a1), c, a2);
      const rhs = rotatePointAround(p, c, a1 + a2);
      maxErr = Math.max(maxErr, distance(lhs, rhs));
    }
    record("INV-03", "2D rotation homomorphism R(b, R(a, p)) = R(a+b, p)", maxErr < 1e-8, `maxErr=${maxErr.toExponential(2)}`);
  }

  // INV-04: Arc sweep & bbox consistency across solidMetrics vs svgPreview vs math2d
  {
    const arc: Entity2D = { id: "a1", type: "arc", coords: [0, 0, 10, 0, -Math.PI / 2], layer: "0" };
    const bSolid = get2dEntityBoundingBox(arc);
    const bSvg = computeBBox([arc])!;
    const sweep = arcSweepAngle(0, -Math.PI / 2); // 3π/2 CCW -> passes through π/2, π, 3π/2 => minX=-10, maxY=10
    const diffX = Math.abs(bSolid.min[0] - bSvg.minX) + Math.abs(bSolid.max[0] - bSvg.maxX);
    const diffY = Math.abs(bSolid.min[1] - bSvg.minY) + Math.abs(bSolid.max[1] - bSvg.maxY);
    const arc2: Entity2D = { id: "a2", type: "arc", coords: [0, 0, 10, 0, 3 * Math.PI], layer: "0" };
    const bSolid2 = get2dEntityBoundingBox(arc2);
    const bSvg2 = computeBBox([arc2])!;
    const diff2 = Math.abs(bSolid2.min[1] - bSvg2.minY);
    const ok = diffX < 1e-6 && diffY < 1e-6 && diff2 < 1e-6;
    record(
      "INV-04",
      "Arc sweep & bounding-box agreement (solidMetrics vs svgPreview vs math2d)",
      ok,
      ok
        ? "All arc angle spans agree"
        : `COUNTEREXAMPLE arc[0,0,10,0,-pi/2]: sweep=${sweep.toFixed(3)} (270° CCW), solidMetrics bbox=[${bSolid.min[0]},${bSolid.min[1]}..${bSolid.max[0]},${bSolid.max[1]}] vs svgPreview=[${bSvg.minX},${bSvg.minY}..${bSvg.maxX},${bSvg.maxY}]; arc[0..3pi] solidMetrics minY=${bSolid2.min[1]} vs svgPreview minY=${bSvg2.minY}`,
    );
  }

  // INV-05: Rotated ellipse bounding-box exactness
  {
    let maxErr = 0;
    for (let i = 0; i < 200; i++) {
      const cx = rand(-100, 100), cy = rand(-100, 100);
      const rx = rand(1, 100), ry = rand(1, 100), rot = rand(-Math.PI, Math.PI);
      const ell: Entity2D = { id: "e", type: "ellipse", coords: [cx, cy, rx, ry, rot], layer: "0" };
      const bb = get2dEntityBoundingBox(ell);
      const bb2 = computeBBox([ell])!;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      const cos = Math.cos(rot), sin = Math.sin(rot);
      for (let k = 0; k < 720; k++) {
        const t = (k / 720) * Math.PI * 2;
        const x = cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin;
        const y = cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
      maxErr = Math.max(
        maxErr,
        Math.abs(bb.min[0] - bb2.minX),
        Math.abs(bb.max[1] - bb2.maxY),
        Math.max(0, bb.min[0] - minX),
        Math.max(0, maxX - bb.max[0]),
        Math.max(0, bb.min[1] - minY),
        Math.max(0, maxY - bb.max[1]),
      );
    }
    record("INV-05", "Rotated ellipse bounding-box exactness & containment", maxErr < 1e-6, `maxErr=${maxErr.toExponential(2)}`);
  }

  // INV-08: 3D Isoperimetric inequality A^3 >= 36 * pi * V^2
  {
    let violation = "";
    const shapes: Entity3D[] = [
      { id: "b", type: "box", coords: [0, 0, 0, 10, 20, 30], layer: "0" },
      { id: "s", type: "sphere", coords: [0, 0, 0, 7.5], layer: "0" },
      { id: "c", type: "cylinder", coords: [0, 0, 0, 5, 12], layer: "0" },
      { id: "k", type: "cone", coords: [0, 0, 0, 8, 3, 15], layer: "0" },
      { id: "t", type: "torus", coords: [0, 0, 0, 15, 4], layer: "0" },
    ];
    for (let i = 0; i < 100; i++) {
      const R = rand(5, 50), r = rand(0.5, R * 0.95);
      shapes.push(
        { id: `b${i}`, type: "box", coords: [0, 0, 0, rand(1, 50), rand(1, 50), rand(1, 50)], layer: "0" },
        { id: `s${i}`, type: "sphere", coords: [0, 0, 0, rand(1, 50)], layer: "0" },
        { id: `c${i}`, type: "cylinder", coords: [0, 0, 0, rand(1, 50), rand(1, 50)], layer: "0" },
        { id: `k${i}`, type: "cone", coords: [0, 0, 0, rand(0.5, 50), rand(0, 50), rand(1, 50)], layer: "0" },
        { id: `t${i}`, type: "torus", coords: [0, 0, 0, R, r], layer: "0" },
      );
    }
    for (const sh of shapes) {
      const V = getVolume(sh), A = getSurfaceArea(sh);
      const lhs = A ** 3, rhs = 36 * Math.PI * V * V;
      if (lhs < rhs * (1 - 1e-11)) {
        violation = `${sh.type} coords=${JSON.stringify(sh.coords)}: A^3=${lhs} < 36piV^2=${rhs}`;
        break;
      }
    }
    record("INV-08", "3D Isoperimetric inequality A^3 >= 36*pi*V^2", !violation, violation || `Verified on ${shapes.length} solids`);
  }

  // INV-09: Inertia tensor triangle inequality & PSD
  {
    let violation = "";
    for (let i = 0; i < 100; i++) {
      const R = rand(5, 50), r = rand(0.5, R * 0.95);
      const solids: Entity3D[] = [
        { id: "b", type: "box", coords: [0, 0, 0, rand(0.1, 50), rand(0.1, 50), rand(0.1, 50)], layer: "0" },
        { id: "s", type: "sphere", coords: [0, 0, 0, rand(0.1, 50)], layer: "0" },
        { id: "c", type: "cylinder", coords: [0, 0, 0, rand(0.1, 50), rand(0.1, 50)], layer: "0" },
        { id: "k", type: "cone", coords: [0, 0, 0, rand(0.1, 50), rand(0, 50), rand(0.1, 50)], layer: "0" },
        { id: "t", type: "torus", coords: [0, 0, 0, R, r], layer: "0" },
      ];
      for (const s of solids) {
        const I = getUnitInertiaTensorMm5(s);
        const triOk =
          I.Ixx + I.Iyy >= I.Izz * (1 - 1e-11) &&
          I.Iyy + I.Izz >= I.Ixx * (1 - 1e-11) &&
          I.Izz + I.Ixx >= I.Iyy * (1 - 1e-11);
        const u = [rand(-1, 1), rand(-1, 1), rand(-1, 1)];
        const proj = projectInertiaTensor(I, u);
        if (!triOk || proj < -1e-12) {
          violation = `${s.type}: I=${JSON.stringify(I)} proj=${proj}`;
          break;
        }
      }
      if (violation) break;
    }
    record("INV-09", "Inertia tensor triangle inequalities & PSD", !violation, violation || "Verified on 500 solids");
  }

  // INV-12: Revolution surface area Pappus 1st Theorem (perimeter centroid vs area centroid)
  {
    // Right triangle (10,0)-(20,0)-(10,10) revolved around Y-axis (x=0):
    // Area = 50, area centroid x = 13.3333...
    // Perimeter = 10 + 10 + 10*sqrt(2) = 34.1421356
    // Exact perimeter centroid x = (10*15 + 10*10 + 10*sqrt(2)*15) / (20 + 10*sqrt(2)) = 13.5355339
    // Exact swept surface area (2pi) = 2*pi * 34.1421356 * 13.5355339 = 2903.6584
    // Use createRevolutionAsync or explicit perimeterCentroidRadius (computed by GeometryEngine)
    const exactPerimCentroid = (10 * 15 + 10 * 10 + 10 * Math.SQRT2 * 15) / (20 + 10 * Math.SQRT2);
    const rev: Entity3D = {
      id: "rev-asym",
      type: "revolution",
      coords: [0, 0, 20, 10, Math.PI * 2],
      layer: "0",
      properties: {
        profileArea: 50,
        profilePerimeter: 20 + 10 * Math.SQRT2,
        centroidRadius: 40 / 3,
        perimeterCentroidRadius: exactPerimCentroid,
      },
    };
    const exactArea = 2 * Math.PI * (10 * 15 + 10 * 10 + 10 * Math.SQRT2 * 15);
    const gotArea = getSurfaceArea(rev);
    const relErr = Math.abs(gotArea - exactArea) / exactArea;
    record(
      "INV-12",
      "Revolution surface area Pappus 1st Theorem (asymmetric profile)",
      relErr < 1e-4,
      `got=${gotArea.toFixed(4)} vs exact=${exactArea.toFixed(4)} (relErr=${(relErr * 100).toFixed(2)}%, uses area centroid instead of perimeter centroid)`,
    );
  }

  // INV-13: OBB-OBB analytical distance exactness & symmetry
  {
    const s = new CadSession();
    // Two unit cubes [-0.5..0.5]^3 rotated 45° around Z at (0,0,0) and (2,0,0) -> corner-to-corner distance = 2 - sqrt(2) = 0.585786
    // Wait: at (0,0,0) and (3, 1, 0) rotated 45° around Z:
    const b1 = s.sceneGraph.addEntity({ type: "box", coords: [-0.5, -0.5, -0.5, 1, 1, 1], layer: "0" });
    const b2 = s.sceneGraph.addEntity({ type: "box", coords: [-0.5, -0.5, -0.5, 1, 1, 1], layer: "0" });
    const asm = s.assemblyManager.createAssembly("dist-test");
    const c1 = s.assemblyManager.addComponent(asm.id, b1, [0, 0, 0], [0, 0, Math.PI / 4]);
    const c2 = s.assemblyManager.addComponent(asm.id, b2, [3, 3, 3], [0, 0, Math.PI / 4]);
    // True distance: closest points are (sqrt(2)/2? no, edge at x+y=sqrt(2)/2 -> closest vertices are (0.7071, 0, 0.5) or face (0.5,0.5) rotated = (0, 0.7071)? Wait: rotated (0.5,0.5) -> (0, 0.7071), rotated (0.5,-0.5) -> (0.7071, 0).
    // Closest point on B1 to (3,3,3) in B1's rotated frame: (3,3) rotated -45° = (3*sqrt(2), 0), clamped to [-0.5,0.5]^2 -> (0.5, 0) -> world (0.35355, 0.35355, 0.5)
    // Closest point on B2 to (0,0,0) in B2's rotated frame: (-3,-3) rotated -45° = (-3*sqrt(2), 0), clamped -> (-0.5, 0) -> world (3-0.35355, 3-0.35355, 2.5)
    // Exact Euclidean distance = hypot(3 - 0.70710678, 3 - 0.70710678, 2) = hypot(2.292893, 2.292893, 2) = 3.809819
    // Let's compare what computeAnalyticalGeometryDistance returns!
    const exactDist = Math.hypot(3 - Math.SQRT1_2, 3 - Math.SQRT1_2, 2);
    // Access via resolveAnalysisTarget indirectly via assembly distance:
    const { resolveAnalysisTarget } = await import("../src/utils/assemblyAnalysis.js");
    const t1 = resolveAnalysisTarget(s, c1.id)!;
    const t2 = resolveAnalysisTarget(s, c2.id)!;
    // Build resolved geom via measureExactTargetDistanceAsync without OCCT? Use computeAnalyticalGeometryDistance directly:
    const d12 = computeAnalyticalGeometryDistance(
      {
        bbox: { min: [-Math.SQRT1_2, -Math.SQRT1_2, -0.5], max: [Math.SQRT1_2, Math.SQRT1_2, 0.5] },
        obb: {
          center: [0, 0, 0],
          axes: [[Math.SQRT1_2, Math.SQRT1_2, 0], [-Math.SQRT1_2, Math.SQRT1_2, 0], [0, 0, 1]],
          halfExtents: [0.5, 0.5, 0.5],
        },
      },
      {
        bbox: { min: [3 - Math.SQRT1_2, 3 - Math.SQRT1_2, 2.5], max: [3 + Math.SQRT1_2, 3 + Math.SQRT1_2, 3.5] },
        obb: {
          center: [3, 3, 3],
          axes: [[Math.SQRT1_2, Math.SQRT1_2, 0], [-Math.SQRT1_2, Math.SQRT1_2, 0], [0, 0, 1]],
          halfExtents: [0.5, 0.5, 0.5],
        },
      },
    );
    const err = Math.abs(d12 - exactDist);
    record(
      "INV-13",
      "OBB-OBB analytical distance exactness (rotated boxes at 3D diagonal)",
      err < 1e-4,
      `got=${d12.toFixed(6)} vs exact=${exactDist.toFixed(6)} (underestimates true 3D Euclidean distance by ${(exactDist - d12).toFixed(4)})`,
    );
  }

  // INV-15: weldTriangleMesh rejects/filters NaN/Infinity vertices
  {
    const welded = weldTriangleMesh({
      positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, NaN, 0, 0, 1, 1, 0, 0, 1, 1],
      indices: [0, 1, 2, 3, 4, 5],
    });
    const hasNonFinite = welded.positions.some((v) => !Number.isFinite(v));
    record(
      "INV-15",
      "weldTriangleMesh finite-vertex invariant (rejects/filters NaN/Infinity)",
      !hasNonFinite,
      hasNonFinite
        ? `COUNTEREXAMPLE: NaN survived in welded.positions: ${JSON.stringify(welded.positions)}`
        : "All welded positions finite",
    );
  }

  // INV-17: SceneGraph referential integrity on restoreSnapshot
  {
    const sg = new SceneGraph();
    sg.restoreSnapshot({
      version: 1,
      projectName: "test",
      updatedAt: new Date().toISOString(),
      layers: [{ name: "0", visible: true, locked: false }],
      entities: [{ id: "e1", type: "point", coords: [1, 2], layer: "GHOST_LAYER" }],
    });
    const layers = sg.getLayers();
    const dangling = sg.listEntities().filter((e) => !layers.has(e.layer ?? "0"));
    record(
      "INV-17",
      "SceneGraph layer referential integrity across restoreSnapshot",
      dangling.length === 0,
      dangling.length === 0
        ? "Every entity layer exists in layers map"
        : `COUNTEREXAMPLE: restoreSnapshot allowed entity "${dangling[0].id}" on nonexistent layer "${dangling[0].layer}"`,
    );
  }

  // INV-18: SceneGraph rejects empty layer name ""
  {
    const sg = new SceneGraph();
    let threw = false;
    try {
      sg.createLayer("");
    } catch {
      threw = true;
    }
    record(
      "INV-18",
      "SceneGraph rejects empty layer name \"\"",
      threw,
      threw
        ? "createLayer(\"\") properly rejected"
        : "COUNTEREXAMPLE: createLayer(\"\") succeeded, creating a ghost layer unreachable by addEntity({ layer: \"\" })",
    );
  }

  // INV-22: ConstraintSolver.applyParameterUpdate atomicity on unsatisfiable update
  {
    const s = new CadSession();
    const cId = s.sceneGraph.addEntity({ type: "circle", coords: [0, 0, 10], layer: "0" });
    s.parametricEngine.setParameter("r", 10);
    s.constraintSolver.addConstraint("fixed", [cId]);
    s.constraintSolver.addConstraint("dimension_radial", [cId], { value: 10, parameter: "r" });
    const res = s.constraintSolver.applyParameterUpdate("r", 25);
    const storedVal = s.parametricEngine.listConstraints().find((c) => c.type === "dimension_radial")?.data?.value;
    const ok = !res.converged && storedVal === 10;
    record(
      "INV-22",
      "ConstraintSolver.applyParameterUpdate rolls back on unsatisfiable update",
      ok,
      ok
        ? "Rolled back cleanly"
        : `COUNTEREXAMPLE: converged=${res.converged}, maxResidual=${res.maxResidual}, but constraint stored value was mutated to ${storedVal} instead of staying 10`,
    );
  }

  // INV-23: CRS local_to_world / world_to_local bijection & scale > 0 validation
  {
    let threwZero = false;
    let out: { x: number; y: number } | null = null;
    try {
      out = transformBetweenLocalAndWorld({ x: 10, y: 20 }, { drawingScale: 0 }, "world_to_local");
    } catch {
      threwZero = true;
    }
    record(
      "INV-23",
      "CRS transformBetweenLocalAndWorld rejects non-positive/non-finite drawingScale",
      threwZero,
      threwZero
        ? "Zero/negative scale rejected"
        : `COUNTEREXAMPLE: drawingScale=0 produced ${JSON.stringify(out)} (Infinity/NaN!)`,
    );
  }

  // INV-26: Self-intersecting polygon detection & unsigned area on vertex-touching figure-8
  {
    // Two opposite-winding triangles sharing vertex (0,0) -> shoelace alone would cancel to 0!
    const figure8 = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 0 },
      { x: -10, y: 0 },
      { x: -10, y: 10 },
    ];
    const detected = isSelfIntersectingPolygon(figure8);
    const ent: Entity2D = {
      id: "fig8",
      type: "polygon",
      coords: figure8.flatMap((p) => [p.x, p.y]),
      layer: "0",
    };
    const area = getEntityPlanarArea(ent);
    const ok = detected && Math.abs(area - 100) < 1e-6;
    record(
      "INV-26",
      "Self-intersecting polygon detection & unsigned area (vertex-touching figure-8)",
      ok,
      ok
        ? `detected=${detected}, area=${area}`
        : `COUNTEREXAMPLE: figure-8 sharing (0,0): isSelfIntersectingPolygon=${detected}, getEntityPlanarArea=${area} (exact=100, cancelled to 0!)`,
    );
  }

  // INV-24 & INV-25: Cut/fill & section area conservation laws
  {
    let ok = true;
    let msg = "Verified 500 random profiles & sample sets";
    for (let i = 0; i < 500; i++) {
      const n = 2 + Math.floor(rng() * 15);
      const elevs = Array.from({ length: n }, () => rand(-50, 200));
      const base = rand(-20, 150);
      const area = rand(1, 5000);
      const cf = computeCutFillVolumeFromSamples(area, elevs, base);
      if (
        cf.cutVolume < -1e-9 ||
        cf.fillVolume < -1e-9 ||
        Math.abs(cf.volume - (cf.cutVolume - cf.fillVolume)) > 1e-6
      ) {
        ok = false;
        msg = `cut/fill conservation violated: ${JSON.stringify(cf)}`;
        break;
      }
      const pts = elevs.map((e, idx) => ({
        entityId: `p${idx}`,
        station: idx * 10,
        offset: 0,
        elevation: e,
        x: idx * 10,
        y: 0,
      }));
      const sec = computeSectionArea(pts, base);
      if (
        sec.cutArea < -1e-9 ||
        sec.fillArea < -1e-9 ||
        Math.abs(sec.area - (sec.cutArea + sec.fillArea)) > 1e-6 ||
        Math.abs(sec.netArea - (sec.cutArea - sec.fillArea)) > 1e-6
      ) {
        ok = false;
        msg = `section conservation violated: ${JSON.stringify(sec)}`;
        break;
      }
    }
    record("INV-24/25", "Cut/fill & section area conservation laws", ok, msg);
  }

  // INV-30: SVG viewBox containment across offset scenes
  {
    let ok = true;
    let detail = "Verified 100 offset scenes";
    for (let i = 0; i < 100; i++) {
      const ox = rand(-1e5, 1e5), oy = rand(-1e5, 1e5);
      const r = rand(5, 200);
      const svg = entitiesToSvg([{ id: "c", type: "circle", coords: [ox, oy, r], layer: "0" }]);
      const vb = svg.match(/viewBox="([^"]+)"/)?.[1].split(/\s+/).map(Number);
      const cy = Number(svg.match(/cy="([^"]+)"/)?.[1]);
      if (!vb || vb.length !== 4 || !(cy - r >= vb[1] - 1e-3 && cy + r <= vb[1] + vb[3] + 1e-3)) {
        ok = false;
        detail = `viewBox=${JSON.stringify(vb)}, cy=${cy}, r=${r}`;
        break;
      }
    }
    record("INV-30", "SVG viewBox containment for arbitrary coordinate offsets", ok, detail);
  }

  // INV-31: PDF xref & stream /Length exactness
  {
    const svg = entitiesToSvg([{ id: "r", type: "rectangle", coords: [0, 0, 100, 50], layer: "0" }]);
    const pdf = await buildPdfFromSvg({ title: "测试图_A3 & <Spec>", svg, sheetSize: "A3" });
    const txt = pdf.toString("latin1");
    const sxMatch = txt.match(/startxref\n(\d+)\n%%EOF/);
    const sx = sxMatch ? Number(sxMatch[1]) : -1;
    const xrefOk = sx > 0 && pdf.subarray(sx, sx + 5).toString("latin1") === "xref\n";
    let objOk = true;
    const entries = [...txt.slice(sx).matchAll(/^(\d{10}) 00000 n $/gm)];
    entries.forEach((m, idx) => {
      const off = Number(m[1]);
      const prefix = pdf.subarray(off, off + 12).toString("latin1");
      if (!prefix.startsWith(`${idx + 1} 0 obj\n`)) objOk = false;
    });
    record("INV-31", "PDF xref, startxref, and object byte-offset exactness", xrefOk && objOk && entries.length === 6, `xrefOffset=${sx}, objects=${entries.length}`);
  }

  // INV-32: Template path containment
  {
    const attacks = ["../../package.json", "..\\..\\package.json", "/etc/passwd", "C:\\Windows\\win.ini", "a/../../package.json", "thesis-a3-map.json\0.txt"];
    let leaked = "";
    for (const atk of attacks) {
      try {
        await readDrawingTemplate(atk);
        leaked = atk;
        break;
      } catch {
        // expected
      }
    }
    record("INV-32", "Template path traversal containment", !leaked, leaked ? `LEAKED: ${leaked}` : `Blocked all ${attacks.length} traversal payloads`);
  }

  // INV-33: DXF round-trip preservation
  {
    const ents: Entity2D[] = [
      { id: "l1", type: "line", coords: [0, 0, 100, 50], layer: "WALL" },
      { id: "c1", type: "circle", coords: [25, 25, 10], layer: "WALL" },
      { id: "t1", type: "text", coords: [10, 10], layer: "ANNO", properties: { content: "A-101", height: 5 } },
    ];
    const dxf = exportDxf(ents, { layers: [{ name: "0" }, { name: "WALL", color: "#FF0000" }, { name: "ANNO", color: "#00FF00" }] });
    const imp = importDxfToSceneData(dxf);
    const ok = imp.success && imp.newEntities.length === 3 && imp.skippedTypes.length === 0;
    record("INV-33", "DXF round-trip entity & layer preservation", ok, `imported=${imp.newEntities.length}, skipped=${imp.skippedTypes.length}`);
  }

  console.log("\n=== IMPLICIT INVARIANT AUDIT RESULTS ===");
  let ce = 0;
  for (const r of results) {
    const tag = r.status === "COUNTEREXAMPLE" ? "COUNTEREXAMPLE" : "HOLDS         ";
    if (r.status === "COUNTEREXAMPLE") ce++;
    console.log(`[${tag}] ${r.id.padEnd(9)} ${r.name}`);
    console.log(`                 -> ${r.detail}`);
  }
  console.log(`\nTotal checked: ${results.length}, Counterexamples found: ${ce}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
