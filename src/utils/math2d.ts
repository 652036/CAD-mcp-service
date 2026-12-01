export interface Point2D {
  x: number;
  y: number;
}

export interface Line2D {
  a: Point2D;
  b: Point2D;
}

const EPSILON = 1e-9;

export function point(x: number, y: number): Point2D {
  return { x, y };
}

export function pointsFromCoords(coords: readonly number[]): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i + 1 < coords.length; i += 2) {
    pts.push({ x: coords[i], y: coords[i + 1] });
  }
  return pts;
}

export function coordsFromPoints(points: readonly Point2D[]): number[] {
  const coords: number[] = [];
  for (const p of points) {
    coords.push(p.x, p.y);
  }
  return coords;
}

export function add(a: Point2D, b: Point2D): Point2D {
  return { x: a.x + b.x, y: a.y + b.y };
}

export function sub(a: Point2D, b: Point2D): Point2D {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function scale(a: Point2D, factor: number): Point2D {
  return { x: a.x * factor, y: a.y * factor };
}

export function dot(a: Point2D, b: Point2D): number {
  return a.x * b.x + a.y * b.y;
}

export function cross(a: Point2D, b: Point2D): number {
  return a.x * b.y - a.y * b.x;
}

export function length(v: Point2D): number {
  return Math.hypot(v.x, v.y);
}

export function distance(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function normalize(v: Point2D): Point2D {
  const len = length(v);
  if (len <= EPSILON) {
    throw new Error("Cannot normalize a zero-length vector");
  }
  return { x: v.x / len, y: v.y / len };
}

export function leftNormal(unitVector: Point2D): Point2D {
  return { x: -unitVector.y, y: unitVector.x };
}

export function translatePoint(p: Point2D, dx: number, dy: number): Point2D {
  return { x: p.x + dx, y: p.y + dy };
}

export function rotatePointAround(
  p: Point2D,
  center: Point2D,
  angle: number,
): Point2D {
  const tx = p.x - center.x;
  const ty = p.y - center.y;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return {
    x: center.x + tx * c - ty * s,
    y: center.y + tx * s + ty * c,
  };
}

export function mirrorPointAcrossLine(
  p: Point2D,
  axisStart: Point2D,
  axisEnd: Point2D,
): Point2D {
  const axis = sub(axisEnd, axisStart);
  const unit = normalize(axis);
  const relative = sub(p, axisStart);
  const parallel = dot(relative, unit);
  const projection = add(axisStart, scale(unit, parallel));
  return {
    x: projection.x * 2 - p.x,
    y: projection.y * 2 - p.y,
  };
}

export function signedPolygonArea(points: readonly Point2D[]): number {
  if (points.length < 3) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

export function lineIntersection(
  first: Line2D,
  second: Line2D,
): Point2D | null {
  const p = first.a;
  const r = sub(first.b, first.a);
  const q = second.a;
  const s = sub(second.b, second.a);
  const rxs = cross(r, s);
  if (Math.abs(rxs) <= EPSILON) {
    return null;
  }
  const t = cross(sub(q, p), s) / rxs;
  return add(p, scale(r, t));
}

export function offsetSegment(
  start: Point2D,
  end: Point2D,
  distanceMm: number,
): Line2D {
  const direction = normalize(sub(end, start));
  const normal = leftNormal(direction);
  const shift = scale(normal, distanceMm);
  return {
    a: add(start, shift),
    b: add(end, shift),
  };
}

export function segmentIntersection(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
): { point: Point2D; t: number; u: number } | null {
  const r = sub(a2, a1);
  const s = sub(b2, b1);
  const rxs = cross(r, s);
  if (Math.abs(rxs) <= EPSILON) {
    return null;
  }
  const qp = sub(b1, a1);
  const t = cross(qp, s) / rxs;
  const u = cross(qp, r) / rxs;
  return {
    point: add(a1, scale(r, t)),
    t,
    u,
  };
}

function segmentsProperlyIntersect(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  const hit = segmentIntersection(a1, a2, b1, b2);
  if (!hit) {
    return false;
  }
  return hit.t > 1e-7 && hit.t < 1 - 1e-7 && hit.u > 1e-7 && hit.u < 1 - 1e-7;
}

export function offsetPolylinePoints(
  points: readonly Point2D[],
  distanceMm: number,
  closed: boolean,
): Point2D[] {
  if (points.length < 2) {
    throw new Error("At least two points are required");
  }

  const segments: Line2D[] = [];
  const segmentCount = closed ? points.length : points.length - 1;
  for (let i = 0; i < segmentCount; i++) {
    const start = points[i];
    const end = points[(i + 1) % points.length];
    if (distance(start, end) <= EPSILON) {
      throw new Error("Offset does not support zero-length segments");
    }
    segments.push(offsetSegment(start, end, distanceMm));
  }

  if (closed) {
    const out: Point2D[] = [];
    for (let i = 0; i < segments.length; i++) {
      const prev = segments[(i - 1 + segments.length) % segments.length];
      const current = segments[i];
      out.push(lineIntersection(prev, current) ?? current.a);
    }
    const origArea = signedPolygonArea(points);
    const newArea = signedPolygonArea(out);
    if (
      Math.abs(origArea) > EPSILON &&
      (Math.abs(newArea) <= EPSILON || newArea * origArea <= 0)
    ) {
      throw new Error("Offset collapses or inverts closed polygon");
    }
    for (let i = 0; i < points.length; i++) {
      const origEdge = sub(points[(i + 1) % points.length], points[i]);
      const newEdge = sub(out[(i + 1) % out.length], out[i]);
      if (dot(origEdge, newEdge) <= EPSILON) {
        throw new Error("Offset collapses or inverts closed polygon");
      }
    }
    for (let i = 0; i < out.length; i++) {
      const a1 = out[i];
      const a2 = out[(i + 1) % out.length];
      for (let j = i + 2; j < out.length; j++) {
        if (i === 0 && j === out.length - 1) {
          continue;
        }
        const b1 = out[j];
        const b2 = out[(j + 1) % out.length];
        if (segmentsProperlyIntersect(a1, a2, b1, b2)) {
          throw new Error("Offset causes closed polygon self-intersection");
        }
      }
    }
    return out;
  }

  const out: Point2D[] = [segments[0].a];
  for (let i = 1; i < segments.length; i++) {
    out.push(lineIntersection(segments[i - 1], segments[i]) ?? segments[i].a);
  }
  out.push(segments[segments.length - 1].b);
  return out;
}

export function normalizeAngle(angle: number): number {
  let next = angle % (Math.PI * 2);
  if (next < 0) {
    next += Math.PI * 2;
  }
  return next;
}

export function arcSweepAngle(startAngle: number, endAngle: number): number {
  const rawDelta = endAngle - startAngle;
  if (Math.abs(rawDelta) <= 1e-12) {
    return 0;
  }
  const twoPi = Math.PI * 2;
  let delta = ((rawDelta % twoPi) + twoPi) % twoPi;
  if (delta <= 1e-12) {
    delta = twoPi;
  }
  return delta;
}

export function angleOnArc(
  angle: number,
  startAngle: number,
  endAngle: number,
  tolerance = 1e-7,
): boolean {
  const sweep = arcSweepAngle(startAngle, endAngle);
  if (sweep <= 1e-12) {
    return false;
  }
  const offset = normalizeAngle(angle - startAngle);
  if (offset <= sweep + tolerance) {
    return true;
  }
  if (Math.PI * 2 - offset <= tolerance) {
    return true;
  }
  return false;
}

export function lineCircleIntersections(
  p1: Point2D,
  p2: Point2D,
  cx: number,
  cy: number,
  r: number,
): Array<{ point: Point2D; t: number }> {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const fx = p1.x - cx;
  const fy = p1.y - cy;
  const a = dx * dx + dy * dy;
  if (a <= EPSILON) {
    return [];
  }
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - r * r;
  let disc = b * b - 4 * a * c;
  if (disc < -1e-7 * a) {
    return [];
  }
  if (disc < 0) {
    disc = 0;
  }
  const sqrtDisc = Math.sqrt(disc);
  const t1 = (-b - sqrtDisc) / (2 * a);
  const t2 = (-b + sqrtDisc) / (2 * a);
  const hits: Array<{ point: Point2D; t: number }> = [
    { point: { x: p1.x + dx * t1, y: p1.y + dy * t1 }, t: t1 },
  ];
  if (Math.abs(t2 - t1) > 1e-9) {
    hits.push({ point: { x: p1.x + dx * t2, y: p1.y + dy * t2 }, t: t2 });
  }
  return hits;
}

export function lineArcIntersections(
  p1: Point2D,
  p2: Point2D,
  cx: number,
  cy: number,
  r: number,
  startAngle: number,
  endAngle: number,
): Array<{ point: Point2D; t: number }> {
  return lineCircleIntersections(p1, p2, cx, cy, r).filter((hit) => {
    const ang = Math.atan2(hit.point.y - cy, hit.point.x - cx);
    return angleOnArc(ang, startAngle, endAngle);
  });
}

export function circleCircleIntersections(
  c1x: number,
  c1y: number,
  r1: number,
  c2x: number,
  c2y: number,
  r2: number,
): Point2D[] {
  const dx = c2x - c1x;
  const dy = c2y - c1y;
  const d = Math.hypot(dx, dy);
  if (d <= EPSILON || d > r1 + r2 + 1e-7 || d < Math.abs(r1 - r2) - 1e-7) {
    return [];
  }
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const hSq = Math.max(0, r1 * r1 - a * a);
  const h = Math.sqrt(hSq);
  const xm = c1x + (a * dx) / d;
  const ym = c1y + (a * dy) / d;
  const rx = (-dy * h) / d;
  const ry = (dx * h) / d;
  if (h <= 1e-9) {
    return [{ x: xm, y: ym }];
  }
  return [
    { x: xm + rx, y: ym + ry },
    { x: xm - rx, y: ym - ry },
  ];
}

export function ellipsePerimeter(rx: number, ry: number): number {
  const a = Math.abs(rx);
  const b = Math.abs(ry);
  if (a <= 0 && b <= 0) {
    return 0;
  }
  if (a === 0) {
    return 4 * b;
  }
  if (b === 0) {
    return 4 * a;
  }
  if (Math.abs(a - b) <= 1e-12) {
    return 2 * Math.PI * a;
  }
  // Composite Simpson's rule over [0, pi/2] (high precision across all eccentricities)
  const n = 200;
  const h = (Math.PI / 2) / n;
  const f = (t: number) => {
    const s = Math.sin(t);
    const c = Math.cos(t);
    return Math.sqrt(a * a * s * s + b * b * c * c);
  };
  let sum = f(0) + f(Math.PI / 2);
  for (let i = 1; i < n; i++) {
    sum += (i % 2 === 0 ? 2 : 4) * f(i * h);
  }
  return 4 * (h / 3) * sum;
}

export function evaluateBSpline(
  controlPoints: readonly Point2D[],
  degree: number,
  t: number,
): Point2D {
  const n = controlPoints.length;
  if (n === 0) {
    return { x: 0, y: 0 };
  }
  if (n === 1) {
    return { ...controlPoints[0] };
  }
  const p = Math.max(1, Math.min(Math.floor(degree), n - 1));
  const m = n + p + 1;
  // Open uniform (clamped) knot vector in [0, 1]
  const knots: number[] = new Array<number>(m);
  const interior = n - p;
  for (let i = 0; i < m; i++) {
    if (i <= p) {
      knots[i] = 0;
    } else if (i >= m - 1 - p) {
      knots[i] = 1;
    } else {
      knots[i] = (i - p) / interior;
    }
  }
  const u = Math.max(0, Math.min(1, t));
  if (u >= 1) {
    return { ...controlPoints[n - 1] };
  }
  if (u <= 0) {
    return { ...controlPoints[0] };
  }
  // Find knot span k such that knots[k] <= u < knots[k + 1]
  let k = p;
  for (let i = p; i < n; i++) {
    if (u >= knots[i] && u < knots[i + 1]) {
      k = i;
      break;
    }
  }
  // de Boor's algorithm
  const d: Point2D[] = [];
  for (let j = 0; j <= p; j++) {
    d.push({ ...controlPoints[k - p + j] });
  }
  for (let r = 1; r <= p; r++) {
    for (let j = p; j >= r; j--) {
      const denom = knots[j + 1 + k - r] - knots[j + k - p];
      const alpha = denom <= EPSILON ? 0 : (u - knots[j + k - p]) / denom;
      d[j] = {
        x: (1 - alpha) * d[j - 1].x + alpha * d[j].x,
        y: (1 - alpha) * d[j - 1].y + alpha * d[j].y,
      };
    }
  }
  return d[p];
}

export function sampleBSpline(
  controlPoints: readonly Point2D[],
  degree: number,
  samples = 128,
): Point2D[] {
  if (controlPoints.length === 0) {
    return [];
  }
  if (controlPoints.length === 1) {
    return [{ ...controlPoints[0] }];
  }
  const steps = Math.max(8, samples);
  const pts: Point2D[] = [];
  for (let i = 0; i <= steps; i++) {
    pts.push(evaluateBSpline(controlPoints, degree, i / steps));
  }
  return pts;
}

export function splineArcLength(
  controlPoints: readonly Point2D[],
  degree: number,
  samples = 256,
): number {
  if (controlPoints.length < 2) {
    return 0;
  }
  const pts = sampleBSpline(controlPoints, degree, samples);
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += distance(pts[i - 1], pts[i]);
  }
  return len;
}

export function approxEqual(a: number, b: number, epsilon = 1e-6): boolean {
  return Math.abs(a - b) <= epsilon;
}
