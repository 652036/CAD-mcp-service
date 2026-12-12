import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SceneGraph } from "../core/SceneGraph.js";
import type { Entity2D, LineEntity } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { assertLayerUnlocked, createLengthUnitSchema, createPointSchema, DEFAULT_LAYER, ensureLayerForCreate, toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import {
  add, angleOnArc, arcSweepAngle, circleCircleIntersections, coordsFromPoints, distance, dot,
  lineArcIntersections, lineCircleIntersections, lineIntersection, normalize, normalizeAngle,
  point, pointsFromCoords, scale, segmentIntersection, sub, type Line2D, type Point2D,
} from "../utils/math2d.js";
import { mcpJson, type ToolPayload } from "./mcpJson.js";
import { normalizeLengthUnit, toMillimetres } from "./units.js";

const EPS = 1e-6;
const reqId = (desc: string) => z.string().min(1).describe(desc);

type BoundaryPrimitives = {
  segments: Line2D[];
  circles: Array<{ cx: number; cy: number; r: number }>;
  arcs: Array<{ cx: number; cy: number; r: number; startAngle: number; endAngle: number }>;
};
type PreparedSegment = Line2D & { minX: number; maxX: number; minY: number; maxY: number };
type PreparedCircle = { cx: number; cy: number; r: number; minX: number; maxX: number; minY: number; maxY: number };
type PreparedArc = { cx: number; cy: number; r: number; startAngle: number; endAngle: number; minX: number; maxX: number; minY: number; maxY: number };
type PreparedBoundary = {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  segments: PreparedSegment[];
  circles: PreparedCircle[];
  arcs: PreparedArc[];
};
type TrimEnd = { far: Point2D; nearIsStart: boolean; unitDir: Point2D; availableLen: number };

function getLine(sceneGraph: SceneGraph, id: string): LineEntity {
  const entity = sceneGraph.getEntity(id);
  if (!entity || entity.type !== "line") throw new Error(`Line not found: ${id}`);
  return entity;
}

function extractBoundaryPrimitives(entity: Entity2D): BoundaryPrimitives {
  const segments: Line2D[] = [];
  const circles: BoundaryPrimitives["circles"] = [];
  const arcs: BoundaryPrimitives["arcs"] = [];
  const c = entity.coords;
  if (entity.type === "line" && c.length >= 4) {
    segments.push({ a: point(c[0], c[1]), b: point(c[2], c[3]) });
  } else if (entity.type === "rectangle" && c.length >= 4) {
    const [x, y, w, h] = c;
    const pts = [point(x, y), point(x + w, y), point(x + w, y + h), point(x, y + h)];
    for (let i = 0; i < 4; i++) segments.push({ a: pts[i], b: pts[(i + 1) % 4] });
  } else if (entity.type === "polygon" || entity.type === "polyline") {
    const pts = pointsFromCoords(c);
    for (let i = 1; i < pts.length; i++) segments.push({ a: pts[i - 1], b: pts[i] });
    const closed = entity.type === "polygon" ? entity.properties?.closed !== false : entity.closed === true;
    if (closed && pts.length >= 2) segments.push({ a: pts[pts.length - 1], b: pts[0] });
  } else if (entity.type === "circle" && c.length >= 3) {
    circles.push({ cx: c[0], cy: c[1], r: c[2] });
  } else if (entity.type === "arc" && c.length >= 5) {
    arcs.push({ cx: c[0], cy: c[1], r: c[2], startAngle: c[3], endAngle: c[4] });
  }
  return { segments, circles, arcs };
}

function prepareBoundaries(boundaries: readonly Entity2D[]): PreparedBoundary[] {
  const prepared: PreparedBoundary[] = [];
  for (const boundary of boundaries) {
    const { segments, circles, arcs } = extractBoundaryPrimitives(boundary);
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    const preparedSegments: PreparedSegment[] = new Array(segments.length);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const padX = EPS * Math.abs(seg.b.x - seg.a.x) + 1e-9;
      const padY = EPS * Math.abs(seg.b.y - seg.a.y) + 1e-9;
      const sMinX = Math.min(seg.a.x, seg.b.x) - padX;
      const sMaxX = Math.max(seg.a.x, seg.b.x) + padX;
      const sMinY = Math.min(seg.a.y, seg.b.y) - padY;
      const sMaxY = Math.max(seg.a.y, seg.b.y) + padY;
      preparedSegments[i] = { a: seg.a, b: seg.b, minX: sMinX, maxX: sMaxX, minY: sMinY, maxY: sMaxY };
      if (sMinX < minX) minX = sMinX;
      if (sMaxX > maxX) maxX = sMaxX;
      if (sMinY < minY) minY = sMinY;
      if (sMaxY > maxY) maxY = sMaxY;
    }

    const preparedCircles: PreparedCircle[] = new Array(circles.length);
    for (let i = 0; i < circles.length; i++) {
      const ci = circles[i];
      const pad = ci.r + EPS;
      const cMinX = ci.cx - pad;
      const cMaxX = ci.cx + pad;
      const cMinY = ci.cy - pad;
      const cMaxY = ci.cy + pad;
      preparedCircles[i] = { cx: ci.cx, cy: ci.cy, r: ci.r, minX: cMinX, maxX: cMaxX, minY: cMinY, maxY: cMaxY };
      if (cMinX < minX) minX = cMinX;
      if (cMaxX > maxX) maxX = cMaxX;
      if (cMinY < minY) minY = cMinY;
      if (cMaxY > maxY) maxY = cMaxY;
    }

    const preparedArcs: PreparedArc[] = new Array(arcs.length);
    for (let i = 0; i < arcs.length; i++) {
      const ar = arcs[i];
      const pad = ar.r + EPS;
      const aMinX = ar.cx - pad;
      const aMaxX = ar.cx + pad;
      const aMinY = ar.cy - pad;
      const aMaxY = ar.cy + pad;
      preparedArcs[i] = {
        cx: ar.cx, cy: ar.cy, r: ar.r, startAngle: ar.startAngle, endAngle: ar.endAngle,
        minX: aMinX, maxX: aMaxX, minY: aMinY, maxY: aMaxY,
      };
      if (aMinX < minX) minX = aMinX;
      if (aMaxX > maxX) maxX = aMaxX;
      if (aMinY < minY) minY = aMinY;
      if (aMaxY > maxY) maxY = aMaxY;
    }

    if (preparedSegments.length > 0 || preparedCircles.length > 0 || preparedArcs.length > 0) {
      prepared.push({ minX, maxX, minY, maxY, segments: preparedSegments, circles: preparedCircles, arcs: preparedArcs });
    }
  }
  return prepared;
}

function collectLineBoundaryHitsPrepared(
  p1: Point2D,
  p2: Point2D,
  preparedBoundaries: readonly PreparedBoundary[],
  finiteSegmentOnly: boolean,
) {
  const hits: Array<{ point: Point2D; t: number }> = [];
  const tMinX = finiteSegmentOnly ? Math.min(p1.x, p2.x) - 1e-9 : Number.NEGATIVE_INFINITY;
  const tMaxX = finiteSegmentOnly ? Math.max(p1.x, p2.x) + 1e-9 : Number.POSITIVE_INFINITY;
  const tMinY = finiteSegmentOnly ? Math.min(p1.y, p2.y) - 1e-9 : Number.NEGATIVE_INFINITY;
  const tMaxY = finiteSegmentOnly ? Math.max(p1.y, p2.y) + 1e-9 : Number.POSITIVE_INFINITY;

  for (let b = 0; b < preparedBoundaries.length; b++) {
    const boundary = preparedBoundaries[b];
    if (finiteSegmentOnly && (boundary.maxX < tMinX || boundary.minX > tMaxX || boundary.maxY < tMinY || boundary.minY > tMaxY)) {
      continue;
    }
    const { segments, circles, arcs } = boundary;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (finiteSegmentOnly && (seg.maxX < tMinX || seg.minX > tMaxX || seg.maxY < tMinY || seg.minY > tMaxY)) {
        continue;
      }
      const hit = segmentIntersection(p1, p2, seg.a, seg.b);
      if (hit && hit.u >= -EPS && hit.u <= 1 + EPS) hits.push({ point: hit.point, t: hit.t });
    }
    for (let i = 0; i < circles.length; i++) {
      const ci = circles[i];
      if (finiteSegmentOnly && (ci.maxX < tMinX || ci.minX > tMaxX || ci.maxY < tMinY || ci.minY > tMaxY)) {
        continue;
      }
      hits.push(...lineCircleIntersections(p1, p2, ci.cx, ci.cy, ci.r));
    }
    for (let i = 0; i < arcs.length; i++) {
      const ar = arcs[i];
      if (finiteSegmentOnly && (ar.maxX < tMinX || ar.minX > tMaxX || ar.maxY < tMinY || ar.minY > tMaxY)) {
        continue;
      }
      hits.push(...lineArcIntersections(p1, p2, ar.cx, ar.cy, ar.r, ar.startAngle, ar.endAngle));
    }
  }
  hits.sort((a, b) => a.t - b.t);
  return hits.filter((h, i) => i === 0 || Math.abs(h.t - hits[i - 1].t) > 1e-7);
}

function collectLineBoundaryHits(p1: Point2D, p2: Point2D, boundaries: readonly Entity2D[], finiteSegmentOnly = false) {
  return collectLineBoundaryHitsPrepared(p1, p2, prepareBoundaries(boundaries), finiteSegmentOnly);
}

function collectCircleBoundaryPoints(cx: number, cy: number, r: number, boundaries: readonly Entity2D[]): Point2D[] {
  const pts: Point2D[] = [];
  for (const boundary of boundaries) {
    const { segments, circles, arcs } = extractBoundaryPrimitives(boundary);
    for (const seg of segments) {
      for (const h of lineCircleIntersections(seg.a, seg.b, cx, cy, r)) {
        if (h.t >= -EPS && h.t <= 1 + EPS) pts.push(h.point);
      }
    }
    for (const ci of circles) pts.push(...circleCircleIntersections(cx, cy, r, ci.cx, ci.cy, ci.r));
    for (const ar of arcs) {
      for (const p of circleCircleIntersections(cx, cy, r, ar.cx, ar.cy, ar.r)) {
        if (angleOnArc(Math.atan2(p.y - ar.cy, p.x - ar.cx), ar.startAngle, ar.endAngle)) pts.push(p);
      }
    }
  }
  return pts;
}

const collectArcAlphas = (
  cx: number, cy: number, r: number, startAngle: number, refs: readonly Entity2D[], minA: number, maxA: number,
): number[] =>
  collectCircleBoundaryPoints(cx, cy, r, refs)
    .map((p) => normalizeAngle(Math.atan2(p.y - cy, p.x - cx) - startAngle))
    .filter((a) => a > minA && a < maxA)
    .sort((a, b) => a - b);

function projectParamOnSegment(p1: Point2D, p2: Point2D, pick: Point2D): number {
  const v = sub(p2, p1);
  const lenSq = dot(v, v);
  return lenSq <= 1e-12 ? 0 : dot(sub(pick, p1), v) / lenSq;
}

function resolveLineTrimEnd(line: LineEntity, intersection: Point2D): TrimEnd {
  const [p1, p2] = [point(line.coords[0], line.coords[1]), point(line.coords[2], line.coords[3])];
  const [d1, d2] = [distance(intersection, p1), distance(intersection, p2)];
  if (Math.max(d1, d2) <= 1e-9) throw new Error(`Degenerate line segment: ${line.id}`);
  const nearIsStart = d1 < d2;
  const far = nearIsStart ? p2 : p1;
  return { far, nearIsStart, unitDir: normalize(sub(far, intersection)), availableLen: nearIsStart ? d2 : d1 };
}

const trimLineCoords = (trim: TrimEnd, pt: Point2D): number[] =>
  trim.nearIsStart ? [pt.x, pt.y, trim.far.x, trim.far.y] : [trim.far.x, trim.far.y, pt.x, pt.y];

function resolveTargetAndRefs(
  sceneGraph: SceneGraph, entityId: string, refIds: readonly string[] | undefined, emptyMsg: string, missingPrefix: string,
) {
  const entity = sceneGraph.getEntity(entityId);
  if (!entity || !is2dEntity(entity)) throw new Error(`2D entity not found: ${entityId}`);
  assertLayerUnlocked(sceneGraph, entity.layer);
  const ids = refIds ?? [];
  if (ids.length === 0) throw new Error(emptyMsg);
  const refs = ids.map((id) => {
    const ref = sceneGraph.getEntity(id);
    if (!ref || !is2dEntity(ref)) throw new Error(`${missingPrefix}: ${id}`);
    return ref;
  });
  return { entity, refs, ids };
}

function prepareCornerLines(sceneGraph: SceneGraph, idA: string, idB: string, op: "fillet" | "chamfer") {
  if (idA === idB) throw new Error(`${op}_2d requires two distinct lines`);
  const [a, b] = [getLine(sceneGraph, idA), getLine(sceneGraph, idB)];
  assertLayerUnlocked(sceneGraph, a.layer);
  assertLayerUnlocked(sceneGraph, b.layer);
  const intersection = lineIntersection(
    { a: point(a.coords[0], a.coords[1]), b: point(a.coords[2], a.coords[3]) },
    { a: point(b.coords[0], b.coords[1]), b: point(b.coords[2], b.coords[3]) },
  );
  if (!intersection) throw new Error(`Cannot ${op} parallel or collinear lines`);
  return { a, b, intersection, trimA: resolveLineTrimEnd(a, intersection), trimB: resolveLineTrimEnd(b, intersection) };
}

export const ADVANCED_2D_TOOL_NAMES = [
  "create_ellipse", "create_spline", "trim", "extend", "fillet_2d", "chamfer_2d",
] as const;

export function registerAdvanced2dTools(server: McpServer, session: CadSession): void {
  const { sceneGraph } = session;
  const run = (fn: () => ToolPayload) => {
    try { return mcpJson(fn()); } catch (err) { return toolError(err); }
  };
  const replace2d = (entity: Entity2D, coords: number[], propKey: string, refIds: readonly string[], overrides?: Record<string, unknown>) => {
    sceneGraph.replaceEntity({ ...entity, ...overrides, coords, properties: { ...(entity.properties ?? {}), [propKey]: refIds } } as never);
  };

  server.registerTool(
    "create_ellipse",
    {
      description: 'Create a 2D ellipse with centre (cx, cy), radii (rx, ry), and rotation angle in **radians** (counterclockwise from +X). Lengths use `unit` (default mm); defaults to layer "0" and creates missing layers.',
      inputSchema: {
        cx: z.number().describe("Ellipse center X coordinate."),
        cy: z.number().describe("Ellipse center Y coordinate."),
        rx: z.number().positive().describe("Semi-major or X-axis radius."),
        ry: z.number().positive().describe("Semi-minor or Y-axis radius."),
        rotation: z.number().default(0).describe("Rotation angle in radians counterclockwise from +X (default 0)."),
        layer: z.string().optional().describe('Target layer name (default "0").'),
        unit: createLengthUnitSchema("Length unit for center and radii (default mm)."),
      },
    },
    async ({ cx, cy, rx, ry, rotation, layer, unit }) => run(() => {
      const u = normalizeLengthUnit(unit);
      const id = sceneGraph.addEntity({
        type: "ellipse",
        coords: [toMillimetres(cx, u), toMillimetres(cy, u), toMillimetres(rx, u), toMillimetres(ry, u), rotation],
        layer: ensureLayerForCreate(sceneGraph, layer),
      } as never);
      return { success: true, entity_ids: [id] };
    }),
  );

  server.registerTool(
    "create_spline",
    {
      description: 'Create a control-point B-spline entity. `degree` must be strictly less than `controlPoints.length` (defaults to min(3, controlPoints.length - 1)). Defaults to layer "0" and creates missing layers.',
      inputSchema: {
        controlPoints: z.array(createPointSchema("2D spline control point ({x, y}).")).min(2).describe("Ordered array of at least 2 control points ({x, y})."),
        degree: z.number().int().positive().optional().describe("B-spline polynomial degree (must be < controlPoints.length)."),
        layer: z.string().optional().describe('Target layer name (default "0").'),
        unit: createLengthUnitSchema("Length unit for control point coordinates (default mm)."),
      },
    },
    async ({ controlPoints, degree, layer, unit }) => run(() => {
      const deg = degree ?? Math.min(3, controlPoints.length - 1);
      if (deg >= controlPoints.length) {
        return { success: false, error: `Spline degree (${deg}) must be less than controlPoints count (${controlPoints.length})` };
      }
      const u = normalizeLengthUnit(unit);
      const id = sceneGraph.addEntity({
        type: "spline",
        coords: controlPoints.flatMap((p) => [toMillimetres(p.x, u), toMillimetres(p.y, u)]),
        layer: ensureLayerForCreate(sceneGraph, layer),
        properties: { degree: deg },
      } as never);
      return { success: true, entity_ids: [id] };
    }),
  );

  server.registerTool(
    "trim",
    {
      description: "Trim a 2D entity (line, arc, circle, polyline, or rectangle) to the nearest real geometric intersection with the specified cutting entities.",
      inputSchema: {
        entity_id: reqId("Entity ID of the 2D entity to trim."),
        cutting_entities: z.array(z.string().min(1)).optional().describe("Entity IDs of one or more cutting boundary entities."),
        pick_point: createPointSchema("Optional 2D pick point ({x, y}) indicating which side of the entity to trim.").optional(),
      },
    },
    async ({ entity_id, cutting_entities, pick_point }) => run(() => {
      const { entity, refs: cutters, ids: cutterIds } = resolveTargetAndRefs(
        sceneGraph, entity_id, cutting_entities,
        "cutting_entities must contain at least one existing entity id", "Cutting entity not found",
      );

      if (entity.type === "line") {
        const [p1, p2] = [point(entity.coords[0], entity.coords[1]), point(entity.coords[2], entity.coords[3])];
        const hits = collectLineBoundaryHits(p1, p2, cutters, true).filter((h) => h.t > EPS && h.t < 1 - EPS);
        if (hits.length === 0) return { success: false, error: "No intersection found between line and cutting entities" };
        const trimStart = pick_point !== undefined && projectParamOnSegment(p1, p2, pick_point) <= hits[0].t;
        const trimPoint = trimStart ? hits[0].point : hits[hits.length - 1].point;
        const newCoords = trimStart ? [trimPoint.x, trimPoint.y, p2.x, p2.y] : [p1.x, p1.y, trimPoint.x, trimPoint.y];
        replace2d(entity, newCoords, "trimmedBy", cutterIds);
        return { success: true, entity_ids: [entity_id], data: { intersection: trimPoint, coords: newCoords } };
      }

      if (entity.type === "arc") {
        const [cx, cy, r, startAngle, endAngle] = entity.coords;
        const alphas = collectArcAlphas(cx, cy, r, startAngle, cutters, EPS, arcSweepAngle(startAngle, endAngle) - EPS);
        if (alphas.length === 0) return { success: false, error: "No intersection found between arc and cutting entities" };
        const trimStart = pick_point !== undefined && normalizeAngle(Math.atan2(pick_point.y - cy, pick_point.x - cx) - startAngle) <= alphas[0];
        const newCoords = [cx, cy, r, trimStart ? startAngle + alphas[0] : startAngle, trimStart ? endAngle : startAngle + alphas[alphas.length - 1]];
        replace2d(entity, newCoords, "trimmedBy", cutterIds);
        return { success: true, entity_ids: [entity_id], data: { coords: newCoords } };
      }

      if (entity.type === "circle") {
        const [cx, cy, r] = entity.coords;
        const sorted = collectCircleBoundaryPoints(cx, cy, r, cutters)
          .map((p) => normalizeAngle(Math.atan2(p.y - cy, p.x - cx))).sort((a, b) => a - b);
        const unique = sorted.filter((a, i) => i === 0 || Math.abs(a - sorted[i - 1]) > EPS);
        if (unique.length < 2) return { success: false, error: "Trimming a circle requires at least 2 distinct intersection points" };
        let [startAng, endAng] = [unique[0], unique[1]];
        const flip = pick_point
          ? angleOnArc(normalizeAngle(Math.atan2(pick_point.y - cy, pick_point.x - cx)), startAng, endAng)
          : arcSweepAngle(startAng, endAng) < Math.PI;
        if (flip) [startAng, endAng] = [unique[1], unique[0]];
        const newCoords = [cx, cy, r, startAng, endAng];
        replace2d(entity, newCoords, "trimmedBy", cutterIds, { type: "arc" });
        return { success: true, entity_ids: [entity_id], data: { type: "arc", coords: newCoords } };
      }

      if (entity.type === "polyline" || entity.type === "rectangle") {
        const c = entity.coords;
        const pts = entity.type === "rectangle"
          ? [point(c[0], c[1]), point(c[0] + c[2], c[1]), point(c[0] + c[2], c[1] + c[3]), point(c[0], c[1] + c[3]), point(c[0], c[1])]
          : pointsFromCoords(c);
        if (pts.length < 2) return { success: false, error: "Entity has insufficient vertices" };
        const preparedCutters = prepareBoundaries(cutters);
        for (let i = pts.length - 2; i >= 0; i--) {
          const hits = collectLineBoundaryHitsPrepared(pts[i], pts[i + 1], preparedCutters, true).filter((h) => h.t > EPS && h.t < 1 - EPS);
          if (hits.length > 0) {
            const cutPoint = hits[hits.length - 1].point;
            const newCoords = coordsFromPoints([...pts.slice(0, i + 1), cutPoint]);
            replace2d(entity, newCoords, "trimmedBy", cutterIds, { type: "polyline", closed: false });
            return { success: true, entity_ids: [entity_id], data: { intersection: cutPoint, coords: newCoords } };
          }
        }
        return { success: false, error: "No intersection found between entity and cutting entities" };
      }

      return { success: false, error: `trim is not supported for entity type: ${entity.type}` };
    }),
  );

  server.registerTool(
    "extend",
    {
      description: "Extend a 2D entity (line, arc, or open polyline) to the nearest real geometric intersection with the specified boundary entities.",
      inputSchema: {
        entity_id: reqId("Entity ID of the 2D entity to extend."),
        boundary_entities: z.array(z.string().min(1)).optional().describe("Entity IDs of one or more boundary entities to extend toward."),
        pick_point: createPointSchema("Optional 2D pick point ({x, y}) indicating which end of the entity to extend.").optional(),
      },
    },
    async ({ entity_id, boundary_entities, pick_point }) => run(() => {
      const { entity, refs: boundaries, ids: boundaryIds } = resolveTargetAndRefs(
        sceneGraph, entity_id, boundary_entities,
        "boundary_entities must contain at least one existing entity id", "Boundary entity not found",
      );

      if (entity.type === "line") {
        const [p1, p2] = [point(entity.coords[0], entity.coords[1]), point(entity.coords[2], entity.coords[3])];
        const hits = collectLineBoundaryHits(p1, p2, boundaries);
        const [fwd, bwd] = [hits.filter((h) => h.t > 1 + EPS), hits.filter((h) => h.t < -EPS)];
        if (fwd.length === 0 && bwd.length === 0) return { success: false, error: "No boundary intersection found along extension path" };
        const preferStart = pick_point !== undefined && projectParamOnSegment(p1, p2, pick_point) < 0.5;
        const useStart = (preferStart && bwd.length > 0) || fwd.length === 0;
        const extPoint = useStart ? bwd[bwd.length - 1].point : fwd[0].point;
        const newCoords = useStart ? [extPoint.x, extPoint.y, p2.x, p2.y] : [p1.x, p1.y, extPoint.x, extPoint.y];
        replace2d(entity, newCoords, "extendedTo", boundaryIds);
        return { success: true, entity_ids: [entity_id], data: { intersection: extPoint, coords: newCoords } };
      }

      if (entity.type === "arc") {
        const [cx, cy, r, startAngle, endAngle] = entity.coords;
        const deltas = collectArcAlphas(cx, cy, r, startAngle, boundaries, arcSweepAngle(startAngle, endAngle) + EPS, Math.PI * 2 - EPS);
        if (deltas.length === 0) return { success: false, error: "No boundary intersection found along arc extension path" };
        const newCoords = [cx, cy, r, startAngle, startAngle + deltas[0]];
        replace2d(entity, newCoords, "extendedTo", boundaryIds);
        return { success: true, entity_ids: [entity_id], data: { coords: newCoords } };
      }

      if (entity.type === "polyline") {
        if (entity.closed) return { success: false, error: "Cannot extend a closed polyline" };
        const pts = pointsFromCoords(entity.coords);
        if (pts.length < 2) return { success: false, error: "Polyline has insufficient vertices" };
        const preparedBoundaries = prepareBoundaries(boundaries);
        const fwd = collectLineBoundaryHitsPrepared(pts[pts.length - 2], pts[pts.length - 1], preparedBoundaries, false).filter((h) => h.t > 1 + EPS);
        const bwd = fwd.length === 0 ? collectLineBoundaryHitsPrepared(pts[0], pts[1], preparedBoundaries, false).filter((h) => h.t < -EPS) : [];
        if (fwd.length === 0 && bwd.length === 0) return { success: false, error: "No boundary intersection found along polyline extension path" };
        const extPoint = fwd.length > 0 ? fwd[0].point : bwd[bwd.length - 1].point;
        const newCoords = coordsFromPoints(fwd.length > 0 ? [...pts.slice(0, -1), extPoint] : [extPoint, ...pts.slice(1)]);
        replace2d(entity, newCoords, "extendedTo", boundaryIds);
        return { success: true, entity_ids: [entity_id], data: { intersection: extPoint, coords: newCoords } };
      }

      return { success: false, error: `extend is not supported for entity type: ${entity.type}` };
    }),
  );

  server.registerTool(
    "fillet_2d",
    {
      description: "Create a tangent arc fillet between two non-parallel lines and trim both source lines to the tangent points.",
      inputSchema: {
        line_id_a: reqId("Entity ID of the first line."),
        line_id_b: reqId("Entity ID of the second line."),
        radius: z.number().positive().describe("Fillet arc radius."),
        unit: createLengthUnitSchema("Length unit for radius (default mm)."),
      },
    },
    async ({ line_id_a, line_id_b, radius: rawRadius, unit }) => run(() => {
      const { a, b, intersection, trimA, trimB } = prepareCornerLines(sceneGraph, line_id_a, line_id_b, "fillet");
      const radius = toMillimetres(rawRadius, normalizeLengthUnit(unit));
      const theta = Math.acos(Math.max(-1, Math.min(1, dot(trimA.unitDir, trimB.unitDir))));
      if (theta <= EPS || Math.PI - theta <= EPS) return { success: false, error: "Cannot fillet collinear lines" };
      const halfTheta = theta / 2;
      const tangentDist = radius / Math.tan(halfTheta);
      if (tangentDist > trimA.availableLen + 1e-5 || tangentDist > trimB.availableLen + 1e-5) {
        return { success: false, error: "Fillet radius is too large for the given line segments" };
      }
      const [tangentA, tangentB] = [add(intersection, scale(trimA.unitDir, tangentDist)), add(intersection, scale(trimB.unitDir, tangentDist))];
      const center = add(intersection, scale(normalize(add(trimA.unitDir, trimB.unitDir)), radius / Math.sin(halfTheta)));
      const [angA, angB] = [Math.atan2(tangentA.y - center.y, tangentA.x - center.x), Math.atan2(tangentB.y - center.y, tangentB.x - center.x)];
      const [startAngle, endAngle] = normalizeAngle(angB - angA) <= Math.PI ? [angA, angB] : [angB, angA];

      sceneGraph.replaceEntities([{ ...a, coords: trimLineCoords(trimA, tangentA) }, { ...b, coords: trimLineCoords(trimB, tangentB) }]);
      const id = sceneGraph.addEntity({
        type: "arc", coords: [center.x, center.y, radius, startAngle, endAngle],
        layer: a.layer ?? DEFAULT_LAYER, properties: { filletOf: [line_id_a, line_id_b] },
      } as never);
      return {
        success: true, entity_ids: [id],
        data: { arc_id: id, center, radius, startAngle, endAngle, tangent_a: tangentA, tangent_b: tangentB, trimmed_lines: [line_id_a, line_id_b] },
      };
    }),
  );

  server.registerTool(
    "chamfer_2d",
    {
      description: "Create a chamfer line between two non-parallel lines along their real directions and trim both source lines to the chamfer endpoints.",
      inputSchema: {
        line_id_a: reqId("Entity ID of the first line."),
        line_id_b: reqId("Entity ID of the second line."),
        dist1: z.number().positive().describe("Chamfer setback distance along line_id_a."),
        dist2: z.number().positive().describe("Chamfer setback distance along line_id_b."),
        unit: createLengthUnitSchema("Length unit for chamfer distances (default mm)."),
      },
    },
    async ({ line_id_a, line_id_b, dist1: rawD1, dist2: rawD2, unit }) => run(() => {
      const { a, b, intersection, trimA, trimB } = prepareCornerLines(sceneGraph, line_id_a, line_id_b, "chamfer");
      const u = normalizeLengthUnit(unit);
      const [dist1, dist2] = [toMillimetres(rawD1, u), toMillimetres(rawD2, u)];
      if (dist1 > trimA.availableLen + 1e-5 || dist2 > trimB.availableLen + 1e-5) {
        return { success: false, error: "Chamfer distance exceeds available line length" };
      }
      const [ptA, ptB] = [add(intersection, scale(trimA.unitDir, dist1)), add(intersection, scale(trimB.unitDir, dist2))];
      sceneGraph.replaceEntities([{ ...a, coords: trimLineCoords(trimA, ptA) }, { ...b, coords: trimLineCoords(trimB, ptB) }]);
      const id = sceneGraph.addEntity({
        type: "line", coords: [ptA.x, ptA.y, ptB.x, ptB.y],
        layer: a.layer ?? DEFAULT_LAYER, properties: { chamferOf: [line_id_a, line_id_b] },
      });
      return { success: true, entity_ids: [id], data: { chamfer_id: id, point_a: ptA, point_b: ptB, trimmed_lines: [line_id_a, line_id_b] } };
    }),
  );
}
