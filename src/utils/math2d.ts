export interface Point2D { x: number; y: number; }
export interface Line2D { a: Point2D; b: Point2D; }

const EPSILON = 1e-9;
const TWO_PI = Math.PI * 2;

export const point = (x: number, y: number): Point2D => ({ x, y });
export const add = (a: Point2D, b: Point2D): Point2D => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Point2D, b: Point2D): Point2D => ({ x: a.x - b.x, y: a.y - b.y });
export const scale = (a: Point2D, factor: number): Point2D => ({ x: a.x * factor, y: a.y * factor });
export const dot = (a: Point2D, b: Point2D): number => a.x * b.x + a.y * b.y;
export const cross = (a: Point2D, b: Point2D): number => a.x * b.y - a.y * b.x;
export const length = (v: Point2D): number => Math.hypot(v.x, v.y);
export const distance = (a: Point2D, b: Point2D): number => Math.hypot(a.x - b.x, a.y - b.y);
export const leftNormal = (u: Point2D): Point2D => ({ x: -u.y, y: u.x });
export const translatePoint = (p: Point2D, dx: number, dy: number): Point2D => ({ x: p.x + dx, y: p.y + dy });
export const approxEqual = (a: number, b: number, epsilon = 1e-6): boolean => Math.abs(a - b) <= epsilon;

export function pointsFromCoords(coords: readonly number[]): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i + 1 < coords.length; i += 2) pts.push({ x: coords[i], y: coords[i + 1] });
  return pts;
}

export function coordsFromPoints(points: readonly Point2D[]): number[] {
  const coords: number[] = [];
  for (const p of points) coords.push(p.x, p.y);
  return coords;
}

export function normalize(v: Point2D): Point2D {
  const len = length(v);
  if (len <= EPSILON) throw new Error("Cannot normalize a zero-length vector");
  return { x: v.x / len, y: v.y / len };
}

export function rotatePointAround(p: Point2D, center: Point2D, angle: number): Point2D {
  const [tx, ty] = [p.x - center.x, p.y - center.y];
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  return { x: center.x + tx * c - ty * s, y: center.y + tx * s + ty * c };
}

export function mirrorPointAcrossLine(p: Point2D, axisStart: Point2D, axisEnd: Point2D): Point2D {
  const unit = normalize(sub(axisEnd, axisStart));
  const proj = add(axisStart, scale(unit, dot(sub(p, axisStart), unit)));
  return { x: proj.x * 2 - p.x, y: proj.y * 2 - p.y };
}

export function signedPolygonArea(points: readonly Point2D[]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

export function segmentIntersection(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): { point: Point2D; t: number; u: number } | null {
  const [r, s] = [sub(a2, a1), sub(b2, b1)];
  const rxs = cross(r, s);
  if (Math.abs(rxs) <= EPSILON) return null;
  const qp = sub(b1, a1);
  const t = cross(qp, s) / rxs;
  return { point: add(a1, scale(r, t)), t, u: cross(qp, r) / rxs };
}

export function lineIntersection(first: Line2D, second: Line2D): Point2D | null {
  return segmentIntersection(first.a, first.b, second.a, second.b)?.point ?? null;
}

export function offsetSegment(start: Point2D, end: Point2D, distanceMm: number): Line2D {
  const shift = scale(leftNormal(normalize(sub(end, start))), distanceMm);
  return { a: add(start, shift), b: add(end, shift) };
}

function segmentsProperlyIntersect(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  const rx = a2.x - a1.x;
  const ry = a2.y - a1.y;
  const sx = b2.x - b1.x;
  const sy = b2.y - b1.y;
  const rxs = rx * sy - ry * sx;
  if (Math.abs(rxs) <= EPSILON) return false;
  const qpx = b1.x - a1.x;
  const qpy = b1.y - a1.y;
  const t = (qpx * sy - qpy * sx) / rxs;
  if (!(t > 1e-7 && t < 1 - 1e-7)) return false;
  const u = (qpx * ry - qpy * rx) / rxs;
  return u > 1e-7 && u < 1 - 1e-7;
}

function hasProperSelfIntersection(out: readonly Point2D[]): boolean {
  const n = out.length;
  if (n < 4) return false;
  const order = new Int32Array(n);
  const minX = new Float64Array(n);
  const maxX = new Float64Array(n);
  const minY = new Float64Array(n);
  const maxY = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    order[i] = i;
    const a = out[i];
    const b = out[(i + 1) % n];
    if (a.x <= b.x) { minX[i] = a.x; maxX[i] = b.x; } else { minX[i] = b.x; maxX[i] = a.x; }
    if (a.y <= b.y) { minY[i] = a.y; maxY[i] = b.y; } else { minY[i] = b.y; maxY[i] = a.y; }
  }
  order.sort((i, j) => minX[i] - minX[j]);
  for (let p = 0; p < n; p++) {
    const i = order[p];
    const iMaxX = maxX[i] + EPSILON;
    const iMinY = minY[i] - EPSILON;
    const iMaxY = maxY[i] + EPSILON;
    const a1 = out[i];
    const a2 = out[(i + 1) % n];
    for (let q = p + 1; q < n; q++) {
      const j = order[q];
      if (minX[j] > iMaxX) break;
      if (maxY[j] < iMinY || minY[j] > iMaxY) continue;
      const diff = Math.abs(i - j);
      if (diff <= 1 || diff === n - 1) continue;
      if (segmentsProperlyIntersect(a1, a2, out[j], out[(j + 1) % n])) {
        return true;
      }
    }
  }
  return false;
}

export function offsetPolylinePoints(points: readonly Point2D[], distanceMm: number, closed: boolean): Point2D[] {
  if (points.length < 2) throw new Error("At least two points are required");
  const segments: Line2D[] = [];
  const segCount = closed ? points.length : points.length - 1;
  for (let i = 0; i < segCount; i++) {
    const [start, end] = [points[i], points[(i + 1) % points.length]];
    if (distance(start, end) <= EPSILON) throw new Error("Offset does not support zero-length segments");
    segments.push(offsetSegment(start, end, distanceMm));
  }

  if (!closed) {
    const out: Point2D[] = [segments[0].a];
    for (let i = 1; i < segments.length; i++) out.push(lineIntersection(segments[i - 1], segments[i]) ?? segments[i].a);
    out.push(segments[segments.length - 1].b);
    return out;
  }

  const out = segments.map((cur, i) => lineIntersection(segments[(i - 1 + segments.length) % segments.length], cur) ?? cur.a);
  const [origArea, newArea] = [signedPolygonArea(points), signedPolygonArea(out)];
  if (Math.abs(origArea) > EPSILON && (Math.abs(newArea) <= EPSILON || newArea * origArea <= 0)) {
    throw new Error("Offset collapses or inverts closed polygon");
  }
  for (let i = 0; i < points.length; i++) {
    const origEdge = sub(points[(i + 1) % points.length], points[i]);
    const newEdge = sub(out[(i + 1) % out.length], out[i]);
    if (dot(origEdge, newEdge) <= EPSILON) throw new Error("Offset collapses or inverts closed polygon");
  }
  if (hasProperSelfIntersection(out)) {
    throw new Error("Offset causes closed polygon self-intersection");
  }
  return out;
}

export function normalizeAngle(angle: number): number {
  const next = angle % TWO_PI;
  return next < 0 ? next + TWO_PI : next;
}

export function arcSweepAngle(startAngle: number, endAngle: number): number {
  const rawDelta = endAngle - startAngle;
  if (Math.abs(rawDelta) <= 1e-12) return 0;
  const delta = ((rawDelta % TWO_PI) + TWO_PI) % TWO_PI;
  return delta <= 1e-12 ? TWO_PI : delta;
}

export function angleOnArc(angle: number, startAngle: number, endAngle: number, tolerance = 1e-7): boolean {
  const sweep = arcSweepAngle(startAngle, endAngle);
  if (sweep <= 1e-12) return false;
  const offset = normalizeAngle(angle - startAngle);
  return offset <= sweep + tolerance || TWO_PI - offset <= tolerance;
}

export function lineCircleIntersections(p1: Point2D, p2: Point2D, cx: number, cy: number, r: number): Array<{ point: Point2D; t: number }> {
  const [dx, dy, fx, fy] = [p2.x - p1.x, p2.y - p1.y, p1.x - cx, p1.y - cy];
  const a = dx * dx + dy * dy;
  if (a <= EPSILON) return [];
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - r * r;
  let disc = b * b - 4 * a * c;
  if (disc < -1e-7 * a) return [];
  if (disc < 0) disc = 0;
  const sq = Math.sqrt(disc);
  const [t1, t2] = [(-b - sq) / (2 * a), (-b + sq) / (2 * a)];
  const hits = [{ point: { x: p1.x + dx * t1, y: p1.y + dy * t1 }, t: t1 }];
  if (Math.abs(t2 - t1) > EPSILON) hits.push({ point: { x: p1.x + dx * t2, y: p1.y + dy * t2 }, t: t2 });
  return hits;
}

export function lineArcIntersections(
  p1: Point2D, p2: Point2D, cx: number, cy: number, r: number, startAngle: number, endAngle: number,
): Array<{ point: Point2D; t: number }> {
  return lineCircleIntersections(p1, p2, cx, cy, r).filter((h) =>
    angleOnArc(Math.atan2(h.point.y - cy, h.point.x - cx), startAngle, endAngle),
  );
}

export function circleCircleIntersections(c1x: number, c1y: number, r1: number, c2x: number, c2y: number, r2: number): Point2D[] {
  const [dx, dy] = [c2x - c1x, c2y - c1y];
  const d = Math.hypot(dx, dy);
  if (d <= EPSILON || d > r1 + r2 + 1e-7 || d < Math.abs(r1 - r2) - 1e-7) return [];
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, r1 * r1 - a * a));
  const [xm, ym] = [c1x + (a * dx) / d, c1y + (a * dy) / d];
  if (h <= EPSILON) return [{ x: xm, y: ym }];
  const [rx, ry] = [(-dy * h) / d, (dx * h) / d];
  return [{ x: xm + rx, y: ym + ry }, { x: xm - rx, y: ym - ry }];
}

export function ellipsePerimeter(rx: number, ry: number): number {
  const [a, b] = [Math.abs(rx), Math.abs(ry)];
  if (a <= 0 && b <= 0) return 0;
  if (a === 0) return 4 * b;
  if (b === 0) return 4 * a;
  if (Math.abs(a - b) <= 1e-12) return TWO_PI * a;
  const n = 200;
  const h = (Math.PI / 2) / n;
  const f = (t: number) => Math.hypot(a * Math.sin(t), b * Math.cos(t));
  let sum = f(0) + f(Math.PI / 2);
  for (let i = 1; i < n; i++) sum += (i % 2 === 0 ? 2 : 4) * f(i * h);
  return 4 * (h / 3) * sum;
}

function uniformClampedKnot(i: number, p: number, n: number, interior: number): number {
  return i <= p ? 0 : i >= n ? 1 : (i - p) / interior;
}

function buildUniformClampedKnots(n: number, p: number): Float64Array {
  const m = n + p + 1;
  const interior = n - p;
  const knots = new Float64Array(m);
  for (let i = p + 1; i < n; i++) knots[i] = (i - p) / interior;
  for (let i = n; i < m; i++) knots[i] = 1;
  return knots;
}

function findKnotSpan(knots: Float64Array, n: number, p: number, u: number): number {
  if (Number.isNaN(u)) return p;
  let lo = p;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (u < knots[mid]) {
      hi = mid - 1;
    } else if (u >= knots[mid + 1]) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return p;
}

function findUniformClampedKnotSpan(n: number, p: number, interior: number, u: number): number {
  if (Number.isNaN(u)) return p;
  let lo = p;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (u < uniformClampedKnot(mid, p, n, interior)) {
      hi = mid - 1;
    } else if (u >= uniformClampedKnot(mid + 1, p, n, interior)) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return p;
}

function evalDeBoorWithKnots(
  controlPoints: readonly Point2D[],
  knots: Float64Array,
  n: number,
  p: number,
  u: number,
  dx: Float64Array,
  dy: Float64Array,
): void {
  const k = findKnotSpan(knots, n, p, u);
  for (let j = 0; j <= p; j++) {
    const pt = controlPoints[k - p + j];
    dx[j] = pt.x;
    dy[j] = pt.y;
  }
  for (let r = 1; r <= p; r++) {
    for (let j = p; j >= r; j--) {
      const left = knots[j + k - p];
      const denom = knots[j + 1 + k - r] - left;
      const alpha = denom <= EPSILON ? 0 : (u - left) / denom;
      const oneMinusAlpha = 1 - alpha;
      dx[j] = oneMinusAlpha * dx[j - 1] + alpha * dx[j];
      dy[j] = oneMinusAlpha * dy[j - 1] + alpha * dy[j];
    }
  }
}

export function evaluateBSpline(controlPoints: readonly Point2D[], degree: number, t: number): Point2D {
  const n = controlPoints.length;
  if (n === 0) return { x: 0, y: 0 };
  if (n === 1) return { ...controlPoints[0] };
  const u = Math.max(0, Math.min(1, t));
  if (u <= 0) return { ...controlPoints[0] };
  if (u >= 1) return { ...controlPoints[n - 1] };

  const p = Math.max(1, Math.min(Math.floor(degree), n - 1));
  const interior = n - p;
  const k = findUniformClampedKnotSpan(n, p, interior, u);
  const dx = new Float64Array(p + 1);
  const dy = new Float64Array(p + 1);
  for (let j = 0; j <= p; j++) {
    const pt = controlPoints[k - p + j];
    dx[j] = pt.x;
    dy[j] = pt.y;
  }
  for (let r = 1; r <= p; r++) {
    for (let j = p; j >= r; j--) {
      const left = uniformClampedKnot(j + k - p, p, n, interior);
      const denom = uniformClampedKnot(j + 1 + k - r, p, n, interior) - left;
      const alpha = denom <= EPSILON ? 0 : (u - left) / denom;
      const oneMinusAlpha = 1 - alpha;
      dx[j] = oneMinusAlpha * dx[j - 1] + alpha * dx[j];
      dy[j] = oneMinusAlpha * dy[j - 1] + alpha * dy[j];
    }
  }
  return { x: dx[p], y: dy[p] };
}

function getBSplineSampleCount(steps: number): number {
  // Convert after addition, just as Array.from did. The sum can round to an integer.
  const count = Math.floor(steps + 1);
  if (count > 0xffffffff) throw new RangeError("Invalid array length");
  return Number.isNaN(count) ? 0 : count;
}

export function sampleBSpline(controlPoints: readonly Point2D[], degree: number, samples = 128): Point2D[] {
  const n = controlPoints.length;
  if (n === 0) return [];
  if (n === 1) return [{ ...controlPoints[0] }];
  const steps = Math.max(8, samples);
  const count = getBSplineSampleCount(steps);
  if (count === 0) return [];
  const p = Math.max(1, Math.min(Math.floor(degree), n - 1));
  const knots = buildUniformClampedKnots(n, p);
  const dx = new Float64Array(p + 1);
  const dy = new Float64Array(p + 1);
  const pts = new Array<Point2D>(count);
  pts[0] = { ...controlPoints[0] };
  const lastIndex = count - 1;
  const reachesEnd = lastIndex / steps >= 1;
  const interiorEnd = reachesEnd ? lastIndex : count;
  for (let i = 1; i < interiorEnd; i++) {
    evalDeBoorWithKnots(controlPoints, knots, n, p, i / steps, dx, dy);
    pts[i] = { x: dx[p], y: dy[p] };
  }
  if (reachesEnd) pts[lastIndex] = { ...controlPoints[n - 1] };
  return pts;
}

export function splineArcLength(controlPoints: readonly Point2D[], degree: number, samples = 256): number {
  const n = controlPoints.length;
  if (n < 2) return 0;
  const steps = Math.max(8, samples);
  const count = getBSplineSampleCount(steps);
  if (count === 0) return 0;
  const p = Math.max(1, Math.min(Math.floor(degree), n - 1));
  const knots = buildUniformClampedKnots(n, p);
  const dx = new Float64Array(p + 1);
  const dy = new Float64Array(p + 1);
  let prevX = controlPoints[0].x;
  let prevY = controlPoints[0].y;
  let len = 0;
  const lastIndex = count - 1;
  const reachesEnd = lastIndex / steps >= 1;
  const interiorEnd = reachesEnd ? lastIndex : count;
  for (let i = 1; i < interiorEnd; i++) {
    evalDeBoorWithKnots(controlPoints, knots, n, p, i / steps, dx, dy);
    const curX = dx[p];
    const curY = dy[p];
    len += Math.hypot(curX - prevX, curY - prevY);
    prevX = curX;
    prevY = curY;
  }
  if (reachesEnd) {
    const last = controlPoints[n - 1];
    len += Math.hypot(last.x - prevX, last.y - prevY);
  }
  return len;
}
