import type { Entity, Entity3D } from "../core/types.js";
import { is3dEntity } from "./entityKinds.js";
import { angleOnArc } from "./math2d.js";

export type BoundingBox3D = { min: [number, number, number]; max: [number, number, number] };
export type InertiaTensor = { Ixx: number; Iyy: number; Izz: number; Ixy: number; Ixz: number; Iyz: number };
export type SolidFaceInfo = {
  id: string;
  normal: [number, number, number];
  center: [number, number, number];
  area: number;
  surfaceType?: string;
};
export type SolidEdgeInfo = { id: string; start: [number, number, number]; end: [number, number, number]; length: number };
export type SolidTopologyData = { faces: SolidFaceInfo[]; edges: SolidEdgeInfo[]; vertices: [number, number, number][] };
export type SolidMeshData = { positions: number[]; indices: number[]; normals?: number[] };
export type SolidGeometryMetrics = {
  volume?: number;
  surfaceArea?: number;
  centroid?: [number, number, number];
  bbox?: BoundingBox3D;
  unitInertiaMm5?: InertiaTensor;
  topology?: SolidTopologyData;
  mesh?: SolidMeshData;
};

const MM5_TO_M5 = 1e-15;
const CARDINAL_ANGLES = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2];

export function getStoredOcctMetrics(entity: Entity): SolidGeometryMetrics | undefined {
  const raw = entity.properties?.occtMetrics;
  return raw && typeof raw === "object" ? (raw as SolidGeometryMetrics) : undefined;
}

const isFiniteVec3 = (pt: unknown): pt is [number, number, number] =>
  Array.isArray(pt) && pt.length === 3 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && Number.isFinite(pt[2]);

const isFiniteBBox = (b: BoundingBox3D | undefined): b is BoundingBox3D =>
  Boolean(b && isFiniteVec3(b.min) && isFiniteVec3(b.max));

/** Exact 2D entity bounding box (consistent with math2d.arcSweepAngle — fixes INV-04). */
export function get2dEntityBoundingBox(entity: Entity): BoundingBox3D {
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "circle": {
      const cx = c[0] ?? 0, cy = c[1] ?? 0, r = Math.abs(c[2] ?? 0);
      return { min: [cx - r, cy - r, 0], max: [cx + r, cy + r, 0] };
    }
    case "rectangle": {
      const x = c[0] ?? 0, y = c[1] ?? 0, w = c[2] ?? 0, h = c[3] ?? 0;
      return { min: [Math.min(x, x + w), Math.min(y, y + h), 0], max: [Math.max(x, x + w), Math.max(y, y + h), 0] };
    }
    case "ellipse": {
      const cx = c[0] ?? 0, cy = c[1] ?? 0, rx = Math.abs(c[2] ?? 0), ry = Math.abs(c[3] ?? 0), rot = c[4] ?? 0;
      const cos = Math.cos(rot), sin = Math.sin(rot);
      const hx = Math.hypot(rx * cos, ry * sin), hy = Math.hypot(rx * sin, ry * cos);
      return { min: [cx - hx, cy - hy, 0], max: [cx + hx, cy + hy, 0] };
    }
    case "arc": {
      const cx = c[0] ?? 0, cy = c[1] ?? 0, r = Math.abs(c[2] ?? 0);
      const start = c[3] ?? 0, end = c[4] ?? Math.PI * 2;
      let minX = Math.min(cx + r * Math.cos(start), cx + r * Math.cos(end));
      let maxX = Math.max(cx + r * Math.cos(start), cx + r * Math.cos(end));
      let minY = Math.min(cy + r * Math.sin(start), cy + r * Math.sin(end));
      let maxY = Math.max(cy + r * Math.sin(start), cy + r * Math.sin(end));
      // Use unified CCW angleOnArc so solidMetrics, math2d, and svgPreview always agree
      for (const ca of CARDINAL_ANGLES) {
        if (angleOnArc(ca, start, end)) {
          const x = cx + r * Math.cos(ca), y = cy + r * Math.sin(ca);
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
      return { min: [minX, minY, 0], max: [maxX, maxY, 0] };
    }
    default: {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i + 1 < c.length; i += 2) {
        const x = c[i], y = c[i + 1];
        if (Number.isFinite(x) && Number.isFinite(y)) {
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
      return minX === Infinity
        ? { min: [0, 0, 0], max: [0, 0, 0] }
        : { min: [minX, minY, 0], max: [maxX, maxY, 0] };
    }
  }
}

export function getBoundingBox3D(entity: Entity): BoundingBox3D {
  if (!is3dEntity(entity)) return get2dEntityBoundingBox(entity);
  const metrics = getStoredOcctMetrics(entity);
  if (isFiniteBBox(metrics?.bbox)) {
    return {
      min: [metrics.bbox.min[0], metrics.bbox.min[1], metrics.bbox.min[2]],
      max: [metrics.bbox.max[0], metrics.bbox.max[1], metrics.bbox.max[2]],
    };
  }
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "box":
    case "boolean_result": {
      const [x = 0, y = 0, z = 0, w = 0, h = 0, d = 0] = c;
      return {
        min: [Math.min(x, x + w), Math.min(y, y + h), Math.min(z, z + d)],
        max: [Math.max(x, x + w), Math.max(y, y + h), Math.max(z, z + d)],
      };
    }
    case "sphere": {
      const [cx = 0, cy = 0, cz = 0, r = 0] = c, ar = Math.abs(r);
      return { min: [cx - ar, cy - ar, cz - ar], max: [cx + ar, cy + ar, cz + ar] };
    }
    case "cylinder": {
      const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c, ar = Math.abs(r);
      return { min: [cx - ar, cy - ar, Math.min(cz, cz + h)], max: [cx + ar, cy + ar, Math.max(cz, cz + h)] };
    }
    case "cone": {
      const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c, r = Math.max(Math.abs(br), Math.abs(tr));
      return { min: [cx - r, cy - r, Math.min(cz, cz + h)], max: [cx + r, cy + r, Math.max(cz, cz + h)] };
    }
    case "torus": {
      const [cx = 0, cy = 0, cz = 0, major = 0, minor = 0] = c;
      const r = Math.abs(major) + Math.abs(minor), am = Math.abs(minor);
      return { min: [cx - r, cy - r, cz - am], max: [cx + r, cy + r, cz + am] };
    }
    case "prism": {
      const [x = 0, y = 0, w = 0, h = 0, d = 0] = c;
      return { min: [Math.min(x, x + w), Math.min(y, y + h), Math.min(0, d)], max: [Math.max(x, x + w), Math.max(y, y + h), Math.max(0, d)] };
    }
    case "revolution": {
      const [cx = 0, cy = 0, r = 0, h = 0] = c, ar = Math.abs(r);
      return { min: [cx - ar, cy - ar, Math.min(0, h)], max: [cx + ar, cy + ar, Math.max(0, h)] };
    }
  }
}

export function getVolume(entity: Entity3D): number {
  const m = getStoredOcctMetrics(entity);
  if (typeof m?.volume === "number" && Number.isFinite(m.volume) && m.volume >= 0) return m.volume;
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "box":
    case "boolean_result": return Math.abs((c[3] ?? 0) * (c[4] ?? 0) * (c[5] ?? 0));
    case "sphere": return (4 / 3) * Math.PI * Math.abs(c[3] ?? 0) ** 3;
    case "cylinder": return Math.PI * (c[3] ?? 0) ** 2 * Math.abs(c[4] ?? 0);
    case "cone": {
      const br = Math.abs(c[3] ?? 0), tr = Math.abs(c[4] ?? 0), h = Math.abs(c[5] ?? 0);
      return ((Math.PI * h) / 3) * (br * br + br * tr + tr * tr);
    }
    case "torus": return 2 * Math.PI ** 2 * Math.abs(c[3] ?? 0) * (c[4] ?? 0) ** 2;
    case "prism": {
      const pa = entity.properties?.profileArea, h = Math.abs(c[4] ?? 0);
      return typeof pa === "number" && Number.isFinite(pa) && pa >= 0 ? pa * h : Math.abs((c[2] ?? 0) * (c[3] ?? 0) * h);
    }
    case "revolution": {
      const angle = Math.min(Math.PI * 2, Math.abs(c[4] ?? Math.PI * 2));
      const pa = entity.properties?.profileArea, cr = entity.properties?.centroidRadius;
      if (typeof pa === "number" && Number.isFinite(pa) && typeof cr === "number" && Number.isFinite(cr)) {
        return Math.abs(pa * angle * cr);
      }
      return (angle / (Math.PI * 2)) * Math.PI * (c[2] ?? 0) ** 2 * Math.abs(c[3] ?? 0);
    }
  }
}

export function getSurfaceArea(entity: Entity3D): number {
  const m = getStoredOcctMetrics(entity);
  if (typeof m?.surfaceArea === "number" && Number.isFinite(m.surfaceArea) && m.surfaceArea >= 0) return m.surfaceArea;
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "box":
    case "boolean_result": {
      const w = Math.abs(c[3] ?? 0), h = Math.abs(c[4] ?? 0), d = Math.abs(c[5] ?? 0);
      return 2 * (w * h + w * d + h * d);
    }
    case "sphere": return 4 * Math.PI * (c[3] ?? 0) ** 2;
    case "cylinder": {
      const r = Math.abs(c[3] ?? 0), h = Math.abs(c[4] ?? 0);
      return 2 * Math.PI * r * (r + h);
    }
    case "cone": {
      const br = Math.abs(c[3] ?? 0), tr = Math.abs(c[4] ?? 0), h = Math.abs(c[5] ?? 0);
      return Math.PI * (br + tr) * Math.hypot(h, br - tr) + Math.PI * (br * br + tr * tr);
    }
    case "torus": return 4 * Math.PI ** 2 * Math.abs(c[3] ?? 0) * Math.abs(c[4] ?? 0);
    case "prism": {
      const pa = entity.properties?.profileArea, pp = entity.properties?.profilePerimeter, d = Math.abs(c[4] ?? 0);
      if (typeof pa === "number" && Number.isFinite(pa) && typeof pp === "number" && Number.isFinite(pp)) {
        return 2 * pa + pp * d;
      }
      const w = Math.abs(c[2] ?? 0), h = Math.abs(c[3] ?? 0);
      return 2 * (w * h + w * d + h * d);
    }
    case "revolution": {
      const angle = Math.min(Math.PI * 2, Math.abs(c[4] ?? Math.PI * 2));
      const pa = entity.properties?.profileArea;
      const pp = entity.properties?.profilePerimeter;
      // INV-12: Pappus 1st Theorem requires perimeter centroid radius (falls back to area centroid if absent)
      const pcr = entity.properties?.perimeterCentroidRadius ?? entity.properties?.centroidRadius;
      if (typeof pp === "number" && Number.isFinite(pp) && typeof pcr === "number" && Number.isFinite(pcr)) {
        const caps = angle < Math.PI * 2 - 1e-6 && typeof pa === "number" ? 2 * pa : 0;
        return pp * angle * pcr + caps;
      }
      const r = Math.abs(c[2] ?? 0), h = Math.abs(c[3] ?? 0);
      const caps = angle < Math.PI * 2 - 1e-6 ? 2 * r * h : 0;
      return (angle / (Math.PI * 2)) * 2 * Math.PI * r * (r + h) + caps;
    }
  }
}

export function getCentroid(entity: Entity): [number, number, number] {
  if (is3dEntity(entity)) {
    const m = getStoredOcctMetrics(entity);
    if (isFiniteVec3(m?.centroid)) return [m.centroid[0], m.centroid[1], m.centroid[2]];
    const c = entity.coords ?? [];
    if (entity.type === "sphere" || entity.type === "torus") return [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0];
    if (entity.type === "cylinder") return [c[0] ?? 0, c[1] ?? 0, (c[2] ?? 0) + (c[4] ?? 0) / 2];
    if (entity.type === "cone") {
      const br = Math.abs(c[3] ?? 0), tr = Math.abs(c[4] ?? 0), h = c[5] ?? 0;
      const denom = br * br + br * tr + tr * tr;
      const zOff = denom > 1e-12 ? (h / 4) * ((br * br + 2 * br * tr + 3 * tr * tr) / denom) : h / 2;
      return [c[0] ?? 0, c[1] ?? 0, (c[2] ?? 0) + zOff];
    }
  }
  const bb = getBoundingBox3D(entity);
  return [(bb.min[0] + bb.max[0]) / 2, (bb.min[1] + bb.max[1]) / 2, (bb.min[2] + bb.max[2]) / 2];
}

export function getUnitInertiaTensorMm5(entity: Entity3D): InertiaTensor {
  const s = getStoredOcctMetrics(entity)?.unitInertiaMm5;
  if (s && Number.isFinite(s.Ixx) && Number.isFinite(s.Iyy) && Number.isFinite(s.Izz)) {
    return {
      Ixx: s.Ixx,
      Iyy: s.Iyy,
      Izz: s.Izz,
      Ixy: Number.isFinite(s.Ixy) ? s.Ixy : 0,
      Ixz: Number.isFinite(s.Ixz) ? s.Ixz : 0,
      Iyz: Number.isFinite(s.Iyz) ? s.Iyz : 0,
    };
  }
  const V = getVolume(entity), c = entity.coords ?? [];
  switch (entity.type) {
    case "box": {
      const w = Math.abs(c[3] ?? 0), h = Math.abs(c[4] ?? 0), d = Math.abs(c[5] ?? 0);
      return { Ixx: (V * (h * h + d * d)) / 12, Iyy: (V * (w * w + d * d)) / 12, Izz: (V * (w * w + h * h)) / 12, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    case "sphere": {
      const I = 0.4 * V * (c[3] ?? 0) ** 2;
      return { Ixx: I, Iyy: I, Izz: I, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    case "cylinder": {
      const r = Math.abs(c[3] ?? 0), h = Math.abs(c[4] ?? 0);
      const IxyAxis = (V * (3 * r * r + h * h)) / 12;
      return { Ixx: IxyAxis, Iyy: IxyAxis, Izz: 0.5 * V * r * r, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    case "cone": {
      const R = Math.abs(c[3] ?? 0), r = Math.abs(c[4] ?? 0), H = Math.abs(c[5] ?? 0);
      const denom = R * R + R * r + r * r;
      if (denom <= 1e-12 || H <= 1e-12) return { Ixx: 0, Iyy: 0, Izz: 0, Ixy: 0, Ixz: 0, Iyz: 0 };
      const Iz = (0.3 * V * (R ** 4 + R ** 3 * r + R * R * r * r + R * r ** 3 + r ** 4)) / denom;
      const zc = (H / 4) * ((R * R + 2 * R * r + 3 * r * r) / denom);
      const Ibase = 0.5 * Iz + Math.PI * H ** 3 * (R * R / 30 + (R * r) / 10 + (r * r) / 5);
      const IxyAxis = Math.max(0, Ibase - V * zc * zc);
      return { Ixx: IxyAxis, Iyy: IxyAxis, Izz: Iz, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    case "torus": {
      const R = Math.abs(c[3] ?? 0), r = Math.abs(c[4] ?? 0);
      const IxyAxis = V * (0.5 * R * R + 0.625 * r * r);
      return { Ixx: IxyAxis, Iyy: IxyAxis, Izz: V * (R * R + 0.75 * r * r), Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    default: {
      const bb = getBoundingBox3D(entity);
      const w = bb.max[0] - bb.min[0], h = bb.max[1] - bb.min[1], d = bb.max[2] - bb.min[2];
      return { Ixx: (V * (h * h + d * d)) / 12, Iyy: (V * (w * w + d * d)) / 12, Izz: (V * (w * w + h * h)) / 12, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
  }
}

export function getInertiaTensorSI(entity: Entity3D, densityKgM3: number): InertiaTensor {
  const u = getUnitInertiaTensorMm5(entity), s = densityKgM3 * MM5_TO_M5;
  return { Ixx: u.Ixx * s, Iyy: u.Iyy * s, Izz: u.Izz * s, Ixy: u.Ixy * s, Ixz: u.Ixz * s, Iyz: u.Iyz * s };
}

export function projectInertiaTensor(t: InertiaTensor, axis: readonly number[]): number {
  if (axis.length < 3) throw new Error("Axis must have 3 components [x, y, z]");
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (!Number.isFinite(len) || len <= 1e-12) throw new Error("Axis vector must be non-zero");
  const ux = axis[0] / len, uy = axis[1] / len, uz = axis[2] / len;
  return t.Ixx * ux * ux + t.Iyy * uy * uy + t.Izz * uz * uz + 2 * (t.Ixy * ux * uy + t.Ixz * ux * uz + t.Iyz * uy * uz);
}
