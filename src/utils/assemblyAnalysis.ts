import type { AssemblyComponent, AssemblyRecord, Entity, Entity3D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is3dEntity } from "./entityKinds.js";
import { getBoundingBox3D, type BoundingBox3D } from "./solidMetrics.js";
import type { Transform3D } from "../core/GeometryEngine.js";

export type AnalysisTarget =
  | {
      type: "entity";
      id: string;
      bbox: BoundingBox3D;
    }
  | {
      type: "assembly-component";
      id: string;
      assemblyId: string;
      entityId: string;
      bbox: BoundingBox3D;
    };

export type AssemblyCollision = {
  a: string;
  b: string;
  overlap: [number, number, number];
};

type Vec3 = [number, number, number];

type Obb3D = {
  center: Vec3;
  axes: [Vec3, Vec3, Vec3];
  halfExtents: Vec3;
};

type WorldSphere = {
  center: Vec3;
  radius: number;
};

type ResolvedGeometry = {
  entity: Entity;
  transform: Transform3D;
  bbox: BoundingBox3D;
  obb: Obb3D;
  sphere?: WorldSphere;
};

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function rotatePoint(
  point: readonly [number, number, number],
  rotation: readonly [number, number, number],
): Vec3 {
  const [rx, ry, rz] = rotation;
  const [sx, cx] = [Math.sin(rx), Math.cos(rx)];
  const [sy, cy] = [Math.sin(ry), Math.cos(ry)];
  const [sz, cz] = [Math.sin(rz), Math.cos(rz)];

  let [x, y, z] = point;

  [y, z] = [y * cx - z * sx, y * sx + z * cx];
  [x, z] = [x * cy + z * sy, -x * sy + z * cy];
  [x, y] = [x * cz - y * sz, x * sz + y * cz];

  return [x, y, z];
}

function boundingBoxCorners(bbox: BoundingBox3D): Vec3[] {
  return [
    [bbox.min[0], bbox.min[1], bbox.min[2]],
    [bbox.max[0], bbox.min[1], bbox.min[2]],
    [bbox.max[0], bbox.max[1], bbox.min[2]],
    [bbox.min[0], bbox.max[1], bbox.min[2]],
    [bbox.min[0], bbox.min[1], bbox.max[2]],
    [bbox.max[0], bbox.min[1], bbox.max[2]],
    [bbox.max[0], bbox.max[1], bbox.max[2]],
    [bbox.min[0], bbox.max[1], bbox.max[2]],
  ];
}

function buildObb(
  localBBox: BoundingBox3D,
  position: readonly [number, number, number],
  rotation: readonly [number, number, number],
): Obb3D {
  const localCenter: Vec3 = [
    (localBBox.min[0] + localBBox.max[0]) / 2,
    (localBBox.min[1] + localBBox.max[1]) / 2,
    (localBBox.min[2] + localBBox.max[2]) / 2,
  ];
  const halfExtents: Vec3 = [
    (localBBox.max[0] - localBBox.min[0]) / 2,
    (localBBox.max[1] - localBBox.min[1]) / 2,
    (localBBox.max[2] - localBBox.min[2]) / 2,
  ];
  const rotatedCenter = rotatePoint(localCenter, rotation);
  const center: Vec3 = [
    rotatedCenter[0] + position[0],
    rotatedCenter[1] + position[1],
    rotatedCenter[2] + position[2],
  ];
  const axes: [Vec3, Vec3, Vec3] = [
    rotatePoint([1, 0, 0], rotation),
    rotatePoint([0, 1, 0], rotation),
    rotatePoint([0, 0, 1], rotation),
  ];
  return { center, axes, halfExtents };
}

function resolveWorldGeometry(
  entity: Entity,
  position: readonly [number, number, number] = [0, 0, 0],
  rotation: readonly [number, number, number] = [0, 0, 0],
): ResolvedGeometry {
  const localBBox = getBoundingBox3D(entity);
  const bbox = transformBoundingBox3D(localBBox, position, rotation);
  const obb = buildObb(localBBox, position, rotation);
  let sphere: WorldSphere | undefined;
  if (entity.type === "sphere") {
    const [cx = 0, cy = 0, cz = 0, r = 0] = entity.coords;
    const rc = rotatePoint([cx, cy, cz], rotation);
    sphere = {
      center: [rc[0] + position[0], rc[1] + position[1], rc[2] + position[2]],
      radius: Math.abs(r),
    };
  }
  return {
    entity,
    transform: {
      position: [position[0], position[1], position[2]],
      rotation: [rotation[0], rotation[1], rotation[2]],
    },
    bbox,
    obb,
    sphere,
  };
}

function pointToObbDistance(point: Vec3, obb: Obb3D): number {
  const d = sub3(point, obb.center);
  let sqDist = 0;
  for (let i = 0; i < 3; i++) {
    const proj = dot3(d, obb.axes[i]);
    const h = obb.halfExtents[i];
    if (proj < -h) {
      const excess = proj + h;
      sqDist += excess * excess;
    } else if (proj > h) {
      const excess = proj - h;
      sqDist += excess * excess;
    }
  }
  return Math.sqrt(sqDist);
}

/**
 * 15-axis Separating Axis Theorem test between two OBBs.
 * Returns max separation gap (> 0 means separated, <= 0 means intersecting/touching).
 */
function obbSatSeparation(a: Obb3D, b: Obb3D): number {
  const diff = sub3(b.center, a.center);
  const testAxes: Vec3[] = [
    a.axes[0],
    a.axes[1],
    a.axes[2],
    b.axes[0],
    b.axes[1],
    b.axes[2],
  ];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      testAxes.push(cross3(a.axes[i], b.axes[j]));
    }
  }

  let maxGap = -Infinity;
  for (const rawAxis of testAxes) {
    const len = Math.hypot(rawAxis[0], rawAxis[1], rawAxis[2]);
    if (len <= 1e-9) continue;
    const axis: Vec3 = [rawAxis[0] / len, rawAxis[1] / len, rawAxis[2] / len];
    const dist = Math.abs(dot3(diff, axis));
    const rA =
      a.halfExtents[0] * Math.abs(dot3(a.axes[0], axis)) +
      a.halfExtents[1] * Math.abs(dot3(a.axes[1], axis)) +
      a.halfExtents[2] * Math.abs(dot3(a.axes[2], axis));
    const rB =
      b.halfExtents[0] * Math.abs(dot3(b.axes[0], axis)) +
      b.halfExtents[1] * Math.abs(dot3(b.axes[1], axis)) +
      b.halfExtents[2] * Math.abs(dot3(b.axes[2], axis));
    const gap = dist - (rA + rB);
    if (gap > maxGap) {
      maxGap = gap;
    }
  }
  return maxGap;
}

export function computeAnalyticalGeometryDistance(
  left: ResolvedGeometry,
  right: ResolvedGeometry,
): number {
  // 1. Sphere vs Sphere
  if (left.sphere && right.sphere) {
    const d = Math.hypot(
      left.sphere.center[0] - right.sphere.center[0],
      left.sphere.center[1] - right.sphere.center[1],
      left.sphere.center[2] - right.sphere.center[2],
    );
    return Math.max(0, d - (left.sphere.radius + right.sphere.radius));
  }
  // 2. Sphere vs OBB
  if (left.sphere) {
    return Math.max(0, pointToObbDistance(left.sphere.center, right.obb) - left.sphere.radius);
  }
  if (right.sphere) {
    return Math.max(0, pointToObbDistance(right.sphere.center, left.obb) - right.sphere.radius);
  }
  // 3. OBB vs OBB
  const satGap = obbSatSeparation(left.obb, right.obb);
  if (satGap <= 0) {
    return 0;
  }
  // Lower bound is satGap; also check AABB distance for axis-aligned case
  const aabbDist = measureBoundingBoxDistance(left.bbox, right.bbox);
  return Math.max(satGap, aabbDist);
}

function checkAnalyticalCollision(
  left: ResolvedGeometry,
  right: ResolvedGeometry,
  tolerance: number,
): { collides: boolean; overlap: [number, number, number] } {
  // Sphere vs Sphere
  if (left.sphere && right.sphere) {
    const centerDist = Math.hypot(
      left.sphere.center[0] - right.sphere.center[0],
      left.sphere.center[1] - right.sphere.center[1],
      left.sphere.center[2] - right.sphere.center[2],
    );
    const penetration = left.sphere.radius + right.sphere.radius - centerDist;
    if (penetration > tolerance) {
      return { collides: true, overlap: [penetration, penetration, penetration] };
    }
    return { collides: false, overlap: [0, 0, 0] };
  }
  // Sphere vs OBB
  if (left.sphere) {
    const dist = pointToObbDistance(left.sphere.center, right.obb);
    const penetration = left.sphere.radius - dist;
    if (penetration > tolerance) {
      return { collides: true, overlap: [penetration, penetration, penetration] };
    }
    return { collides: false, overlap: [0, 0, 0] };
  }
  if (right.sphere) {
    const dist = pointToObbDistance(right.sphere.center, left.obb);
    const penetration = right.sphere.radius - dist;
    if (penetration > tolerance) {
      return { collides: true, overlap: [penetration, penetration, penetration] };
    }
    return { collides: false, overlap: [0, 0, 0] };
  }

  // OBB vs OBB SAT check
  const satGap = obbSatSeparation(left.obb, right.obb);
  if (satGap >= -tolerance) {
    return { collides: false, overlap: [0, 0, 0] };
  }

  const aabbOverlap = overlapDistances(left.bbox, right.bbox);
  if (aabbOverlap.every((value) => value > tolerance)) {
    return { collides: true, overlap: aabbOverlap };
  }
  const pen = -satGap;
  return { collides: true, overlap: [pen, pen, pen] };
}

export function transformBoundingBox3D(
  bbox: BoundingBox3D,
  position: readonly [number, number, number],
  rotation: readonly [number, number, number],
): BoundingBox3D {
  const transformed = boundingBoxCorners(bbox).map((corner) => {
    const rotated = rotatePoint(corner, rotation);
    return [
      rotated[0] + position[0],
      rotated[1] + position[1],
      rotated[2] + position[2],
    ] as const;
  });

  return {
    min: [
      Math.min(...transformed.map((point) => point[0])),
      Math.min(...transformed.map((point) => point[1])),
      Math.min(...transformed.map((point) => point[2])),
    ],
    max: [
      Math.max(...transformed.map((point) => point[0])),
      Math.max(...transformed.map((point) => point[1])),
      Math.max(...transformed.map((point) => point[2])),
    ],
  };
}

function overlapDistances(
  left: BoundingBox3D,
  right: BoundingBox3D,
): [number, number, number] {
  return [
    Math.min(left.max[0], right.max[0]) - Math.max(left.min[0], right.min[0]),
    Math.min(left.max[1], right.max[1]) - Math.max(left.min[1], right.min[1]),
    Math.min(left.max[2], right.max[2]) - Math.max(left.min[2], right.min[2]),
  ];
}

export function measureBoundingBoxDistance(
  left: BoundingBox3D,
  right: BoundingBox3D,
): number {
  const dx = Math.max(0, left.min[0] - right.max[0], right.min[0] - left.max[0]);
  const dy = Math.max(0, left.min[1] - right.max[1], right.min[1] - left.max[1]);
  const dz = Math.max(0, left.min[2] - right.max[2], right.min[2] - left.max[2]);
  return Math.hypot(dx, dy, dz);
}

function findAssembly(
  session: CadSession,
  assemblyId: string,
): AssemblyRecord | undefined {
  return session.assemblyManager.getAssembly(assemblyId);
}

function findComponentTarget(
  session: CadSession,
  component: AssemblyComponent,
  assemblyId: string,
): AnalysisTarget | undefined {
  const entity = session.sceneGraph.getEntity(component.ref);
  if (!entity) {
    return undefined;
  }
  return {
    type: "assembly-component",
    id: component.id,
    assemblyId,
    entityId: entity.id,
    bbox: transformBoundingBox3D(
      getBoundingBox3D(entity),
      component.position,
      component.rotation,
    ),
  };
}

function findComponentInAssembly(
  session: CadSession,
  assemblyId: string,
  componentId: string,
): AnalysisTarget | undefined {
  const assembly = findAssembly(session, assemblyId);
  const component = assembly?.components.find((item) => item.id === componentId);
  return component ? findComponentTarget(session, component, assemblyId) : undefined;
}

export function resolveAnalysisTarget(
  session: CadSession,
  id: string,
  assemblyId?: string,
): AnalysisTarget | undefined {
  if (assemblyId) {
    return findComponentInAssembly(session, assemblyId, id);
  }

  const entity = session.sceneGraph.getEntity(id);
  if (entity) {
    return {
      type: "entity",
      id: entity.id,
      bbox: getBoundingBox3D(entity),
    };
  }

  for (const assembly of session.assemblyManager.listAssemblies()) {
    const component = assembly.components.find((item) => item.id === id);
    if (component) {
      return findComponentTarget(session, component, assembly.id);
    }
  }

  return undefined;
}

function resolveTargetGeometry(
  session: CadSession,
  target: AnalysisTarget,
): ResolvedGeometry | undefined {
  if (target.type === "entity") {
    const entity = session.sceneGraph.getEntity(target.id);
    if (!entity) return undefined;
    return resolveWorldGeometry(entity);
  }
  const assembly = findAssembly(session, target.assemblyId);
  const component = assembly?.components.find((item) => item.id === target.id);
  const entity = session.sceneGraph.getEntity(target.entityId);
  if (!component || !entity) return undefined;
  return resolveWorldGeometry(entity, component.position, component.rotation);
}

export async function measureExactTargetDistanceAsync(
  session: CadSession,
  left: AnalysisTarget,
  right: AnalysisTarget,
): Promise<number> {
  const geomA = resolveTargetGeometry(session, left);
  const geomB = resolveTargetGeometry(session, right);
  if (!geomA || !geomB) {
    return measureBoundingBoxDistance(left.bbox, right.bbox);
  }

  // Try exact OCCT BRepExtrema_DistShapeShape for 3D solids
  if (is3dEntity(geomA.entity) && is3dEntity(geomB.entity)) {
    const occtDist = await session.geometryEngine.measureMinimumDistanceAsync(
      geomA.entity as Entity3D,
      geomB.entity as Entity3D,
      geomA.transform,
      geomB.transform,
    );
    if (occtDist !== null && Number.isFinite(occtDist)) {
      return occtDist;
    }
  }

  return computeAnalyticalGeometryDistance(geomA, geomB);
}

export function listAssemblyCollisions(
  session: CadSession,
  assemblyId: string,
  tolerance = 0,
): AssemblyCollision[] {
  const assembly = findAssembly(session, assemblyId);
  if (!assembly) {
    throw new Error(`Assembly not found: ${assemblyId}`);
  }

  const collisions: AssemblyCollision[] = [];
  for (let i = 0; i < assembly.components.length; i++) {
    for (let j = i + 1; j < assembly.components.length; j++) {
      const compA = assembly.components[i];
      const compB = assembly.components[j];
      const entityA = session.sceneGraph.getEntity(compA.ref);
      const entityB = session.sceneGraph.getEntity(compB.ref);
      if (!entityA || !entityB) {
        continue;
      }
      const geomA = resolveWorldGeometry(entityA, compA.position, compA.rotation);
      const geomB = resolveWorldGeometry(entityB, compB.position, compB.rotation);
      const result = checkAnalyticalCollision(geomA, geomB, tolerance);
      if (result.collides) {
        collisions.push({
          a: compA.id,
          b: compB.id,
          overlap: result.overlap,
        });
      }
    }
  }
  return collisions;
}

export async function listAssemblyCollisionsAsync(
  session: CadSession,
  assemblyId: string,
  tolerance = 0,
): Promise<AssemblyCollision[]> {
  const assembly = findAssembly(session, assemblyId);
  if (!assembly) {
    throw new Error(`Assembly not found: ${assemblyId}`);
  }

  const collisions: AssemblyCollision[] = [];
  for (let i = 0; i < assembly.components.length; i++) {
    for (let j = i + 1; j < assembly.components.length; j++) {
      const compA = assembly.components[i];
      const compB = assembly.components[j];
      const entityA = session.sceneGraph.getEntity(compA.ref);
      const entityB = session.sceneGraph.getEntity(compB.ref);
      if (!entityA || !entityB) {
        continue;
      }
      const geomA = resolveWorldGeometry(entityA, compA.position, compA.rotation);
      const geomB = resolveWorldGeometry(entityB, compB.position, compB.rotation);

      // Fast exact analytical OBB/Sphere broad+narrow phase
      const analytical = checkAnalyticalCollision(geomA, geomB, tolerance);
      if (!analytical.collides) {
        continue;
      }

      // Refine with OCCT BRepExtrema for non-box/complex solids (e.g. cylinder, cone, torus, boolean)
      if (
        is3dEntity(entityA) &&
        is3dEntity(entityB) &&
        (entityA.type !== "box" || entityB.type !== "box")
      ) {
        const exactDist = await session.geometryEngine.measureMinimumDistanceAsync(
          entityA,
          entityB,
          geomA.transform,
          geomB.transform,
        );
        if (exactDist !== null && exactDist > Math.max(1e-6, -tolerance)) {
          continue;
        }
      }

      collisions.push({
        a: compA.id,
        b: compB.id,
        overlap: analytical.overlap,
      });
    }
  }
  return collisions;
}

export function getEntityBoundingBox(entity: Entity): BoundingBox3D {
  return getBoundingBox3D(entity);
}
