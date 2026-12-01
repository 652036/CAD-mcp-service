import type { Entity, Entity3D } from "../core/types.js";
import { is3dEntity } from "./entityKinds.js";

export type BoundingBox3D = {
  min: [number, number, number];
  max: [number, number, number];
};

export type InertiaTensor = {
  Ixx: number;
  Iyy: number;
  Izz: number;
  Ixy: number;
  Ixz: number;
  Iyz: number;
};

export type SolidFaceInfo = {
  id: string;
  normal: [number, number, number];
  center: [number, number, number];
  area: number;
  surfaceType?: string;
};

export type SolidEdgeInfo = {
  id: string;
  start: [number, number, number];
  end: [number, number, number];
  length: number;
};

export type SolidTopologyData = {
  faces: SolidFaceInfo[];
  edges: SolidEdgeInfo[];
  vertices: [number, number, number][];
};

export type SolidMeshData = {
  positions: number[];
  indices: number[];
  normals?: number[];
};

export type SolidGeometryMetrics = {
  volume?: number;
  surfaceArea?: number;
  centroid?: [number, number, number];
  bbox?: BoundingBox3D;
  /** Unit-density (rho=1) centroidal inertia matrix entries in mm^5 (Ixy = -∫xy dV). */
  unitInertiaMm5?: InertiaTensor;
  topology?: SolidTopologyData;
  mesh?: SolidMeshData;
};

const MM5_TO_M5 = 1e-15;

export function getStoredOcctMetrics(entity: Entity): SolidGeometryMetrics | undefined {
  const raw = entity.properties?.occtMetrics;
  if (raw && typeof raw === "object") {
    return raw as SolidGeometryMetrics;
  }
  return undefined;
}

function isFiniteBBox(bbox: BoundingBox3D | undefined): bbox is BoundingBox3D {
  if (!bbox) return false;
  return (
    bbox.min.length === 3 &&
    bbox.max.length === 3 &&
    bbox.min.every((v) => typeof v === "number" && Number.isFinite(v)) &&
    bbox.max.every((v) => typeof v === "number" && Number.isFinite(v))
  );
}

function isFinitePoint3(pt: unknown): pt is [number, number, number] {
  return (
    Array.isArray(pt) &&
    pt.length === 3 &&
    pt.every((v) => typeof v === "number" && Number.isFinite(v))
  );
}

function normalizeAngle(rad: number): number {
  const twoPi = Math.PI * 2;
  let a = rad % twoPi;
  if (a < 0) a += twoPi;
  return a;
}

function angleInArc(angle: number, start: number, end: number): boolean {
  const twoPi = Math.PI * 2;
  const sweep = end - start;
  if (Math.abs(sweep) >= twoPi - 1e-9) {
    return true;
  }
  const s = normalizeAngle(start);
  const a = normalizeAngle(angle);
  if (sweep >= 0) {
    const rel = normalizeAngle(a - s);
    return rel <= sweep + 1e-9;
  } else {
    const rel = normalizeAngle(s - a);
    return rel <= -sweep + 1e-9;
  }
}

export function get2dEntityBoundingBox(entity: Entity): BoundingBox3D {
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "circle": {
      const cx = c[0] ?? 0;
      const cy = c[1] ?? 0;
      const r = Math.abs(c[2] ?? 0);
      return { min: [cx - r, cy - r, 0], max: [cx + r, cy + r, 0] };
    }
    case "rectangle": {
      const x = c[0] ?? 0;
      const y = c[1] ?? 0;
      const w = c[2] ?? 0;
      const h = c[3] ?? 0;
      return {
        min: [Math.min(x, x + w), Math.min(y, y + h), 0],
        max: [Math.max(x, x + w), Math.max(y, y + h), 0],
      };
    }
    case "ellipse": {
      const cx = c[0] ?? 0;
      const cy = c[1] ?? 0;
      const rx = Math.abs(c[2] ?? 0);
      const ry = Math.abs(c[3] ?? 0);
      const rot = c[4] ?? 0;
      const cos = Math.cos(rot);
      const sin = Math.sin(rot);
      const halfX = Math.hypot(rx * cos, ry * sin);
      const halfY = Math.hypot(rx * sin, ry * cos);
      return { min: [cx - halfX, cy - halfY, 0], max: [cx + halfX, cy + halfY, 0] };
    }
    case "arc": {
      const cx = c[0] ?? 0;
      const cy = c[1] ?? 0;
      const r = Math.abs(c[2] ?? 0);
      const start = c[3] ?? 0;
      const end = c[4] ?? Math.PI * 2;
      const angles = [start, end];
      for (const cardinal of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
        if (angleInArc(cardinal, start, end)) {
          angles.push(cardinal);
        }
      }
      const xs = angles.map((a) => cx + r * Math.cos(a));
      const ys = angles.map((a) => cy + r * Math.sin(a));
      return {
        min: [Math.min(...xs), Math.min(...ys), 0],
        max: [Math.max(...xs), Math.max(...ys), 0],
      };
    }
    default: {
      const xs: number[] = [];
      const ys: number[] = [];
      for (let i = 0; i + 1 < c.length; i += 2) {
        if (Number.isFinite(c[i]) && Number.isFinite(c[i + 1])) {
          xs.push(c[i]);
          ys.push(c[i + 1]);
        }
      }
      const minX = xs.length ? Math.min(...xs) : 0;
      const maxX = xs.length ? Math.max(...xs) : 0;
      const minY = ys.length ? Math.min(...ys) : 0;
      const maxY = ys.length ? Math.max(...ys) : 0;
      return { min: [minX, minY, 0], max: [maxX, maxY, 0] };
    }
  }
}

export function getBoundingBox3D(entity: Entity): BoundingBox3D {
  if (!is3dEntity(entity)) {
    return get2dEntityBoundingBox(entity);
  }
  const metrics = getStoredOcctMetrics(entity);
  if (isFiniteBBox(metrics?.bbox)) {
    return {
      min: [...metrics.bbox.min] as [number, number, number],
      max: [...metrics.bbox.max] as [number, number, number],
    };
  }
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "box":
    case "boolean_result": {
      const x = c[0] ?? 0;
      const y = c[1] ?? 0;
      const z = c[2] ?? 0;
      const w = c[3] ?? 0;
      const h = c[4] ?? 0;
      const d = c[5] ?? 0;
      return {
        min: [Math.min(x, x + w), Math.min(y, y + h), Math.min(z, z + d)],
        max: [Math.max(x, x + w), Math.max(y, y + h), Math.max(z, z + d)],
      };
    }
    case "sphere": {
      const [cx = 0, cy = 0, cz = 0, r = 0] = c;
      const ar = Math.abs(r);
      return { min: [cx - ar, cy - ar, cz - ar], max: [cx + ar, cy + ar, cz + ar] };
    }
    case "cylinder": {
      const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c;
      const ar = Math.abs(r);
      return {
        min: [cx - ar, cy - ar, Math.min(cz, cz + h)],
        max: [cx + ar, cy + ar, Math.max(cz, cz + h)],
      };
    }
    case "cone": {
      const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c;
      const r = Math.max(Math.abs(br), Math.abs(tr));
      return {
        min: [cx - r, cy - r, Math.min(cz, cz + h)],
        max: [cx + r, cy + r, Math.max(cz, cz + h)],
      };
    }
    case "torus": {
      const [cx = 0, cy = 0, cz = 0, major = 0, minor = 0] = c;
      const r = Math.abs(major) + Math.abs(minor);
      const am = Math.abs(minor);
      return { min: [cx - r, cy - r, cz - am], max: [cx + r, cy + r, cz + am] };
    }
    case "prism": {
      const [x = 0, y = 0, w = 0, h = 0, d = 0] = c;
      return {
        min: [Math.min(x, x + w), Math.min(y, y + h), Math.min(0, d)],
        max: [Math.max(x, x + w), Math.max(y, y + h), Math.max(0, d)],
      };
    }
    case "revolution": {
      const [cx = 0, cy = 0, r = 0, h = 0] = c;
      const ar = Math.abs(r);
      return {
        min: [cx - ar, cy - ar, Math.min(0, h)],
        max: [cx + ar, cy + ar, Math.max(0, h)],
      };
    }
  }
}

export function getVolume(entity: Entity3D): number {
  const metrics = getStoredOcctMetrics(entity);
  if (typeof metrics?.volume === "number" && Number.isFinite(metrics.volume) && metrics.volume >= 0) {
    return metrics.volume;
  }
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "box":
    case "boolean_result":
      return Math.abs((c[3] ?? 0) * (c[4] ?? 0) * (c[5] ?? 0));
    case "sphere":
      return (4 / 3) * Math.PI * Math.abs(c[3] ?? 0) ** 3;
    case "cylinder":
      return Math.PI * (c[3] ?? 0) ** 2 * Math.abs(c[4] ?? 0);
    case "cone": {
      const br = Math.abs(c[3] ?? 0);
      const tr = Math.abs(c[4] ?? 0);
      const h = Math.abs(c[5] ?? 0);
      return ((Math.PI * h) / 3) * (br * br + br * tr + tr * tr);
    }
    case "torus":
      return 2 * Math.PI ** 2 * Math.abs(c[3] ?? 0) * (c[4] ?? 0) ** 2;
    case "prism": {
      const profileArea = entity.properties?.profileArea;
      const height = Math.abs(c[4] ?? 0);
      if (typeof profileArea === "number" && Number.isFinite(profileArea) && profileArea >= 0) {
        return profileArea * height;
      }
      return Math.abs((c[2] ?? 0) * (c[3] ?? 0) * height);
    }
    case "revolution": {
      const angle = Math.min(Math.PI * 2, Math.abs(c[4] ?? Math.PI * 2));
      const profileArea = entity.properties?.profileArea;
      const centroidRadius = entity.properties?.centroidRadius;
      if (
        typeof profileArea === "number" &&
        Number.isFinite(profileArea) &&
        typeof centroidRadius === "number" &&
        Number.isFinite(centroidRadius)
      ) {
        return Math.abs(profileArea * angle * centroidRadius);
      }
      const r = Math.abs(c[2] ?? 0);
      const h = Math.abs(c[3] ?? 0);
      return (angle / (Math.PI * 2)) * Math.PI * r * r * h;
    }
  }
}

export function getSurfaceArea(entity: Entity3D): number {
  const metrics = getStoredOcctMetrics(entity);
  if (
    typeof metrics?.surfaceArea === "number" &&
    Number.isFinite(metrics.surfaceArea) &&
    metrics.surfaceArea >= 0
  ) {
    return metrics.surfaceArea;
  }
  const c = entity.coords ?? [];
  switch (entity.type) {
    case "box":
    case "boolean_result": {
      const w = Math.abs(c[3] ?? 0);
      const h = Math.abs(c[4] ?? 0);
      const d = Math.abs(c[5] ?? 0);
      return 2 * (w * h + w * d + h * d);
    }
    case "sphere":
      return 4 * Math.PI * (c[3] ?? 0) ** 2;
    case "cylinder": {
      const r = Math.abs(c[3] ?? 0);
      const h = Math.abs(c[4] ?? 0);
      return 2 * Math.PI * r * (r + h);
    }
    case "cone": {
      const br = Math.abs(c[3] ?? 0);
      const tr = Math.abs(c[4] ?? 0);
      const h = Math.abs(c[5] ?? 0);
      const l = Math.hypot(h, br - tr);
      return Math.PI * (br + tr) * l + Math.PI * (br * br + tr * tr);
    }
    case "torus":
      return 4 * Math.PI ** 2 * Math.abs(c[3] ?? 0) * Math.abs(c[4] ?? 0);
    case "prism": {
      const profileArea = entity.properties?.profileArea;
      const profilePerimeter = entity.properties?.profilePerimeter;
      const d = Math.abs(c[4] ?? 0);
      if (
        typeof profileArea === "number" &&
        Number.isFinite(profileArea) &&
        typeof profilePerimeter === "number" &&
        Number.isFinite(profilePerimeter)
      ) {
        return 2 * profileArea + profilePerimeter * d;
      }
      const w = Math.abs(c[2] ?? 0);
      const h = Math.abs(c[3] ?? 0);
      return 2 * (w * h + w * d + h * d);
    }
    case "revolution": {
      const angle = Math.min(Math.PI * 2, Math.abs(c[4] ?? Math.PI * 2));
      const profileArea = entity.properties?.profileArea;
      const profilePerimeter = entity.properties?.profilePerimeter;
      const centroidRadius = entity.properties?.centroidRadius;
      if (
        typeof profilePerimeter === "number" &&
        Number.isFinite(profilePerimeter) &&
        typeof centroidRadius === "number" &&
        Number.isFinite(centroidRadius)
      ) {
        const swept = profilePerimeter * angle * centroidRadius;
        const caps =
          angle < Math.PI * 2 - 1e-6 && typeof profileArea === "number" ? 2 * profileArea : 0;
        return swept + caps;
      }
      const r = Math.abs(c[2] ?? 0);
      const h = Math.abs(c[3] ?? 0);
      const frac = angle / (Math.PI * 2);
      const caps = angle < Math.PI * 2 - 1e-6 ? 2 * r * h : 0;
      return frac * 2 * Math.PI * r * (r + h) + caps;
    }
  }
}

export function getCentroid(entity: Entity): [number, number, number] {
  if (is3dEntity(entity)) {
    const metrics = getStoredOcctMetrics(entity);
    if (isFinitePoint3(metrics?.centroid)) {
      return [...metrics.centroid] as [number, number, number];
    }
    const c = entity.coords ?? [];
    switch (entity.type) {
      case "sphere":
        return [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0];
      case "cylinder":
        return [c[0] ?? 0, c[1] ?? 0, (c[2] ?? 0) + (c[4] ?? 0) / 2];
      case "cone": {
        const cx = c[0] ?? 0;
        const cy = c[1] ?? 0;
        const cz = c[2] ?? 0;
        const br = Math.abs(c[3] ?? 0);
        const tr = Math.abs(c[4] ?? 0);
        const h = c[5] ?? 0;
        const denom = br * br + br * tr + tr * tr;
        const zOffset =
          denom > 1e-12
            ? (h / 4) * ((br * br + 2 * br * tr + 3 * tr * tr) / denom)
            : h / 2;
        return [cx, cy, cz + zOffset];
      }
      case "torus":
        return [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0];
      default:
        break;
    }
  }
  const bbox = getBoundingBox3D(entity);
  return [
    (bbox.min[0] + bbox.max[0]) / 2,
    (bbox.min[1] + bbox.max[1]) / 2,
    (bbox.min[2] + bbox.max[2]) / 2,
  ];
}

export function getUnitInertiaTensorMm5(entity: Entity3D): InertiaTensor {
  const metrics = getStoredOcctMetrics(entity);
  const stored = metrics?.unitInertiaMm5;
  if (
    stored &&
    Number.isFinite(stored.Ixx) &&
    Number.isFinite(stored.Iyy) &&
    Number.isFinite(stored.Izz)
  ) {
    return {
      Ixx: stored.Ixx,
      Iyy: stored.Iyy,
      Izz: stored.Izz,
      Ixy: Number.isFinite(stored.Ixy) ? stored.Ixy : 0,
      Ixz: Number.isFinite(stored.Ixz) ? stored.Ixz : 0,
      Iyz: Number.isFinite(stored.Iyz) ? stored.Iyz : 0,
    };
  }

  const V = getVolume(entity);
  const c = entity.coords ?? [];

  switch (entity.type) {
    case "box": {
      const w = Math.abs(c[3] ?? 0);
      const h = Math.abs(c[4] ?? 0);
      const d = Math.abs(c[5] ?? 0);
      return {
        Ixx: (V * (h * h + d * d)) / 12,
        Iyy: (V * (w * w + d * d)) / 12,
        Izz: (V * (w * w + h * h)) / 12,
        Ixy: 0,
        Ixz: 0,
        Iyz: 0,
      };
    }
    case "sphere": {
      const r = Math.abs(c[3] ?? 0);
      const I = 0.4 * V * r * r;
      return { Ixx: I, Iyy: I, Izz: I, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    case "cylinder": {
      const r = Math.abs(c[3] ?? 0);
      const h = Math.abs(c[4] ?? 0);
      const IxyAxis = (V * (3 * r * r + h * h)) / 12;
      const Iz = 0.5 * V * r * r;
      return { Ixx: IxyAxis, Iyy: IxyAxis, Izz: Iz, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    case "cone": {
      const R = Math.abs(c[3] ?? 0);
      const r = Math.abs(c[4] ?? 0);
      const H = Math.abs(c[5] ?? 0);
      const denom = R * R + R * r + r * r;
      if (denom <= 1e-12 || H <= 1e-12) {
        return { Ixx: 0, Iyy: 0, Izz: 0, Ixy: 0, Ixz: 0, Iyz: 0 };
      }
      const Iz =
        (0.3 * V * (R ** 4 + R ** 3 * r + R * R * r * r + R * r ** 3 + r ** 4)) / denom;
      const zc = (H / 4) * ((R * R + 2 * R * r + 3 * r * r) / denom);
      const Ibase =
        0.5 * Iz + Math.PI * H ** 3 * (R * R / 30 + (R * r) / 10 + (r * r) / 5);
      const IxyAxis = Math.max(0, Ibase - V * zc * zc);
      return { Ixx: IxyAxis, Iyy: IxyAxis, Izz: Iz, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    case "torus": {
      const R = Math.abs(c[3] ?? 0);
      const r = Math.abs(c[4] ?? 0);
      const Iz = V * (R * R + 0.75 * r * r);
      const IxyAxis = V * (0.5 * R * R + 0.625 * r * r);
      return { Ixx: IxyAxis, Iyy: IxyAxis, Izz: Iz, Ixy: 0, Ixz: 0, Iyz: 0 };
    }
    default: {
      const bbox = getBoundingBox3D(entity);
      const w = bbox.max[0] - bbox.min[0];
      const h = bbox.max[1] - bbox.min[1];
      const d = bbox.max[2] - bbox.min[2];
      return {
        Ixx: (V * (h * h + d * d)) / 12,
        Iyy: (V * (w * w + d * d)) / 12,
        Izz: (V * (w * w + h * h)) / 12,
        Ixy: 0,
        Ixz: 0,
        Iyz: 0,
      };
    }
  }
}

/** Convert centroidal inertia tensor to SI units (kg·m²). */
export function getInertiaTensorSI(entity: Entity3D, densityKgM3: number): InertiaTensor {
  const unit = getUnitInertiaTensorMm5(entity);
  const scale = densityKgM3 * MM5_TO_M5;
  return {
    Ixx: unit.Ixx * scale,
    Iyy: unit.Iyy * scale,
    Izz: unit.Izz * scale,
    Ixy: unit.Ixy * scale,
    Ixz: unit.Ixz * scale,
    Iyz: unit.Iyz * scale,
  };
}

/** Project centroidal inertia tensor along an arbitrary 3D axis direction. */
export function projectInertiaTensor(
  tensor: InertiaTensor,
  axis: readonly number[],
): number {
  if (axis.length < 3) {
    throw new Error("Axis must have 3 components [x, y, z]");
  }
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (!Number.isFinite(len) || len <= 1e-12) {
    throw new Error("Axis vector must be non-zero");
  }
  const ux = axis[0] / len;
  const uy = axis[1] / len;
  const uz = axis[2] / len;
  return (
    tensor.Ixx * ux * ux +
    tensor.Iyy * uy * uy +
    tensor.Izz * uz * uz +
    2 * (tensor.Ixy * ux * uy + tensor.Ixz * ux * uz + tensor.Iyz * uy * uz)
  );
}
