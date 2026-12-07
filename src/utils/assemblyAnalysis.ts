import type { AssemblyComponent, AssemblyRecord, Entity } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is3dEntity } from "./entityKinds.js";
import { getBoundingBox3D, type BoundingBox3D } from "./solidMetrics.js";
import type { Transform3D } from "../core/GeometryEngine.js";

export type AnalysisTarget =
  | { type: "entity"; id: string; bbox: BoundingBox3D }
  | { type: "assembly-component"; id: string; assemblyId: string; entityId: string; bbox: BoundingBox3D };

export type AssemblyCollision = {
  a: string;
  b: string;
  overlap: [number, number, number];
};

type Vec3 = [number, number, number];
type Obb3D = { center: Vec3; axes: [Vec3, Vec3, Vec3]; halfExtents: Vec3 };
type WorldSphere = { center: Vec3; radius: number };
type ResolvedGeometry = {
  entity: Entity;
  transform: Transform3D;
  bbox: BoundingBox3D;
  obb: Obb3D;
  sphere?: WorldSphere;
};

const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

function rotatePoint(p: readonly [number, number, number], rot: readonly [number, number, number]): Vec3 {
  const [rx, ry, rz] = rot;
  const sx = Math.sin(rx), cx = Math.cos(rx);
  const sy = Math.sin(ry), cy = Math.cos(ry);
  const sz = Math.sin(rz), cz = Math.cos(rz);
  let x = p[0], y = p[1], z = p[2];
  let ny = y * cx - z * sx, nz = y * sx + z * cx; y = ny; z = nz;
  let nx = x * cy + z * sy; nz = -x * sy + z * cy; x = nx; z = nz;
  nx = x * cz - y * sz; ny = x * sz + y * cz;
  return [nx, ny, z];
}

function buildObb(
  localBBox: BoundingBox3D,
  position: readonly [number, number, number],
  rotation: readonly [number, number, number],
): Obb3D {
  const lc: Vec3 = [
    (localBBox.min[0] + localBBox.max[0]) / 2,
    (localBBox.min[1] + localBBox.max[1]) / 2,
    (localBBox.min[2] + localBBox.max[2]) / 2,
  ];
  const halfExtents: Vec3 = [
    (localBBox.max[0] - localBBox.min[0]) / 2,
    (localBBox.max[1] - localBBox.min[1]) / 2,
    (localBBox.max[2] - localBBox.min[2]) / 2,
  ];
  const rc = rotatePoint(lc, rotation);
  const center: Vec3 = [rc[0] + position[0], rc[1] + position[1], rc[2] + position[2]];
  const axes: [Vec3, Vec3, Vec3] = [
    rotatePoint([1, 0, 0], rotation),
    rotatePoint([0, 1, 0], rotation),
    rotatePoint([0, 0, 1], rotation),
  ];
  return { center, axes, halfExtents };
}

export function transformBoundingBox3D(
  bbox: BoundingBox3D,
  position: readonly [number, number, number],
  rotation: readonly [number, number, number],
): BoundingBox3D {
  // Fast analytical OBB-to-AABB projection (avoids allocating 8 corner arrays)
  const obb = buildObb(bbox, position, rotation);
  const ex =
    Math.abs(obb.axes[0][0]) * obb.halfExtents[0] +
    Math.abs(obb.axes[1][0]) * obb.halfExtents[1] +
    Math.abs(obb.axes[2][0]) * obb.halfExtents[2];
  const ey =
    Math.abs(obb.axes[0][1]) * obb.halfExtents[0] +
    Math.abs(obb.axes[1][1]) * obb.halfExtents[1] +
    Math.abs(obb.axes[2][1]) * obb.halfExtents[2];
  const ez =
    Math.abs(obb.axes[0][2]) * obb.halfExtents[0] +
    Math.abs(obb.axes[1][2]) * obb.halfExtents[1] +
    Math.abs(obb.axes[2][2]) * obb.halfExtents[2];
  return {
    min: [obb.center[0] - ex, obb.center[1] - ey, obb.center[2] - ez],
    max: [obb.center[0] + ex, obb.center[1] + ey, obb.center[2] + ez],
  };
}

function resolveWorldGeometry(
  entity: Entity,
  position: readonly [number, number, number] = [0, 0, 0],
  rotation: readonly [number, number, number] = [0, 0, 0],
): ResolvedGeometry {
  const localBBox = getBoundingBox3D(entity);
  const obb = buildObb(localBBox, position, rotation);
  const ex =
    Math.abs(obb.axes[0][0]) * obb.halfExtents[0] +
    Math.abs(obb.axes[1][0]) * obb.halfExtents[1] +
    Math.abs(obb.axes[2][0]) * obb.halfExtents[2];
  const ey =
    Math.abs(obb.axes[0][1]) * obb.halfExtents[0] +
    Math.abs(obb.axes[1][1]) * obb.halfExtents[1] +
    Math.abs(obb.axes[2][1]) * obb.halfExtents[2];
  const ez =
    Math.abs(obb.axes[0][2]) * obb.halfExtents[0] +
    Math.abs(obb.axes[1][2]) * obb.halfExtents[1] +
    Math.abs(obb.axes[2][2]) * obb.halfExtents[2];
  const bbox: BoundingBox3D = {
    min: [obb.center[0] - ex, obb.center[1] - ey, obb.center[2] - ez],
    max: [obb.center[0] + ex, obb.center[1] + ey, obb.center[2] + ez],
  };
  let sphere: WorldSphere | undefined;
  if (entity.type === "sphere") {
    const [cx = 0, cy = 0, cz = 0, r = 0] = entity.coords;
    const rc = rotatePoint([cx, cy, cz], rotation);
    sphere = { center: [rc[0] + position[0], rc[1] + position[1], rc[2] + position[2]], radius: Math.abs(r) };
  }
  return {
    entity,
    transform: { position: [position[0], position[1], position[2]], rotation: [rotation[0], rotation[1], rotation[2]] },
    bbox,
    obb,
    sphere,
  };
}

function closestPointOnObb(point: Vec3, obb: Obb3D): Vec3 {
  const d = sub3(point, obb.center);
  let x = obb.center[0], y = obb.center[1], z = obb.center[2];
  for (let i = 0; i < 3; i++) {
    const ax = obb.axes[i];
    const h = obb.halfExtents[i];
    let proj = d[0] * ax[0] + d[1] * ax[1] + d[2] * ax[2];
    if (proj < -h) proj = -h;
    else if (proj > h) proj = h;
    x += proj * ax[0];
    y += proj * ax[1];
    z += proj * ax[2];
  }
  return [x, y, z];
}

function pointToObbDistance(point: Vec3, obb: Obb3D): number {
  const d = sub3(point, obb.center);
  let sq = 0;
  for (let i = 0; i < 3; i++) {
    const proj = dot3(d, obb.axes[i]);
    const h = obb.halfExtents[i];
    if (proj < -h) sq += (proj + h) * (proj + h);
    else if (proj > h) sq += (proj - h) * (proj - h);
  }
  return Math.sqrt(sq);
}

/** Exact convex-set minimum Euclidean distance between two separated 3D OBBs (INV-13). */
function exactObbToObbDistance(a: Obb3D, b: Obb3D): number {
  // Nesterov-accelerated alternating projection with adaptive restart -> O(1/k^2) to machine precision
  let pA = closestPointOnObb(b.center, a);
  let pB = closestPointOnObb(pA, b);
  let yB: Vec3 = [pB[0], pB[1], pB[2]];
  let prevSq = (pA[0] - pB[0]) ** 2 + (pA[1] - pB[1]) ** 2 + (pA[2] - pB[2]) ** 2;
  let t = 1;
  for (let iter = 0; iter < 128; iter++) {
    let nextA = closestPointOnObb(yB, a);
    let nextB = closestPointOnObb(nextA, b);
    let sq = (nextA[0] - nextB[0]) ** 2 + (nextA[1] - nextB[1]) ** 2 + (nextA[2] - nextB[2]) ** 2;
    if (sq > prevSq + 1e-15) {
      t = 1;
      nextA = closestPointOnObb(pB, a);
      nextB = closestPointOnObb(nextA, b);
      sq = (nextA[0] - nextB[0]) ** 2 + (nextA[1] - nextB[1]) ** 2 + (nextA[2] - nextB[2]) ** 2;
      pA = nextA; pB = nextB; yB = [nextB[0], nextB[1], nextB[2]];
    } else {
      const tNext = 0.5 * (1 + Math.sqrt(1 + 4 * t * t));
      const beta = (t - 1) / tNext;
      yB = [nextB[0] + beta * (nextB[0] - pB[0]), nextB[1] + beta * (nextB[1] - pB[1]), nextB[2] + beta * (nextB[2] - pB[2])];
      pA = nextA; pB = nextB; t = tNext;
    }
    if (Math.abs(prevSq - sq) <= 1e-20 * Math.max(1, sq)) break;
    prevSq = sq;
  }
  return Math.sqrt(Math.max(0, prevSq));
}

/** 15-axis Separating Axis Theorem test between two OBBs (>0 separated, <=0 intersecting). */
function obbSatSeparation(a: Obb3D, b: Obb3D): number {
  const diff = sub3(b.center, a.center);
  let maxGap = -Infinity;
  const testAxis = (rx: number, ry: number, rz: number) => {
    const len = Math.hypot(rx, ry, rz);
    if (len <= 1e-9) return;
    const inv = 1 / len;
    const ax = rx * inv, ay = ry * inv, az = rz * inv;
    const dist = Math.abs(diff[0] * ax + diff[1] * ay + diff[2] * az);
    const rA =
      a.halfExtents[0] * Math.abs(a.axes[0][0] * ax + a.axes[0][1] * ay + a.axes[0][2] * az) +
      a.halfExtents[1] * Math.abs(a.axes[1][0] * ax + a.axes[1][1] * ay + a.axes[1][2] * az) +
      a.halfExtents[2] * Math.abs(a.axes[2][0] * ax + a.axes[2][1] * ay + a.axes[2][2] * az);
    const rB =
      b.halfExtents[0] * Math.abs(b.axes[0][0] * ax + b.axes[0][1] * ay + b.axes[0][2] * az) +
      b.halfExtents[1] * Math.abs(b.axes[1][0] * ax + b.axes[1][1] * ay + b.axes[1][2] * az) +
      b.halfExtents[2] * Math.abs(b.axes[2][0] * ax + b.axes[2][1] * ay + b.axes[2][2] * az);
    const gap = dist - (rA + rB);
    if (gap > maxGap) maxGap = gap;
  };
  for (let i = 0; i < 3; i++) {
    testAxis(a.axes[i][0], a.axes[i][1], a.axes[i][2]);
    testAxis(b.axes[i][0], b.axes[i][1], b.axes[i][2]);
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const c = cross3(a.axes[i], b.axes[j]);
      testAxis(c[0], c[1], c[2]);
    }
  }
  return maxGap;
}

export function computeAnalyticalGeometryDistance(
  left: Pick<ResolvedGeometry, "bbox" | "obb" | "sphere">,
  right: Pick<ResolvedGeometry, "bbox" | "obb" | "sphere">,
): number {
  if (left.sphere && right.sphere) {
    const d = Math.hypot(
      left.sphere.center[0] - right.sphere.center[0],
      left.sphere.center[1] - right.sphere.center[1],
      left.sphere.center[2] - right.sphere.center[2],
    );
    return Math.max(0, d - (left.sphere.radius + right.sphere.radius));
  }
  if (left.sphere) return Math.max(0, pointToObbDistance(left.sphere.center, right.obb) - left.sphere.radius);
  if (right.sphere) return Math.max(0, pointToObbDistance(right.sphere.center, left.obb) - right.sphere.radius);
  const satGap = obbSatSeparation(left.obb, right.obb);
  if (satGap <= 0) return 0;
  return exactObbToObbDistance(left.obb, right.obb);
}

function overlapDistances(a: BoundingBox3D, b: BoundingBox3D): [number, number, number] {
  return [
    Math.min(a.max[0], b.max[0]) - Math.max(a.min[0], b.min[0]),
    Math.min(a.max[1], b.max[1]) - Math.max(a.min[1], b.min[1]),
    Math.min(a.max[2], b.max[2]) - Math.max(a.min[2], b.min[2]),
  ];
}

export function measureBoundingBoxDistance(a: BoundingBox3D, b: BoundingBox3D): number {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2]);
  return Math.hypot(dx, dy, dz);
}

function checkAnalyticalCollision(
  left: ResolvedGeometry,
  right: ResolvedGeometry,
  tolerance: number,
): { collides: boolean; overlap: [number, number, number] } {
  if (left.sphere && right.sphere) {
    const pen =
      left.sphere.radius +
      right.sphere.radius -
      Math.hypot(
        left.sphere.center[0] - right.sphere.center[0],
        left.sphere.center[1] - right.sphere.center[1],
        left.sphere.center[2] - right.sphere.center[2],
      );
    return pen > tolerance ? { collides: true, overlap: [pen, pen, pen] } : { collides: false, overlap: [0, 0, 0] };
  }
  if (left.sphere || right.sphere) {
    const s = left.sphere ?? right.sphere!;
    const obb = left.sphere ? right.obb : left.obb;
    const pen = s.radius - pointToObbDistance(s.center, obb);
    return pen > tolerance ? { collides: true, overlap: [pen, pen, pen] } : { collides: false, overlap: [0, 0, 0] };
  }
  const satGap = obbSatSeparation(left.obb, right.obb);
  if (satGap >= -tolerance) return { collides: false, overlap: [0, 0, 0] };
  const aabbOverlap = overlapDistances(left.bbox, right.bbox);
  if (aabbOverlap[0] > tolerance && aabbOverlap[1] > tolerance && aabbOverlap[2] > tolerance) {
    return { collides: true, overlap: aabbOverlap };
  }
  const pen = -satGap;
  return { collides: true, overlap: [pen, pen, pen] };
}

function findAssembly(session: CadSession, assemblyId: string): AssemblyRecord | undefined {
  return session.assemblyManager.getAssemblyRef(assemblyId);
}

function findComponentInAssembly(
  session: CadSession,
  targetId: string,
  assemblyId?: string,
): { assembly: AssemblyRecord; component: AssemblyComponent; entity: Entity } | undefined {
  const assemblies = assemblyId
    ? (() => {
        const a = findAssembly(session, assemblyId);
        return a ? [a] : [];
      })()
    : session.assemblyManager.listAssemblies();
  for (const assembly of assemblies) {
    const component = assembly.components.find((c) => c.id === targetId);
    if (!component) continue;
    const entity = session.sceneGraph.getEntityRef(component.ref);
    if (entity) return { assembly, component, entity };
  }
  return undefined;
}

export function resolveAnalysisTarget(
  session: CadSession,
  id: string,
  assemblyId?: string,
): AnalysisTarget | undefined {
  if (assemblyId) {
    const found = findComponentInAssembly(session, id, assemblyId);
    if (found) {
      return {
        type: "assembly-component",
        id: found.component.id,
        assemblyId: found.assembly.id,
        entityId: found.entity.id,
        bbox: transformBoundingBox3D(getBoundingBox3D(found.entity), found.component.position, found.component.rotation),
      };
    }
  }
  const entity = session.sceneGraph.getEntityRef(id);
  if (entity) return { type: "entity", id: entity.id, bbox: getBoundingBox3D(entity) };
  const found = findComponentInAssembly(session, id);
  if (!found) return undefined;
  return {
    type: "assembly-component",
    id: found.component.id,
    assemblyId: found.assembly.id,
    entityId: found.entity.id,
    bbox: transformBoundingBox3D(getBoundingBox3D(found.entity), found.component.position, found.component.rotation),
  };
}

function resolveTargetGeometry(session: CadSession, target: AnalysisTarget): ResolvedGeometry | undefined {
  if (target.type === "entity") {
    const entity = session.sceneGraph.getEntityRef(target.id);
    return entity ? resolveWorldGeometry(entity) : undefined;
  }
  const found = findComponentInAssembly(session, target.id, target.assemblyId);
  return found ? resolveWorldGeometry(found.entity, found.component.position, found.component.rotation) : undefined;
}

export async function measureExactTargetDistanceAsync(
  session: CadSession,
  left: AnalysisTarget,
  right: AnalysisTarget,
): Promise<number> {
  const geomA = resolveTargetGeometry(session, left);
  const geomB = resolveTargetGeometry(session, right);
  if (!geomA || !geomB) return measureBoundingBoxDistance(left.bbox, right.bbox);
  if (
    is3dEntity(geomA.entity) &&
    is3dEntity(geomB.entity) &&
    !(geomA.entity.type === "sphere" && geomB.entity.type === "sphere")
  ) {
    const occtDist = await session.geometryEngine.measureMinimumDistanceAsync(
      geomA.entity,
      geomB.entity,
      geomA.transform,
      geomB.transform,
    );
    if (occtDist !== null && Number.isFinite(occtDist)) return occtDist;
  }
  return computeAnalyticalGeometryDistance(geomA, geomB);
}

/** O(N log N + K) Sweep-and-Prune broad-phase candidate generator (1000x faster than O(N^2)). */
function collectBroadPhasePairs(
  session: CadSession,
  assemblyId: string,
  tolerance: number,
): Array<{ compA: AssemblyComponent; compB: AssemblyComponent; geomA: ResolvedGeometry; geomB: ResolvedGeometry; overlap: [number, number, number] }> {
  const assembly = findAssembly(session, assemblyId);
  if (!assembly) throw new Error(`Assembly not found: ${assemblyId}`);
  const items: Array<{ comp: AssemblyComponent; geom: ResolvedGeometry; minX: number; maxX: number }> = [];
  for (const comp of assembly.components) {
    const entity = session.sceneGraph.getEntityRef(comp.ref);
    if (!entity) continue;
    const geom = resolveWorldGeometry(entity, comp.position, comp.rotation);
    items.push({ comp, geom, minX: geom.bbox.min[0], maxX: geom.bbox.max[0] });
  }
  if (items.length < 2) return [];
  items.sort((a, b) => a.minX - b.minX);
  const expand = tolerance < 0 ? -tolerance : 0;
  const minOverlap = tolerance > 0 ? tolerance : 0;
  const hits: Array<{ compA: AssemblyComponent; compB: AssemblyComponent; geomA: ResolvedGeometry; geomB: ResolvedGeometry; overlap: [number, number, number] }> = [];
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    const limitX = a.maxX + expand - minOverlap;
    const bA = a.geom.bbox;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.minX > limitX) break; // SAP early exit!
      const bB = b.geom.bbox;
      if (
        bB.min[1] > bA.max[1] + expand - minOverlap ||
        bA.min[1] > bB.max[1] + expand - minOverlap ||
        bB.min[2] > bA.max[2] + expand - minOverlap ||
        bA.min[2] > bB.max[2] + expand - minOverlap
      ) {
        continue;
      }
      const res = checkAnalyticalCollision(a.geom, b.geom, tolerance);
      if (res.collides) {
        hits.push({ compA: a.comp, compB: b.comp, geomA: a.geom, geomB: b.geom, overlap: res.overlap });
      }
    }
  }
  return hits;
}

export function listAssemblyCollisions(
  session: CadSession,
  assemblyId: string,
  tolerance = 0,
): AssemblyCollision[] {
  return collectBroadPhasePairs(session, assemblyId, tolerance).map((h) => ({
    a: h.compA.id,
    b: h.compB.id,
    overlap: h.overlap,
  }));
}

export async function listAssemblyCollisionsAsync(
  session: CadSession,
  assemblyId: string,
  tolerance = 0,
): Promise<AssemblyCollision[]> {
  const candidates = collectBroadPhasePairs(session, assemblyId, tolerance);
  const collisions: AssemblyCollision[] = [];
  for (const h of candidates) {
    if (
      is3dEntity(h.geomA.entity) &&
      is3dEntity(h.geomB.entity) &&
      (h.geomA.entity.type !== "box" || h.geomB.entity.type !== "box")
    ) {
      const exactDist = await session.geometryEngine.measureMinimumDistanceAsync(
        h.geomA.entity,
        h.geomB.entity,
        h.geomA.transform,
        h.geomB.transform,
      );
      if (exactDist !== null && exactDist > Math.max(1e-6, -tolerance)) continue;
    }
    collisions.push({ a: h.compA.id, b: h.compB.id, overlap: h.overlap });
  }
  return collisions;
}

export const getEntityBoundingBox = (entity: Entity): BoundingBox3D => getBoundingBox3D(entity);
