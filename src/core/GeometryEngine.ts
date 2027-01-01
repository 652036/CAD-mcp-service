import { randomUUID } from "node:crypto";
import type { Entity, Entity3D, NewEntity3D } from "./types.js";
import { SceneGraph } from "./SceneGraph.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { ensureLayerForCreate as ensureSceneLayer, fastClone, snapZero } from "../utils/common.js";
import { isOcctWasmFatalError, OpenCascadeAdapter, type OpenCascadeModule, type OpenCascadeStatus } from "./OpenCascadeAdapter.js";
import {
  getSharedOcctWorkerHost,
  type OcctEntitySnapshot,
  type OcctWorkerHost,
} from "./OcctWorkerHost.js";
import {
  getBoundingBox3D, getStoredOcctMetrics, type BoundingBox3D, type SolidEdgeInfo,
  type SolidFaceInfo, type SolidGeometryMetrics, type SolidMeshData, type SolidTopologyData,
} from "../utils/solidMetrics.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctAny = Record<string, any>;
type Vec3 = [number, number, number];
type PlaneFrame = { origin: Vec3; normal: Vec3 };
export type Transform3D = { position: readonly [number, number, number]; rotation: readonly [number, number, number] };
type Profile2DSummary = { area: number; perimeter: number; centroid: [number, number]; bbox: BoundingBox3D; points: [number, number][] };
type RawFace = SolidFaceInfo & { face: unknown };
type RawEdge = SolidEdgeInfo & { edge: unknown; degenerated: boolean };

export const snap = (n: number) => (Number.isFinite(n) ? snapZero(n, 1e-11) : 0);
const cleanVec3 = (v: Vec3): Vec3 => [snap(v[0]), snap(v[1]), snap(v[2])];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize3 = (v: Vec3): Vec3 => {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len <= 1e-12 ? [0, 0, 1] : [snap(v[0] / len), snap(v[1] / len), snap(v[2] / len)];
};
export const assertOcctDone = (op: OcctAny, msg: string) => { if (typeof op.IsDone === "function" && !op.IsDone()) throw new Error(msg); };
export const getProfileZ = (entity: Entity) => {
  const z = entity.properties?.z ?? entity.properties?.elevation;
  return typeof z === "number" && Number.isFinite(z) ? z : 0;
};
function forEachTopo(oc: OcctAny, shape: unknown, shapeEnum: unknown, fn: (cur: OcctAny) => void): void {
  const exp = new oc.TopExp_Explorer_2(shape, shapeEnum, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  while (exp.More()) { fn(exp.Current()); exp.Next(); }
}

function sampleEllipsePoints(cx: number, cy: number, rx: number, ry: number, rot: number, segments = 64): [number, number][] {
  const cos = Math.cos(rot), sin = Math.sin(rot);
  return Array.from({ length: segments }, (_, i) => {
    const t = (i / segments) * Math.PI * 2, lx = rx * Math.cos(t), ly = ry * Math.sin(t);
    return [cx + lx * cos - ly * sin, cy + lx * sin + ly * cos] as [number, number];
  });
}

function sampleArcPoints(cx: number, cy: number, r: number, start: number, end: number, segments = 48): [number, number][] {
  const sweep = Math.abs(end - start) < 1e-9 ? Math.PI * 2 : end - start;
  return Array.from({ length: segments + 1 }, (_, i) => {
    const a = start + (sweep * i) / segments;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as [number, number];
  });
}

function polygonAreaAndCentroid(pts: [number, number][]) {
  if (pts.length < 3) return { area: 0, perimeter: 0, centroid: [0, 0] as [number, number] };
  let signed2 = 0, cxSum = 0, cySum = 0, perimeter = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % pts.length], cross = x0 * y1 - x1 * y0;
    signed2 += cross; cxSum += (x0 + x1) * cross; cySum += (y0 + y1) * cross;
    perimeter += Math.hypot(x1 - x0, y1 - y0);
  }
  const area = Math.abs(signed2) / 2;
  if (area <= 1e-12) {
    return { area: 0, perimeter, centroid: [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length] as [number, number] };
  }
  return { area, perimeter, centroid: [cxSum / (3 * signed2), cySum / (3 * signed2)] as [number, number] };
}

export function analyze2dProfile(entity: Entity): Profile2DSummary {
  const bbox = getBoundingBox3D(entity), c = entity.coords ?? [];
  switch (entity.type) {
    case "rectangle": {
      const [x = 0, y = 0, w = 0, h = 0] = c;
      return { area: Math.abs(w * h), perimeter: 2 * (Math.abs(w) + Math.abs(h)), centroid: [x + w / 2, y + h / 2], bbox, points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] };
    }
    case "circle": {
      const [cx = 0, cy = 0, r = 0] = c, ar = Math.abs(r);
      return { area: Math.PI * ar * ar, perimeter: 2 * Math.PI * ar, centroid: [cx, cy], bbox, points: sampleEllipsePoints(cx, cy, ar, ar, 0) };
    }
    case "ellipse": {
      const [cx = 0, cy = 0, rx = 0, ry = 0, rot = 0] = c, a = Math.abs(rx), b = Math.abs(ry);
      const hVal = ((a - b) * (a - b)) / Math.max(1e-12, (a + b) * (a + b));
      return { area: Math.PI * a * b, perimeter: Math.PI * (a + b) * (1 + (3 * hVal) / (10 + Math.sqrt(4 - 3 * hVal))), centroid: [cx, cy], bbox, points: sampleEllipsePoints(cx, cy, a, b, rot) };
    }
    case "polygon":
    case "polyline": {
      const pts: [number, number][] = [];
      for (let i = 0; i + 1 < c.length; i += 2) {
        const prev = pts[pts.length - 1];
        if (!prev || Math.hypot(c[i] - prev[0], c[i + 1] - prev[1]) > 1e-9) pts.push([c[i], c[i + 1]]);
      }
      if (pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-9) pts.pop();
      return { ...polygonAreaAndCentroid(pts), bbox, points: pts };
    }
    case "arc": {
      const [cx = 0, cy = 0, r = 0, start = 0, end = Math.PI * 2] = c;
      const pts = sampleArcPoints(cx, cy, Math.abs(r), start, end);
      return { ...polygonAreaAndCentroid(pts), bbox, points: pts };
    }
    default:
      throw new Error(`Unsupported 2D profile entity type "${entity.type}". Expected rectangle, circle, ellipse, polygon, polyline, or arc.`);
  }
}

function buildPolygonWireOcct(oc: OcctAny, points3d: Vec3[], close: boolean): unknown {
  const poly = new oc.BRepBuilderAPI_MakePolygon_1();
  for (const [x, y, z] of points3d) poly.Add_1(new oc.gp_Pnt_3(x, y, z));
  if (close) poly.Close();
  return poly.Wire();
}

/** Unified plane-parameterized profile wire builder (XY at z or arbitrary 3D PlaneFrame). */
export function buildProfileWireOcct(oc: OcctAny, entity: Entity, zOrPlane?: number | PlaneFrame): unknown {
  const c = entity.coords ?? [], onPlane = typeof zOrPlane === "object";
  const z = onPlane ? 0 : (zOrPlane ?? getProfileZ(entity));
  const origin: Vec3 = onPlane ? zOrPlane.origin : [0, 0, z];
  const n: Vec3 = onPlane ? normalize3(zOrPlane.normal) : [0, 0, 1];
  const uAxis: Vec3 = onPlane ? normalize3(cross3(Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], n)) : [1, 0, 0];
  const vAxis: Vec3 = onPlane ? cross3(n, uAxis) : [0, 1, 0];

  if (entity.type === "circle") {
    const r = onPlane ? Math.abs(c[2] ?? 0) : (c[2] ?? 0);
    if (r <= 0) throw new Error("Circle profile must have positive radius");
    const ctr: Vec3 = onPlane ? origin : [c[0] ?? 0, c[1] ?? 0, z];
    const ax2 = new oc.gp_Ax2_2(new oc.gp_Pnt_3(...ctr), new oc.gp_Dir_4(...n), new oc.gp_Dir_4(...uAxis));
    return new oc.BRepBuilderAPI_MakeWire_2(new oc.BRepBuilderAPI_MakeEdge_8(new oc.gp_Circ_2(ax2, r)).Edge()).Wire();
  }
  if (!onPlane && entity.type === "ellipse") {
    const [cx = 0, cy = 0, rx = 0, ry = 0, rot = 0] = c;
    if (rx <= 0 || ry <= 0) throw new Error("Ellipse profile must have positive radii");
    const ang = ry > rx ? rot + Math.PI / 2 : rot;
    const ax2 = new oc.gp_Ax2_2(new oc.gp_Pnt_3(cx, cy, z), new oc.gp_Dir_4(0, 0, 1), new oc.gp_Dir_4(Math.cos(ang), Math.sin(ang), 0));
    return new oc.BRepBuilderAPI_MakeWire_2(new oc.BRepBuilderAPI_MakeEdge_12(new oc.gp_Elips_2(ax2, Math.max(rx, ry), Math.min(rx, ry))).Edge()).Wire();
  }
  const summary = analyze2dProfile(entity);
  if (summary.points.length < 3 || summary.area <= 1e-9) throw new Error(`Profile "${entity.id}" has zero area or fewer than 3 distinct points`);
  const [ox, oy] = onPlane ? summary.centroid : [0, 0];
  return buildPolygonWireOcct(oc, summary.points.map(([px, py]) => {
    const dx = px - ox, dy = py - oy;
    return [origin[0] + dx * uAxis[0] + dy * vAxis[0], origin[1] + dx * uAxis[1] + dy * vAxis[1], origin[2] + dx * uAxis[2] + dy * vAxis[2]] as Vec3;
  }), true);
}

export function buildPathWireOcct(oc: OcctAny, pathEntity: Entity): { wire: unknown; startPoint: Vec3; startTangent: Vec3 } {
  const z = getProfileZ(pathEntity), c = pathEntity.coords ?? [];
  const fromPts = (pts: Vec3[], close: boolean) => ({
    wire: buildPolygonWireOcct(oc, pts, close),
    startPoint: pts[0],
    startTangent: normalize3([pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]]),
  });
  switch (pathEntity.type) {
    case "line": {
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = c, len = Math.hypot(x2 - x1, y2 - y1);
      if (len <= 1e-9) throw new Error("Sweep path line has zero length");
      const edge = new oc.BRepBuilderAPI_MakeEdge_3(new oc.gp_Pnt_3(x1, y1, z), new oc.gp_Pnt_3(x2, y2, z)).Edge();
      return { wire: new oc.BRepBuilderAPI_MakeWire_2(edge).Wire(), startPoint: [x1, y1, z], startTangent: [(x2 - x1) / len, (y2 - y1) / len, 0] };
    }
    case "polyline":
    case "polygon":
    case "spline": {
      const pts: Vec3[] = [];
      for (let i = 0; i + 1 < c.length; i += 2) {
        const pt: Vec3 = [c[i], c[i + 1], z], prev = pts[pts.length - 1];
        if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) > 1e-9) pts.push(pt);
      }
      if (pts.length < 2) throw new Error("Sweep path must contain at least 2 distinct points");
      return fromPts(pts, pathEntity.type === "polygon" || (pathEntity.type === "polyline" && Boolean(pathEntity.closed)));
    }
    case "arc": {
      const [cx = 0, cy = 0, r = 0, start = 0, end = Math.PI] = c;
      if (r <= 0) throw new Error("Sweep path arc must have positive radius");
      return fromPts(sampleArcPoints(cx, cy, r, start, end).map(([px, py]) => [px, py, z]), false);
    }
    case "circle": {
      const [cx = 0, cy = 0, r = 0] = c;
      if (r <= 0) throw new Error("Sweep path circle must have positive radius");
      const ax2 = new oc.gp_Ax2_3(new oc.gp_Pnt_3(cx, cy, z), new oc.gp_Dir_4(0, 0, 1));
      const wire = new oc.BRepBuilderAPI_MakeWire_2(new oc.BRepBuilderAPI_MakeEdge_8(new oc.gp_Circ_2(ax2, r)).Edge()).Wire();
      return { wire, startPoint: [cx + r, cy, z], startTangent: [0, 1, 0] };
    }
    default: throw new Error(`Unsupported sweep path entity type: ${pathEntity.type}`);
  }
}

export function makeTransformOcct(oc: OcctAny, transform: Transform3D): unknown {
  const [rx, ry, rz] = transform.rotation, [tx, ty, tz] = transform.position;
  const combined = new oc.gp_Trsf_1(), trT = new oc.gp_Trsf_1();
  trT.SetTranslation_1(new oc.gp_Vec_4(tx, ty, tz));
  combined.Multiply(trT);
  for (const [ang, dir] of [[rz, [0, 0, 1]], [ry, [0, 1, 0]], [rx, [1, 0, 0]]] as Array<[number, Vec3]>) {
    if (Math.abs(ang) > 1e-12) {
      const tr = new oc.gp_Trsf_1();
      tr.SetRotation_1(new oc.gp_Ax1_2(new oc.gp_Pnt_3(0, 0, 0), new oc.gp_Dir_4(...dir)), ang);
      combined.Multiply(tr);
    }
  }
  return combined;
}

export function extractShapeMeshOcct(oc: OcctAny, shape: unknown, linearDeflection = 0.5, angularDeflection = 0.5): SolidMeshData {
  new oc.BRepMesh_IncrementalMesh_2(shape, linearDeflection, false, angularDeflection, true);
  const positions: number[] = [], indices: number[] = [];
  forEachTopo(oc, shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (cur) => {
    const face = oc.TopoDS.Face_1(cur), loc = new oc.TopLoc_Location_1(), handle = oc.BRep_Tool.Triangulation(face, loc);
    if (!handle || handle.IsNull()) return;
    const tri = handle.get(), nodes = tri.Nodes(), tris = tri.Triangles(), trsf = loc.Transformation();
    const rev = face.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED, base = positions.length / 3;
    for (let i = 1; i <= tri.NbNodes(); i++) {
      const pt = nodes.Value(i).Transformed(trsf);
      positions.push(snap(pt.X()), snap(pt.Y()), snap(pt.Z()));
    }
    for (let i = 1; i <= tri.NbTriangles(); i++) {
      const t = tris.Value(i), n1 = t.Value(1) - 1 + base, n2 = t.Value(2) - 1 + base, n3 = t.Value(3) - 1 + base;
      if (rev) indices.push(n1, n3, n2); else indices.push(n1, n2, n3);
    }
  });
  return { positions, indices };
}

function classifyAxisFaceName([nx, ny, nz]: Vec3): string | undefined {
  if (nx < -0.999) return "left"; if (nx > 0.999) return "right";
  if (ny < -0.999) return "front"; if (ny > 0.999) return "back";
  if (nz < -0.999) return "bottom"; if (nz > 0.999) return "top";
  return undefined;
}

const OCCT_SHAPE_HASH_UPPER_BOUND = 2147483647;

export function createOcctShapeDeduplicator(oc?: OcctAny) {
  const buckets = new Map<number, OcctAny[]>();
  const hashShape = (shape: OcctAny): number => {
    if (typeof shape?.HashCode === "function") return shape.HashCode(OCCT_SHAPE_HASH_UPPER_BOUND);
    if (typeof oc?.TopTools_ShapeMapHasher?.HashCode === "function") {
      return oc.TopTools_ShapeMapHasher.HashCode(shape, OCCT_SHAPE_HASH_UPPER_BOUND);
    }
    return 0;
  };
  return {
    add(shape: OcctAny): boolean {
      const key = hashShape(shape);
      const bucket = buckets.get(key);
      if (bucket) {
        for (const existing of bucket) {
          if (existing.IsSame(shape)) return false;
        }
        bucket.push(shape);
        return true;
      }
      buckets.set(key, [shape]);
      return true;
    },
  };
}

export function extractShapeTopologyOcct(oc: OcctAny, shape: unknown, entityType?: string) {
  const rawFaces: RawFace[] = [], seenFaces = createOcctShapeDeduplicator(oc), st = oc.GeomAbs_SurfaceType;
  const surfNames: Array<[unknown, string]> = [
    [st?.GeomAbs_Plane, "plane"], [st?.GeomAbs_Cylinder, "cylinder"], [st?.GeomAbs_Cone, "cone"],
    [st?.GeomAbs_Sphere, "sphere"], [st?.GeomAbs_Torus, "torus"], [st?.GeomAbs_BSplineSurface, "bspline"],
  ];
  forEachTopo(oc, shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (cur) => {
    const face = oc.TopoDS.Face_1(cur);
    if (!seenFaces.add(face)) return;
    const props = new oc.GProp_GProps_1();
    oc.BRepGProp.SurfaceProperties_1(face, props, false, false);
    const c = props.CentreOfMass();
    let normal: Vec3 = [0, 0, 1], surfaceType = "surface";
    try {
      const surf = new oc.BRepAdaptor_Surface_2(face, true);
      const uMin = surf.FirstUParameter(), uMax = surf.LastUParameter(), vMin = surf.FirstVParameter(), vMax = surf.LastVParameter();
      const sl = new oc.BRepLProp_SLProps_1(surf, Number.isFinite(uMin) && Number.isFinite(uMax) ? (uMin + uMax) / 2 : 0, Number.isFinite(vMin) && Number.isFinite(vMax) ? (vMin + vMax) / 2 : 0, 1, 1e-6);
      if (sl.IsNormalDefined()) {
        const n = sl.Normal(), sign = face.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED ? -1 : 1;
        normal = normalize3([n.X() * sign, n.Y() * sign, n.Z() * sign]);
      }
      surfaceType = surfNames.find(([en]) => en === surf.GetType())?.[1] ?? "surface";
    } catch { /* keep fallback normal */ }
    rawFaces.push({ id: `face_${rawFaces.length + 1}`, face, normal, center: cleanVec3([c.X(), c.Y(), c.Z()]), area: snap(props.Mass()), surfaceType });
  });

  if (entityType === "box" || (rawFaces.length === 6 && rawFaces.every((f) => f.surfaceType === "plane"))) {
    const labels = rawFaces.map((f) => classifyAxisFaceName(f.normal));
    if (labels.every(Boolean) && new Set(labels).size === rawFaces.length) rawFaces.forEach((f, i) => { f.id = labels[i]!; });
  } else if ((entityType === "cylinder" && rawFaces.length === 3) || (entityType === "cone" && (rawFaces.length === 2 || rawFaces.length === 3))) {
    const sideType = entityType === "cylinder" ? "cylinder" : "cone", sideName = entityType === "cylinder" ? "side" : "lateral";
    for (const f of rawFaces) f.id = f.surfaceType === sideType ? sideName : f.normal[2] > 0.99 ? "top" : f.normal[2] < -0.99 ? "bottom" : f.id;
  } else if ((entityType === "sphere" || entityType === "torus") && rawFaces.length === 1) {
    rawFaces[0].id = "surface";
  }

  const rawEdges: RawEdge[] = [], seenEdges = createOcctShapeDeduplicator(oc);
  forEachTopo(oc, shape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (cur) => {
    const edge = oc.TopoDS.Edge_1(cur);
    if (oc.BRep_Tool.Degenerated(edge) || !seenEdges.add(edge)) return;
    const lp = new oc.GProp_GProps_1();
    oc.BRepGProp.LinearProperties(edge, lp, false, false);
    const pts: Vec3[] = [];
    try { forEachTopo(oc, edge, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (vc) => { const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex_1(vc)); pts.push(cleanVec3([p.X(), p.Y(), p.Z()])); }); } catch { /* ignore */ }
    const start: Vec3 = pts[0] ?? [0, 0, 0], end: Vec3 = pts.length >= 2 ? pts[pts.length - 1] : start;
    rawEdges.push({ id: `edge_${rawEdges.length + 1}`, edge, degenerated: false, length: snap(lp.Mass()), start, end });
  });

  const vertices: Vec3[] = [], vKeys = new Set<string>();
  forEachTopo(oc, shape, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (vc) => {
    const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex_1(vc)), pt = cleanVec3([p.X(), p.Y(), p.Z()]);
    const key = `${pt[0].toFixed(6)},${pt[1].toFixed(6)},${pt[2].toFixed(6)}`;
    if (!vKeys.has(key)) { vKeys.add(key); vertices.push(pt); }
  });

  const topology: SolidTopologyData = {
    faces: rawFaces.map(({ id, normal, center, area, surfaceType }) => ({ id, normal, center, area, surfaceType })),
    edges: rawEdges.map(({ id, start, end, length }) => ({ id, start, end, length })),
    vertices,
  };
  return { topology, rawFaces, rawEdges };
}

export function computeOcctMetricsForShape(oc: OcctAny, shape: unknown, entityType?: string, includeMesh = true): SolidGeometryMetrics {
  const vp = new oc.GProp_GProps_1(), sp = new oc.GProp_GProps_1(), bnd = new oc.Bnd_Box_1();
  oc.BRepGProp.VolumeProperties_1(shape, vp, true, false, false);
  oc.BRepGProp.SurfaceProperties_1(shape, sp, false, false);
  oc.BRepBndLib.AddOptimal(shape, bnd, true, false);
  const com = vp.CentreOfMass(), mat = vp.MatrixOfInertia();
  return {
    volume: Math.max(0, snap(vp.Mass())),
    surfaceArea: Math.max(0, snap(sp.Mass())),
    centroid: cleanVec3([com.X(), com.Y(), com.Z()]),
    bbox: bnd.IsVoid() ? { min: [0, 0, 0], max: [0, 0, 0] } : { min: cleanVec3([bnd.GetXmin(), bnd.GetYmin(), bnd.GetZmin()]), max: cleanVec3([bnd.GetXmax(), bnd.GetYmax(), bnd.GetZmax()]) },
    unitInertiaMm5: { Ixx: snap(mat.Value(1, 1)), Iyy: snap(mat.Value(2, 2)), Izz: snap(mat.Value(3, 3)), Ixy: snap(mat.Value(1, 2)), Ixz: snap(mat.Value(1, 3)), Iyz: snap(mat.Value(2, 3)) },
    topology: extractShapeTopologyOcct(oc, shape, entityType).topology,
    mesh: includeMesh ? extractShapeMeshOcct(oc, shape, 0.5, 0.5) : undefined,
  };
}

let occtTempFilenameSeq = 0;
/** Short (<= 10 chars) filename for opencascade.js@1.1.1 32-bit libc++ SSO limit. */
export function makeShortOcctFilename(prefix: string, ext: string): string {
  occtTempFilenameSeq = (occtTempFilenameSeq + 1) % 10000;
  return `${prefix.slice(0, 1) || "f"}${String(occtTempFilenameSeq).padStart(4, "0")}.${ext.slice(0, 3) || "tmp"}`;
}

export function withOcctTempFile<T>(oc: OcctAny, prefix: string, ext: string, fn: (filename: string) => T): T {
  const filename = makeShortOcctFilename(prefix, ext);
  try { return fn(filename); } finally { try { oc.FS.unlink(`/${filename}`); } catch { /* ignore */ } }
}

export function serializeOcctShapeToBrep(oc: OcctAny, shape: unknown): string | undefined {
  if (!oc || !shape || typeof oc.BRepTools?.Write_2 !== "function") return undefined;
  try {
    return withOcctTempFile(oc, "b", "brp", (filename) => {
      if (!oc.BRepTools.Write_2(shape, filename, new oc.Handle_Message_ProgressIndicator_1())) return undefined;
      const brep = oc.FS.readFile(`/${filename}`, { encoding: "utf8" }) as string;
      return typeof brep === "string" && brep.length > 0 ? brep : undefined;
    });
  } catch { return undefined; }
}

export function deserializeOcctShapeFromBrep(oc: OcctAny, brepText: string): unknown | undefined {
  if (!oc || typeof brepText !== "string" || !brepText.trim() || typeof oc.BRepTools?.Read_2 !== "function") return undefined;
  try {
    return withOcctTempFile(oc, "r", "brp", (filename) => {
      oc.FS.writeFile(`/${filename}`, brepText);
      const shape = new oc.TopoDS_Shape();
      const ok = oc.BRepTools.Read_2(shape, filename, new oc.BRep_Builder(), new oc.Handle_Message_ProgressIndicator_1());
      return ok && !(typeof shape.IsNull === "function" && shape.IsNull()) ? shape : undefined;
    });
  } catch { return undefined; }
}

/** Shared primitive OCCT B-Rep builder (used by both GeometryEngine and StepParser). */
export function buildStandalonePrimitiveShapeOcct(oc: OcctAny, entity: { type: string; coords?: number[]; properties?: Record<string, unknown> }): unknown | undefined {
  const c = entity.coords ?? [];
  const zAx2 = (x: number, y: number, z: number) => new oc.gp_Ax2_3(new oc.gp_Pnt_3(x, y, z), new oc.gp_Dir_4(0, 0, 1));
  if (entity.type === "box") {
    const [x = 0, y = 0, z = 0, w = 0, h = 0, d = 0] = c;
    return w > 0 && h > 0 && d > 0 ? new oc.BRepPrimAPI_MakeBox_3(new oc.gp_Pnt_3(x, y, z), new oc.gp_Pnt_3(x + w, y + h, z + d)).Shape() : undefined;
  }
  if (entity.type === "sphere") {
    const [cx = 0, cy = 0, cz = 0, r = 0] = c;
    return r > 0 ? new oc.BRepPrimAPI_MakeSphere_5(new oc.gp_Pnt_3(cx, cy, cz), r).Shape() : undefined;
  }
  if (entity.type === "cylinder") {
    const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c;
    return r > 0 && h > 0 ? new oc.BRepPrimAPI_MakeCylinder_3(zAx2(cx, cy, cz), r, h).Shape() : undefined;
  }
  if (entity.type === "cone") {
    const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c;
    return h > 0 && (br > 0 || tr > 0) ? new oc.BRepPrimAPI_MakeCone_3(zAx2(cx, cy, cz), br, tr, h).Shape() : undefined;
  }
  if (entity.type === "torus") {
    const [cx = 0, cy = 0, cz = 0, R = 0, r = 0] = c;
    return R > 0 && r > 0 && r < R ? new oc.BRepPrimAPI_MakeTorus_5(zAx2(cx, cy, cz), R, r).Shape() : undefined;
  }
  if (entity.type === "prism") {
    const pt = entity.properties?.profileType;
    if ((typeof pt === "string" && pt !== "rectangle") || (typeof entity.properties?.profileId === "string" && !pt)) return undefined;
    const [x = 0, y = 0, w = 0, h = 0, d = 0] = c;
    return w > 0 && h > 0 && d > 0 ? new oc.BRepPrimAPI_MakeBox_3(new oc.gp_Pnt_3(x, y, 0), new oc.gp_Pnt_3(x + w, y + h, d)).Shape() : undefined;
  }
  return undefined;
}

export const makeOcctPrism = (oc: OcctAny, profile: Entity, height: number) =>
  new oc.BRepPrimAPI_MakePrism_1(new oc.BRepBuilderAPI_MakeFace_15(buildProfileWireOcct(oc, profile), true).Face(), new oc.gp_Vec_4(0, 0, height), false, true).Shape();

export function makeOcctRevol(oc: OcctAny, profile: Entity, x1: number, y1: number, ux: number, uy: number, angle: number): unknown {
  const face = new oc.BRepBuilderAPI_MakeFace_15(buildProfileWireOcct(oc, profile), true).Face();
  const ax1 = new oc.gp_Ax1_2(new oc.gp_Pnt_3(x1, y1, 0), new oc.gp_Dir_4(ux, uy, 0));
  return angle >= Math.PI * 2 - 1e-7 ? new oc.BRepPrimAPI_MakeRevol_2(face, ax1, false).Shape() : new oc.BRepPrimAPI_MakeRevol_1(face, ax1, angle, false).Shape();
}

const FINGERPRINT_KEYS = [
  "profileId", "profileType", "axis", "angle", "operation", "operands", "sourceId", "edgeIds", "faceIds",
  "radius", "distance", "thickness", "openFaces", "direction", "profiles", "guides", "pathId", "autoZSpacing", "id",
] as const;
const DIR_NORMALS: Record<string, Vec3> = { left: [-1, 0, 0], right: [1, 0, 0], front: [0, -1, 0], back: [0, 1, 0], bottom: [0, 0, -1], top: [0, 0, 1] };

export function getStoredBrep(entity: Entity3D): string | undefined {
  const brep = entity.properties?.occtBrep;
  return typeof brep === "string" && brep !== "" ? brep : undefined;
}

export function computeEntityShapeFingerprint(entity: Entity3D, profile?: Entity): string {
  const props = entity.properties ?? {};
  const m = getStoredOcctMetrics(entity);
  const picked: Record<string, unknown> = {
    profileFingerprint: profile && { id: profile.id, type: profile.type, coords: profile.coords, closed: "closed" in profile ? profile.closed : undefined, z: profile.properties?.z, elevation: profile.properties?.elevation },
    metricsSummary: m && { volume: m.volume, surfaceArea: m.surfaceArea, centroid: m.centroid, bbox: m.bbox, meshPosLen: m.mesh?.positions?.length, meshIdxLen: m.mesh?.indices?.length },
  };
  for (const k of FINGERPRINT_KEYS) picked[k] = props[k];
  return JSON.stringify({ type: entity.type, coords: entity.coords, layer: entity.layer ?? "", props: picked });
}

export function resolveTargetFacesOcct(rawFaces: RawFace[], faceIds?: string[]): RawFace[] {
  if (!faceIds?.length) return [];
  const byId = new Map(rawFaces.map((f) => [f.id, f])), matched: RawFace[] = [];
  for (const fid of faceIds) {
    const exact = byId.get(fid);
    if (exact) { if (!matched.includes(exact)) matched.push(exact); continue; }
    const dir = DIR_NORMALS[fid];
    if (dir) {
      let best: RawFace | undefined, bestScore = -Infinity;
      for (const f of rawFaces) {
        const dot = f.normal[0] * dir[0] + f.normal[1] * dir[1] + f.normal[2] * dir[2];
        if (dot > 0.7) {
          const score = dot * 1000 + f.center[0] * dir[0] + f.center[1] * dir[1] + f.center[2] * dir[2];
          if (score > bestScore) { bestScore = score; best = f; }
        }
      }
      if (best && !matched.includes(best)) { matched.push(best); continue; }
    }
    throw new Error(`Face not found on solid: ${fid}`);
  }
  return matched;
}

const WORKER_SHAPE_TOKEN = Symbol("occtWorkerCachedShape");
interface WorkerCachedShapeToken {
  readonly [WORKER_SHAPE_TOKEN]: true;
  readonly entityId: string;
}
function createWorkerShapeToken(entityId: string): WorkerCachedShapeToken {
  return { [WORKER_SHAPE_TOKEN]: true, entityId };
}
function isWorkerShapeToken(value: unknown): value is WorkerCachedShapeToken {
  return typeof value === "object" && value !== null && WORKER_SHAPE_TOKEN in value;
}

export interface GeometryEngineOptions {
  workerHost?: OcctWorkerHost;
  disableWorker?: boolean;
}

export class GeometryEngine {
  private readonly occtAdapter = new OpenCascadeAdapter();
  private readonly workerHost: OcctWorkerHost | null;
  private readonly shapeCache = new Map<string, { shape: unknown; brep?: string; fingerprint?: string }>();
  constructor(private readonly sceneGraph: SceneGraph, options?: GeometryEngineOptions) {
    this.workerHost = options?.disableWorker === true ? null : (options?.workerHost ?? getSharedOcctWorkerHost());
  }

  isWorkerEnabled(): boolean {
    return this.workerHost !== null && this.workerHost.isEnabled();
  }

  getWorkerHost(): OcctWorkerHost | null {
    return this.workerHost;
  }

  private getSolidRef(id: string): Entity3D | undefined {
    const e = this.sceneGraph.getEntityRef(id);
    return e && is3dEntity(e) ? e : undefined;
  }

  private computeEntityShapeFingerprint(entity: Entity3D): string {
    const props = entity.properties ?? {};
    const profile = typeof props.profileId === "string" ? this.sceneGraph.getEntityRef(props.profileId) : undefined;
    return computeEntityShapeFingerprint(entity, profile);
  }

  createEntitySnapshot(entity: Entity3D): OcctEntitySnapshot {
    const pid = entity.properties?.profileId;
    const profile = typeof pid === "string" ? this.sceneGraph.getEntity(pid) : undefined;
    return {
      entity: fastClone(entity),
      ...(profile ? { profile } : {}),
      fingerprint: computeEntityShapeFingerprint(entity, profile),
    };
  }

  getBackendStatus(): Promise<OpenCascadeStatus> {
    if (this.isWorkerEnabled()) return this.workerHost!.call("getStatus", {});
    return this.occtAdapter.getStatus();
  }
  getCachedBackendStatus(): OpenCascadeStatus {
    if (this.isWorkerEnabled()) return this.workerHost!.getCachedStatus();
    return this.occtAdapter.getCachedStatus();
  }
  getLoadedOcctModule(): OpenCascadeModule | null { return this.occtAdapter.getLoadedModule(); }
  invalidateShape(entityId: string): void {
    this.shapeCache.delete(entityId);
    if (this.isWorkerEnabled()) this.workerHost!.notifyCacheInvalidation(entityId);
  }
  clearShapeCache(): void {
    this.shapeCache.clear();
    if (this.isWorkerEnabled()) this.workerHost!.notifyClearCache();
  }
  resetOcctRuntime(): void {
    this.shapeCache.clear();
    this.occtAdapter.reset();
    if (this.workerHost) this.workerHost.reset();
  }
  ensureLayerForCreate(layerName?: string): string { return ensureSceneLayer(this.sceneGraph, layerName); }
  listSolids(): Entity3D[] { return this.sceneGraph.listEntities().filter(is3dEntity); }
  measureBoundingBox(entity: Entity3D | Entity): BoundingBox3D { return getBoundingBox3D(entity); }
  getSolid(id: string): Entity3D | undefined {
    const solid = this.getSolidRef(id);
    return solid ? fastClone(solid) : undefined;
  }
  async createSolidAsync(entity: NewEntity3D): Promise<string> {
    if (!this.isWorkerEnabled()) {
      await this.ensureOcctModule();
      return this.createSolid(entity);
    }
    const id = entity.id ?? randomUUID();
    if (entity.properties?.occtMetrics) {
      return this.sceneGraph.addEntity({ ...entity, id });
    }
    const draftEntity = { ...entity, id } as Entity3D;
    const res = await this.workerHost!.call("createSolid", {
      snapshot: this.createEntitySnapshot(draftEntity),
      resultEntityId: id,
    });
    const nextEntity: NewEntity3D = res.metrics
      ? { ...entity, id, properties: { ...(entity.properties ?? {}), occtMetrics: res.metrics } }
      : { ...entity, id };
    const storedId = this.sceneGraph.addEntity(nextEntity);
    if (res.cached) this.registerShape(storedId, createWorkerShapeToken(storedId));
    return storedId;
  }
  async ensureOcctModule(): Promise<OpenCascadeModule | null> {
    return this.occtAdapter.getLoadedModule() ?? ((await this.occtAdapter.getStatus()).available ? this.occtAdapter.getLoadedModule() : null);
  }

  private resolveSolidEntity(entityId: string, entity?: Entity3D): Entity3D | undefined {
    return entity ?? this.getSolidRef(entityId);
  }

  registerShape(entityId: string, shape: unknown, entity?: Entity3D): void {
    const resolved = this.resolveSolidEntity(entityId, entity);
    this.shapeCache.set(entityId, {
      shape,
      brep: resolved ? getStoredBrep(resolved) : undefined,
      fingerprint: resolved ? this.computeEntityShapeFingerprint(resolved) : undefined,
    });
  }

  getCachedShape(entityId: string, entity?: Entity3D): unknown | undefined {
    const entry = this.shapeCache.get(entityId);
    if (!entry) return undefined;
    const current = this.resolveSolidEntity(entityId, entity);
    if (!current && entry.fingerprint === undefined) return entry.shape;
    // B-Rep is immutable string data. Compare it directly while continuing to
    // validate the geometry fields of mutable entity and profile references.
    if (!current || entry.fingerprint === undefined || getStoredBrep(current) !== entry.brep ||
        this.computeEntityShapeFingerprint(current) !== entry.fingerprint) {
      this.shapeCache.delete(entityId);
      return undefined;
    }
    return entry.shape;
  }

  private async runWithOcctSafety<T>(operationName: string, fn: (oc: OcctAny) => T): Promise<T> {
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    if (!oc) throw new Error(`OCCT backend is unavailable for ${operationName}`);
    try { return fn(oc); } catch (err) { if (isOcctWasmFatalError(err)) this.resetOcctRuntime(); throw err; }
  }

  private commitWorkerFeatureResult(
    id: string,
    occtBrep: string | undefined,
    metrics: SolidGeometryMetrics,
    operation: string,
    layer: string | undefined,
    extraProps: Record<string, unknown>,
    opts?: { ensureLayer?: boolean },
  ): string {
    const { min, max } = metrics.bbox!;
    const targetLayer = opts?.ensureLayer === false ? (layer ? this.ensureLayerForCreate(layer) : undefined) : this.ensureLayerForCreate(layer);
    const storedId = this.sceneGraph.addEntity({
      id,
      type: "boolean_result",
      coords: [snap(min[0]), snap(min[1]), snap(min[2]), snap(max[0] - min[0]), snap(max[1] - min[1]), snap(max[2] - min[2])],
      layer: targetLayer,
      properties: { operation, ...extraProps, ...(occtBrep ? { occtBrep } : {}), occtMetrics: metrics },
    });
    this.registerShape(storedId, createWorkerShapeToken(storedId));
    return storedId;
  }

  private finalizeFeatureResult(
    oc: OcctAny, shape: unknown, operation: string, layer: string | undefined, extraProps: Record<string, unknown>,
    opts?: { requireSolid?: boolean; emptyError?: string; ensureLayer?: boolean },
  ): string {
    const emptyErr = opts?.emptyError ?? `Feature operation "${operation}" produced an empty or invalid solid`;
    if (opts?.requireSolid && !new oc.TopExp_Explorer_2(shape, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE).More()) {
      throw new Error(emptyErr);
    }
    const occtBrep = serializeOcctShapeToBrep(oc, shape);
    const metrics = computeOcctMetricsForShape(oc, shape, "boolean_result", true);
    if (!metrics.volume || metrics.volume <= 1e-6 || !metrics.bbox) throw new Error(emptyErr);
    const { min, max } = metrics.bbox;
    const targetLayer = opts?.ensureLayer === false ? (layer ? this.ensureLayerForCreate(layer) : undefined) : this.ensureLayerForCreate(layer);
    const id = this.sceneGraph.addEntity({
      type: "boolean_result",
      coords: [snap(min[0]), snap(min[1]), snap(min[2]), snap(max[0] - min[0]), snap(max[1] - min[1]), snap(max[2] - min[2])],
      layer: targetLayer,
      properties: { operation, ...extraProps, ...(occtBrep ? { occtBrep } : {}), occtMetrics: metrics },
    });
    this.registerShape(id, shape);
    return id;
  }

  private async runSolidFeature(
    opName: string, solidId: string,
    build: (oc: OcctAny, shape: unknown, solid: Entity3D) => { shape: unknown; extraProps: Record<string, unknown> },
  ): Promise<string> {
    const solid = this.getSolid(solidId);
    if (!solid) throw new Error(`${opName} requires a valid 3D solid (not found or not 3D: ${solidId})`);
    return this.runWithOcctSafety(opName, (oc) => {
      const shape = this.getOrBuildShapeSync(oc, solid);
      if (!shape) throw new Error(`Unable to construct B-Rep shape for solid: ${solidId}`);
      const { shape: resultShape, extraProps } = build(oc, shape, solid);
      return this.finalizeFeatureResult(oc, resultShape, opName, solid.layer, { sourceId: solidId, ...extraProps });
    });
  }

  buildPrimitiveShapeOcct(oc: OcctAny, entity: Entity3D): unknown | undefined {
    const brep = getStoredBrep(entity);
    if (entity.type === "boolean_result") {
      const cached = this.getCachedShape(entity.id, entity);
      return (cached && !isWorkerShapeToken(cached) ? cached : undefined) ?? (brep ? deserializeOcctShapeFromBrep(oc, brep) : undefined);
    }
    if ((entity.type === "prism" || entity.type === "revolution") && brep) {
      const restored = deserializeOcctShapeFromBrep(oc, brep);
      if (restored) return restored;
    }
    if (entity.type === "prism") {
      const pid = entity.properties?.profileId, height = entity.coords?.[4] ?? 0;
      if (typeof pid === "string" && height > 0) {
        const profile = this.sceneGraph.getEntity(pid);
        if (profile && !is3dEntity(profile)) return makeOcctPrism(oc, profile, height);
      }
      return buildStandalonePrimitiveShapeOcct(oc, entity);
    }
    if (entity.type === "revolution") {
      const pid = entity.properties?.profileId, ax = entity.properties?.axis as { x1?: number; y1?: number; x2?: number; y2?: number } | undefined;
      const ang = typeof entity.properties?.angle === "number" ? entity.properties.angle : entity.coords?.[4];
      if (typeof pid === "string" && ax && [ax.x1, ax.y1, ax.x2, ax.y2].every((v) => typeof v === "number") && typeof ang === "number" && ang > 0) {
        const profile = this.sceneGraph.getEntity(pid), len = Math.hypot(ax.x2! - ax.x1!, ax.y2! - ax.y1!);
        if (profile && !is3dEntity(profile) && len > 1e-9) {
          return makeOcctRevol(oc, profile, ax.x1!, ax.y1!, (ax.x2! - ax.x1!) / len, (ax.y2! - ax.y1!) / len, Math.min(Math.PI * 2, ang));
        }
      }
      return undefined;
    }
    return buildStandalonePrimitiveShapeOcct(oc, entity);
  }

  getOrBuildShapeSync(oc: OcctAny, entity: Entity3D): unknown | undefined {
    const cached = this.getCachedShape(entity.id, entity);
    if (cached && !isWorkerShapeToken(cached)) return cached;
    const built = this.buildPrimitiveShapeOcct(oc, entity);
    if (built) this.registerShape(entity.id, built, entity);
    return built;
  }

  async getOrBuildShapeAsync(entity: Entity3D): Promise<{ oc: OcctAny; shape: unknown } | null> {
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    const shape = oc ? this.getOrBuildShapeSync(oc, entity) : undefined;
    return oc && shape ? { oc, shape } : null;
  }

  createSolid(entity: NewEntity3D): string {
    const oc = this.getLoadedOcctModule() as OcctAny | null;
    let nextEntity = entity, builtShape: unknown;
    if (oc && !entity.properties?.occtMetrics) {
      try {
        builtShape = this.buildPrimitiveShapeOcct(oc, { ...entity, id: entity.id ?? "__tmp__" } as Entity3D);
        if (builtShape) nextEntity = { ...entity, properties: { ...(entity.properties ?? {}), occtMetrics: computeOcctMetricsForShape(oc, builtShape, entity.type, true) } };
      } catch { /* fallback to analytical representation */ }
    }
    const id = this.sceneGraph.addEntity(nextEntity);
    if (builtShape) this.registerShape(id, builtShape);
    return id;
  }

  private require2dProfile(profileId: string, opName: string, verb: string) {
    const profile = this.sceneGraph.getEntity(profileId);
    if (!profile) throw new Error(`Profile not found: ${profileId}`);
    if (is3dEntity(profile)) throw new Error(`${opName} requires a 2D profile entity, got 3D "${profile.type}"`);
    const summary = analyze2dProfile(profile);
    if (summary.area <= 1e-9) throw new Error(`Profile "${profileId}" has zero area and cannot be ${verb}`);
    return { profile, summary };
  }

  async createPrismAsync(profileId: string, heightMm: number, layer?: string): Promise<string> {
    if (!Number.isFinite(heightMm) || heightMm <= 0) throw new Error("Prism height must be a positive number");
    const { profile, summary } = this.require2dProfile(profileId, "create_prism", "extruded");
    if (this.isWorkerEnabled()) {
      const resultId = randomUUID();
      const res = await this.workerHost!.call("createPrism", {
        profile: fastClone(profile),
        heightMm,
        resultEntityId: resultId,
      });
      const metrics = res.metrics;
      const occtBrep = res.occtBrep;
      const bbox = metrics?.bbox ?? { min: [summary.bbox.min[0], summary.bbox.min[1], 0] as Vec3, max: [summary.bbox.max[0], summary.bbox.max[1], heightMm] as Vec3 };
      const id = this.sceneGraph.addEntity({
        id: resultId,
        type: "prism",
        coords: [snap(bbox.min[0]), snap(bbox.min[1]), snap(bbox.max[0] - bbox.min[0]), snap(bbox.max[1] - bbox.min[1]), snap(heightMm)],
        layer: this.ensureLayerForCreate(layer ?? profile.layer),
        properties: { profileId, profileType: profile.type, profileArea: summary.area, profilePerimeter: summary.perimeter, ...(occtBrep ? { occtBrep } : {}), ...(metrics ? { occtMetrics: metrics } : {}) },
      });
      if (res.available) this.registerShape(id, createWorkerShapeToken(id));
      return id;
    }
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    let shape: unknown, occtBrep: string | undefined, metrics: SolidGeometryMetrics | undefined;
    if (oc) {
      shape = makeOcctPrism(oc, profile, heightMm);
      occtBrep = serializeOcctShapeToBrep(oc, shape);
      metrics = computeOcctMetricsForShape(oc, shape, "prism", true);
    }
    const bbox = metrics?.bbox ?? { min: [summary.bbox.min[0], summary.bbox.min[1], 0] as Vec3, max: [summary.bbox.max[0], summary.bbox.max[1], heightMm] as Vec3 };
    const id = this.sceneGraph.addEntity({
      type: "prism",
      coords: [snap(bbox.min[0]), snap(bbox.min[1]), snap(bbox.max[0] - bbox.min[0]), snap(bbox.max[1] - bbox.min[1]), snap(heightMm)],
      layer: this.ensureLayerForCreate(layer ?? profile.layer),
      properties: { profileId, profileType: profile.type, profileArea: summary.area, profilePerimeter: summary.perimeter, ...(occtBrep ? { occtBrep } : {}), ...(metrics ? { occtMetrics: metrics } : {}) },
    });
    if (shape) this.registerShape(id, shape);
    return id;
  }

  async createRevolutionAsync(profileId: string, axisMm: { x1: number; y1: number; x2: number; y2: number }, angleRad: number, layer?: string): Promise<string> {
    if (!Number.isFinite(angleRad) || angleRad <= 0) throw new Error("Revolution angle must be positive");
    const clampedAngle = Math.min(Math.PI * 2, angleRad), adx = axisMm.x2 - axisMm.x1, ady = axisMm.y2 - axisMm.y1, axisLen = Math.hypot(adx, ady);
    if (!Number.isFinite(axisLen) || axisLen <= 1e-9) throw new Error("Revolution axis must have distinct start and end points");
    const { profile, summary } = this.require2dProfile(profileId, "create_revolution", "revolved");
    const ux = adx / axisLen, uy = ady / axisLen;
    const signedDist = (px: number, py: number) => (px - axisMm.x1) * -uy + (py - axisMm.y1) * ux;
    const centroidRadius = Math.abs(signedDist(summary.centroid[0], summary.centroid[1]));

    let perimMoment = 0, perimLen = 0;
    for (let i = 0; i < summary.points.length; i++) {
      const [x0, y0] = summary.points[i], [x1, y1] = summary.points[(i + 1) % summary.points.length], segLen = Math.hypot(x1 - x0, y1 - y0);
      perimMoment += segLen * Math.abs(signedDist((x0 + x1) * 0.5, (y0 + y1) * 0.5));
      perimLen += segLen;
    }
    const perimeterCentroidRadius = perimLen > 1e-12 ? perimMoment / perimLen : centroidRadius;
    const maxRadius = Math.max(centroidRadius, ...summary.points.map(([px, py]) => Math.abs(signedDist(px, py))));
    const projs = summary.points.map(([px, py]) => (px - axisMm.x1) * ux + (py - axisMm.y1) * uy);
    const axialSpan = projs.length > 0 ? Math.max(...projs) - Math.min(...projs) : summary.bbox.max[1] - summary.bbox.min[1];

    if (this.isWorkerEnabled()) {
      const resultId = randomUUID();
      const res = await this.workerHost!.call("createRevolution", {
        profile: fastClone(profile),
        x1: axisMm.x1,
        y1: axisMm.y1,
        ux,
        uy,
        angle: clampedAngle,
        resultEntityId: resultId,
      });
      const id = this.sceneGraph.addEntity({
        id: resultId,
        type: "revolution",
        coords: [snap(axisMm.x1), snap(axisMm.y1), snap(maxRadius), snap(axialSpan), snap(clampedAngle)],
        layer: this.ensureLayerForCreate(layer ?? profile.layer),
        properties: {
          profileId, profileType: profile.type, axis: axisMm, angle: clampedAngle,
          profileArea: summary.area, profilePerimeter: summary.perimeter, centroidRadius, perimeterCentroidRadius,
          ...(res.occtBrep ? { occtBrep: res.occtBrep } : {}), ...(res.metrics ? { occtMetrics: res.metrics } : {}),
        },
      });
      if (res.occtBrep || res.metrics) this.registerShape(id, createWorkerShapeToken(id));
      return id;
    }

    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    let shape: unknown, occtBrep: string | undefined, metrics: SolidGeometryMetrics | undefined;
    if (oc) {
      try {
        shape = makeOcctRevol(oc, profile, axisMm.x1, axisMm.y1, ux, uy, clampedAngle);
        occtBrep = serializeOcctShapeToBrep(oc, shape);
        const computed = computeOcctMetricsForShape(oc, shape, "revolution", true);
        if ((computed.volume ?? 0) > 1e-9) metrics = computed;
      } catch { /* fallback to analytical Pappus */ }
    }
    const id = this.sceneGraph.addEntity({
      type: "revolution",
      coords: [snap(axisMm.x1), snap(axisMm.y1), snap(maxRadius), snap(axialSpan), snap(clampedAngle)],
      layer: this.ensureLayerForCreate(layer ?? profile.layer),
      properties: {
        profileId, profileType: profile.type, axis: axisMm, angle: clampedAngle,
        profileArea: summary.area, profilePerimeter: summary.perimeter, centroidRadius, perimeterCentroidRadius,
        ...(occtBrep ? { occtBrep } : {}), ...(metrics ? { occtMetrics: metrics } : {}),
      },
    });
    if (shape) this.registerShape(id, shape);
    return id;
  }

  private runBooleanWithOcct(oc: OcctAny, operation: "union" | "subtract" | "intersect", entityA: Entity3D, entityB: Entity3D, perturbScale?: number): string {
    const shapeA = this.getOrBuildShapeSync(oc, entityA);
    let shapeB = this.getOrBuildShapeSync(oc, entityB);
    if (!shapeA || !shapeB) {
      const missing = !shapeA ? entityA : entityB;
      throw new Error(`Cannot perform exact boolean "${operation}": operand "${missing.id}" (${missing.type}) has no exact OCCT B-Rep geometry (cached shape or serialized occtBrep). Refusing to approximate with a bounding box.`);
    }
    if (perturbScale !== undefined && perturbScale !== 1) {
      const b = this.measureBoundingBox(entityB), tr = new oc.gp_Trsf_1();
      tr.SetScale(new oc.gp_Pnt_3((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2), perturbScale);
      shapeB = new oc.BRepBuilderAPI_Transform_2(shapeB, tr, true).Shape();
    }
    const op = operation === "union" ? new oc.BRepAlgoAPI_Fuse_3(shapeA, shapeB) : operation === "subtract" ? new oc.BRepAlgoAPI_Cut_3(shapeA, shapeB) : new oc.BRepAlgoAPI_Common_3(shapeA, shapeB);
    assertOcctDone(op, `OCCT boolean ${operation} failed`);
    return this.finalizeFeatureResult(oc, op.Shape(), operation, entityA.layer, { operands: [entityA.id, entityB.id], id: randomUUID() }, { requireSolid: true, emptyError: "Boolean operation result is empty", ensureLayer: false });
  }

  async createBooleanResultAsync(operation: "union" | "subtract" | "intersect", a: string, b: string): Promise<string> {
    const entityA = this.getSolid(a), entityB = this.getSolid(b);
    if (!entityA || !entityB) throw new Error("Boolean operands must both be 3D solids");
    if (operation === "subtract" && a === b) throw new Error("Boolean operation result is empty");
    if (this.isWorkerEnabled()) {
      const snapA = this.createEntitySnapshot(entityA);
      const snapB = this.createEntitySnapshot(entityB);
      const runWorkerBoolean = async (perturbScale?: number): Promise<string> => {
        const resultId = randomUUID();
        const res = await this.workerHost!.call("booleanOp", {
          operation,
          entityA: snapA,
          entityB: snapB,
          perturbScale,
          resultEntityId: resultId,
        });
        if (!res.available) return this.createBooleanResult(operation, a, b);
        return this.commitWorkerFeatureResult(
          resultId,
          res.occtBrep,
          res.metrics!,
          operation,
          entityA.layer,
          { operands: [entityA.id, entityB.id], id: randomUUID() },
          { ensureLayer: false },
        );
      };
      try {
        return await runWorkerBoolean();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "Boolean operation result is empty" || msg.includes("no exact OCCT B-Rep geometry")) throw err;
        return await runWorkerBoolean(operation === "subtract" ? 1 + 1e-5 : 1 - 1e-5);
      }
    }
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    if (!oc) return this.createBooleanResult(operation, a, b);
    try {
      return this.runBooleanWithOcct(oc, operation, entityA, entityB);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "Boolean operation result is empty" || msg.includes("no exact OCCT B-Rep geometry")) throw err;
      if (isOcctWasmFatalError(err)) this.resetOcctRuntime();
      const freshOc = (await this.ensureOcctModule()) as OcctAny | null;
      if (!freshOc) throw err;
      try {
        return this.runBooleanWithOcct(freshOc, operation, entityA, entityB, operation === "subtract" ? 1 + 1e-5 : 1 - 1e-5);
      } catch (retryErr) {
        if (isOcctWasmFatalError(retryErr)) this.resetOcctRuntime();
        throw retryErr;
      }
    }
  }

  createBooleanResult(operation: "union" | "subtract" | "intersect", a: string, b: string): string {
    const entityA = this.getSolidRef(a), entityB = this.getSolidRef(b);
    if (!entityA || !entityB) throw new Error("Boolean operands must both be 3D solids");
    const oc = this.getLoadedOcctModule() as OcctAny | null;
    if (oc) return this.runBooleanWithOcct(oc, operation, entityA, entityB);
    const bA = this.measureBoundingBox(entityA), bB = this.measureBoundingBox(entityB);
    const res = operation === "union"
      ? { min: [0, 1, 2].map((i) => Math.min(bA.min[i], bB.min[i])) as Vec3, max: [0, 1, 2].map((i) => Math.max(bA.max[i], bB.max[i])) as Vec3 }
      : operation === "intersect"
        ? { min: [0, 1, 2].map((i) => Math.max(bA.min[i], bB.min[i])) as Vec3, max: [0, 1, 2].map((i) => Math.min(bA.max[i], bB.max[i])) as Vec3 }
        : this.approximateSubtractBoundingBox(bA, bB);
    if (res.max[0] <= res.min[0] || res.max[1] <= res.min[1] || res.max[2] <= res.min[2]) throw new Error("Boolean operation result is empty");
    return this.createSolid({
      type: "boolean_result",
      coords: [res.min[0], res.min[1], res.min[2], res.max[0] - res.min[0], res.max[1] - res.min[1], res.max[2] - res.min[2]],
      layer: entityA.layer,
      properties: { operation, operands: [a, b], id: randomUUID() },
    });
  }

  private async applyEdgeModifierAsync(kind: "fillet_3d" | "chamfer_3d", solidId: string, size: number, edgeIds?: string[]): Promise<string> {
    const param = kind === "fillet_3d" ? "radius" : "distance", verb = kind === "fillet_3d" ? "fillet" : "chamfer";
    if (!Number.isFinite(size) || size <= 0) throw new Error(`${kind} requires a positive ${param}`);
    if (this.isWorkerEnabled()) {
      const solid = this.getSolid(solidId);
      if (!solid) throw new Error(`${kind} requires a valid 3D solid (not found or not 3D: ${solidId})`);
      const resultId = randomUUID();
      const res = await this.workerHost!.call("edgeModifier", {
        kind,
        solid: this.createEntitySnapshot(solid),
        size,
        edgeIds,
        resultEntityId: resultId,
      });
      return this.commitWorkerFeatureResult(resultId, res.occtBrep, res.metrics, kind, solid.layer, {
        sourceId: solidId,
        edgeIds: res.edgeIds,
        [param]: size,
      });
    }
    return this.runSolidFeature(kind, solidId, (oc, shape, solid) => {
      const selectable = extractShapeTopologyOcct(oc, shape, solid.type).rawEdges.filter((e) => !e.degenerated && e.length > 1e-6);
      if (!selectable.length || solid.type === "sphere" || solid.type === "torus") {
        throw new Error(`Cannot ${verb} solid "${solidId}" (${solid.type}): solid has no sharp edges to ${verb}`);
      }
      const targets = edgeIds?.length
        ? edgeIds.map((eid) => { const f = selectable.find((e) => e.id === eid); if (!f) throw new Error(`Edge not found on solid "${solidId}": ${eid}`); return f; })
        : selectable;
      const op = kind === "fillet_3d" ? new oc.BRepFilletAPI_MakeFillet(shape, oc.ChFi3d_FilletShape.ChFi3d_Rational) : new oc.BRepFilletAPI_MakeChamfer(shape);
      for (const edge of targets) op.Add_2(size, edge.edge);
      op.Build();
      assertOcctDone(op, `${kind} failed (${param} ${size} may be too large or edges are smooth)`);
      return { shape: op.Shape(), extraProps: { edgeIds: targets.map((e) => e.id), [param]: size } };
    });
  }

  async filletSolidAsync(solidId: string, radius: number, edgeIds?: string[]): Promise<string> { return this.applyEdgeModifierAsync("fillet_3d", solidId, radius, edgeIds); }
  async chamferSolidAsync(solidId: string, distance: number, edgeIds?: string[]): Promise<string> { return this.applyEdgeModifierAsync("chamfer_3d", solidId, distance, edgeIds); }

  async shellSolidAsync(solidId: string, thickness: number, openFaces?: string[]): Promise<string> {
    if (!Number.isFinite(thickness) || thickness <= 0) throw new Error("shell requires a positive thickness");
    if (this.isWorkerEnabled()) {
      const solid = this.getSolid(solidId);
      if (!solid) throw new Error(`shell requires a valid 3D solid (not found or not 3D: ${solidId})`);
      const resultId = randomUUID();
      const res = await this.workerHost!.call("shell", {
        solid: this.createEntitySnapshot(solid),
        thickness,
        openFaces,
        resultEntityId: resultId,
      });
      return this.commitWorkerFeatureResult(resultId, res.occtBrep, res.metrics, "shell", solid.layer, {
        sourceId: solidId,
        thickness,
        openFaces: res.openFaces,
      });
    }
    return this.runSolidFeature("shell", solidId, (oc, shape, solid) => {
      const matched = resolveTargetFacesOcct(extractShapeTopologyOcct(oc, shape, solid.type).rawFaces, openFaces);
      const mode = oc.BRepOffset_Mode.BRepOffset_Skin, join = oc.GeomAbs_JoinType.GeomAbs_Arc;
      let resultShape: unknown;
      if (matched.length > 0) {
        const list = new oc.TopTools_ListOfShape_1();
        for (const f of matched) list.Append_1(f.face);
        const thick = new oc.BRepOffsetAPI_MakeThickSolid_1();
        thick.MakeThickSolidByJoin(shape, list, -thickness, 1e-3, mode, false, false, join, false);
        assertOcctDone(thick, `shell operation failed for thickness ${thickness}`);
        resultShape = thick.Shape();
      } else {
        const offsetOp = new oc.BRepOffsetAPI_MakeOffsetShape_1();
        offsetOp.PerformByJoin(shape, -thickness, 1e-3, mode, false, false, join, false);
        resultShape = new oc.BRepAlgoAPI_Cut_3(shape, offsetOp.Shape()).Shape();
      }
      return { shape: resultShape, extraProps: { thickness, openFaces: matched.map((f) => f.id) } };
    });
  }

  async draftAngleSolidAsync(solidId: string, angleDegrees: number, faceIds?: string[], direction?: number[]): Promise<string> {
    if (!Number.isFinite(angleDegrees) || angleDegrees <= 0 || angleDegrees >= 89) throw new Error("draft_angle requires an angle in degrees between 0 and 89");
    const raw: Vec3 = direction && direction.length >= 3 ? [direction[0], direction[1], direction[2]] : [0, 0, 1], len = Math.hypot(...raw);
    if (!Number.isFinite(len) || len <= 1e-12) throw new Error("draft_angle direction vector must be non-zero");
    const dirVec: Vec3 = [raw[0] / len, raw[1] / len, raw[2] / len];

    if (this.isWorkerEnabled()) {
      const solid = this.getSolid(solidId);
      if (!solid) throw new Error(`draft_angle requires a valid 3D solid (not found or not 3D: ${solidId})`);
      const b = getBoundingBox3D(solid);
      const neutralPt: Vec3 = [dirVec[0] < 0 ? b.max[0] : b.min[0], dirVec[1] < 0 ? b.max[1] : b.min[1], dirVec[2] < 0 ? b.max[2] : b.min[2]];
      const resultId = randomUUID();
      const res = await this.workerHost!.call("draftAngle", {
        solid: this.createEntitySnapshot(solid),
        angleDegrees,
        faceIds,
        dirVec,
        neutralPt,
        resultEntityId: resultId,
      });
      return this.commitWorkerFeatureResult(resultId, res.occtBrep, res.metrics, "draft_angle", solid.layer, {
        sourceId: solidId,
        faceIds: res.faceIds,
        angle: angleDegrees,
        direction: dirVec,
      });
    }

    return this.runSolidFeature("draft_angle", solidId, (oc, shape, solid) => {
      const { rawFaces } = extractShapeTopologyOcct(oc, shape, solid.type), b = getBoundingBox3D(solid);
      const neutralPt: Vec3 = [dirVec[0] < 0 ? b.max[0] : b.min[0], dirVec[1] < 0 ? b.max[1] : b.min[1], dirVec[2] < 0 ? b.max[2] : b.min[2]];
      const targets = faceIds?.length
        ? resolveTargetFacesOcct(rawFaces, faceIds)
        : rawFaces.filter((f) => Math.abs(f.normal[0] * dirVec[0] + f.normal[1] * dirVec[1] + f.normal[2] * dirVec[2]) < 0.5);
      if (!targets.length) throw new Error("draft_angle found no valid side faces perpendicular to pull direction");
      const ocDir = new oc.gp_Dir_4(...dirVec), neutralPlane = new oc.gp_Pln_3(new oc.gp_Pnt_3(...neutralPt), ocDir);
      const draft = new oc.BRepOffsetAPI_DraftAngle_2(shape);
      for (const f of targets) draft.Add(f.face, ocDir, (angleDegrees * Math.PI) / 180, neutralPlane, true);
      draft.Build();
      assertOcctDone(draft, `draft_angle failed for angle ${angleDegrees} deg`);
      return { shape: draft.Shape(), extraProps: { faceIds: targets.map((f) => f.id), angle: angleDegrees, direction: dirVec } };
    });
  }

  async loftProfilesAsync(profileIds: string[], guides?: string[]): Promise<string> {
    if (!profileIds || profileIds.length < 2) throw new Error("loft requires at least 2 profile entity IDs");
    const profiles = profileIds.map((pid) => this.require2dProfile(pid, "loft", "lofted").profile);
    for (const gid of guides ?? []) if (!this.sceneGraph.getEntity(gid)) throw new Error(`Guide entity not found: ${gid}`);
    if (this.isWorkerEnabled()) {
      const resultId = randomUUID();
      const res = await this.workerHost!.call("loft", {
        profiles: profiles.map((p) => fastClone(p)),
        resultEntityId: resultId,
      });
      return this.commitWorkerFeatureResult(resultId, res.occtBrep, res.metrics, "loft", profiles[0].layer, {
        profiles: [...profileIds],
        guides: guides ? [...guides] : undefined,
        ...(res.autoZSpacing !== undefined ? { autoZSpacing: res.autoZSpacing } : {}),
      });
    }
    return this.runWithOcctSafety("loft", (oc) => {
      const rawZs = profiles.map(getProfileZ), allSameZ = rawZs.every((z) => Math.abs(z - rawZs[0]) <= 1e-9), spacing = 10;
      const loft = new oc.BRepOffsetAPI_ThruSections(true, false, 1e-6);
      profiles.forEach((p, i) => loft.AddWire(buildProfileWireOcct(oc, p, allSameZ ? rawZs[0] + i * spacing : rawZs[i])));
      loft.Build();
      assertOcctDone(loft, "OCCT loft (ThruSections) failed to build solid");
      return this.finalizeFeatureResult(oc, loft.Shape(), "loft", profiles[0].layer, { profiles: [...profileIds], guides: guides ? [...guides] : undefined, ...(allSameZ ? { autoZSpacing: spacing } : {}) });
    });
  }

  async sweepProfileAsync(profileId: string, pathId: string): Promise<string> {
    const { profile } = this.require2dProfile(profileId, "sweep", "swept");
    const pathEntity = this.sceneGraph.getEntity(pathId);
    if (!pathEntity) throw new Error(`Sweep path not found: ${pathId}`);
    if (is3dEntity(pathEntity)) throw new Error(`sweep requires a 2D curve path entity, got 3D "${pathEntity.type}"`);
    if (this.isWorkerEnabled()) {
      const resultId = randomUUID();
      const res = await this.workerHost!.call("sweep", {
        profile: fastClone(profile),
        pathEntity: fastClone(pathEntity),
        resultEntityId: resultId,
      });
      return this.commitWorkerFeatureResult(resultId, res.occtBrep, res.metrics, "sweep", profile.layer, {
        profileId,
        pathId,
      });
    }
    return this.runWithOcctSafety("sweep", (oc) => {
      const { wire: pathWire, startPoint, startTangent } = buildPathWireOcct(oc, pathEntity);
      const face = new oc.BRepBuilderAPI_MakeFace_15(buildProfileWireOcct(oc, profile, { origin: startPoint, normal: startTangent }), true).Face();
      const pipe = new oc.BRepOffsetAPI_MakePipe_1(pathWire, face);
      pipe.Build();
      assertOcctDone(pipe, "OCCT sweep (MakePipe) failed to build solid");
      return this.finalizeFeatureResult(oc, pipe.Shape(), "sweep", profile.layer, { profileId, pathId });
    });
  }

  async getTopologyAsync(solid: Entity3D): Promise<SolidTopologyData> {
    const stored = getStoredOcctMetrics(solid)?.topology;
    if (stored?.faces.length) return stored;
    if (this.isWorkerEnabled()) {
      try {
        const topology = await this.workerHost!.call("getTopology", {
          solid: this.createEntitySnapshot(solid),
        });
        if (topology?.faces.length) {
          this.registerShape(solid.id, createWorkerShapeToken(solid.id), solid);
          return topology;
        }
      } catch { /* fallback to analytical topology */ }
      return buildAnalyticalTopology(solid);
    }
    const loaded = await this.getOrBuildShapeAsync(solid);
    if (loaded) {
      const { topology } = extractShapeTopologyOcct(loaded.oc, loaded.shape, solid.type);
      if (topology.faces.length) return topology;
    }
    return buildAnalyticalTopology(solid);
  }

  async measureMinimumDistanceAsync(entityA: Entity3D, entityB: Entity3D, transformA?: Transform3D, transformB?: Transform3D): Promise<number | null> {
    if (this.isWorkerEnabled()) {
      try {
        const res = await this.workerHost!.call("measureMinimumDistance", {
          entityA: this.createEntitySnapshot(entityA),
          entityB: this.createEntitySnapshot(entityB),
          transformA,
          transformB,
        });
        if (res.cachedA) this.registerShape(entityA.id, createWorkerShapeToken(entityA.id), entityA);
        if (res.cachedB) this.registerShape(entityB.id, createWorkerShapeToken(entityB.id), entityB);
        return res.distance;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Cannot compute exact minimum distance")) throw err;
        return null;
      }
    }
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    if (!oc) return null;
    let shapeA = this.getOrBuildShapeSync(oc, entityA), shapeB = this.getOrBuildShapeSync(oc, entityB);
    if (!shapeA || !shapeB) {
      const missing = !shapeA ? entityA : entityB;
      if (missing.type === "boolean_result") {
        throw new Error(`Cannot compute exact minimum distance: operand "${missing.id}" (boolean_result) has no exact OCCT B-Rep geometry (cached shape or serialized occtBrep). Refusing to approximate with a bounding box.`);
      }
      return null;
    }
    try {
      if (transformA) shapeA = new oc.BRepBuilderAPI_Transform_2(shapeA, makeTransformOcct(oc, transformA), true).Shape();
      if (transformB) shapeB = new oc.BRepBuilderAPI_Transform_2(shapeB, makeTransformOcct(oc, transformB), true).Shape();
      const calc = new oc.BRepExtrema_DistShapeShape_2(shapeA, shapeB, oc.Extrema_ExtFlag.Extrema_ExtFlag_MINMAX, oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad);
      return calc.IsDone() ? Math.max(0, snap(calc.Value())) : null;
    } catch (err) {
      if (isOcctWasmFatalError(err)) this.resetOcctRuntime();
      return null;
    }
  }

  private approximateSubtractBoundingBox(left: BoundingBox3D, right: BoundingBox3D): BoundingBox3D {
    const oMin: Vec3 = [Math.max(left.min[0], right.min[0]), Math.max(left.min[1], right.min[1]), Math.max(left.min[2], right.min[2])];
    const oMax: Vec3 = [Math.min(left.max[0], right.max[0]), Math.min(left.max[1], right.max[1]), Math.min(left.max[2], right.max[2])];
    if (oMax[0] <= oMin[0] || oMax[1] <= oMin[1] || oMax[2] <= oMin[2]) return { min: [...left.min], max: [...left.max] };
    const cands = [0, 1, 2].map((i) => ({ i, ov: oMax[i] - oMin[i], sp: left.max[i] - left.min[i] })).filter((c) => c.ov < c.sp).sort((a, b) => b.ov / b.sp - a.ov / a.sp);
    if (!cands.length) return { min: [...left.min], max: [...left.min] };
    const ax = cands[0].i, next: BoundingBox3D = { min: [...left.min], max: [...left.max] };
    const tMin = oMin[ax] <= left.min[ax], tMax = oMax[ax] >= left.max[ax];
    if (tMin && !tMax) next.min[ax] = oMax[ax];
    else if (tMax && !tMin) next.max[ax] = oMin[ax];
    else if (oMin[ax] - left.min[ax] >= left.max[ax] - oMax[ax]) next.max[ax] = oMin[ax];
    else next.min[ax] = oMax[ax];
    return next;
  }
}

export function buildAnalyticalTopology(solid: Entity3D): SolidTopologyData {
  const c = solid.coords ?? [];
  const mkF = (id: string, normal: Vec3, center: Vec3, area: number, surfaceType: string): SolidFaceInfo => ({ id, normal, center, area, surfaceType });
  const mkE = (id: string, start: Vec3, end: Vec3, length: number): SolidEdgeInfo => ({ id, start, end, length });
  if (solid.type === "sphere") {
    const [cx = 0, cy = 0, cz = 0, r = 0] = c;
    return { faces: [mkF("surface", [0, 0, 1], [cx, cy, cz + r], 4 * Math.PI * r * r, "sphere")], edges: [mkE("edge_1", [cx, cy, cz - r], [cx, cy, cz + r], Math.PI * r)], vertices: [[cx, cy, cz - r], [cx, cy, cz + r]] };
  }
  if (solid.type === "cylinder") {
    const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c, circ = 2 * Math.PI * r, cap = Math.PI * r * r, p0: Vec3 = [cx + r, cy, cz], p1: Vec3 = [cx + r, cy, cz + h];
    return {
      faces: [mkF("side", [1, 0, 0], [cx + r, cy, cz + h / 2], circ * h, "cylinder"), mkF("bottom", [0, 0, -1], [cx, cy, cz], cap, "plane"), mkF("top", [0, 0, 1], [cx, cy, cz + h], cap, "plane")],
      edges: [mkE("edge_1", p0, p0, circ), mkE("edge_2", p1, p1, circ), mkE("edge_3", p0, p1, h)],
      vertices: [p0, p1],
    };
  }
  if (solid.type === "cone") {
    const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c, slant = Math.hypot(h, br - tr);
    const faces = [mkF("lateral", normalize3([h, 0, br - tr]), [cx + (br + tr) / 2, cy, cz + h / 2], Math.PI * (br + tr) * slant, "cone")];
    const edges: SolidEdgeInfo[] = [], vertices: Vec3[] = [];
    for (const [rad, zPos, id, nz] of [[br, cz, "bottom", -1], [tr, cz + h, "top", 1]] as Array<[number, number, string, number]>) {
      if (rad > 0) {
        faces.push(mkF(id, [0, 0, nz], [cx, cy, zPos], Math.PI * rad * rad, "plane"));
        edges.push(mkE(`edge_${edges.length + 1}`, [cx + rad, cy, zPos], [cx + rad, cy, zPos], 2 * Math.PI * rad));
        vertices.push([cx + rad, cy, zPos]);
      } else vertices.push([cx, cy, zPos]);
    }
    edges.push(mkE(`edge_${edges.length + 1}`, [cx + br, cy, cz], [cx + tr, cy, cz + h], slant));
    return { faces, edges, vertices };
  }
  if (solid.type === "torus") {
    const [cx = 0, cy = 0, cz = 0, R = 0, r = 0] = c, pt: Vec3 = [cx + R + r, cy, cz];
    return { faces: [mkF("surface", [1, 0, 0], pt, 4 * Math.PI * Math.PI * R * r, "torus")], edges: [mkE("edge_1", pt, pt, 2 * Math.PI * (R + r)), mkE("edge_2", pt, pt, 2 * Math.PI * r)], vertices: [pt] };
  }
  const { min: [x0, y0, z0], max: [x1, y1, z1] } = getBoundingBox3D(solid);
  const w = x1 - x0, h = y1 - y0, d = z1 - z0, mx = (x0 + x1) / 2, my = (y0 + y1) / 2, mz = (z0 + z1) / 2;
  const v: Vec3[] = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const pairs: [number, number][] = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
  return {
    faces: [
      mkF("left", [-1, 0, 0], [x0, my, mz], h * d, "plane"), mkF("right", [1, 0, 0], [x1, my, mz], h * d, "plane"),
      mkF("front", [0, -1, 0], [mx, y0, mz], w * d, "plane"), mkF("back", [0, 1, 0], [mx, y1, mz], w * d, "plane"),
      mkF("bottom", [0, 0, -1], [mx, my, z0], w * h, "plane"), mkF("top", [0, 0, 1], [mx, my, z1], w * h, "plane"),
    ],
    edges: pairs.map(([a, b], i) => mkE(`edge_${i + 1}`, v[a], v[b], Math.hypot(v[b][0] - v[a][0], v[b][1] - v[a][1], v[b][2] - v[a][2]))),
    vertices: v,
  };
}
