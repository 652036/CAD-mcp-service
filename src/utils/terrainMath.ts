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
const EPS = 1e-9;

function shoelaceArea(points: readonly Point2D[]): number {
  const n = points.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum * 0.5);
}

const orient = (a: Point2D, b: Point2D, c: Point2D): number =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

function segmentIntersectionPoint(a: Point2D, b: Point2D, c: Point2D, d: Point2D): Point2D | null {
  const denom = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
  if (Math.abs(denom) <= EPS) return null;
  const t = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / denom;
  const u = ((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) / denom;
  if (t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS) {
    return { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
  }
  return null;
}

function pointOnSeg(p: Point2D, a: Point2D, b: Point2D): boolean {
  if (Math.abs((p.y - a.y) * (b.x - a.x) - (p.x - a.x) * (b.y - a.y)) > EPS) return false;
  const dot = (p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y);
  if (dot < -EPS) return false;
  const lenSq = (b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y);
  return dot <= lenSq + EPS;
}

function nonAdjacentSegmentsTouchOrCross(a: Point2D, b: Point2D, c: Point2D, d: Point2D): boolean {
  const o1 = orient(a, b, c), o2 = orient(a, b, d);
  const o3 = orient(c, d, a), o4 = orient(c, d, b);
  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
      ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) {
    return true;
  }
  // INV-26: Also catch vertex-touching figure-8 / T-junction / collinear overlap
  return (
    (Math.abs(o1) <= EPS && pointOnSeg(c, a, b)) ||
    (Math.abs(o2) <= EPS && pointOnSeg(d, a, b)) ||
    (Math.abs(o3) <= EPS && pointOnSeg(a, c, d)) ||
    (Math.abs(o4) <= EPS && pointOnSeg(b, c, d))
  );
}

/** O(N log N + K) Sweep-and-Prune self-intersection test (also catches figure-8 shared vertices). */
export function isSelfIntersectingPolygon(points: readonly Point2D[]): boolean {
  const n = points.length;
  if (n < 4) return false;
  // Build X-sorted edge intervals for Sweep-and-Prune
  const order = new Int32Array(n);
  const minX = new Float64Array(n);
  const maxX = new Float64Array(n);
  const minY = new Float64Array(n);
  const maxY = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    order[i] = i;
    const a = points[i], b = points[(i + 1) % n];
    if (a.x <= b.x) { minX[i] = a.x; maxX[i] = b.x; } else { minX[i] = b.x; maxX[i] = a.x; }
    if (a.y <= b.y) { minY[i] = a.y; maxY[i] = b.y; } else { minY[i] = b.y; maxY[i] = a.y; }
  }
  order.sort((i, j) => minX[i] - minX[j]);
  for (let p = 0; p < n; p++) {
    const i = order[p];
    const iMaxX = maxX[i] + EPS;
    const iMinY = minY[i] - EPS, iMaxY = maxY[i] + EPS;
    const a = points[i], b = points[(i + 1) % n];
    for (let q = p + 1; q < n; q++) {
      const j = order[q];
      if (minX[j] > iMaxX) break; // SAP early exit!
      if (maxY[j] < iMinY || minY[j] > iMaxY) continue;
      const diff = Math.abs(i - j);
      if (diff <= 1 || diff === n - 1) continue; // skip adjacent edges
      if (nonAdjacentSegmentsTouchOrCross(a, b, points[j], points[(j + 1) % n])) {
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

/** Exact unsigned geometric area via vertical slab decomposition (even-odd fill rule). */
function scanlinePolygonArea(points: readonly Point2D[]): number {
  const n = points.length;
  if (n < 3) return 0;
  const edges: Array<[Point2D, Point2D]> = [];
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n];
    edges.push([a, b]);
    xs.push(a.x);
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const hit = segmentIntersectionPoint(edges[i][0], edges[i][1], edges[j][0], edges[j][1]);
      if (hit) xs.push(hit.x);
    }
  }
  xs.sort((a, b) => a - b);
  const uniqueXs: number[] = [];
  for (const x of xs) {
    if (uniqueXs.length === 0 || x - uniqueXs[uniqueXs.length - 1] > EPS) uniqueXs.push(x);
  }
  let area = 0;
  for (let i = 0; i + 1 < uniqueXs.length; i++) {
    const dx = uniqueXs[i + 1] - uniqueXs[i];
    if (dx <= EPS) continue;
    const xm = (uniqueXs[i] + uniqueXs[i + 1]) * 0.5;
    const ys: number[] = [];
    for (const [a, b] of edges) {
      if (Math.abs(b.x - a.x) <= EPS) continue;
      if (xm > Math.min(a.x, b.x) && xm < Math.max(a.x, b.x)) {
        ys.push(a.y + ((xm - a.x) / (b.x - a.x)) * (b.y - a.y));
      }
    }
    ys.sort((a, b) => a - b);
    for (let k = 0; k + 1 < ys.length; k += 2) area += (ys[k + 1] - ys[k]) * dx;
  }
  return area;
}

function planarArea(points: readonly Point2D[]): number {
  if (points.length < 3) return 0;
  return isSelfIntersectingPolygon(points) ? scanlinePolygonArea(points) : shoelaceArea(points);
}

function getPolygonHoleRings(entity: Entity): Point2D[][] {
  if (entity.type !== "polygon" || !Array.isArray(entity.properties?.holes)) return [];
  const rings: Point2D[][] = [];
  for (const hole of entity.properties.holes as unknown[]) {
    if (Array.isArray(hole) && hole.length >= 6) {
      const pts = pointsFromCoords(hole as number[]);
      if (pts.length >= 3) rings.push(pts);
    }
  }
  return rings;
}

export function getEntityPlanarArea(entity: Entity): number {
  if (entity.type === "circle") return Math.PI * entity.coords[2] ** 2;
  if (entity.type === "rectangle") return Math.abs(entity.coords[2] * entity.coords[3]);
  if (entity.type === "polygon") {
    const outer = planarArea(pointsFromCoords(entity.coords));
    const holes = getPolygonHoleRings(entity).reduce((s, r) => s + planarArea(r), 0);
    return Math.max(0, outer - holes);
  }
  if (entity.type === "polyline" && entity.closed) return planarArea(pointsFromCoords(entity.coords));
  return 0;
}

export function getEntityLineworkPoints(entity: Entity2D): Point2D[] {
  switch (entity.type) {
    case "line":
      return [{ x: entity.coords[0], y: entity.coords[1] }, { x: entity.coords[2], y: entity.coords[3] }];
    case "polyline":
    case "polygon":
      return pointsFromCoords(entity.coords);
    case "rectangle": {
      const [x, y, w, h] = entity.coords;
      return [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
    }
    default:
      throw new Error(`Entity does not define linework points: ${entity.type}`);
  }
}

export function getEntityElevation(entity: Entity): number | null {
  const v = entity.properties?.elevation;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function getProfileLength(entity: Entity2D): number {
  const pts = getEntityLineworkPoints(entity);
  if (pts.length < 2) return 0;
  let sum = 0;
  for (let i = 1; i < pts.length; i++) sum += distance(pts[i - 1], pts[i]);
  const isClosed =
    entity.type === "polygon" || entity.type === "rectangle" || (entity.type === "polyline" && Boolean(entity.closed));
  if (isClosed && pts.length >= 3) {
    const first = pts[0], last = pts[pts.length - 1];
    if (first.x !== last.x || first.y !== last.y) sum += distance(last, first);
  }
  return sum;
}

export function sampleProfileFromPoints(
  profile: Entity2D,
  entities: readonly Entity[],
  maxOffset = Infinity,
): SampledProfilePoint[] {
  const pts = getEntityLineworkPoints(profile);
  const segLen: number[] = [];
  const segCum: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    const d = distance(pts[i - 1], pts[i]);
    segLen.push(d);
    segCum.push(segCum[i - 1] + d);
  }
  const samples: SampledProfilePoint[] = [];
  for (const entity of entities) {
    if (!is2dEntity(entity) || entity.type !== "point") continue;
    const elevation = getEntityElevation(entity);
    if (elevation === null) continue;
    const px = entity.coords[0], py = entity.coords[1];
    let bestOffset = Infinity, bestStation = 0;
    for (let i = 0; i < segLen.length; i++) {
      const a = pts[i], b = pts[i + 1];
      const dx = b.x - a.x, dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
      const qx = a.x + t * dx, qy = a.y + t * dy;
      const off = Math.hypot(px - qx, py - qy);
      if (off < bestOffset) {
        bestOffset = off;
        bestStation = segCum[i] + t * segLen[i];
      }
    }
    if (bestOffset <= maxOffset) {
      samples.push({ entityId: entity.id, station: bestStation, offset: bestOffset, elevation, x: px, y: py });
    }
  }
  return samples.sort((a, b) => a.station - b.station);
}

export function computeSectionArea(
  samples: readonly SampledProfilePoint[],
  baselineElevation: number,
): { area: number; totalArea: number; cutArea: number; fillArea: number; signedArea: number } {
  if (samples.length < 2) return { area: 0, totalArea: 0, cutArea: 0, fillArea: 0, signedArea: 0 };
  let signedArea = 0, cutArea = 0, fillArea = 0;
  for (let i = 1; i < samples.length; i++) {
    const dx = samples[i].station - samples[i - 1].station;
    if (dx <= 0) continue;
    const h1 = samples[i - 1].elevation - baselineElevation;
    const h2 = samples[i].elevation - baselineElevation;
    signedArea += ((h1 + h2) * 0.5) * dx;
    if ((h1 > 0 && h2 < 0) || (h1 < 0 && h2 > 0)) {
      const t = Math.abs(h1) / (Math.abs(h1) + Math.abs(h2));
      if (h1 > 0) {
        cutArea += 0.5 * h1 * dx * t;
        fillArea += 0.5 * Math.abs(h2) * dx * (1 - t);
      } else {
        fillArea += 0.5 * Math.abs(h1) * dx * t;
        cutArea += 0.5 * h2 * dx * (1 - t);
      }
    } else if (h1 >= 0 && h2 >= 0) {
      cutArea += ((h1 + h2) * 0.5) * dx;
    } else {
      fillArea += ((Math.abs(h1) + Math.abs(h2)) * 0.5) * dx;
    }
  }
  const totalArea = cutArea + fillArea;
  return { area: totalArea, totalArea, cutArea, fillArea, signedArea };
}

type FlatRing = {
  xs: Float64Array;
  ys: Float64Array;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
};

function toFlatRing(coords: readonly number[]): FlatRing {
  const n = coords.length >>> 1;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = coords[i * 2], y = coords[i * 2 + 1];
    xs[i] = x; ys[i] = y;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return { xs, ys, minX, minY, maxX, maxY };
}

function pointInFlatRing(px: number, py: number, ring: FlatRing, includeBoundary: boolean): boolean {
  if (px < ring.minX - EPS || px > ring.maxX + EPS || py < ring.minY - EPS || py > ring.maxY + EPS) {
    return false;
  }
  const { xs, ys } = ring;
  const n = xs.length;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = xs[i], ay = ys[i], bx = xs[j], by = ys[j];
    const dx = bx - ax, dy = by - ay;
    const cross = (py - ay) * dx - (px - ax) * dy;
    if (Math.abs(cross) <= EPS) {
      const dot = (px - ax) * dx + (py - ay) * dy;
      if (dot >= -EPS && dot <= dx * dx + dy * dy + EPS) return includeBoundary;
    }
    if ((ay > py) !== (by > py) && px < (dx * (py - ay)) / dy + ax) {
      inside = !inside;
    }
  }
  return inside;
}

function compilePolygonTester(polygon: Entity2D): (px: number, py: number) => boolean {
  if (polygon.type === "circle") {
    const [cx, cy, r] = polygon.coords;
    const r2 = r * r + EPS;
    return (px, py) => (px - cx) ** 2 + (py - cy) ** 2 <= r2;
  }
  if (polygon.type === "rectangle") {
    const [rx, ry, rw, rh] = polygon.coords;
    const minX = Math.min(rx, rx + rw) - EPS, maxX = Math.max(rx, rx + rw) + EPS;
    const minY = Math.min(ry, ry + rh) - EPS, maxY = Math.max(ry, ry + rh) + EPS;
    return (px, py) => px >= minX && px <= maxX && py >= minY && py <= maxY;
  }
  const outer = toFlatRing(
    polygon.type === "polygon" || polygon.type === "polyline"
      ? polygon.coords
      : getEntityLineworkPoints(polygon).flatMap((p) => [p.x, p.y]),
  );
  const rawHoles = polygon.type === "polygon" && Array.isArray(polygon.properties?.holes)
    ? (polygon.properties.holes as unknown[])
    : [];
  const holes: FlatRing[] = [];
  for (const h of rawHoles) {
    if (Array.isArray(h) && h.length >= 6) holes.push(toFlatRing(h as number[]));
  }
  if (holes.length === 0) return (px, py) => pointInFlatRing(px, py, outer, true);
  return (px, py) => {
    if (!pointInFlatRing(px, py, outer, true)) return false;
    for (let i = 0; i < holes.length; i++) {
      if (pointInFlatRing(px, py, holes[i], false)) return false;
    }
    return true;
  };
}

export function pointInPolygon(point: Point2D, polygon: Entity2D): boolean {
  return compilePolygonTester(polygon)(point.x, point.y);
}

export function computeAverageElevation(entities: readonly Entity[]): { average: number; count: number } {
  let sum = 0, count = 0;
  for (const e of entities) {
    const z = getEntityElevation(e);
    if (z !== null) { sum += z; count++; }
  }
  return { average: count > 0 ? sum / count : 0, count };
}

/** Compiles polygon + holes + AABB once outside loop (~50x faster on large point sets). */
export function selectEntitiesInsidePolygon(polygon: Entity2D, entities: readonly Entity[]): Entity[] {
  const test = compilePolygonTester(polygon);
  const out: Entity[] = [];
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (e.type === "point" && test(e.coords[0], e.coords[1])) out.push(e);
  }
  return out;
}

export function computeCutFillVolumeFromArea(area: number, averageElevation: number, baseElevation: number) {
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
) {
  let count = 0, sum = 0, cutSum = 0, fillSum = 0;
  for (let i = 0; i < elevations.length; i++) {
    const e = elevations[i];
    if (!Number.isFinite(e)) continue;
    count++;
    sum += e;
    const d = e - baseElevation;
    if (d > 0) cutSum += d;
    else fillSum -= d;
  }
  if (count === 0) {
    return { sampleCount: 0, averageElevation: 0, volume: 0, cutVolume: 0, fillVolume: 0, deltaElevation: 0 };
  }
  const repArea = area / count;
  const cutVolume = cutSum * repArea;
  const fillVolume = fillSum * repArea;
  const averageElevation = sum / count;
  return {
    sampleCount: count,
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
) {
  let count = 0, sum = 0, cutSum = 0, fillSum = 0;
  for (let i = 0; i < entities.length; i++) {
    const e = getEntityElevation(entities[i]);
    if (e === null) continue;
    count++;
    sum += e;
    const d = e - baseElevation;
    if (d > 0) cutSum += d;
    else fillSum -= d;
  }
  if (count === 0) return { sampleCount: 0, averageElevation: 0, volume: 0, cutVolume: 0, fillVolume: 0 };
  const cutVolume = cutSum * cellArea;
  const fillVolume = fillSum * cellArea;
  return {
    sampleCount: count,
    averageElevation: sum / count,
    volume: cutVolume - fillVolume,
    cutVolume,
    fillVolume,
  };
}
