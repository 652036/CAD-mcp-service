import test from "node:test";
import assert from "node:assert/strict";
import { OpenCascadeAdapter } from "../src/core/OpenCascadeAdapter.js";
import {
  buildStandalonePrimitiveShapeOcct,
  computeOcctMetricsForShape,
  createOcctShapeDeduplicator,
} from "../src/core/GeometryEngine.js";
import { snapZero } from "../src/utils/common.js";
import type { SolidTopologyData } from "../src/utils/solidMetrics.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctAny = Record<string, any>;
type Vec3 = [number, number, number];

let cachedOc: OcctAny | null = null;

async function getOcct(): Promise<OcctAny> {
  if (cachedOc) return cachedOc;
  const adapter = new OpenCascadeAdapter();
  const status = await adapter.getStatus();
  assert.equal(status.available, true, `OCCT must be available: ${status.available ? "" : status.reason}`);
  const oc = adapter.getLoadedModule();
  assert.ok(oc, "Loaded OCCT module must be present");
  cachedOc = oc as OcctAny;
  return cachedOc;
}

function makePrism(oc: OcctAny, sides: number, radius = 10, height = 20): unknown {
  const poly = new oc.BRepBuilderAPI_MakePolygon_1();
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    poly.Add_1(new oc.gp_Pnt_3(radius * Math.cos(a), radius * Math.sin(a), 0));
  }
  poly.Close();
  const face = new oc.BRepBuilderAPI_MakeFace_15(poly.Wire(), true).Face();
  return new oc.BRepPrimAPI_MakePrism_1(face, new oc.gp_Vec_4(0, 0, height), false, true).Shape();
}

const snap = (n: number) => (Number.isFinite(n) ? snapZero(n, 1e-11) : 0);
const cleanVec3 = (v: Vec3): Vec3 => [snap(v[0]), snap(v[1]), snap(v[2])];
const normalize3 = (v: Vec3): Vec3 => {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len <= 1e-12 ? [0, 0, 1] : [snap(v[0] / len), snap(v[1] / len), snap(v[2] / len)];
};

function classifyAxisFaceName([nx, ny, nz]: Vec3): string | undefined {
  if (nx < -0.999) return "left";
  if (nx > 0.999) return "right";
  if (ny < -0.999) return "front";
  if (ny > 0.999) return "back";
  if (nz < -0.999) return "bottom";
  if (nz > 0.999) return "top";
  return undefined;
}

/** Reference linear-scan topology extractor matching the original pre-optimization behavior. */
function extractTopologyLinearReference(oc: OcctAny, shape: unknown, entityType?: string): SolidTopologyData {
  const forEachTopo = (target: unknown, shapeEnum: unknown, fn: (cur: OcctAny) => void) => {
    const exp = new oc.TopExp_Explorer_2(target, shapeEnum, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
    while (exp.More()) {
      fn(exp.Current());
      exp.Next();
    }
  };

  const st = oc.GeomAbs_SurfaceType;
  const surfNames: Array<[unknown, string]> = [
    [st?.GeomAbs_Plane, "plane"],
    [st?.GeomAbs_Cylinder, "cylinder"],
    [st?.GeomAbs_Cone, "cone"],
    [st?.GeomAbs_Sphere, "sphere"],
    [st?.GeomAbs_Torus, "torus"],
    [st?.GeomAbs_BSplineSurface, "bspline"],
  ];

  const faces: SolidTopologyData["faces"] = [];
  const seenFaces: OcctAny[] = [];
  forEachTopo(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (cur) => {
    const face = oc.TopoDS.Face_1(cur);
    if (seenFaces.some((f) => f.IsSame(face))) return;
    seenFaces.push(face);
    const props = new oc.GProp_GProps_1();
    oc.BRepGProp.SurfaceProperties_1(face, props, false, false);
    const c = props.CentreOfMass();
    let normal: Vec3 = [0, 0, 1];
    let surfaceType = "surface";
    try {
      const surf = new oc.BRepAdaptor_Surface_2(face, true);
      const uMin = surf.FirstUParameter(), uMax = surf.LastUParameter();
      const vMin = surf.FirstVParameter(), vMax = surf.LastVParameter();
      const sl = new oc.BRepLProp_SLProps_1(
        surf,
        Number.isFinite(uMin) && Number.isFinite(uMax) ? (uMin + uMax) / 2 : 0,
        Number.isFinite(vMin) && Number.isFinite(vMax) ? (vMin + vMax) / 2 : 0,
        1,
        1e-6,
      );
      if (sl.IsNormalDefined()) {
        const n = sl.Normal();
        const sign = face.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED ? -1 : 1;
        normal = normalize3([n.X() * sign, n.Y() * sign, n.Z() * sign]);
      }
      surfaceType = surfNames.find(([en]) => en === surf.GetType())?.[1] ?? "surface";
    } catch { /* keep fallback */ }
    faces.push({
      id: `face_${faces.length + 1}`,
      normal,
      center: cleanVec3([c.X(), c.Y(), c.Z()]),
      area: snap(props.Mass()),
      surfaceType,
    });
  });

  if (entityType === "box" || (faces.length === 6 && faces.every((f) => f.surfaceType === "plane"))) {
    const labels = faces.map((f) => classifyAxisFaceName(f.normal));
    if (labels.every(Boolean) && new Set(labels).size === faces.length) {
      faces.forEach((f, i) => { f.id = labels[i]!; });
    }
  } else if (
    (entityType === "cylinder" && faces.length === 3) ||
    (entityType === "cone" && (faces.length === 2 || faces.length === 3))
  ) {
    const sideType = entityType === "cylinder" ? "cylinder" : "cone";
    const sideName = entityType === "cylinder" ? "side" : "lateral";
    for (const f of faces) {
      f.id = f.surfaceType === sideType ? sideName : f.normal[2] > 0.99 ? "top" : f.normal[2] < -0.99 ? "bottom" : f.id;
    }
  } else if ((entityType === "sphere" || entityType === "torus") && faces.length === 1) {
    faces[0].id = "surface";
  }

  const edges: SolidTopologyData["edges"] = [];
  const seenEdges: OcctAny[] = [];
  forEachTopo(shape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (cur) => {
    const edge = oc.TopoDS.Edge_1(cur);
    if (seenEdges.some((e) => e.IsSame(edge)) || oc.BRep_Tool.Degenerated(edge)) return;
    seenEdges.push(edge);
    const lp = new oc.GProp_GProps_1();
    oc.BRepGProp.LinearProperties(edge, lp, false, false);
    const pts: Vec3[] = [];
    try {
      forEachTopo(edge, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (vc) => {
        const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex_1(vc));
        pts.push(cleanVec3([p.X(), p.Y(), p.Z()]));
      });
    } catch { /* ignore */ }
    const start: Vec3 = pts[0] ?? [0, 0, 0];
    const end: Vec3 = pts.length >= 2 ? pts[pts.length - 1] : start;
    edges.push({ id: `edge_${edges.length + 1}`, start, end, length: snap(lp.Mass()) });
  });

  const vertices: Vec3[] = [];
  const vKeys = new Set<string>();
  forEachTopo(shape, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (vc) => {
    const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex_1(vc));
    const pt = cleanVec3([p.X(), p.Y(), p.Z()]);
    const key = `${pt[0].toFixed(6)},${pt[1].toFixed(6)},${pt[2].toFixed(6)}`;
    if (!vKeys.has(key)) {
      vKeys.add(key);
      vertices.push(pt);
    }
  });

  return { faces, edges, vertices };
}

test("hash-bucket topology extraction matches linear deduplication for box, cylinder, sphere, and 128-sided prism", async () => {
  const oc = await getOcct();

  const cases: Array<{ name: string; entityType: string; shape: unknown; expectedFaces: number; expectedEdges: number }> = [
    {
      name: "box",
      entityType: "box",
      shape: buildStandalonePrimitiveShapeOcct(oc, { type: "box", coords: [0, 0, 0, 10, 20, 30] }),
      expectedFaces: 6,
      expectedEdges: 12,
    },
    {
      name: "cylinder",
      entityType: "cylinder",
      shape: buildStandalonePrimitiveShapeOcct(oc, { type: "cylinder", coords: [0, 0, 0, 8, 25] }),
      expectedFaces: 3,
      expectedEdges: 3,
    },
    {
      name: "sphere (with degenerated pole edges)",
      entityType: "sphere",
      shape: buildStandalonePrimitiveShapeOcct(oc, { type: "sphere", coords: [0, 0, 0, 12] }),
      expectedFaces: 1,
      expectedEdges: 1,
    },
    {
      name: "128-sided prism",
      entityType: "prism",
      shape: makePrism(oc, 128),
      expectedFaces: 130,
      expectedEdges: 384,
    },
  ];

  // Confirm sphere actually contains degenerated edges that must be skipped
  const sphereShape = cases[2].shape;
  let sphereRawEdges = 0;
  let sphereDegeneratedEdges = 0;
  const exp = new oc.TopExp_Explorer_2(sphereShape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  while (exp.More()) {
    sphereRawEdges++;
    if (oc.BRep_Tool.Degenerated(oc.TopoDS.Edge_1(exp.Current()))) sphereDegeneratedEdges++;
    exp.Next();
  }
  assert.ok(sphereRawEdges > 1 && sphereDegeneratedEdges > 0, "sphere should have degenerated pole edges");

  for (const tc of cases) {
    assert.ok(tc.shape, `${tc.name} shape should be constructed`);
    const actual = computeOcctMetricsForShape(oc, tc.shape, tc.entityType, false).topology;
    const expected = extractTopologyLinearReference(oc, tc.shape, tc.entityType);

    assert.equal(actual.faces.length, tc.expectedFaces, `${tc.name} face count`);
    assert.equal(actual.edges.length, tc.expectedEdges, `${tc.name} edge count`);
    assert.deepEqual(actual, expected, `${tc.name} topology must exactly match linear deduplication`);
  }
});

test("createOcctShapeDeduplicator resolves forced hash collisions via IsSame and handles HashCode fallbacks", () => {
  // 1. Forced hash collisions with distinct shapes
  const dedup = createOcctShapeDeduplicator();
  const shapeA = { id: "A", HashCode: () => 42, IsSame: (other: OcctAny) => other.id === "A" };
  const shapeB = { id: "B", HashCode: () => 42, IsSame: (other: OcctAny) => other.id === "B" };
  const shapeADup = { id: "A", HashCode: () => 42, IsSame: (other: OcctAny) => other.id === "A" };

  assert.equal(dedup.add(shapeA), true);
  assert.equal(dedup.add(shapeB), true, "distinct shape with colliding hash must not be dropped");
  assert.equal(dedup.add(shapeADup), false, "duplicate shape in colliding bucket must be rejected via IsSame");

  // 2. Fallback to oc.TopTools_ShapeMapHasher.HashCode when shape lacks HashCode
  let hasherCalls = 0;
  const mockOc = {
    TopTools_ShapeMapHasher: {
      HashCode: (s: OcctAny, upper: number) => {
        hasherCalls++;
        assert.equal(upper, 2147483647);
        return s.hash;
      },
    },
  };
  const hasherDedup = createOcctShapeDeduplicator(mockOc);
  const s1 = { id: "1", hash: 7, IsSame: (o: OcctAny) => o.id === "1" };
  const s2 = { id: "2", hash: 7, IsSame: (o: OcctAny) => o.id === "2" };
  const s1Dup = { id: "1", hash: 7, IsSame: (o: OcctAny) => o.id === "1" };

  assert.equal(hasherDedup.add(s1), true);
  assert.equal(hasherDedup.add(s2), true);
  assert.equal(hasherDedup.add(s1Dup), false);
  assert.equal(hasherCalls, 3);

  // 3. Fallback to bucket 0 when neither shape.HashCode nor TopTools_ShapeMapHasher.HashCode exists
  const fallbackDedup = createOcctShapeDeduplicator({});
  const f1 = { id: "x", IsSame: (o: OcctAny) => o.id === "x" };
  const f2 = { id: "y", IsSame: (o: OcctAny) => o.id === "y" };
  const f1Dup = { id: "x", IsSame: (o: OcctAny) => o.id === "x" };

  assert.equal(fallbackDedup.add(f1), true);
  assert.equal(fallbackDedup.add(f2), true);
  assert.equal(fallbackDedup.add(f1Dup), false);
});

test("createOcctShapeDeduplicator rejects oppositely oriented duplicate OCCT shapes", async () => {
  const oc = await getOcct();
  const box = buildStandalonePrimitiveShapeOcct(oc, { type: "box", coords: [0, 0, 0, 10, 10, 10] });

  const faces: OcctAny[] = [];
  const faceExp = new oc.TopExp_Explorer_2(box, oc.TopAbs_ShapeEnum.TopAbs_FACE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  while (faceExp.More()) {
    faces.push(oc.TopoDS.Face_1(faceExp.Current()));
    faceExp.Next();
  }
  assert.ok(faces.length >= 2);

  const faceDedup = createOcctShapeDeduplicator(oc);
  assert.equal(faceDedup.add(faces[0]), true);
  assert.equal(faceDedup.add(faces[0].Reversed()), false, "reversed duplicate face must be rejected");
  assert.equal(faceDedup.add(faces[1]), true, "distinct face must be accepted");

  // Also verify with real OCCT edges under forced hash collisions
  const edges: OcctAny[] = [];
  const edgeExp = new oc.TopExp_Explorer_2(box, oc.TopAbs_ShapeEnum.TopAbs_EDGE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  while (edgeExp.More()) {
    edges.push(oc.TopoDS.Edge_1(edgeExp.Current()));
    edgeExp.Next();
  }
  const uniqueEdges: OcctAny[] = [];
  const realEdgeDedup = createOcctShapeDeduplicator(oc);
  for (const e of edges) {
    if (realEdgeDedup.add(e)) uniqueEdges.push(e);
  }
  assert.equal(uniqueEdges.length, 12, "box must have 12 unique edges after deduplicating opposite orientations");
  assert.equal(realEdgeDedup.add(uniqueEdges[0].Reversed()), false, "reversed duplicate edge must be rejected");
});

test("computeOcctMetricsForShape IsSame calls scale linearly with face and edge counts", async () => {
  const oc = await getOcct();
  const origIsSame = oc.TopoDS_Shape.prototype.IsSame;
  let isSameCalls = 0;

  oc.TopoDS_Shape.prototype.IsSame = function (...args: unknown[]) {
    isSameCalls++;
    return origIsSame.apply(this, args);
  };

  try {
    const prism32 = makePrism(oc, 32);
    isSameCalls = 0;
    const metrics32 = computeOcctMetricsForShape(oc, prism32, "prism", false);
    const calls32 = isSameCalls;

    const prism128 = makePrism(oc, 128);
    isSameCalls = 0;
    const metrics128 = computeOcctMetricsForShape(oc, prism128, "prism", false);
    const calls128 = isSameCalls;

    const total32 = metrics32.topology.faces.length + metrics32.topology.edges.length;
    const total128 = metrics128.topology.faces.length + metrics128.topology.edges.length;

    // With hash buckets, each duplicate edge triggers ~1 IsSame call (linear O(F + E)),
    // whereas linear scans produce 9,777 calls for 32-sided and 155,841 calls for 128-sided prisms.
    assert.ok(
      calls32 <= total32 * 2,
      `32-sided prism IsSame calls (${calls32}) must be O(F + E) (<= ${total32 * 2})`,
    );
    assert.ok(
      calls128 <= total128 * 2,
      `128-sided prism IsSame calls (${calls128}) must be O(F + E) (<= ${total128 * 2})`,
    );

    const growthRatio = calls128 / Math.max(1, calls32);
    assert.ok(
      growthRatio < 6,
      `IsSame call growth from 32 to 128 sides should be ~4x (linear), got ${growthRatio.toFixed(2)}x (${calls32} -> ${calls128})`,
    );
  } finally {
    oc.TopoDS_Shape.prototype.IsSame = origIsSame;
  }
});
