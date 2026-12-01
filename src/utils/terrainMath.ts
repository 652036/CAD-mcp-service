import type { Entity, Entity2D } from "../core/types.js";
import { distance, pointsFromCoords } from "./math2d.js";
import { is2dEntity } from "./entityKinds.js";

export type SampledProfilePoint = {
  entityId: string;
  station: number;
  offset: number;
  elevation: number;
  x: number;
  y: number;
};

type Point2D = { x: number; y: number };

type SegmentProjection = {
  station: number;
  offset: number;
};

const EPS = 1e-9;

function shoelaceArea(points: Point2D[]): number {
  if (points.length < 3) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum / 2);
}

function orientation(a: Point2D, b: Point2D, c: Point2D): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function segmentIntersectionPoint(
  a: Point2D,
  b: Point2D,
  c: Point2D,
  d: Point2D,
): Point2D | null {
  const denom = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
  if (Math.abs(denom) <= EPS) {
    return null;
  }
  const t = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / denom;
  const u = ((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) / denom;
  if (t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS) {
    return { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
  }
  return null;
}

function segmentsProperlyIntersect(
  a: Point2D,
  b: Point2D,
  c: Point2D,
  d: Point2D,
): boolean {
  const o1 = orientation(a, b, c);
  const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a);
  const o4 = orientation(c, d, b);
  if (
    ((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
    ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))
  ) {
    return true;
  }
  return false;
}

export function isSelfIntersectingPolygon(points: readonly Point2D[]): boolean {
  const n = points.length;
  if (n < 4) {
    return false;
  }
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      // Skip adjacent edges (including closing edge n-1..0 with 0..1)
      if (i === 0 && j === n - 1) {
        continue;
      }
      const c = points[j];
      const d = points[(j + 1) % n];
      if (segmentsProperlyIntersect(a, b, c, d)) {
        return true;
      }
    }
  }
  return false;
}

export function isSelfIntersectingEntity(entity: Entity): boolean {
  if (entity.type === "polygon" || (entity.type === "polyline" && entity.closed)) {
    return isSelfIntersectingPolygon(pointsFromCoords(entity.coords));
  }
  return false;
}

/**
 * Exact unsigned geometric area via vertical slab decomposition (even-odd fill rule).
 * Handles self-intersecting polygons (e.g. bowties) without signed cancellation.
 */
function scanlinePolygonArea(points: Point2D[]): number {
  const n = points.length;
  if (n < 3) {
    return 0;
  }
  const edges: Array<[Point2D, Point2D]> = [];
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    edges.push([a, b]);
    xs.push(a.x);
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const hit = segmentIntersectionPoint(
        edges[i][0],
        edges[i][1],
        edges[j][0],
        edges[j][1],
      );
      if (hit) {
        xs.push(hit.x);
      }
    }
  }

  xs.sort((a, b) => a - b);
  const uniqueXs: number[] = [];
  for (const x of xs) {
    if (uniqueXs.length === 0 || x - uniqueXs[uniqueXs.length - 1] > EPS) {
      uniqueXs.push(x);
    }
  }

  let area = 0;
  for (let i = 0; i + 1 < uniqueXs.length; i++) {
    const x0 = uniqueXs[i];
    const x1 = uniqueXs[i + 1];
    const dx = x1 - x0;
    if (dx <= EPS) continue;
    const xm = (x0 + x1) / 2;
    const ys: number[] = [];
    for (const [a, b] of edges) {
      const minX = Math.min(a.x, b.x);
      const maxX = Math.max(a.x, b.x);
      if (Math.abs(b.x - a.x) <= EPS) continue;
      if (xm > minX && xm < maxX) {
        const t = (xm - a.x) / (b.x - a.x);
        ys.push(a.y + t * (b.y - a.y));
      }
    }
    ys.sort((a, b) => a - b);
    for (let k = 0; k + 1 < ys.length; k += 2) {
      area += (ys[k + 1] - ys[k]) * dx;
    }
  }
  return area;
}

function planarArea(points: Point2D[]): number {
  if (points.length < 3) {
    return 0;
  }
  if (isSelfIntersectingPolygon(points)) {
    return scanlinePolygonArea(points);
  }
  return shoelaceArea(points);
}

function getPolygonHoleRings(entity: Entity): Point2D[][] {
  if (entity.type !== "polygon") {
    return [];
  }
  const rawHoles = entity.properties?.holes;
  if (!Array.isArray(rawHoles)) {
    return [];
  }
  const rings: Point2D[][] = [];
  for (const hole of rawHoles) {
    if (Array.isArray(hole) && hole.length >= 6) {
      const pts = pointsFromCoords(hole as number[]);
      if (pts.length >= 3) {
        rings.push(pts);
      }
    }
  }
  return rings;
}

export function getEntityPlanarArea(entity: Entity): number {
  if (entity.type === "circle") {
    return Math.PI * entity.coords[2] ** 2;
  }
  if (entity.type === "rectangle") {
    return Math.abs(entity.coords[2] * entity.coords[3]);
  }
  if (entity.type === "polygon") {
    const outer = planarArea(pointsFromCoords(entity.coords));
    const holes = getPolygonHoleRings(entity).reduce(
      (sum, ring) => sum + planarArea(ring),
      0,
    );
    return Math.max(0, outer - holes);
  }
  if (entity.type === "polyline" && entity.closed) {
    return planarArea(pointsFromCoords(entity.coords));
  }
  return 0;
}

export function getEntityLineworkPoints(entity: Entity2D): Point2D[] {
  switch (entity.type) {
    case "line":
      return [
        { x: entity.coords[0], y: entity.coords[1] },
        { x: entity.coords[2], y: entity.coords[3] },
      ];
    case "polyline":
    case "polygon":
      return pointsFromCoords(entity.coords);
    case "rectangle": {
      const [x, y, w, h] = entity.coords;
      return [
        { x, y },
        { x: x + w, y },
        { x: x + w, y: y + h },
        { x, y: y + h },
      ];
    }
    default:
      throw new Error(`Entity does not define linework points: ${entity.type}`);
  }
}

export function getEntityElevation(entity: Entity): number | null {
  const value = entity.properties?.elevation;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

export function getProfileLength(entity: Entity2D): number {
  const points = getEntityLineworkPoints(entity);
  if (points.length < 2) {
    return 0;
  }
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    sum += distance(points[i - 1], points[i]);
  }
  const isClosed =
    entity.type === "polygon" ||
    entity.type === "rectangle" ||
    (entity.type === "polyline" && Boolean(entity.closed));
  if (isClosed && points.length >= 3) {
    const first = points[0];
    const last = points[points.length - 1];
    if (first.x !== last.x || first.y !== last.y) {
      sum += distance(last, first);
    }
  }
  return sum;
}

function projectPointToSegment(
  point: Point2D,
  start: Point2D,
  end: Point2D,
  stationOffset: number,
): SegmentProjection {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) {
    return {
      station: stationOffset,
      offset: distance(point, start),
    };
  }
  const t = Math.max(
    0,
    Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared),
  );
  const projected = {
    x: start.x + t * dx,
    y: start.y + t * dy,
  };
  return {
    station: stationOffset + distance(start, projected),
    offset: distance(point, projected),
  };
}

export function sampleProfileFromPoints(
  profile: Entity2D,
  entities: readonly Entity[],
  maxOffset = Infinity,
): SampledProfilePoint[] {
  const profilePoints = getEntityLineworkPoints(profile);
  const samples: SampledProfilePoint[] = [];

  for (const entity of entities) {
    if (!is2dEntity(entity) || entity.type !== "point") {
      continue;
    }
    const elevation = getEntityElevation(entity);
    if (elevation === null) {
      continue;
    }
    const point = { x: entity.coords[0], y: entity.coords[1] };
    let best: SegmentProjection | null = null;
    let traversed = 0;
    for (let i = 1; i < profilePoints.length; i++) {
      const start = profilePoints[i - 1];
      const end = profilePoints[i];
      const projection = projectPointToSegment(point, start, end, traversed);
      if (!best || projection.offset < best.offset) {
        best = projection;
      }
      traversed += distance(start, end);
    }
    if (!best || best.offset > maxOffset) {
      continue;
    }
    samples.push({
      entityId: entity.id,
      station: best.station,
      offset: best.offset,
      elevation,
      x: point.x,
      y: point.y,
    });
  }

  return samples.sort((a, b) => a.station - b.station);
}

export function computeSectionArea(
  samples: readonly SampledProfilePoint[],
  baselineElevation: number,
): {
  area: number;
  totalArea: number;
  cutArea: number;
  fillArea: number;
  signedArea: number;
} {
  if (samples.length < 2) {
    return { area: 0, totalArea: 0, cutArea: 0, fillArea: 0, signedArea: 0 };
  }
  let signedArea = 0;
  let cutArea = 0;
  let fillArea = 0;

  for (let i = 1; i < samples.length; i++) {
    const left = samples[i - 1];
    const right = samples[i];
    const dx = right.station - left.station;
    if (dx <= 0) {
      continue;
    }
    const h1 = left.elevation - baselineElevation;
    const h2 = right.elevation - baselineElevation;
    signedArea += ((h1 + h2) / 2) * dx;

    if ((h1 > 0 && h2 < 0) || (h1 < 0 && h2 > 0)) {
      // Split trapezoid at exact baseline zero-crossing
      const t = Math.abs(h1) / (Math.abs(h1) + Math.abs(h2));
      const dx1 = dx * t;
      const dx2 = dx * (1 - t);
      if (h1 > 0) {
        cutArea += 0.5 * h1 * dx1;
        fillArea += 0.5 * Math.abs(h2) * dx2;
      } else {
        fillArea += 0.5 * Math.abs(h1) * dx1;
        cutArea += 0.5 * h2 * dx2;
      }
    } else if (h1 >= 0 && h2 >= 0) {
      cutArea += ((h1 + h2) / 2) * dx;
    } else {
      fillArea += ((Math.abs(h1) + Math.abs(h2)) / 2) * dx;
    }
  }

  const totalArea = cutArea + fillArea;
  return { area: totalArea, totalArea, cutArea, fillArea, signedArea };
}

function pointOnSegment(
  point: Point2D,
  start: Point2D,
  end: Point2D,
): boolean {
  const cross =
    (point.y - start.y) * (end.x - start.x) -
    (point.x - start.x) * (end.y - start.y);
  if (Math.abs(cross) > EPS) {
    return false;
  }
  const dot =
    (point.x - start.x) * (end.x - start.x) +
    (point.y - start.y) * (end.y - start.y);
  if (dot < -EPS) {
    return false;
  }
  const lengthSquared =
    (end.x - start.x) * (end.x - start.x) +
    (end.y - start.y) * (end.y - start.y);
  return dot <= lengthSquared + EPS;
}

function pointInRing(point: Point2D, vertices: readonly Point2D[], includeBoundary = true): boolean {
  let inside = false;
  for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
    const a = vertices[i];
    const b = vertices[j];
    if (pointOnSegment(point, a, b)) {
      return includeBoundary;
    }
    const intersects =
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

export function pointInPolygon(
  point: Point2D,
  polygon: Entity2D,
): boolean {
  if (polygon.type === "circle") {
    const [cx, cy, r] = polygon.coords;
    const dx = point.x - cx;
    const dy = point.y - cy;
    return dx * dx + dy * dy <= r * r + EPS;
  }
  if (polygon.type === "rectangle") {
    const [rx, ry, rw, rh] = polygon.coords;
    const minX = Math.min(rx, rx + rw);
    const maxX = Math.max(rx, rx + rw);
    const minY = Math.min(ry, ry + rh);
    const maxY = Math.max(ry, ry + rh);
    return (
      point.x >= minX - EPS &&
      point.x <= maxX + EPS &&
      point.y >= minY - EPS &&
      point.y <= maxY + EPS
    );
  }
  const vertices = getEntityLineworkPoints(polygon);
  if (!pointInRing(point, vertices, true)) {
    return false;
  }
  const holes = getPolygonHoleRings(polygon);
  for (const hole of holes) {
    // Strictly inside a hole means outside the polygon
    if (pointInRing(point, hole, false)) {
      return false;
    }
  }
  return true;
}

export function computeAverageElevation(
  entities: readonly Entity[],
): { average: number; count: number } {
  const elevations = entities
    .map((entity) => getEntityElevation(entity))
    .filter((value): value is number => value !== null);
  if (elevations.length === 0) {
    return { average: 0, count: 0 };
  }
  const sum = elevations.reduce((total, value) => total + value, 0);
  return { average: sum / elevations.length, count: elevations.length };
}

export function selectEntitiesInsidePolygon(
  polygon: Entity2D,
  entities: readonly Entity[],
): Entity[] {
  return entities.filter((entity) => {
    if (!is2dEntity(entity) || entity.type !== "point") {
      return false;
    }
    return pointInPolygon({ x: entity.coords[0], y: entity.coords[1] }, polygon);
  });
}

export function computeCutFillVolumeFromArea(
  area: number,
  averageElevation: number,
  baseElevation: number,
): {
  volume: number;
  cutVolume: number;
  fillVolume: number;
  deltaElevation: number;
} {
  const deltaElevation = averageElevation - baseElevation;
  const volume = area * deltaElevation;
  return {
    volume,
    cutVolume: deltaElevation > 0 ? volume : 0,
    fillVolume: deltaElevation < 0 ? Math.abs(volume) : 0,
    deltaElevation,
  };
}

export function computeCutFillVolumeFromSamples(
  area: number,
  elevations: readonly number[],
  baseElevation: number,
): {
  sampleCount: number;
  averageElevation: number;
  volume: number;
  cutVolume: number;
  fillVolume: number;
  deltaElevation: number;
} {
  const valid = elevations.filter((e) => Number.isFinite(e));
  if (valid.length === 0) {
    return {
      sampleCount: 0,
      averageElevation: 0,
      volume: 0,
      cutVolume: 0,
      fillVolume: 0,
      deltaElevation: 0,
    };
  }
  const repArea = area / valid.length;
  let cutVolume = 0;
  let fillVolume = 0;
  let sum = 0;
  for (const e of valid) {
    sum += e;
    cutVolume += Math.max(e - baseElevation, 0) * repArea;
    fillVolume += Math.max(baseElevation - e, 0) * repArea;
  }
  const averageElevation = sum / valid.length;
  return {
    sampleCount: valid.length,
    averageElevation,
    volume: cutVolume - fillVolume,
    cutVolume,
    fillVolume,
    deltaElevation: averageElevation - baseElevation,
  };
}

export function computeGridSurfaceVolume(
  entities: readonly Entity[],
  cellArea: number,
  baseElevation: number,
): {
  sampleCount: number;
  averageElevation: number;
  volume: number;
  cutVolume: number;
  fillVolume: number;
} {
  const elevations = entities
    .map((entity) => getEntityElevation(entity))
    .filter((value): value is number => value !== null);
  if (elevations.length === 0) {
    return {
      sampleCount: 0,
      averageElevation: 0,
      volume: 0,
      cutVolume: 0,
      fillVolume: 0,
    };
  }
  let cutVolume = 0;
  let fillVolume = 0;
  let sum = 0;
  for (const e of elevations) {
    sum += e;
    cutVolume += Math.max(e - baseElevation, 0) * cellArea;
    fillVolume += Math.max(baseElevation - e, 0) * cellArea;
  }
  return {
    sampleCount: elevations.length,
    averageElevation: sum / elevations.length,
    volume: cutVolume - fillVolume,
    cutVolume,
    fillVolume,
  };
}
