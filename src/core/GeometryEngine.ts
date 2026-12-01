import { createHash, randomUUID } from "node:crypto";
import type { Entity, Entity3D, NewEntity3D } from "./types.js";
import { SceneGraph } from "./SceneGraph.js";
import { is3dEntity } from "../utils/entityKinds.js";
import {
  isOcctWasmFatalError,
  OpenCascadeAdapter,
  type OpenCascadeModule,
  type OpenCascadeStatus,
} from "./OpenCascadeAdapter.js";
import {
  getBoundingBox3D,
  getStoredOcctMetrics,
  type BoundingBox3D,
  type SolidEdgeInfo,
  type SolidFaceInfo,
  type SolidGeometryMetrics,
  type SolidMeshData,
  type SolidTopologyData,
} from "../utils/solidMetrics.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctAny = Record<string, any>;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function snapZero(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.abs(n) < 1e-11 ? 0 : n;
}

function cleanVec3(v: [number, number, number]): [number, number, number] {
  return [snapZero(v[0]), snapZero(v[1]), snapZero(v[2])];
}

function normalize3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return [0, 0, 1];
  return [snapZero(v[0] / len), snapZero(v[1] / len), snapZero(v[2] / len)];
}

export type Transform3D = {
  position: readonly [number, number, number];
  rotation: readonly [number, number, number];
};

type Profile2DSummary = {
  area: number;
  perimeter: number;
  centroid: [number, number];
  bbox: BoundingBox3D;
  points: [number, number][];
};

function sampleEllipsePoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rot: number,
  segments = 64,
): [number, number][] {
  const pts: [number, number][] = [];
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  for (let i = 0; i < segments; i++) {
    const t = (i / segments) * Math.PI * 2;
    const lx = rx * Math.cos(t);
    const ly = ry * Math.sin(t);
    pts.push([cx + lx * cos - ly * sin, cy + lx * sin + ly * cos]);
  }
  return pts;
}

function sampleArcPoints(
  cx: number,
  cy: number,
  r: number,
  startAngle: number,
  endAngle: number,
  segments = 48,
): [number, number][] {
  const pts: [number, number][] = [];
  let sweep = endAngle - startAngle;
  if (Math.abs(sweep) < 1e-9) sweep = Math.PI * 2;
  for (let i = 0; i <= segments; i++) {
    const a = startAngle + (sweep * i) / segments;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
}

function polygonAreaAndCentroid(pts: [number, number][]): {
  area: number;
  perimeter: number;
  centroid: [number, number];
} {
  if (pts.length < 3) {
    return { area: 0, perimeter: 0, centroid: [0, 0] };
  }
  let signed2 = 0;
  let cxSum = 0;
  let cySum = 0;
  let perimeter = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % pts.length];
    const cross = x0 * y1 - x1 * y0;
    signed2 += cross;
    cxSum += (x0 + x1) * cross;
    cySum += (y0 + y1) * cross;
    perimeter += Math.hypot(x1 - x0, y1 - y0);
  }
  const area = Math.abs(signed2) / 2;
  if (area <= 1e-12) {
    const avgX = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const avgY = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    return { area: 0, perimeter, centroid: [avgX, avgY] };
  }
  return {
    area,
    perimeter,
    centroid: [cxSum / (3 * signed2), cySum / (3 * signed2)],
  };
}

export function analyze2dProfile(entity: Entity): Profile2DSummary {
  const bbox = getBoundingBox3D(entity);
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "rectangle": {
      const [x = 0, y = 0, w = 0, h = 0] = c;
      const pts: [number, number][] = [
        [x, y],
        [x + w, y],
        [x + w, y + h],
        [x, y + h],
      ];
      return {
        area: Math.abs(w * h),
        perimeter: 2 * (Math.abs(w) + Math.abs(h)),
        centroid: [x + w / 2, y + h / 2],
        bbox,
        points: pts,
      };
    }
    case "circle": {
      const [cx = 0, cy = 0, r = 0] = c;
      const ar = Math.abs(r);
      return {
        area: Math.PI * ar * ar,
        perimeter: 2 * Math.PI * ar,
        centroid: [cx, cy],
        bbox,
        points: sampleEllipsePoints(cx, cy, ar, ar, 0, 64),
      };
    }
    case "ellipse": {
      const [cx = 0, cy = 0, rx = 0, ry = 0, rot = 0] = c;
      const a = Math.abs(rx);
      const b = Math.abs(ry);
      const hVal = ((a - b) * (a - b)) / Math.max(1e-12, (a + b) * (a + b));
      const perimeter =
        Math.PI * (a + b) * (1 + (3 * hVal) / (10 + Math.sqrt(4 - 3 * hVal)));
      return {
        area: Math.PI * a * b,
        perimeter,
        centroid: [cx, cy],
        bbox,
        points: sampleEllipsePoints(cx, cy, a, b, rot, 64),
      };
    }
    case "polygon":
    case "polyline": {
      const pts: [number, number][] = [];
      for (let i = 0; i + 1 < c.length; i += 2) {
        const pt: [number, number] = [c[i], c[i + 1]];
        const prev = pts[pts.length - 1];
        if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-9) {
          pts.push(pt);
        }
      }
      if (
        pts.length > 2 &&
        Math.hypot(
          pts[0][0] - pts[pts.length - 1][0],
          pts[0][1] - pts[pts.length - 1][1],
        ) <= 1e-9
      ) {
        pts.pop();
      }
      const { area, perimeter, centroid } = polygonAreaAndCentroid(pts);
      return { area, perimeter, centroid, bbox, points: pts };
    }
    case "arc": {
      const [cx = 0, cy = 0, r = 0, start = 0, end = Math.PI * 2] = c;
      const pts = sampleArcPoints(cx, cy, Math.abs(r), start, end, 48);
      const { area, perimeter, centroid } = polygonAreaAndCentroid(pts);
      return { area, perimeter, centroid, bbox, points: pts };
    }
    default:
      throw new Error(
        `Unsupported 2D profile entity type "${entity.type}". Expected rectangle, circle, ellipse, polygon, polyline, or arc.`,
      );
  }
}

function getProfileZ(entity: Entity): number {
  const zProp = entity.properties?.z ?? entity.properties?.elevation;
  if (typeof zProp === "number" && Number.isFinite(zProp)) {
    return zProp;
  }
  return 0;
}

function buildPolygonWireOcct(
  oc: OcctAny,
  points3d: [number, number, number][],
  close: boolean,
): unknown {
  const poly = new oc.BRepBuilderAPI_MakePolygon_1();
  for (const [x, y, z] of points3d) {
    poly.Add_1(new oc.gp_Pnt_3(x, y, z));
  }
  if (close) {
    poly.Close();
  }
  return poly.Wire();
}

function buildProfileWireOcct(
  oc: OcctAny,
  entity: Entity,
  zOverride?: number,
): unknown {
  const z = zOverride ?? getProfileZ(entity);
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "circle": {
      const [cx = 0, cy = 0, r = 0] = c;
      if (r <= 0) throw new Error("Circle profile must have positive radius");
      const ax2 = new oc.gp_Ax2_3(
        new oc.gp_Pnt_3(cx, cy, z),
        new oc.gp_Dir_4(0, 0, 1),
      );
      const circ = new oc.gp_Circ_2(ax2, r);
      const edge = new oc.BRepBuilderAPI_MakeEdge_8(circ).Edge();
      return new oc.BRepBuilderAPI_MakeWire_2(edge).Wire();
    }
    case "ellipse": {
      const [cx = 0, cy = 0, rx = 0, ry = 0, rot = 0] = c;
      if (rx <= 0 || ry <= 0) {
        throw new Error("Ellipse profile must have positive radii");
      }
      const major = Math.max(rx, ry);
      const minor = Math.min(rx, ry);
      const angle = ry > rx ? rot + Math.PI / 2 : rot;
      const ax2 = new oc.gp_Ax2_2(
        new oc.gp_Pnt_3(cx, cy, z),
        new oc.gp_Dir_4(0, 0, 1),
        new oc.gp_Dir_4(Math.cos(angle), Math.sin(angle), 0),
      );
      const elips = new oc.gp_Elips_2(ax2, major, minor);
      const edge = new oc.BRepBuilderAPI_MakeEdge_12(elips).Edge();
      return new oc.BRepBuilderAPI_MakeWire_2(edge).Wire();
    }
    case "rectangle": {
      const [x = 0, y = 0, w = 0, h = 0] = c;
      if (Math.abs(w) <= 1e-9 || Math.abs(h) <= 1e-9) {
        throw new Error("Rectangle profile must have non-zero width and height");
      }
      return buildPolygonWireOcct(
        oc,
        [
          [x, y, z],
          [x + w, y, z],
          [x + w, y + h, z],
          [x, y + h, z],
        ],
        true,
      );
    }
    case "polygon":
    case "polyline":
    case "arc": {
      const summary = analyze2dProfile(entity);
      if (summary.points.length < 3 || summary.area <= 1e-9) {
        throw new Error(`Profile "${entity.id}" has zero area or fewer than 3 distinct points`);
      }
      return buildPolygonWireOcct(
        oc,
        summary.points.map(([px, py]) => [px, py, z]),
        true,
      );
    }
    default:
      throw new Error(`Unsupported 2D profile type: ${entity.type}`);
  }
}

function buildProfileWireOnPlaneOcct(
  oc: OcctAny,
  entity: Entity,
  origin: [number, number, number],
  normal: [number, number, number],
): unknown {
  const n = normalize3(normal);
  const upRef: [number, number, number] =
    Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  // uAxis = normalize(upRef x n)
  const ux0 = upRef[1] * n[2] - upRef[2] * n[1];
  const uy0 = upRef[2] * n[0] - upRef[0] * n[2];
  const uz0 = upRef[0] * n[1] - upRef[1] * n[0];
  const uAxis = normalize3([ux0, uy0, uz0]);
  // vAxis = n x uAxis
  const vAxis: [number, number, number] = [
    n[1] * uAxis[2] - n[2] * uAxis[1],
    n[2] * uAxis[0] - n[0] * uAxis[2],
    n[0] * uAxis[1] - n[1] * uAxis[0],
  ];

  const c = entity.coords ?? [];
  if (entity.type === "circle") {
    const r = Math.abs(c[2] ?? 0);
    if (r <= 0) throw new Error("Circle profile must have positive radius");
    const ax2 = new oc.gp_Ax2_2(
      new oc.gp_Pnt_3(origin[0], origin[1], origin[2]),
      new oc.gp_Dir_4(n[0], n[1], n[2]),
      new oc.gp_Dir_4(uAxis[0], uAxis[1], uAxis[2]),
    );
    const circ = new oc.gp_Circ_2(ax2, r);
    const edge = new oc.BRepBuilderAPI_MakeEdge_8(circ).Edge();
    return new oc.BRepBuilderAPI_MakeWire_2(edge).Wire();
  }

  const summary = analyze2dProfile(entity);
  if (summary.points.length < 3 || summary.area <= 1e-9) {
    throw new Error(`Profile "${entity.id}" has zero area`);
  }
  const [pcx, pcy] = summary.centroid;
  const pts3d: [number, number, number][] = summary.points.map(([px, py]) => {
    const dx = px - pcx;
    const dy = py - pcy;
    return [
      origin[0] + dx * uAxis[0] + dy * vAxis[0],
      origin[1] + dx * uAxis[1] + dy * vAxis[1],
      origin[2] + dx * uAxis[2] + dy * vAxis[2],
    ];
  });
  return buildPolygonWireOcct(oc, pts3d, true);
}

function buildPathWireOcct(
  oc: OcctAny,
  pathEntity: Entity,
): {
  wire: unknown;
  startPoint: [number, number, number];
  startTangent: [number, number, number];
} {
  const z = getProfileZ(pathEntity);
  const c = pathEntity.coords ?? [];
  switch (pathEntity.type) {
    case "line": {
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = c;
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len <= 1e-9) {
        throw new Error("Sweep path line has zero length");
      }
      const edge = new oc.BRepBuilderAPI_MakeEdge_3(
        new oc.gp_Pnt_3(x1, y1, z),
        new oc.gp_Pnt_3(x2, y2, z),
      ).Edge();
      const wire = new oc.BRepBuilderAPI_MakeWire_2(edge).Wire();
      return {
        wire,
        startPoint: [x1, y1, z],
        startTangent: [(x2 - x1) / len, (y2 - y1) / len, 0],
      };
    }
    case "polyline":
    case "polygon":
    case "spline": {
      const pts: [number, number, number][] = [];
      for (let i = 0; i + 1 < c.length; i += 2) {
        const pt: [number, number, number] = [c[i], c[i + 1], z];
        const prev = pts[pts.length - 1];
        if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) > 1e-9) {
          pts.push(pt);
        }
      }
      if (pts.length < 2) {
        throw new Error("Sweep path must contain at least 2 distinct points");
      }
      const close =
        pathEntity.type === "polygon" ||
        (pathEntity.type === "polyline" && Boolean(pathEntity.closed));
      const wire = buildPolygonWireOcct(oc, pts, close);
      const dx = pts[1][0] - pts[0][0];
      const dy = pts[1][1] - pts[0][1];
      const dz = pts[1][2] - pts[0][2];
      return {
        wire,
        startPoint: pts[0],
        startTangent: normalize3([dx, dy, dz]),
      };
    }
    case "arc": {
      const [cx = 0, cy = 0, r = 0, start = 0, end = Math.PI] = c;
      if (r <= 0) throw new Error("Sweep path arc must have positive radius");
      const pts = sampleArcPoints(cx, cy, r, start, end, 48).map(
        ([px, py]) => [px, py, z] as [number, number, number],
      );
      const wire = buildPolygonWireOcct(oc, pts, false);
      const dx = pts[1][0] - pts[0][0];
      const dy = pts[1][1] - pts[0][1];
      return {
        wire,
        startPoint: pts[0],
        startTangent: normalize3([dx, dy, 0]),
      };
    }
    case "circle": {
      const [cx = 0, cy = 0, r = 0] = c;
      if (r <= 0) throw new Error("Sweep path circle must have positive radius");
      const ax2 = new oc.gp_Ax2_3(
        new oc.gp_Pnt_3(cx, cy, z),
        new oc.gp_Dir_4(0, 0, 1),
      );
      const circ = new oc.gp_Circ_2(ax2, r);
      const edge = new oc.BRepBuilderAPI_MakeEdge_8(circ).Edge();
      const wire = new oc.BRepBuilderAPI_MakeWire_2(edge).Wire();
      return {
        wire,
        startPoint: [cx + r, cy, z],
        startTangent: [0, 1, 0],
      };
    }
    default:
      throw new Error(`Unsupported sweep path entity type: ${pathEntity.type}`);
  }
}

function makeTransformOcct(oc: OcctAny, transform: Transform3D): unknown {
  const [rx, ry, rz] = transform.rotation;
  const [tx, ty, tz] = transform.position;

  const trRx = new oc.gp_Trsf_1();
  if (Math.abs(rx) > 1e-12) {
    trRx.SetRotation_1(
      new oc.gp_Ax1_2(new oc.gp_Pnt_3(0, 0, 0), new oc.gp_Dir_4(1, 0, 0)),
      rx,
    );
  }
  const trRy = new oc.gp_Trsf_1();
  if (Math.abs(ry) > 1e-12) {
    trRy.SetRotation_1(
      new oc.gp_Ax1_2(new oc.gp_Pnt_3(0, 0, 0), new oc.gp_Dir_4(0, 1, 0)),
      ry,
    );
  }
  const trRz = new oc.gp_Trsf_1();
  if (Math.abs(rz) > 1e-12) {
    trRz.SetRotation_1(
      new oc.gp_Ax1_2(new oc.gp_Pnt_3(0, 0, 0), new oc.gp_Dir_4(0, 0, 1)),
      rz,
    );
  }
  const trT = new oc.gp_Trsf_1();
  trT.SetTranslation_1(new oc.gp_Vec_4(tx, ty, tz));

  // Match rotatePoint order in assemblyAnalysis.ts: Rx then Ry then Rz then Translate
  // So combined = T * Rz * Ry * Rx
  const combined = new oc.gp_Trsf_1();
  combined.Multiply(trT);
  combined.Multiply(trRz);
  combined.Multiply(trRy);
  combined.Multiply(trRx);
  return combined;
}

export function extractShapeMeshOcct(
  oc: OcctAny,
  shape: unknown,
  linearDeflection = 0.5,
  angularDeflection = 0.5,
): SolidMeshData {
  new oc.BRepMesh_IncrementalMesh_2(
    shape,
    linearDeflection,
    false,
    angularDeflection,
    true,
  );
  const positions: number[] = [];
  const indices: number[] = [];

  const exp = new oc.TopExp_Explorer_2(
    shape,
    oc.TopAbs_ShapeEnum.TopAbs_FACE,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
  );

  while (exp.More()) {
    const face = oc.TopoDS.Face_1(exp.Current());
    const loc = new oc.TopLoc_Location_1();
    const handle = oc.BRep_Tool.Triangulation(face, loc);
    if (handle && !handle.IsNull()) {
      const tri = handle.get();
      const nbNodes = tri.NbNodes();
      const nbTris = tri.NbTriangles();
      const nodes = tri.Nodes();
      const tris = tri.Triangles();
      const trsf = loc.Transformation();
      const isReversed =
        face.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED;
      const baseVertexOffset = positions.length / 3;

      for (let i = 1; i <= nbNodes; i++) {
        const pt = nodes.Value(i).Transformed(trsf);
        positions.push(snapZero(pt.X()), snapZero(pt.Y()), snapZero(pt.Z()));
      }

      for (let i = 1; i <= nbTris; i++) {
        const t = tris.Value(i);
        const n1 = t.Value(1) - 1 + baseVertexOffset;
        const n2 = t.Value(2) - 1 + baseVertexOffset;
        const n3 = t.Value(3) - 1 + baseVertexOffset;
        if (isReversed) {
          indices.push(n1, n3, n2);
        } else {
          indices.push(n1, n2, n3);
        }
      }
    }
    exp.Next();
  }

  return { positions, indices };
}

function classifyAxisFaceName(
  normal: [number, number, number],
): string | undefined {
  const [nx, ny, nz] = normal;
  if (nx < -0.999) return "left";
  if (nx > 0.999) return "right";
  if (ny < -0.999) return "front";
  if (ny > 0.999) return "back";
  if (nz < -0.999) return "bottom";
  if (nz > 0.999) return "top";
  return undefined;
}

function extractShapeTopologyOcct(
  oc: OcctAny,
  shape: unknown,
  entityType?: string,
): {
  topology: SolidTopologyData;
  rawFaces: Array<{ id: string; face: unknown; normal: [number, number, number]; center: [number, number, number]; area: number }>;
  rawEdges: Array<{ id: string; edge: unknown; degenerated: boolean; length: number }>;
} {
  const rawFaces: Array<{
    id: string;
    face: unknown;
    normal: [number, number, number];
    center: [number, number, number];
    area: number;
    surfaceType: string;
  }> = [];

  const faceExp = new oc.TopExp_Explorer_2(
    shape,
    oc.TopAbs_ShapeEnum.TopAbs_FACE,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
  );
  const seenFaces: OcctAny[] = [];
  while (faceExp.More()) {
    const face = oc.TopoDS.Face_1(faceExp.Current());
    if (!seenFaces.some((existing) => existing.IsSame(face))) {
      seenFaces.push(face);
      const props = new oc.GProp_GProps_1();
      oc.BRepGProp.SurfaceProperties_1(face, props, false, false);
      const area = snapZero(props.Mass());
      const c = props.CentreOfMass();
      const center = cleanVec3([c.X(), c.Y(), c.Z()]);

      let normal: [number, number, number] = [0, 0, 1];
      let surfaceType = "surface";
      try {
        const surf = new oc.BRepAdaptor_Surface_2(face, true);
        const uMin = surf.FirstUParameter();
        const uMax = surf.LastUParameter();
        const vMin = surf.FirstVParameter();
        const vMax = surf.LastVParameter();
        const uMid = Number.isFinite(uMin) && Number.isFinite(uMax) ? (uMin + uMax) / 2 : 0;
        const vMid = Number.isFinite(vMin) && Number.isFinite(vMax) ? (vMin + vMax) / 2 : 0;
        const sl = new oc.BRepLProp_SLProps_1(surf, uMid, vMid, 1, 1e-6);
        if (sl.IsNormalDefined()) {
          const n = sl.Normal();
          const sign =
            face.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED ? -1 : 1;
          normal = normalize3([n.X() * sign, n.Y() * sign, n.Z() * sign]);
        }
        const stEnum = surf.GetType();
        if (stEnum === oc.GeomAbs_SurfaceType?.GeomAbs_Plane) surfaceType = "plane";
        else if (stEnum === oc.GeomAbs_SurfaceType?.GeomAbs_Cylinder) surfaceType = "cylinder";
        else if (stEnum === oc.GeomAbs_SurfaceType?.GeomAbs_Cone) surfaceType = "cone";
        else if (stEnum === oc.GeomAbs_SurfaceType?.GeomAbs_Sphere) surfaceType = "sphere";
        else if (stEnum === oc.GeomAbs_SurfaceType?.GeomAbs_Torus) surfaceType = "torus";
        else if (stEnum === oc.GeomAbs_SurfaceType?.GeomAbs_BSplineSurface) surfaceType = "bspline";
      } catch {
        // Keep fallback normal
      }

      rawFaces.push({
        id: `face_${rawFaces.length + 1}`,
        face,
        normal,
        center,
        area,
        surfaceType,
      });
    }
    faceExp.Next();
  }

  // Assign canonical human-readable names when unique (e.g. box: left/right/front/back/bottom/top; cylinder: bottom/top/side; cone: bottom/lateral)
  if (entityType === "box" || (rawFaces.length === 6 && rawFaces.every((f) => f.surfaceType === "plane"))) {
    const axisLabels = rawFaces.map((f) => classifyAxisFaceName(f.normal));
    const uniqueLabels = new Set(axisLabels.filter(Boolean));
    if (axisLabels.every(Boolean) && uniqueLabels.size === rawFaces.length) {
      rawFaces.forEach((f, idx) => {
        f.id = axisLabels[idx]!;
      });
    }
  } else if (entityType === "cylinder" && rawFaces.length === 3) {
    rawFaces.forEach((f) => {
      if (f.surfaceType === "cylinder") f.id = "side";
      else if (f.normal[2] > 0.99) f.id = "top";
      else if (f.normal[2] < -0.99) f.id = "bottom";
    });
  } else if (entityType === "cone" && (rawFaces.length === 2 || rawFaces.length === 3)) {
    rawFaces.forEach((f) => {
      if (f.surfaceType === "cone") f.id = "lateral";
      else if (f.normal[2] > 0.99) f.id = "top";
      else if (f.normal[2] < -0.99) f.id = "bottom";
    });
  } else if (entityType === "sphere" && rawFaces.length === 1) {
    rawFaces[0].id = "surface";
  } else if (entityType === "torus" && rawFaces.length === 1) {
    rawFaces[0].id = "surface";
  }

  // Deduplicate edges
  const rawEdges: Array<{
    id: string;
    edge: unknown;
    degenerated: boolean;
    length: number;
    start: [number, number, number];
    end: [number, number, number];
  }> = [];
  const edgeExp = new oc.TopExp_Explorer_2(
    shape,
    oc.TopAbs_ShapeEnum.TopAbs_EDGE,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
  );
  const seenEdges: OcctAny[] = [];
  while (edgeExp.More()) {
    const edge = oc.TopoDS.Edge_1(edgeExp.Current());
    if (!seenEdges.some((existing) => existing.IsSame(edge))) {
      seenEdges.push(edge);
      const degenerated = Boolean(oc.BRep_Tool.Degenerated(edge));
      if (degenerated) {
        edgeExp.Next();
        continue;
      }
      const lp = new oc.GProp_GProps_1();
      oc.BRepGProp.LinearProperties(edge, lp, false, false);
      const length = snapZero(lp.Mass());
      let start: [number, number, number] = [0, 0, 0];
      let end: [number, number, number] = [0, 0, 0];
      try {
        const vExp = new oc.TopExp_Explorer_2(
          edge,
          oc.TopAbs_ShapeEnum.TopAbs_VERTEX,
          oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
        );
        const pts: [number, number, number][] = [];
        while (vExp.More()) {
          const v = oc.TopoDS.Vertex_1(vExp.Current());
          const p = oc.BRep_Tool.Pnt(v);
          pts.push(cleanVec3([p.X(), p.Y(), p.Z()]));
          vExp.Next();
        }
        if (pts.length >= 1) start = pts[0];
        if (pts.length >= 2) end = pts[pts.length - 1];
        else end = start;
      } catch {
        // ignore
      }
      rawEdges.push({
        id: `edge_${rawEdges.length + 1}`,
        edge,
        degenerated,
        length,
        start,
        end,
      });
    }
    edgeExp.Next();
  }

  // Deduplicate vertices by position
  const vertices: [number, number, number][] = [];
  const vertexKeys = new Set<string>();
  const vertExp = new oc.TopExp_Explorer_2(
    shape,
    oc.TopAbs_ShapeEnum.TopAbs_VERTEX,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
  );
  while (vertExp.More()) {
    const v = oc.TopoDS.Vertex_1(vertExp.Current());
    const p = oc.BRep_Tool.Pnt(v);
    const pt = cleanVec3([p.X(), p.Y(), p.Z()]);
    const key = `${pt[0].toFixed(6)},${pt[1].toFixed(6)},${pt[2].toFixed(6)}`;
    if (!vertexKeys.has(key)) {
      vertexKeys.add(key);
      vertices.push(pt);
    }
    vertExp.Next();
  }

  const topology: SolidTopologyData = {
    faces: rawFaces.map((f) => ({
      id: f.id,
      normal: f.normal,
      center: f.center,
      area: f.area,
      surfaceType: f.surfaceType,
    })),
    edges: rawEdges.map((e) => ({
      id: e.id,
      start: e.start,
      end: e.end,
      length: e.length,
    })),
    vertices,
  };

  return { topology, rawFaces, rawEdges };
}

export function computeOcctMetricsForShape(
  oc: OcctAny,
  shape: unknown,
  entityType?: string,
  includeMesh = true,
): SolidGeometryMetrics {
  const vp = new oc.GProp_GProps_1();
  oc.BRepGProp.VolumeProperties_1(shape, vp, true, false, false);
  const sp = new oc.GProp_GProps_1();
  oc.BRepGProp.SurfaceProperties_1(shape, sp, false, false);

  const volume = Math.max(0, snapZero(vp.Mass()));
  const surfaceArea = Math.max(0, snapZero(sp.Mass()));
  const com = vp.CentreOfMass();
  const centroid = cleanVec3([com.X(), com.Y(), com.Z()]);
  const mat = vp.MatrixOfInertia();
  const unitInertiaMm5 = {
    Ixx: snapZero(mat.Value(1, 1)),
    Iyy: snapZero(mat.Value(2, 2)),
    Izz: snapZero(mat.Value(3, 3)),
    Ixy: snapZero(mat.Value(1, 2)),
    Ixz: snapZero(mat.Value(1, 3)),
    Iyz: snapZero(mat.Value(2, 3)),
  };

  const bnd = new oc.Bnd_Box_1();
  oc.BRepBndLib.AddOptimal(shape, bnd, true, false);
  const bbox: BoundingBox3D = bnd.IsVoid()
    ? { min: [0, 0, 0], max: [0, 0, 0] }
    : {
        min: cleanVec3([bnd.GetXmin(), bnd.GetYmin(), bnd.GetZmin()]),
        max: cleanVec3([bnd.GetXmax(), bnd.GetYmax(), bnd.GetZmax()]),
      };

  const { topology } = extractShapeTopologyOcct(oc, shape, entityType);
  const mesh = includeMesh ? extractShapeMeshOcct(oc, shape, 0.5, 0.5) : undefined;

  return {
    volume,
    surfaceArea,
    centroid,
    bbox,
    unitInertiaMm5,
    topology,
    mesh,
  };
}

let occtTempFilenameSeq = 0;

/**
 * Generate a short (<= 10 chars) filename for Emscripten/opencascade.js@1.1.1 virtual FS.
 * opencascade.js@1.1.1 uses 32-bit libc++ where std::string SSO holds at most 10 bytes;
 * passing >10-char strings through Embind Standard_CString triggers a temporary heap free.
 */
export function makeShortOcctFilename(prefix: string, ext: string): string {
  occtTempFilenameSeq = (occtTempFilenameSeq + 1) % 10000;
  const seq = String(occtTempFilenameSeq).padStart(4, "0");
  const cleanPrefix = prefix.slice(0, 1) || "f";
  const cleanExt = ext.slice(0, 3) || "tmp";
  return `${cleanPrefix}${seq}.${cleanExt}`;
}

export function serializeOcctShapeToBrep(
  oc: OcctAny,
  shape: unknown,
): string | undefined {
  if (!oc || !shape || typeof oc.BRepTools?.Write_2 !== "function") {
    return undefined;
  }
  const filename = makeShortOcctFilename("b", "brp");
  try {
    const progress = new oc.Handle_Message_ProgressIndicator_1();
    const ok = oc.BRepTools.Write_2(shape, filename, progress);
    if (!ok) return undefined;
    const brep = oc.FS.readFile(`/${filename}`, { encoding: "utf8" }) as string;
    return typeof brep === "string" && brep.length > 0 ? brep : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      oc.FS.unlink(`/${filename}`);
    } catch {
      // ignore cleanup failure
    }
  }
}

export function deserializeOcctShapeFromBrep(
  oc: OcctAny,
  brepText: string,
): unknown | undefined {
  if (
    !oc ||
    typeof brepText !== "string" ||
    brepText.trim().length === 0 ||
    typeof oc.BRepTools?.Read_2 !== "function"
  ) {
    return undefined;
  }
  const filename = makeShortOcctFilename("r", "brp");
  try {
    oc.FS.writeFile(`/${filename}`, brepText);
    const shape = new oc.TopoDS_Shape();
    const builder = new oc.BRep_Builder();
    const progress = new oc.Handle_Message_ProgressIndicator_1();
    const ok = oc.BRepTools.Read_2(shape, filename, builder, progress);
    if (!ok || (typeof shape.IsNull === "function" && shape.IsNull())) {
      return undefined;
    }
    return shape;
  } catch {
    return undefined;
  } finally {
    try {
      oc.FS.unlink(`/${filename}`);
    } catch {
      // ignore cleanup failure
    }
  }
}

type CachedShapeEntry = {
  shape: unknown;
  fingerprint?: string;
};

export class GeometryEngine {
  private readonly occtAdapter = new OpenCascadeAdapter();
  private readonly shapeCache = new Map<string, CachedShapeEntry>();

  constructor(private readonly sceneGraph: SceneGraph) {}

  private computeEntityShapeFingerprint(entity: Entity3D): string {
    const props = entity.properties ?? {};
    const brep = typeof props.occtBrep === "string" ? props.occtBrep : undefined;
    const brepHash = brep
      ? createHash("sha256").update(brep).digest("hex").slice(0, 16)
      : undefined;

    let profileFingerprint: unknown;
    if (typeof props.profileId === "string") {
      const profile = this.sceneGraph.getEntity(props.profileId);
      if (profile) {
        profileFingerprint = {
          id: profile.id,
          type: profile.type,
          coords: profile.coords,
          closed: "closed" in profile ? profile.closed : undefined,
          z: profile.properties?.z,
          elevation: profile.properties?.elevation,
        };
      }
    }

    const storedMetrics = getStoredOcctMetrics(entity);
    const metricsSummary = storedMetrics
      ? {
          volume: storedMetrics.volume,
          surfaceArea: storedMetrics.surfaceArea,
          centroid: storedMetrics.centroid,
          bbox: storedMetrics.bbox,
          meshPosLen: storedMetrics.mesh?.positions?.length,
          meshIdxLen: storedMetrics.mesh?.indices?.length,
        }
      : undefined;

    return JSON.stringify({
      type: entity.type,
      coords: entity.coords,
      layer: entity.layer ?? "",
      props: {
        occtBrepHash: brepHash,
        profileId: props.profileId,
        profileFingerprint,
        profileType: props.profileType,
        axis: props.axis,
        angle: props.angle,
        operation: props.operation,
        operands: props.operands,
        sourceId: props.sourceId,
        edgeIds: props.edgeIds,
        faceIds: props.faceIds,
        radius: props.radius,
        distance: props.distance,
        thickness: props.thickness,
        openFaces: props.openFaces,
        direction: props.direction,
        profiles: props.profiles,
        guides: props.guides,
        pathId: props.pathId,
        autoZSpacing: props.autoZSpacing,
        internalId: props.id,
        metricsSummary,
      },
    });
  }

  async getBackendStatus(): Promise<OpenCascadeStatus> {
    return this.occtAdapter.getStatus();
  }

  async ensureOcctModule(): Promise<OpenCascadeModule | null> {
    const loaded = this.occtAdapter.getLoadedModule();
    if (loaded) {
      return loaded;
    }
    const status = await this.occtAdapter.getStatus();
    return status.available ? this.occtAdapter.getLoadedModule() : null;
  }

  getLoadedOcctModule(): OpenCascadeModule | null {
    return this.occtAdapter.getLoadedModule();
  }

  registerShape(entityId: string, shape: unknown, entity?: Entity3D): void {
    const resolved =
      entity ??
      (() => {
        const sg = this.sceneGraph.getEntity(entityId);
        return sg && is3dEntity(sg) ? sg : undefined;
      })();
    const fingerprint = resolved
      ? this.computeEntityShapeFingerprint(resolved)
      : undefined;
    this.shapeCache.set(entityId, { shape, fingerprint });
  }

  getCachedShape(entityId: string, entity?: Entity3D): unknown | undefined {
    const entry = this.shapeCache.get(entityId);
    if (!entry) return undefined;

    const current =
      entity ??
      (() => {
        const sg = this.sceneGraph.getEntity(entityId);
        return sg && is3dEntity(sg) ? sg : undefined;
      })();
    if (current && entry.fingerprint !== undefined) {
      const currentFingerprint = this.computeEntityShapeFingerprint(current);
      if (currentFingerprint !== entry.fingerprint) {
        this.shapeCache.delete(entityId);
        return undefined;
      }
    }
    return entry.shape;
  }

  invalidateShape(entityId: string): void {
    this.shapeCache.delete(entityId);
  }

  clearShapeCache(): void {
    this.shapeCache.clear();
  }

  resetOcctRuntime(): void {
    this.shapeCache.clear();
    this.occtAdapter.reset();
  }

  private async runWithOcctSafety<T>(
    operationName: string,
    fn: (oc: OcctAny) => T,
  ): Promise<T> {
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    if (!oc) {
      throw new Error(`OCCT backend is unavailable for ${operationName}`);
    }
    try {
      return fn(oc);
    } catch (err) {
      if (isOcctWasmFatalError(err)) {
        this.resetOcctRuntime();
      }
      throw err;
    }
  }

  buildPrimitiveShapeOcct(oc: OcctAny, entity: Entity3D): unknown | undefined {
    const c = entity.coords ?? [];
    switch (entity.type) {
      case "box": {
        const [x = 0, y = 0, z = 0, w = 0, h = 0, d = 0] = c;
        if (w <= 0 || h <= 0 || d <= 0) return undefined;
        return new oc.BRepPrimAPI_MakeBox_3(
          new oc.gp_Pnt_3(x, y, z),
          new oc.gp_Pnt_3(x + w, y + h, z + d),
        ).Shape();
      }
      case "sphere": {
        const [cx = 0, cy = 0, cz = 0, r = 0] = c;
        if (r <= 0) return undefined;
        return new oc.BRepPrimAPI_MakeSphere_5(
          new oc.gp_Pnt_3(cx, cy, cz),
          r,
        ).Shape();
      }
      case "cylinder": {
        const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c;
        if (r <= 0 || h <= 0) return undefined;
        const ax2 = new oc.gp_Ax2_3(
          new oc.gp_Pnt_3(cx, cy, cz),
          new oc.gp_Dir_4(0, 0, 1),
        );
        return new oc.BRepPrimAPI_MakeCylinder_3(ax2, r, h).Shape();
      }
      case "cone": {
        const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c;
        if (h <= 0 || (br <= 0 && tr <= 0)) return undefined;
        const ax2 = new oc.gp_Ax2_3(
          new oc.gp_Pnt_3(cx, cy, cz),
          new oc.gp_Dir_4(0, 0, 1),
        );
        return new oc.BRepPrimAPI_MakeCone_3(ax2, br, tr, h).Shape();
      }
      case "torus": {
        const [cx = 0, cy = 0, cz = 0, major = 0, minor = 0] = c;
        if (major <= 0 || minor <= 0 || minor >= major) return undefined;
        const ax2 = new oc.gp_Ax2_3(
          new oc.gp_Pnt_3(cx, cy, cz),
          new oc.gp_Dir_4(0, 0, 1),
        );
        return new oc.BRepPrimAPI_MakeTorus_5(ax2, major, minor).Shape();
      }
      case "prism": {
        if (typeof entity.properties?.occtBrep === "string") {
          const restored = deserializeOcctShapeFromBrep(oc, entity.properties.occtBrep);
          if (restored) return restored;
        }
        const profileId = entity.properties?.profileId;
        const height = c[4] ?? 0;
        if (typeof profileId === "string" && height > 0) {
          const profile = this.sceneGraph.getEntity(profileId);
          if (profile && !is3dEntity(profile)) {
            const wire = buildProfileWireOcct(oc, profile);
            const face = new oc.BRepBuilderAPI_MakeFace_15(wire, true).Face();
            return new oc.BRepPrimAPI_MakePrism_1(
              face,
              new oc.gp_Vec_4(0, 0, height),
              false,
              true,
            ).Shape();
          }
        }
        const profileType = entity.properties?.profileType;
        if (
          typeof profileType === "string" &&
          profileType !== "rectangle"
        ) {
          return undefined;
        }
        const [x = 0, y = 0, w = 0, h = 0, d = 0] = c;
        if (w <= 0 || h <= 0 || d <= 0) return undefined;
        return new oc.BRepPrimAPI_MakeBox_3(
          new oc.gp_Pnt_3(x, y, 0),
          new oc.gp_Pnt_3(x + w, y + h, d),
        ).Shape();
      }
      case "revolution": {
        if (typeof entity.properties?.occtBrep === "string") {
          const restored = deserializeOcctShapeFromBrep(oc, entity.properties.occtBrep);
          if (restored) return restored;
        }
        const profileId = entity.properties?.profileId;
        const axisRaw = entity.properties?.axis as
          | { x1?: number; y1?: number; x2?: number; y2?: number }
          | undefined;
        const angleRaw =
          typeof entity.properties?.angle === "number"
            ? entity.properties.angle
            : c[4];
        if (
          typeof profileId === "string" &&
          axisRaw &&
          typeof axisRaw.x1 === "number" &&
          typeof axisRaw.y1 === "number" &&
          typeof axisRaw.x2 === "number" &&
          typeof axisRaw.y2 === "number" &&
          typeof angleRaw === "number" &&
          angleRaw > 0
        ) {
          const profile = this.sceneGraph.getEntity(profileId);
          const adx = axisRaw.x2 - axisRaw.x1;
          const ady = axisRaw.y2 - axisRaw.y1;
          const axisLen = Math.hypot(adx, ady);
          if (profile && !is3dEntity(profile) && axisLen > 1e-9) {
            const clampedAngle = Math.min(Math.PI * 2, angleRaw);
            const wire = buildProfileWireOcct(oc, profile);
            const face = new oc.BRepBuilderAPI_MakeFace_15(wire, true).Face();
            const ax1 = new oc.gp_Ax1_2(
              new oc.gp_Pnt_3(axisRaw.x1, axisRaw.y1, 0),
              new oc.gp_Dir_4(adx / axisLen, ady / axisLen, 0),
            );
            return clampedAngle >= Math.PI * 2 - 1e-7
              ? new oc.BRepPrimAPI_MakeRevol_2(face, ax1, false).Shape()
              : new oc.BRepPrimAPI_MakeRevol_1(face, ax1, clampedAngle, false).Shape();
          }
        }
        return undefined;
      }
      case "boolean_result": {
        const cached = this.getCachedShape(entity.id, entity);
        if (cached) return cached;
        if (typeof entity.properties?.occtBrep === "string") {
          const restored = deserializeOcctShapeFromBrep(oc, entity.properties.occtBrep);
          if (restored) return restored;
        }
        // Never silently approximate a boolean_result with its axis-aligned bounding box.
        return undefined;
      }
      default:
        return undefined;
    }
  }

  getOrBuildShapeSync(oc: OcctAny, entity: Entity3D): unknown | undefined {
    const cached = this.getCachedShape(entity.id, entity);
    if (cached) return cached;
    const built = this.buildPrimitiveShapeOcct(oc, entity);
    if (built) {
      this.registerShape(entity.id, built, entity);
    }
    return built;
  }

  async getOrBuildShapeAsync(entity: Entity3D): Promise<{ oc: OcctAny; shape: unknown } | null> {
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    if (!oc) return null;
    const shape = this.getOrBuildShapeSync(oc, entity);
    if (!shape) return null;
    return { oc, shape };
  }

  ensureLayerForCreate(layerName?: string): string {
    const target = layerName && layerName.length > 0 ? layerName : "0";
    if (!this.sceneGraph.getLayers().has(target)) {
      this.sceneGraph.createLayer(target);
    }
    return target;
  }

  createSolid(entity: NewEntity3D): string {
    const oc = this.getLoadedOcctModule() as OcctAny | null;
    let nextEntity: NewEntity3D = entity;
    let builtShape: unknown;
    if (oc && !entity.properties?.occtMetrics) {
      try {
        const tempEntity = { ...entity, id: entity.id ?? "__tmp__" } as Entity3D;
        builtShape = this.buildPrimitiveShapeOcct(oc, tempEntity);
        if (builtShape) {
          const metrics = computeOcctMetricsForShape(oc, builtShape, entity.type, true);
          nextEntity = {
            ...entity,
            properties: {
              ...(entity.properties ?? {}),
              occtMetrics: metrics,
            },
          };
        }
      } catch {
        // Fallback to analytical representation
      }
    }
    const id = this.sceneGraph.addEntity(nextEntity);
    if (builtShape) {
      this.registerShape(id, builtShape);
    }
    return id;
  }

  async createSolidAsync(entity: NewEntity3D): Promise<string> {
    await this.ensureOcctModule();
    return this.createSolid(entity);
  }

  getSolid(id: string): Entity3D | undefined {
    const entity = this.sceneGraph.getEntity(id);
    if (!entity) {
      return undefined;
    }
    if (is3dEntity(entity)) {
      return clone(entity);
    }
    return undefined;
  }

  listSolids(): Entity3D[] {
    return this.sceneGraph.listEntities().filter(is3dEntity);
  }

  async createPrismAsync(
    profileId: string,
    heightMm: number,
    layer?: string,
  ): Promise<string> {
    if (!Number.isFinite(heightMm) || heightMm <= 0) {
      throw new Error("Prism height must be a positive number");
    }
    const profile = this.sceneGraph.getEntity(profileId);
    if (!profile) {
      throw new Error(`Profile not found: ${profileId}`);
    }
    if (is3dEntity(profile)) {
      throw new Error(
        `create_prism requires a 2D profile entity, got 3D "${profile.type}"`,
      );
    }
    const summary = analyze2dProfile(profile);
    if (summary.area <= 1e-9) {
      throw new Error(`Profile "${profileId}" has zero area and cannot be extruded`);
    }

    const targetLayer = this.ensureLayerForCreate(layer ?? profile.layer);
    const oc = (await this.ensureOcctModule()) as OcctAny | null;

    let shape: unknown;
    let occtBrep: string | undefined;
    let metrics: SolidGeometryMetrics | undefined;
    if (oc) {
      const wire = buildProfileWireOcct(oc, profile);
      const face = new oc.BRepBuilderAPI_MakeFace_15(wire, true).Face();
      shape = new oc.BRepPrimAPI_MakePrism_1(
        face,
        new oc.gp_Vec_4(0, 0, heightMm),
        false,
        true,
      ).Shape();
      occtBrep = serializeOcctShapeToBrep(oc, shape);
      metrics = computeOcctMetricsForShape(oc, shape, "prism", true);
    }

    const bbox = metrics?.bbox ?? {
      min: [summary.bbox.min[0], summary.bbox.min[1], 0] as [number, number, number],
      max: [summary.bbox.max[0], summary.bbox.max[1], heightMm] as [number, number, number],
    };

    const id = this.sceneGraph.addEntity({
      type: "prism",
      coords: [
        snapZero(bbox.min[0]),
        snapZero(bbox.min[1]),
        snapZero(bbox.max[0] - bbox.min[0]),
        snapZero(bbox.max[1] - bbox.min[1]),
        snapZero(heightMm),
      ],
      layer: targetLayer,
      properties: {
        profileId,
        profileType: profile.type,
        profileArea: summary.area,
        profilePerimeter: summary.perimeter,
        ...(occtBrep ? { occtBrep } : {}),
        ...(metrics ? { occtMetrics: metrics } : {}),
      },
    });
    if (shape) {
      this.registerShape(id, shape);
    }
    return id;
  }

  async createRevolutionAsync(
    profileId: string,
    axisMm: { x1: number; y1: number; x2: number; y2: number },
    angleRad: number,
    layer?: string,
  ): Promise<string> {
    if (!Number.isFinite(angleRad) || angleRad <= 0) {
      throw new Error("Revolution angle must be positive");
    }
    const clampedAngle = Math.min(Math.PI * 2, angleRad);
    const adx = axisMm.x2 - axisMm.x1;
    const ady = axisMm.y2 - axisMm.y1;
    const axisLen = Math.hypot(adx, ady);
    if (!Number.isFinite(axisLen) || axisLen <= 1e-9) {
      throw new Error("Revolution axis must have distinct start and end points");
    }

    const profile = this.sceneGraph.getEntity(profileId);
    if (!profile) {
      throw new Error(`Profile not found: ${profileId}`);
    }
    if (is3dEntity(profile)) {
      throw new Error(
        `create_revolution requires a 2D profile entity, got 3D "${profile.type}"`,
      );
    }
    const summary = analyze2dProfile(profile);
    if (summary.area <= 1e-9) {
      throw new Error(`Profile "${profileId}" has zero area and cannot be revolved`);
    }

    // Unit direction of revolution axis in XY plane
    const ux = adx / axisLen;
    const uy = ady / axisLen;
    // Signed perpendicular distance from axis line to profile centroid
    const signedDist = (px: number, py: number) =>
      (px - axisMm.x1) * -uy + (py - axisMm.y1) * ux;
    const centroidRadius = Math.abs(signedDist(summary.centroid[0], summary.centroid[1]));
    const maxRadius = Math.max(
      centroidRadius,
      ...summary.points.map(([px, py]) => Math.abs(signedDist(px, py))),
    );
    const axisProjections = summary.points.map(
      ([px, py]) => (px - axisMm.x1) * ux + (py - axisMm.y1) * uy,
    );
    const axialSpan =
      axisProjections.length > 0
        ? Math.max(...axisProjections) - Math.min(...axisProjections)
        : summary.bbox.max[1] - summary.bbox.min[1];

    const targetLayer = this.ensureLayerForCreate(layer ?? profile.layer);
    const oc = (await this.ensureOcctModule()) as OcctAny | null;

    let shape: unknown;
    let occtBrep: string | undefined;
    let metrics: SolidGeometryMetrics | undefined;
    if (oc) {
      try {
        const wire = buildProfileWireOcct(oc, profile);
        const face = new oc.BRepBuilderAPI_MakeFace_15(wire, true).Face();
        const ax1 = new oc.gp_Ax1_2(
          new oc.gp_Pnt_3(axisMm.x1, axisMm.y1, 0),
          new oc.gp_Dir_4(ux, uy, 0),
        );
        shape =
          clampedAngle >= Math.PI * 2 - 1e-7
            ? new oc.BRepPrimAPI_MakeRevol_2(face, ax1, false).Shape()
            : new oc.BRepPrimAPI_MakeRevol_1(face, ax1, clampedAngle, false).Shape();
        occtBrep = serializeOcctShapeToBrep(oc, shape);
        const computed = computeOcctMetricsForShape(oc, shape, "revolution", true);
        if ((computed.volume ?? 0) > 1e-9) {
          metrics = computed;
        }
      } catch {
        // Fallback to analytical Pappus computation below
      }
    }

    const id = this.sceneGraph.addEntity({
      type: "revolution",
      coords: [
        snapZero(axisMm.x1),
        snapZero(axisMm.y1),
        snapZero(maxRadius),
        snapZero(axialSpan),
        snapZero(clampedAngle),
      ],
      layer: targetLayer,
      properties: {
        profileId,
        profileType: profile.type,
        axis: axisMm,
        angle: clampedAngle,
        profileArea: summary.area,
        profilePerimeter: summary.perimeter,
        centroidRadius,
        ...(occtBrep ? { occtBrep } : {}),
        ...(metrics ? { occtMetrics: metrics } : {}),
      },
    });
    if (shape) {
      this.registerShape(id, shape);
    }
    return id;
  }

  private runBooleanWithOcct(
    oc: OcctAny,
    operation: "union" | "subtract" | "intersect",
    entityA: Entity3D,
    entityB: Entity3D,
    perturbScale?: number,
  ): string {
    const shapeA = this.getOrBuildShapeSync(oc, entityA);
    let shapeB = this.getOrBuildShapeSync(oc, entityB);
    if (!shapeA || !shapeB) {
      const missing = !shapeA ? entityA : entityB;
      throw new Error(
        `Cannot perform exact boolean "${operation}": operand "${missing.id}" (${missing.type}) has no exact OCCT B-Rep geometry (cached shape or serialized occtBrep). Refusing to approximate with a bounding box.`,
      );
    }

    if (perturbScale !== undefined && perturbScale !== 1) {
      const bboxB = this.measureBoundingBox(entityB);
      const cx = (bboxB.min[0] + bboxB.max[0]) / 2;
      const cy = (bboxB.min[1] + bboxB.max[1]) / 2;
      const cz = (bboxB.min[2] + bboxB.max[2]) / 2;
      const tr = new oc.gp_Trsf_1();
      tr.SetScale(new oc.gp_Pnt_3(cx, cy, cz), perturbScale);
      shapeB = new oc.BRepBuilderAPI_Transform_2(shapeB, tr, true).Shape();
    }

    const op =
      operation === "union"
        ? new oc.BRepAlgoAPI_Fuse_3(shapeA, shapeB)
        : operation === "subtract"
          ? new oc.BRepAlgoAPI_Cut_3(shapeA, shapeB)
          : new oc.BRepAlgoAPI_Common_3(shapeA, shapeB);

    if (typeof op.IsDone === "function" && !op.IsDone()) {
      throw new Error(`OCCT boolean ${operation} failed`);
    }

    const resultShape = op.Shape();
    const solidCheck = new oc.TopExp_Explorer_2(
      resultShape,
      oc.TopAbs_ShapeEnum.TopAbs_SOLID,
      oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
    );
    if (!solidCheck.More()) {
      throw new Error("Boolean operation result is empty");
    }
    const occtBrep = serializeOcctShapeToBrep(oc, resultShape);
    const metrics = computeOcctMetricsForShape(oc, resultShape, "boolean_result", true);
    if (!metrics.volume || metrics.volume <= 1e-6 || !metrics.bbox) {
      throw new Error("Boolean operation result is empty");
    }

    const bbox = metrics.bbox;
    const targetLayer = entityA.layer ? this.ensureLayerForCreate(entityA.layer) : undefined;

    const id = this.sceneGraph.addEntity({
      type: "boolean_result",
      coords: [
        snapZero(bbox.min[0]),
        snapZero(bbox.min[1]),
        snapZero(bbox.min[2]),
        snapZero(bbox.max[0] - bbox.min[0]),
        snapZero(bbox.max[1] - bbox.min[1]),
        snapZero(bbox.max[2] - bbox.min[2]),
      ],
      layer: targetLayer,
      properties: {
        operation,
        operands: [entityA.id, entityB.id],
        id: randomUUID(),
        ...(occtBrep ? { occtBrep } : {}),
        occtMetrics: metrics,
      },
    });
    this.registerShape(id, resultShape);
    return id;
  }

  async createBooleanResultAsync(
    operation: "union" | "subtract" | "intersect",
    a: string,
    b: string,
  ): Promise<string> {
    const entityA = this.getSolid(a);
    const entityB = this.getSolid(b);
    if (!entityA || !entityB) {
      throw new Error("Boolean operands must both be 3D solids");
    }
    if (operation === "subtract" && a === b) {
      throw new Error("Boolean operation result is empty");
    }
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    if (oc) {
      try {
        return this.runBooleanWithOcct(oc, operation, entityA, entityB);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg === "Boolean operation result is empty" ||
          msg.includes("no exact OCCT B-Rep geometry")
        ) {
          throw err;
        }
        // Recover from any WASM exception/stack corruption and retry once with
        // micro-scale tolerance to resolve exact-tangency BOP singularities.
        if (isOcctWasmFatalError(err)) {
          this.resetOcctRuntime();
        }
        const freshOc = (await this.ensureOcctModule()) as OcctAny | null;
        if (!freshOc) {
          throw err;
        }
        try {
          return this.runBooleanWithOcct(
            freshOc,
            operation,
            entityA,
            entityB,
            operation === "subtract" ? 1 + 1e-5 : 1 - 1e-5,
          );
        } catch (retryErr) {
          if (isOcctWasmFatalError(retryErr)) {
            this.resetOcctRuntime();
          }
          throw retryErr;
        }
      }
    }
    return this.createBooleanResult(operation, a, b);
  }

  createBooleanResult(
    operation: "union" | "subtract" | "intersect",
    a: string,
    b: string,
  ): string {
    const entityA = this.getSolid(a);
    const entityB = this.getSolid(b);
    if (!entityA || !entityB) {
      throw new Error("Boolean operands must both be 3D solids");
    }

    const oc = this.getLoadedOcctModule() as OcctAny | null;
    if (oc) {
      return this.runBooleanWithOcct(oc, operation, entityA, entityB);
    }

    const bboxA = this.measureBoundingBox(entityA);
    const bboxB = this.measureBoundingBox(entityB);
    const result =
      operation === "union"
        ? {
            min: [
              Math.min(bboxA.min[0], bboxB.min[0]),
              Math.min(bboxA.min[1], bboxB.min[1]),
              Math.min(bboxA.min[2], bboxB.min[2]),
            ] as [number, number, number],
            max: [
              Math.max(bboxA.max[0], bboxB.max[0]),
              Math.max(bboxA.max[1], bboxB.max[1]),
              Math.max(bboxA.max[2], bboxB.max[2]),
            ] as [number, number, number],
          }
        : operation === "intersect"
          ? {
              min: [
                Math.max(bboxA.min[0], bboxB.min[0]),
                Math.max(bboxA.min[1], bboxB.min[1]),
                Math.max(bboxA.min[2], bboxB.min[2]),
              ] as [number, number, number],
              max: [
                Math.min(bboxA.max[0], bboxB.max[0]),
                Math.min(bboxA.max[1], bboxB.max[1]),
                Math.min(bboxA.max[2], bboxB.max[2]),
              ] as [number, number, number],
            }
          : this.approximateSubtractBoundingBox(bboxA, bboxB);

    if (
      result.max[0] <= result.min[0] ||
      result.max[1] <= result.min[1] ||
      result.max[2] <= result.min[2]
    ) {
      throw new Error("Boolean operation result is empty");
    }
    return this.createSolid({
      type: "boolean_result",
      coords: [
        result.min[0],
        result.min[1],
        result.min[2],
        result.max[0] - result.min[0],
        result.max[1] - result.min[1],
        result.max[2] - result.min[2],
      ],
      layer: entityA.layer,
      properties: {
        operation,
        operands: [a, b],
        id: randomUUID(),
      },
    });
  }

  private storeFeatureResult(
    oc: OcctAny,
    shape: unknown,
    operation: string,
    layer: string | undefined,
    extraProps: Record<string, unknown>,
  ): string {
    const occtBrep = serializeOcctShapeToBrep(oc, shape);
    const metrics = computeOcctMetricsForShape(oc, shape, "boolean_result", true);
    if (!metrics.volume || metrics.volume <= 1e-6 || !metrics.bbox) {
      throw new Error(`Feature operation "${operation}" produced an empty or invalid solid`);
    }
    const bbox = metrics.bbox;
    const targetLayer = this.ensureLayerForCreate(layer);
    const id = this.sceneGraph.addEntity({
      type: "boolean_result",
      coords: [
        snapZero(bbox.min[0]),
        snapZero(bbox.min[1]),
        snapZero(bbox.min[2]),
        snapZero(bbox.max[0] - bbox.min[0]),
        snapZero(bbox.max[1] - bbox.min[1]),
        snapZero(bbox.max[2] - bbox.min[2]),
      ],
      layer: targetLayer,
      properties: {
        operation,
        ...extraProps,
        ...(occtBrep ? { occtBrep } : {}),
        occtMetrics: metrics,
      },
    });
    this.registerShape(id, shape);
    return id;
  }

  private resolveTargetFacesOcct(
    rawFaces: Array<{
      id: string;
      face: unknown;
      normal: [number, number, number];
      center: [number, number, number];
      area: number;
    }>,
    faceIds?: string[],
  ): Array<{
    id: string;
    face: unknown;
    normal: [number, number, number];
    center: [number, number, number];
    area: number;
  }> {
    if (!faceIds || faceIds.length === 0) {
      return [];
    }
    const byId = new Map(rawFaces.map((f) => [f.id, f]));
    const matched: typeof rawFaces = [];
    const directionalNormals: Record<string, [number, number, number]> = {
      left: [-1, 0, 0],
      right: [1, 0, 0],
      front: [0, -1, 0],
      back: [0, 1, 0],
      bottom: [0, 0, -1],
      top: [0, 0, 1],
    };

    for (const fid of faceIds) {
      const exact = byId.get(fid);
      if (exact) {
        if (!matched.includes(exact)) matched.push(exact);
        continue;
      }
      const dir = directionalNormals[fid];
      if (dir) {
        // Pick the face with highest dot product + furthest center along dir
        let best: (typeof rawFaces)[number] | undefined;
        let bestScore = -Infinity;
        for (const f of rawFaces) {
          const dot = f.normal[0] * dir[0] + f.normal[1] * dir[1] + f.normal[2] * dir[2];
          if (dot > 0.7) {
            const proj =
              f.center[0] * dir[0] + f.center[1] * dir[1] + f.center[2] * dir[2];
            const score = dot * 1000 + proj;
            if (score > bestScore) {
              bestScore = score;
              best = f;
            }
          }
        }
        if (best && !matched.includes(best)) {
          matched.push(best);
          continue;
        }
      }
      throw new Error(`Face not found on solid: ${fid}`);
    }
    return matched;
  }

  async filletSolidAsync(
    solidId: string,
    radius: number,
    edgeIds?: string[],
  ): Promise<string> {
    if (!Number.isFinite(radius) || radius <= 0) {
      throw new Error("fillet_3d requires a positive radius");
    }
    const solid = this.getSolid(solidId);
    if (!solid) {
      throw new Error(`fillet_3d requires a valid 3D solid (not found or not 3D: ${solidId})`);
    }
    return this.runWithOcctSafety("fillet_3d", (oc) => {
      const shape = this.getOrBuildShapeSync(oc, solid);
      if (!shape) {
        throw new Error(`Unable to construct B-Rep shape for solid: ${solidId}`);
      }

      const { rawEdges } = extractShapeTopologyOcct(oc, shape, solid.type);
      const selectableEdges = rawEdges.filter((e) => !e.degenerated && e.length > 1e-6);
      if (selectableEdges.length === 0 || solid.type === "sphere" || solid.type === "torus") {
        throw new Error(
          `Cannot fillet solid "${solidId}" (${solid.type}): solid has no sharp edges to fillet`,
        );
      }

      const targetEdges =
        edgeIds && edgeIds.length > 0
          ? edgeIds.map((eid) => {
              const found = selectableEdges.find((e) => e.id === eid);
              if (!found) {
                throw new Error(`Edge not found on solid "${solidId}": ${eid}`);
              }
              return found;
            })
          : selectableEdges;

      const fillet = new oc.BRepFilletAPI_MakeFillet(
        shape,
        oc.ChFi3d_FilletShape.ChFi3d_Rational,
      );
      for (const edge of targetEdges) {
        fillet.Add_2(radius, edge.edge);
      }
      fillet.Build();
      if (typeof fillet.IsDone === "function" && !fillet.IsDone()) {
        throw new Error(
          `fillet_3d failed (radius ${radius} may be too large or edges are smooth)`,
        );
      }
      const resultShape = fillet.Shape();
      return this.storeFeatureResult(oc, resultShape, "fillet_3d", solid.layer, {
        sourceId: solidId,
        edgeIds: targetEdges.map((e) => e.id),
        radius,
      });
    });
  }

  async chamferSolidAsync(
    solidId: string,
    distance: number,
    edgeIds?: string[],
  ): Promise<string> {
    if (!Number.isFinite(distance) || distance <= 0) {
      throw new Error("chamfer_3d requires a positive distance");
    }
    const solid = this.getSolid(solidId);
    if (!solid) {
      throw new Error(`chamfer_3d requires a valid 3D solid (not found or not 3D: ${solidId})`);
    }
    return this.runWithOcctSafety("chamfer_3d", (oc) => {
      const shape = this.getOrBuildShapeSync(oc, solid);
      if (!shape) {
        throw new Error(`Unable to construct B-Rep shape for solid: ${solidId}`);
      }

      const { rawEdges } = extractShapeTopologyOcct(oc, shape, solid.type);
      const selectableEdges = rawEdges.filter((e) => !e.degenerated && e.length > 1e-6);
      if (selectableEdges.length === 0 || solid.type === "sphere" || solid.type === "torus") {
        throw new Error(
          `Cannot chamfer solid "${solidId}" (${solid.type}): solid has no sharp edges to chamfer`,
        );
      }

      const targetEdges =
        edgeIds && edgeIds.length > 0
          ? edgeIds.map((eid) => {
              const found = selectableEdges.find((e) => e.id === eid);
              if (!found) {
                throw new Error(`Edge not found on solid "${solidId}": ${eid}`);
              }
              return found;
            })
          : selectableEdges;

      const chamfer = new oc.BRepFilletAPI_MakeChamfer(shape);
      for (const edge of targetEdges) {
        chamfer.Add_2(distance, edge.edge);
      }
      chamfer.Build();
      if (typeof chamfer.IsDone === "function" && !chamfer.IsDone()) {
        throw new Error(
          `chamfer_3d failed (distance ${distance} may be too large or edges are smooth)`,
        );
      }
      const resultShape = chamfer.Shape();
      return this.storeFeatureResult(oc, resultShape, "chamfer_3d", solid.layer, {
        sourceId: solidId,
        edgeIds: targetEdges.map((e) => e.id),
        distance,
      });
    });
  }

  async shellSolidAsync(
    solidId: string,
    thickness: number,
    openFaces?: string[],
  ): Promise<string> {
    if (!Number.isFinite(thickness) || thickness <= 0) {
      throw new Error("shell requires a positive thickness");
    }
    const solid = this.getSolid(solidId);
    if (!solid) {
      throw new Error(`shell requires a valid 3D solid (not found or not 3D: ${solidId})`);
    }
    return this.runWithOcctSafety("shell", (oc) => {
      const shape = this.getOrBuildShapeSync(oc, solid);
      if (!shape) {
        throw new Error(`Unable to construct B-Rep shape for solid: ${solidId}`);
      }

      const { rawFaces } = extractShapeTopologyOcct(oc, shape, solid.type);
      const facesToRemove = new oc.TopTools_ListOfShape_1();
      const matchedFaces = this.resolveTargetFacesOcct(rawFaces, openFaces);
      for (const f of matchedFaces) {
        facesToRemove.Append_1(f.face);
      }

      let resultShape: unknown;
      if (matchedFaces.length > 0) {
        const thick = new oc.BRepOffsetAPI_MakeThickSolid_1();
        thick.MakeThickSolidByJoin(
          shape,
          facesToRemove,
          -thickness,
          1e-3,
          oc.BRepOffset_Mode.BRepOffset_Skin,
          false,
          false,
          oc.GeomAbs_JoinType.GeomAbs_Arc,
          false,
        );
        if (typeof thick.IsDone === "function" && !thick.IsDone()) {
          throw new Error(`shell operation failed for thickness ${thickness}`);
        }
        resultShape = thick.Shape();
      } else {
        // Closed hollow shell: offset inward and cut cavity from outer solid
        const offsetOp = new oc.BRepOffsetAPI_MakeOffsetShape_1();
        offsetOp.PerformByJoin(
          shape,
          -thickness,
          1e-3,
          oc.BRepOffset_Mode.BRepOffset_Skin,
          false,
          false,
          oc.GeomAbs_JoinType.GeomAbs_Arc,
          false,
        );
        const inner = offsetOp.Shape();
        const cutOp = new oc.BRepAlgoAPI_Cut_3(shape, inner);
        resultShape = cutOp.Shape();
      }

      return this.storeFeatureResult(oc, resultShape, "shell", solid.layer, {
        sourceId: solidId,
        thickness,
        openFaces: matchedFaces.map((f) => f.id),
      });
    });
  }

  async draftAngleSolidAsync(
    solidId: string,
    angleDegrees: number,
    faceIds?: string[],
    direction?: number[],
  ): Promise<string> {
    if (!Number.isFinite(angleDegrees) || angleDegrees <= 0 || angleDegrees >= 89) {
      throw new Error("draft_angle requires an angle in degrees between 0 and 89");
    }
    const solid = this.getSolid(solidId);
    if (!solid) {
      throw new Error(`draft_angle requires a valid 3D solid (not found or not 3D: ${solidId})`);
    }
    const dirRaw: [number, number, number] =
      direction && direction.length >= 3
        ? [direction[0], direction[1], direction[2]]
        : [0, 0, 1];
    const dirLen = Math.hypot(dirRaw[0], dirRaw[1], dirRaw[2]);
    if (!Number.isFinite(dirLen) || dirLen <= 1e-12) {
      throw new Error("draft_angle direction vector must be non-zero");
    }
    const dirVec: [number, number, number] = [
      dirRaw[0] / dirLen,
      dirRaw[1] / dirLen,
      dirRaw[2] / dirLen,
    ];

    return this.runWithOcctSafety("draft_angle", (oc) => {
      const shape = this.getOrBuildShapeSync(oc, solid);
      if (!shape) {
        throw new Error(`Unable to construct B-Rep shape for solid: ${solidId}`);
      }

      const { rawFaces } = extractShapeTopologyOcct(oc, shape, solid.type);
      const bbox = getBoundingBox3D(solid);
      const neutralPt: [number, number, number] = [
        dirVec[0] < 0 ? bbox.max[0] : bbox.min[0],
        dirVec[1] < 0 ? bbox.max[1] : bbox.min[1],
        dirVec[2] < 0 ? bbox.max[2] : bbox.min[2],
      ];

      const targetFaces =
        faceIds && faceIds.length > 0
          ? this.resolveTargetFacesOcct(rawFaces, faceIds)
          : rawFaces.filter((f) => {
              const dot =
                f.normal[0] * dirVec[0] +
                f.normal[1] * dirVec[1] +
                f.normal[2] * dirVec[2];
              return Math.abs(dot) < 0.5;
            });

      if (targetFaces.length === 0) {
        throw new Error("draft_angle found no valid side faces perpendicular to pull direction");
      }

      const angleRad = (angleDegrees * Math.PI) / 180;
      const ocDir = new oc.gp_Dir_4(dirVec[0], dirVec[1], dirVec[2]);
      const neutralPlane = new oc.gp_Pln_3(
        new oc.gp_Pnt_3(neutralPt[0], neutralPt[1], neutralPt[2]),
        ocDir,
      );
      const draft = new oc.BRepOffsetAPI_DraftAngle_2(shape);
      for (const f of targetFaces) {
        draft.Add(f.face, ocDir, angleRad, neutralPlane, true);
      }
      draft.Build();
      if (typeof draft.IsDone === "function" && !draft.IsDone()) {
        throw new Error(`draft_angle failed for angle ${angleDegrees} deg`);
      }
      const resultShape = draft.Shape();
      return this.storeFeatureResult(oc, resultShape, "draft_angle", solid.layer, {
        sourceId: solidId,
        faceIds: targetFaces.map((f) => f.id),
        angle: angleDegrees,
        direction: dirVec,
      });
    });
  }

  async loftProfilesAsync(
    profileIds: string[],
    guides?: string[],
  ): Promise<string> {
    if (!profileIds || profileIds.length < 2) {
      throw new Error("loft requires at least 2 profile entity IDs");
    }
    const profiles: Entity[] = [];
    for (const pid of profileIds) {
      const entity = this.sceneGraph.getEntity(pid);
      if (!entity) {
        throw new Error(`Profile not found: ${pid}`);
      }
      if (is3dEntity(entity)) {
        throw new Error(`loft requires 2D profile entities, got 3D "${entity.type}" (${pid})`);
      }
      const summary = analyze2dProfile(entity);
      if (summary.area <= 1e-9) {
        throw new Error(`Profile "${pid}" has zero area and cannot be lofted`);
      }
      profiles.push(entity);
    }

    if (guides) {
      for (const gid of guides) {
        if (!this.sceneGraph.getEntity(gid)) {
          throw new Error(`Guide entity not found: ${gid}`);
        }
      }
    }

    return this.runWithOcctSafety("loft", (oc) => {
      // Check Z elevations of profiles. If all profiles lie on the exact same Z plane,
      // separate them along Z by a default spacing (10mm per step) so 2D sketch profiles form a valid 3D solid.
      const rawZs = profiles.map(getProfileZ);
      const allSameZ = rawZs.every((z) => Math.abs(z - rawZs[0]) <= 1e-9);
      const defaultSpacing = 10;
      const zValues = allSameZ
        ? profiles.map((_, index) => rawZs[0] + index * defaultSpacing)
        : rawZs;

      const loft = new oc.BRepOffsetAPI_ThruSections(true, false, 1e-6);
      for (let i = 0; i < profiles.length; i++) {
        const wire = buildProfileWireOcct(oc, profiles[i], zValues[i]);
        loft.AddWire(wire);
      }
      loft.Build();
      if (typeof loft.IsDone === "function" && !loft.IsDone()) {
        throw new Error("OCCT loft (ThruSections) failed to build solid");
      }
      const resultShape = loft.Shape();
      return this.storeFeatureResult(
        oc,
        resultShape,
        "loft",
        profiles[0].layer,
        {
          profiles: [...profileIds],
          guides: guides ? [...guides] : undefined,
          ...(allSameZ ? { autoZSpacing: defaultSpacing } : {}),
        },
      );
    });
  }

  async sweepProfileAsync(
    profileId: string,
    pathId: string,
  ): Promise<string> {
    const profile = this.sceneGraph.getEntity(profileId);
    if (!profile) {
      throw new Error(`Profile not found: ${profileId}`);
    }
    if (is3dEntity(profile)) {
      throw new Error(`sweep requires a 2D profile entity, got 3D "${profile.type}"`);
    }
    const pathEntity = this.sceneGraph.getEntity(pathId);
    if (!pathEntity) {
      throw new Error(`Sweep path not found: ${pathId}`);
    }
    if (is3dEntity(pathEntity)) {
      throw new Error(`sweep requires a 2D curve path entity, got 3D "${pathEntity.type}"`);
    }

    const summary = analyze2dProfile(profile);
    if (summary.area <= 1e-9) {
      throw new Error(`Profile "${profileId}" has zero area and cannot be swept`);
    }

    return this.runWithOcctSafety("sweep", (oc) => {
      const { wire: pathWire, startPoint, startTangent } = buildPathWireOcct(oc, pathEntity);
      // Orient profile wire perpendicular to path tangent at path start point
      const profileWire = buildProfileWireOnPlaneOcct(
        oc,
        profile,
        startPoint,
        startTangent,
      );
      const profileFace = new oc.BRepBuilderAPI_MakeFace_15(profileWire, true).Face();
      const pipe = new oc.BRepOffsetAPI_MakePipe_1(pathWire, profileFace);
      pipe.Build();
      if (typeof pipe.IsDone === "function" && !pipe.IsDone()) {
        throw new Error("OCCT sweep (MakePipe) failed to build solid");
      }
      const resultShape = pipe.Shape();
      return this.storeFeatureResult(oc, resultShape, "sweep", profile.layer, {
        profileId,
        pathId,
      });
    });
  }

  async getTopologyAsync(solid: Entity3D): Promise<SolidTopologyData> {
    const stored = getStoredOcctMetrics(solid)?.topology;
    if (stored && stored.faces.length > 0) {
      return stored;
    }
    const loaded = await this.getOrBuildShapeAsync(solid);
    if (loaded) {
      const { topology } = extractShapeTopologyOcct(
        loaded.oc,
        loaded.shape,
        solid.type,
      );
      if (topology.faces.length > 0) {
        return topology;
      }
    }
    return buildAnalyticalTopology(solid);
  }

  async measureMinimumDistanceAsync(
    entityA: Entity3D,
    entityB: Entity3D,
    transformA?: Transform3D,
    transformB?: Transform3D,
  ): Promise<number | null> {
    const oc = (await this.ensureOcctModule()) as OcctAny | null;
    if (!oc) return null;
    let shapeA = this.getOrBuildShapeSync(oc, entityA);
    let shapeB = this.getOrBuildShapeSync(oc, entityB);
    if (!shapeA || !shapeB) {
      const missing = !shapeA ? entityA : entityB;
      if (missing.type === "boolean_result") {
        throw new Error(
          `Cannot compute exact minimum distance: operand "${missing.id}" (boolean_result) has no exact OCCT B-Rep geometry (cached shape or serialized occtBrep). Refusing to approximate with a bounding box.`,
        );
      }
      return null;
    }

    try {
      if (transformA) {
        const trA = makeTransformOcct(oc, transformA);
        shapeA = new oc.BRepBuilderAPI_Transform_2(shapeA, trA, true).Shape();
      }
      if (transformB) {
        const trB = makeTransformOcct(oc, transformB);
        shapeB = new oc.BRepBuilderAPI_Transform_2(shapeB, trB, true).Shape();
      }
      const distCalc = new oc.BRepExtrema_DistShapeShape_2(
        shapeA,
        shapeB,
        oc.Extrema_ExtFlag.Extrema_ExtFlag_MINMAX,
        oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad,
      );
      if (distCalc.IsDone()) {
        return Math.max(0, snapZero(distCalc.Value()));
      }
    } catch (err) {
      if (isOcctWasmFatalError(err)) {
        this.resetOcctRuntime();
      }
      return null;
    }
    return null;
  }

  private approximateSubtractBoundingBox(
    left: { min: [number, number, number]; max: [number, number, number] },
    right: { min: [number, number, number]; max: [number, number, number] },
  ): { min: [number, number, number]; max: [number, number, number] } {
    const overlapMin: [number, number, number] = [
      Math.max(left.min[0], right.min[0]),
      Math.max(left.min[1], right.min[1]),
      Math.max(left.min[2], right.min[2]),
    ];
    const overlapMax: [number, number, number] = [
      Math.min(left.max[0], right.max[0]),
      Math.min(left.max[1], right.max[1]),
      Math.min(left.max[2], right.max[2]),
    ];

    if (
      overlapMax[0] <= overlapMin[0] ||
      overlapMax[1] <= overlapMin[1] ||
      overlapMax[2] <= overlapMin[2]
    ) {
      return { min: [...left.min], max: [...left.max] };
    }

    const next = {
      min: [...left.min] as [number, number, number],
      max: [...left.max] as [number, number, number],
    };

    const axisCandidates = [0, 1, 2]
      .map((index) => ({
        index,
        overlap: overlapMax[index] - overlapMin[index],
        span: left.max[index] - left.min[index],
      }))
      .filter((item) => item.overlap < item.span);

    if (axisCandidates.length === 0) {
      return {
        min: [...left.min],
        max: [...left.min],
      };
    }

    const axis = axisCandidates.sort(
      (a, b) => b.overlap / b.span - a.overlap / a.span,
    )[0].index;

    const touchesMin = overlapMin[axis] <= left.min[axis];
    const touchesMax = overlapMax[axis] >= left.max[axis];

    if (touchesMin && !touchesMax) {
      next.min[axis] = overlapMax[axis];
    } else if (touchesMax && !touchesMin) {
      next.max[axis] = overlapMin[axis];
    } else {
      const keepLower = overlapMin[axis] - left.min[axis];
      const keepUpper = left.max[axis] - overlapMax[axis];
      if (keepLower >= keepUpper) {
        next.max[axis] = overlapMin[axis];
      } else {
        next.min[axis] = overlapMax[axis];
      }
    }

    return next;
  }

  measureBoundingBox(entity: Entity3D | Entity): BoundingBox3D {
    return getBoundingBox3D(entity);
  }
}

export function buildAnalyticalTopology(solid: Entity3D): SolidTopologyData {
  const c = solid.coords ?? [];
  switch (solid.type) {
    case "sphere": {
      const [cx = 0, cy = 0, cz = 0, r = 0] = c;
      const area = 4 * Math.PI * r * r;
      return {
        faces: [
          {
            id: "surface",
            normal: [0, 0, 1],
            center: [cx, cy, cz + r],
            area,
            surfaceType: "sphere",
          },
        ],
        edges: [
          {
            id: "edge_1",
            start: [cx, cy, cz - r],
            end: [cx, cy, cz + r],
            length: Math.PI * r,
          },
        ],
        vertices: [
          [cx, cy, cz - r],
          [cx, cy, cz + r],
        ],
      };
    }
    case "cylinder": {
      const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c;
      return {
        faces: [
          {
            id: "side",
            normal: [1, 0, 0],
            center: [cx + r, cy, cz + h / 2],
            area: 2 * Math.PI * r * h,
            surfaceType: "cylinder",
          },
          {
            id: "bottom",
            normal: [0, 0, -1],
            center: [cx, cy, cz],
            area: Math.PI * r * r,
            surfaceType: "plane",
          },
          {
            id: "top",
            normal: [0, 0, 1],
            center: [cx, cy, cz + h],
            area: Math.PI * r * r,
            surfaceType: "plane",
          },
        ],
        edges: [
          {
            id: "edge_1",
            start: [cx + r, cy, cz],
            end: [cx + r, cy, cz],
            length: 2 * Math.PI * r,
          },
          {
            id: "edge_2",
            start: [cx + r, cy, cz + h],
            end: [cx + r, cy, cz + h],
            length: 2 * Math.PI * r,
          },
          {
            id: "edge_3",
            start: [cx + r, cy, cz],
            end: [cx + r, cy, cz + h],
            length: h,
          },
        ],
        vertices: [
          [cx + r, cy, cz],
          [cx + r, cy, cz + h],
        ],
      };
    }
    case "cone": {
      const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c;
      const slant = Math.hypot(h, br - tr);
      const faces: SolidFaceInfo[] = [
        {
          id: "lateral",
          normal: normalize3([h, 0, br - tr]),
          center: [cx + (br + tr) / 2, cy, cz + h / 2],
          area: Math.PI * (br + tr) * slant,
          surfaceType: "cone",
        },
      ];
      const edges: SolidEdgeInfo[] = [];
      const vertices: [number, number, number][] = [];
      if (br > 0) {
        faces.push({
          id: "bottom",
          normal: [0, 0, -1],
          center: [cx, cy, cz],
          area: Math.PI * br * br,
          surfaceType: "plane",
        });
        edges.push({
          id: `edge_${edges.length + 1}`,
          start: [cx + br, cy, cz],
          end: [cx + br, cy, cz],
          length: 2 * Math.PI * br,
        });
        vertices.push([cx + br, cy, cz]);
      } else {
        vertices.push([cx, cy, cz]);
      }
      if (tr > 0) {
        faces.push({
          id: "top",
          normal: [0, 0, 1],
          center: [cx, cy, cz + h],
          area: Math.PI * tr * tr,
          surfaceType: "plane",
        });
        edges.push({
          id: `edge_${edges.length + 1}`,
          start: [cx + tr, cy, cz + h],
          end: [cx + tr, cy, cz + h],
          length: 2 * Math.PI * tr,
        });
        vertices.push([cx + tr, cy, cz + h]);
      } else {
        vertices.push([cx, cy, cz + h]);
      }
      edges.push({
        id: `edge_${edges.length + 1}`,
        start: [cx + br, cy, cz],
        end: [cx + tr, cy, cz + h],
        length: slant,
      });
      return { faces, edges, vertices };
    }
    case "torus": {
      const [cx = 0, cy = 0, cz = 0, R = 0, r = 0] = c;
      return {
        faces: [
          {
            id: "surface",
            normal: [1, 0, 0],
            center: [cx + R + r, cy, cz],
            area: 4 * Math.PI * Math.PI * R * r,
            surfaceType: "torus",
          },
        ],
        edges: [
          {
            id: "edge_1",
            start: [cx + R + r, cy, cz],
            end: [cx + R + r, cy, cz],
            length: 2 * Math.PI * (R + r),
          },
          {
            id: "edge_2",
            start: [cx + R + r, cy, cz],
            end: [cx + R + r, cy, cz],
            length: 2 * Math.PI * r,
          },
        ],
        vertices: [[cx + R + r, cy, cz]],
      };
    }
    default: {
      const bbox = getBoundingBox3D(solid);
      const [x0, y0, z0] = bbox.min;
      const [x1, y1, z1] = bbox.max;
      const w = x1 - x0;
      const h = y1 - y0;
      const d = z1 - z0;
      const mx = (x0 + x1) / 2;
      const my = (y0 + y1) / 2;
      const mz = (z0 + z1) / 2;
      const vertices: [number, number, number][] = [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y1, z0],
        [x0, y1, z0],
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y1, z1],
        [x0, y1, z1],
      ];
      const edgePairs: [number, number][] = [
        [0, 1], [1, 2], [2, 3], [3, 0],
        [4, 5], [5, 6], [6, 7], [7, 4],
        [0, 4], [1, 5], [2, 6], [3, 7],
      ];
      return {
        faces: [
          { id: "left", normal: [-1, 0, 0], center: [x0, my, mz], area: h * d, surfaceType: "plane" },
          { id: "right", normal: [1, 0, 0], center: [x1, my, mz], area: h * d, surfaceType: "plane" },
          { id: "front", normal: [0, -1, 0], center: [mx, y0, mz], area: w * d, surfaceType: "plane" },
          { id: "back", normal: [0, 1, 0], center: [mx, y1, mz], area: w * d, surfaceType: "plane" },
          { id: "bottom", normal: [0, 0, -1], center: [mx, my, z0], area: w * h, surfaceType: "plane" },
          { id: "top", normal: [0, 0, 1], center: [mx, my, z1], area: w * h, surfaceType: "plane" },
        ],
        edges: edgePairs.map(([a, b], idx) => {
          const va = vertices[a];
          const vb = vertices[b];
          return {
            id: `edge_${idx + 1}`,
            start: va,
            end: vb,
            length: Math.hypot(vb[0] - va[0], vb[1] - va[1], vb[2] - va[2]),
          };
        }),
        vertices,
      };
    }
  }
}
