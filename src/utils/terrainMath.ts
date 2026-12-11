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

export const POLYGON_AREA_LIMITS = Object.freeze({
  maxSelfIntersectingVertices: 512,
  maxSelfIntersectingIntersections: 4_096,
  maxScanlineSlabs: 4_096,
  maxPolygonBatchEntities: 200,
  maxIntersectionChecks: 1_000_000,
});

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

type PolygonAreaBudget = {
  selfIntersectingVertices: number;
  selfIntersectingIntersections: number;
  scanlineSlabs: number;
  intersectionChecks: number;
};

function createPolygonAreaBudget(): PolygonAreaBudget {
  return {
    selfIntersectingVertices: 0,
    selfIntersectingIntersections: 0,
    scanlineSlabs: 0,
    intersectionChecks: 0,
  };
}

function checkSelfIntersectingPolygon(points: readonly Point2D[], budget?: PolygonAreaBudget): boolean {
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
  let checkedPairs = budget ? budget.intersectionChecks : 0;
  for (let p = 0; p < n; p++) {
    const i = order[p];
    const iMaxX = maxX[i] + EPS;
    const iMinY = minY[i] - EPS, iMaxY = maxY[i] + EPS;
    const a = points[i], b = points[(i + 1) % n];
    for (let q = p + 1; q < n; q++) {
      const j = order[q];
      if (minX[j] > iMaxX) break; // SAP early exit!
      checkedPairs += 1;
      if (checkedPairs > POLYGON_AREA_LIMITS.maxIntersectionChecks) {
        if (budget) budget.intersectionChecks = checkedPairs;
        throw new Error(`Polygon intersection check exceeds maximum supported limit (${POLYGON_AREA_LIMITS.maxIntersectionChecks} candidate pairs).`);
      }
      if (maxY[j] < iMinY || minY[j] > iMaxY) continue;
      const diff = Math.abs(i - j);
      if (diff <= 1 || diff === n - 1) continue; // skip adjacent edges
      if (nonAdjacentSegmentsTouchOrCross(a, b, points[j], points[(j + 1) % n])) {
        if (budget) budget.intersectionChecks = checkedPairs;
        return true;
      }
    }
  }
  if (budget) budget.intersectionChecks = checkedPairs;
  return false;
}

/** O(N log N + K) Sweep-and-Prune self-intersection test (also catches figure-8 shared vertices). */
export function isSelfIntersectingPolygon(points: readonly Point2D[]): boolean {
  return checkSelfIntersectingPolygon(points);
}

export function isSelfIntersectingEntity(entity: Entity): boolean {
  if (entity.type === "polygon" || (entity.type === "polyline" && entity.closed)) {
    return isSelfIntersectingPolygon(pointsFromCoords(entity.coords));
  }
  return false;
}

/** Exact unsigned geometric area via vertical slab decomposition (even-odd fill rule). */
function scanlinePolygonArea(
  points: readonly Point2D[],
  budget: PolygonAreaBudget = createPolygonAreaBudget(),
): number {
  const n = points.length;
  if (n < 3) return 0;
  budget.selfIntersectingVertices += n;
  if (budget.selfIntersectingVertices > POLYGON_AREA_LIMITS.maxSelfIntersectingVertices) {
    throw new Error(
      `Self-intersecting polygon vertex count (${budget.selfIntersectingVertices}) exceeds maximum supported limit (${POLYGON_AREA_LIMITS.maxSelfIntersectingVertices}).`,
    );
  }
  const order = new Int32Array(n);
  const ax = new Float64Array(n);
  const ay = new Float64Array(n);
  const edgeDx = new Float64Array(n);
  const edgeDy = new Float64Array(n);
  const minX = new Float64Array(n);
  const maxX = new Float64Array(n);
  const minY = new Float64Array(n);
  const maxY = new Float64Array(n);
  const nonVertical = new Uint8Array(n);
  const xs: number[] = new Array<number>(n);

  for (let i = 0; i < n; i++) {
    order[i] = i;
    const a = points[i], b = points[(i + 1) % n];
    ax[i] = a.x; ay[i] = a.y;
    if (a.x <= b.x) { minX[i] = a.x; maxX[i] = b.x; } else { minX[i] = b.x; maxX[i] = a.x; }
    if (a.y <= b.y) { minY[i] = a.y; maxY[i] = b.y; } else { minY[i] = b.y; maxY[i] = a.y; }
    edgeDx[i] = b.x - a.x;
    edgeDy[i] = b.y - a.y;
    if (Math.abs(edgeDx[i]) > EPS) nonVertical[i] = 1;
    xs[i] = a.x;
  }

  // X-sorted Sweep-and-Prune for pairwise segment intersections
  order.sort((i, j) => minX[i] - minX[j]);
  let intersectionCount = budget.selfIntersectingIntersections;
  let checkedPairs = budget.intersectionChecks;
  for (let p = 0; p < n; p++) {
    const i = order[p];
    const iMaxX = maxX[i] + EPS;
    const iMinY = minY[i] - EPS, iMaxY = maxY[i] + EPS;
    const a = points[i], b = points[(i + 1) % n];
    for (let q = p + 1; q < n; q++) {
      const j = order[q];
      if (minX[j] > iMaxX) break; // SAP early exit
      checkedPairs += 1;
      if (checkedPairs > POLYGON_AREA_LIMITS.maxIntersectionChecks) {
        budget.intersectionChecks = checkedPairs;
        throw new Error(`Polygon intersection check exceeds maximum supported limit (${POLYGON_AREA_LIMITS.maxIntersectionChecks} candidate pairs).`);
      }
      if (maxY[j] < iMinY || minY[j] > iMaxY) continue;
      const diff = Math.abs(i - j);
      if (diff <= 1 || diff === n - 1) continue;
      const hit = segmentIntersectionPoint(a, b, points[j], points[(j + 1) % n]);
      if (hit) {
        intersectionCount++;
        if (intersectionCount > POLYGON_AREA_LIMITS.maxSelfIntersectingIntersections) {
          budget.selfIntersectingIntersections = intersectionCount;
          throw new Error(
            `Self-intersecting polygon intersection count exceeds maximum supported limit (${POLYGON_AREA_LIMITS.maxSelfIntersectingIntersections}).`,
          );
        }
        xs.push(hit.x);
      }
    }
  }
  budget.intersectionChecks = checkedPairs;
  budget.selfIntersectingIntersections = intersectionCount;

  xs.sort((a, b) => a - b);
  const uniqueXs: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    if (uniqueXs.length === 0 || x - uniqueXs[uniqueXs.length - 1] > EPS) uniqueXs.push(x);
  }
  const slabCount = Math.max(0, uniqueXs.length - 1);
  budget.scanlineSlabs += slabCount;
  if (budget.scanlineSlabs > POLYGON_AREA_LIMITS.maxScanlineSlabs) {
    throw new Error(
      `Self-intersecting polygon slab count (${budget.scanlineSlabs}) exceeds maximum supported limit (${POLYGON_AREA_LIMITS.maxScanlineSlabs}).`,
    );
  }

  // Active-edge sweep over X-sorted edges
  const active = new Int32Array(n);
  let activeLen = 0;
  let edgeCursor = 0;
  const ys = new Float64Array(n);
  let area = 0;

  for (let s = 0; s + 1 < uniqueXs.length; s++) {
    const dx = uniqueXs[s + 1] - uniqueXs[s];
    if (dx <= EPS) continue;
    const xm = (uniqueXs[s] + uniqueXs[s + 1]) * 0.5;

    while (edgeCursor < n) {
      const e = order[edgeCursor];
      if (minX[e] >= xm) break;
      edgeCursor++;
      if (nonVertical[e] && maxX[e] > xm) {
        active[activeLen++] = e;
      }
    }

    let writeIdx = 0;
    let ysLen = 0;
    for (let k = 0; k < activeLen; k++) {
      const e = active[k];
      if (maxX[e] <= xm) continue;
      active[writeIdx++] = e;
      ys[ysLen++] = ay[e] + ((xm - ax[e]) / edgeDx[e]) * edgeDy[e];
    }
    activeLen = writeIdx;

    if (ysLen < 2) continue;
    if (ysLen <= 32) {
      for (let i = 1; i < ysLen; i++) {
        const v = ys[i];
        let j = i - 1;
        while (j >= 0 && ys[j] > v) {
          ys[j + 1] = ys[j];
          j--;
        }
        ys[j + 1] = v;
      }
    } else {
      ys.subarray(0, ysLen).sort();
    }
    for (let k = 0; k + 1 < ysLen; k += 2) {
      area += (ys[k + 1] - ys[k]) * dx;
    }
  }
  return area;
}

function planarArea(
  points: readonly Point2D[],
  selfIntersecting?: boolean,
  budget: PolygonAreaBudget = createPolygonAreaBudget(),
): number {
  if (points.length < 3) return 0;
  const isSelf = selfIntersecting ?? checkSelfIntersectingPolygon(points, budget);
  return isSelf ? scanlinePolygonArea(points, budget) : shoelaceArea(points);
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

export function measureEntityPlanarArea(
  entity: Entity,
  options?: { selfIntersecting?: boolean },
): { area: number; selfIntersecting: boolean } {
  if (entity.type === "circle") return { area: Math.PI * entity.coords[2] ** 2, selfIntersecting: false };
  if (entity.type === "rectangle") return { area: Math.abs(entity.coords[2] * entity.coords[3]), selfIntersecting: false };
  if (entity.type !== "polygon" && !(entity.type === "polyline" && entity.closed)) {
    return { area: 0, selfIntersecting: false };
  }
  const budget = createPolygonAreaBudget();
  const points = pointsFromCoords(entity.coords);
  const selfIntersecting = options?.selfIntersecting ?? checkSelfIntersectingPolygon(points, budget);
  const outer = planarArea(points, selfIntersecting, budget);
  let holes = 0;
  for (const ring of getPolygonHoleRings(entity)) {
    holes += planarArea(ring, undefined, budget);
  }
  return { area: Math.max(0, outer - holes), selfIntersecting };
}

export function getEntityPlanarArea(entity: Entity, options?: { selfIntersecting?: boolean }): number {
  return measureEntityPlanarArea(entity, options).area;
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

const PROFILE_TREE_MIN_SEGMENTS = 16;
const PROFILE_TREE_LEAF_SIZE = 4;
const BOUND_PAD_FACTOR = 1 + 1e-12;

type ProfileSegmentTree = {
  segIndices: Int32Array;
  nodeMinX: Float64Array;
  nodeMaxX: Float64Array;
  nodeMinY: Float64Array;
  nodeMaxY: Float64Array;
  nodeLeft: Int32Array;
  nodeRight: Int32Array;
};

function nthElement(
  indices: Int32Array,
  keys: Float64Array,
  start: number,
  end: number,
  target: number,
): void {
  let lo = start;
  let hi = end - 1;
  while (lo < hi) {
    const pivot = keys[indices[(lo + hi) >>> 1]];
    let lt = lo;
    let i = lo;
    let gt = hi;
    while (i <= gt) {
      const v = keys[indices[i]];
      if (v < pivot) {
        const tmp = indices[lt];
        indices[lt] = indices[i];
        indices[i] = tmp;
        lt++;
        i++;
      } else if (v > pivot) {
        const tmp = indices[i];
        indices[i] = indices[gt];
        indices[gt] = tmp;
        gt--;
      } else {
        i++;
      }
    }
    if (target < lt) hi = lt - 1;
    else if (target > gt) lo = gt + 1;
    else return;
  }
}

function buildProfileSegmentTree(
  segCount: number,
  segMinX: Float64Array,
  segMaxX: Float64Array,
  segMinY: Float64Array,
  segMaxY: Float64Array,
): ProfileSegmentTree {
  const segIndices = new Int32Array(segCount);
  const centX = new Float64Array(segCount);
  const centY = new Float64Array(segCount);
  for (let i = 0; i < segCount; i++) {
    segIndices[i] = i;
    centX[i] = segMinX[i] + segMaxX[i];
    centY[i] = segMinY[i] + segMaxY[i];
  }

  const maxNodes = segCount * 2;
  const nodeMinX = new Float64Array(maxNodes);
  const nodeMaxX = new Float64Array(maxNodes);
  const nodeMinY = new Float64Array(maxNodes);
  const nodeMaxY = new Float64Array(maxNodes);
  const nodeLeft = new Int32Array(maxNodes);
  const nodeRight = new Int32Array(maxNodes);

  let nextNode = 0;
  function buildNode(start: number, end: number): number {
    const node = nextNode++;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let cMinX = Infinity;
    let cMaxX = -Infinity;
    let cMinY = Infinity;
    let cMaxY = -Infinity;

    for (let k = start; k < end; k++) {
      const idx = segIndices[k];
      const sMinX = segMinX[idx], sMaxX = segMaxX[idx];
      const sMinY = segMinY[idx], sMaxY = segMaxY[idx];
      if (sMinX < minX) minX = sMinX;
      if (sMaxX > maxX) maxX = sMaxX;
      if (sMinY < minY) minY = sMinY;
      if (sMaxY > maxY) maxY = sMaxY;
      const cx = centX[idx], cy = centY[idx];
      if (cx < cMinX) cMinX = cx;
      if (cx > cMaxX) cMaxX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cy > cMaxY) cMaxY = cy;
    }

    nodeMinX[node] = minX;
    nodeMaxX[node] = maxX;
    nodeMinY[node] = minY;
    nodeMaxY[node] = maxY;

    if (end - start <= PROFILE_TREE_LEAF_SIZE) {
      nodeLeft[node] = -(start + 1);
      nodeRight[node] = end;
      return node;
    }

    const mid = (start + end) >>> 1;
    const keys = cMaxX - cMinX >= cMaxY - cMinY ? centX : centY;
    nthElement(segIndices, keys, start, end, mid);

    nodeLeft[node] = buildNode(start, mid);
    nodeRight[node] = buildNode(mid, end);
    return node;
  }

  buildNode(0, segCount);
  return { segIndices, nodeMinX, nodeMaxX, nodeMinY, nodeMaxY, nodeLeft, nodeRight };
}

export function sampleProfileFromPoints(
  profile: Entity2D,
  entities: readonly Entity[],
  maxOffset = Infinity,
): SampledProfilePoint[] {
  const pts = getEntityLineworkPoints(profile);
  const segCount = pts.length - 1;
  if (segCount <= 0 || maxOffset < 0 || Number.isNaN(maxOffset)) {
    return [];
  }

  const ax = new Float64Array(segCount);
  const ay = new Float64Array(segCount);
  const dx = new Float64Array(segCount);
  const dy = new Float64Array(segCount);
  const lenSq = new Float64Array(segCount);
  const segLen = new Float64Array(segCount);
  const segCum = new Float64Array(segCount);
  const segMinX = new Float64Array(segCount);
  const segMaxX = new Float64Array(segCount);
  const segMinY = new Float64Array(segCount);
  const segMaxY = new Float64Array(segCount);

  let profMinX = Infinity;
  let profMaxX = -Infinity;
  let profMinY = Infinity;
  let profMaxY = -Infinity;
  let cum = 0;

  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const sdx = b.x - a.x;
    const sdy = b.y - a.y;
    const sLenSq = sdx * sdx + sdy * sdy;
    const sLen = Math.hypot(sdx, sdy);

    ax[i] = a.x;
    ay[i] = a.y;
    dx[i] = sdx;
    dy[i] = sdy;
    lenSq[i] = sLenSq;
    segLen[i] = sLen;
    segCum[i] = cum;
    cum += sLen;

    const minX = a.x <= b.x ? a.x : b.x;
    const maxX = a.x <= b.x ? b.x : a.x;
    const minY = a.y <= b.y ? a.y : b.y;
    const maxY = a.y <= b.y ? b.y : a.y;
    segMinX[i] = minX;
    segMaxX[i] = maxX;
    segMinY[i] = minY;
    segMaxY[i] = maxY;

    if (minX < profMinX) profMinX = minX;
    if (maxX > profMaxX) profMaxX = maxX;
    if (minY < profMinY) profMinY = minY;
    if (maxY > profMaxY) profMaxY = maxY;
  }

  const hasFiniteMax = Number.isFinite(maxOffset);
  const maxOffsetPad = hasFiniteMax ? maxOffset * BOUND_PAD_FACTOR : Infinity;
  const boundMinX = hasFiniteMax ? profMinX - maxOffsetPad : -Infinity;
  const boundMaxX = hasFiniteMax ? profMaxX + maxOffsetPad : Infinity;
  const boundMinY = hasFiniteMax ? profMinY - maxOffsetPad : -Infinity;
  const boundMaxY = hasFiniteMax ? profMaxY + maxOffsetPad : Infinity;

  let initDistSq = Infinity;
  if (hasFiniteMax) {
    const rawMaxDistSq = maxOffset * maxOffset;
    if (Number.isFinite(rawMaxDistSq)) {
      initDistSq = rawMaxDistSq * BOUND_PAD_FACTOR;
    }
  }

  const tree =
    segCount > PROFILE_TREE_MIN_SEGMENTS
      ? buildProfileSegmentTree(segCount, segMinX, segMaxX, segMinY, segMaxY)
      : null;
  const stack = tree ? new Int32Array(64) : null;
  const stackDist = tree ? new Float64Array(64) : null;

  const samples: SampledProfilePoint[] = [];
  for (let eIdx = 0; eIdx < entities.length; eIdx++) {
    const entity = entities[eIdx];
    if (!is2dEntity(entity) || entity.type !== "point") continue;
    const elevation = getEntityElevation(entity);
    if (elevation === null) continue;
    const px = entity.coords[0];
    const py = entity.coords[1];
    if (hasFiniteMax && (px < boundMinX || px > boundMaxX || py < boundMinY || py > boundMaxY)) {
      continue;
    }

    let bestDistSq = initDistSq;
    let bestSegIdx = segCount;
    let bestT = 0;

    if (tree && stack && stackDist) {
      const { segIndices, nodeMinX, nodeMaxX, nodeMinY, nodeMaxY, nodeLeft, nodeRight } = tree;
      let sp = 1;
      stack[0] = 0;
      stackDist[0] = 0;

      while (sp > 0) {
        sp--;
        if (stackDist[sp] > bestDistSq) continue;
        const node = stack[sp];
        const left = nodeLeft[node];
        if (left < 0) {
          const start = -left - 1;
          const end = nodeRight[node];
          for (let k = start; k < end; k++) {
            const segIdx = segIndices[k];
            const sAx = ax[segIdx];
            const sAy = ay[segIdx];
            const sDx = dx[segIdx];
            const sDy = dy[segIdx];
            const sLenSq = lenSq[segIdx];
            let t = 0;
            if (sLenSq !== 0) {
              t = ((px - sAx) * sDx + (py - sAy) * sDy) / sLenSq;
              if (t < 0) t = 0;
              else if (t > 1) t = 1;
            }
            const rx = px - (sAx + t * sDx);
            const ry = py - (sAy + t * sDy);
            const dSq = rx * rx + ry * ry;
            if (dSq < bestDistSq || (dSq === bestDistSq && segIdx < bestSegIdx)) {
              bestDistSq = dSq;
              bestSegIdx = segIdx;
              bestT = t;
            }
          }
        } else {
          const right = nodeRight[node];
          const ldx = px < nodeMinX[left] ? nodeMinX[left] - px : px > nodeMaxX[left] ? px - nodeMaxX[left] : 0;
          const ldy = py < nodeMinY[left] ? nodeMinY[left] - py : py > nodeMaxY[left] ? py - nodeMaxY[left] : 0;
          const lDistSq = ldx * ldx + ldy * ldy;

          const rdx = px < nodeMinX[right] ? nodeMinX[right] - px : px > nodeMaxX[right] ? px - nodeMaxX[right] : 0;
          const rdy = py < nodeMinY[right] ? nodeMinY[right] - py : py > nodeMaxY[right] ? py - nodeMaxY[right] : 0;
          const rDistSq = rdx * rdx + rdy * rdy;

          if (lDistSq <= rDistSq) {
            if (rDistSq <= bestDistSq) {
              stack[sp] = right;
              stackDist[sp] = rDistSq;
              sp++;
            }
            if (lDistSq <= bestDistSq) {
              stack[sp] = left;
              stackDist[sp] = lDistSq;
              sp++;
            }
          } else {
            if (lDistSq <= bestDistSq) {
              stack[sp] = left;
              stackDist[sp] = lDistSq;
              sp++;
            }
            if (rDistSq <= bestDistSq) {
              stack[sp] = right;
              stackDist[sp] = rDistSq;
              sp++;
            }
          }
        }
      }
    } else {
      for (let segIdx = 0; segIdx < segCount; segIdx++) {
        const sAx = ax[segIdx];
        const sAy = ay[segIdx];
        const sDx = dx[segIdx];
        const sDy = dy[segIdx];
        const sLenSq = lenSq[segIdx];
        let t = 0;
        if (sLenSq !== 0) {
          t = ((px - sAx) * sDx + (py - sAy) * sDy) / sLenSq;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
        }
        const rx = px - (sAx + t * sDx);
        const ry = py - (sAy + t * sDy);
        const dSq = rx * rx + ry * ry;
        if (dSq < bestDistSq || (dSq === bestDistSq && segIdx < bestSegIdx)) {
          bestDistSq = dSq;
          bestSegIdx = segIdx;
          bestT = t;
        }
      }
    }

    if (bestSegIdx < segCount) {
      const qx = ax[bestSegIdx] + bestT * dx[bestSegIdx];
      const qy = ay[bestSegIdx] + bestT * dy[bestSegIdx];
      const bestOffset = Math.hypot(px - qx, py - qy);
      if (bestOffset <= maxOffset) {
        const bestStation = segCum[bestSegIdx] + bestT * segLen[bestSegIdx];
        samples.push({
          entityId: entity.id,
          station: bestStation,
          offset: bestOffset,
          elevation,
          x: px,
          y: py,
        });
      }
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

const RING_YBAND_THRESHOLD = 32;
const RING_YBAND_MAX_REFS_PER_EDGE = 16;

type FlatRing = {
  xs: Float64Array;
  ys: Float64Array;
  edgeCount: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  bandCount: number;
  bandMinY: number;
  invBandH: number;
  bandOffsets: Int32Array | null;
  bandEdges: Int32Array | null;
};

function toFlatRing(coords: readonly number[]): FlatRing {
  const n = coords.length >>> 1;
  const xs = new Float64Array(n + 1);
  const ys = new Float64Array(n + 1);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = coords[i * 2], y = coords[i * 2 + 1];
    xs[i + 1] = x; ys[i + 1] = y;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (n > 0) {
    xs[0] = xs[n];
    ys[0] = ys[n];
  }

  let bandCount = 0;
  let bandMinY = 0;
  let invBandH = 0;
  let bandOffsets: Int32Array | null = null;
  let bandEdges: Int32Array | null = null;

  if (n >= RING_YBAND_THRESHOLD && maxY > minY) {
    bandCount = Math.min(Math.max(16, n >>> 1), 512);
    bandMinY = minY - EPS;
    const spanY = (maxY - minY) + 2 * EPS;
    invBandH = bandCount / spanY;
    const maxBand = bandCount - 1;
    const edgeB0 = new Int32Array(n);
    const edgeB1 = new Int32Array(n);
    let total = 0;
    const maxReferences = n * RING_YBAND_MAX_REFS_PER_EDGE;

    for (let e = 0; e < n; e++) {
      const ax = xs[e + 1], ay = ys[e + 1], bx = xs[e], by = ys[e];
      const dx = bx - ax, dy = by - ay;
      const lengthSq = dx * dx + dy * dy;
      // The boundary test allows both cross- and dot-product error, even past an endpoint.
      const padding = lengthSq > 0
        ? Math.max(EPS, EPS * (Math.abs(dx) + Math.abs(dy)) / lengthSq)
        : Infinity;
      const eyMin = Math.min(ay, by) - padding;
      const eyMax = Math.max(ay, by) + padding;
      let b0 = Math.floor((eyMin - bandMinY) * invBandH);
      let b1 = Math.floor((eyMax - bandMinY) * invBandH);
      if (b0 < 0) b0 = 0; else if (b0 > maxBand) b0 = maxBand;
      if (b1 < 0) b1 = 0; else if (b1 > maxBand) b1 = maxBand;
      edgeB0[e] = b0;
      edgeB1[e] = b1;
      total += b1 - b0 + 1;
      if (total > maxReferences) break;
    }

    if (total <= maxReferences) {
      bandOffsets = new Int32Array(bandCount + 1);
      for (let e = 0; e < n; e++) {
        for (let b = edgeB0[e]; b <= edgeB1[e]; b++) bandOffsets[b + 1]++;
      }
      for (let b = 0; b < bandCount; b++) bandOffsets[b + 1] += bandOffsets[b];

      bandEdges = new Int32Array(total);
      const cursor = bandOffsets.slice(0, bandCount);
      for (let e = 0; e < n; e++) {
        for (let b = edgeB0[e]; b <= edgeB1[e]; b++) bandEdges[cursor[b]++] = e;
      }
    }
  }

  return {
    xs, ys, edgeCount: n, minX, minY, maxX, maxY,
    bandCount, bandMinY, invBandH, bandOffsets, bandEdges,
  };
}

function pointInFlatRing(px: number, py: number, ring: FlatRing, includeBoundary: boolean): boolean {
  if (px < ring.minX - EPS || px > ring.maxX + EPS || py < ring.minY - EPS || py > ring.maxY + EPS) {
    return false;
  }
  const { xs, ys, bandOffsets, bandEdges } = ring;
  let inside = false;
  if (bandOffsets !== null && bandEdges !== null) {
    let b = Math.floor((py - ring.bandMinY) * ring.invBandH);
    if (b < 0) b = 0;
    else if (b >= ring.bandCount) b = ring.bandCount - 1;
    const start = bandOffsets[b];
    const end = bandOffsets[b + 1];
    for (let k = start; k < end; k++) {
      const e = bandEdges[k];
      const ax = xs[e + 1], ay = ys[e + 1], bx = xs[e], by = ys[e];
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

  const n = ring.edgeCount;
  for (let e = 0; e < n; e++) {
    const ax = xs[e + 1], ay = ys[e + 1], bx = xs[e], by = ys[e];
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
