import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SceneGraph } from "../core/SceneGraph.js";
import type { Entity2D, LineEntity } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is2dEntity } from "../utils/entityKinds.js";
import {
  add,
  angleOnArc,
  arcSweepAngle,
  circleCircleIntersections,
  coordsFromPoints,
  distance,
  dot,
  lineArcIntersections,
  lineCircleIntersections,
  lineIntersection,
  normalize,
  normalizeAngle,
  point,
  pointsFromCoords,
  scale,
  segmentIntersection,
  sub,
  type Line2D,
  type Point2D,
} from "../utils/math2d.js";
import { mcpJson } from "./mcpJson.js";
import { normalizeLengthUnit, toMillimetres } from "./units.js";

const DEFAULT_LAYER = "0";
const EPS = 1e-6;
const lengthUnitSchema = z.enum(["mm", "cm", "m", "in", "inch", "ft"]).optional();
const pointSchema = z.object({ x: z.number(), y: z.number() });

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function ensureLayerForCreate(sceneGraph: SceneGraph, layer?: string): string {
  const name = layer === undefined || layer === "" ? DEFAULT_LAYER : layer;
  if (!sceneGraph.getLayers().has(name)) {
    try {
      sceneGraph.createLayer(name, {});
    } catch {
      /* duplicate layer */
    }
  }
  return name;
}

function assertLayerUnlocked(sceneGraph: SceneGraph, layer?: string): void {
  const name = layer ?? DEFAULT_LAYER;
  if (sceneGraph.getLayers().get(name)?.locked) {
    throw new Error(`Layer "${name}" is locked`);
  }
}

function getLine(session: CadSession, id: string): LineEntity {
  const entity = session.sceneGraph.getEntity(id);
  if (!entity || entity.type !== "line") {
    throw new Error(`Line not found: ${id}`);
  }
  return entity;
}

type BoundaryPrimitives = {
  segments: Line2D[];
  circles: Array<{ cx: number; cy: number; r: number }>;
  arcs: Array<{ cx: number; cy: number; r: number; startAngle: number; endAngle: number }>;
};

function extractBoundaryPrimitives(entity: Entity2D): BoundaryPrimitives {
  const segments: Line2D[] = [];
  const circles: Array<{ cx: number; cy: number; r: number }> = [];
  const arcs: Array<{ cx: number; cy: number; r: number; startAngle: number; endAngle: number }> = [];

  switch (entity.type) {
    case "line":
      if (entity.coords.length >= 4) {
        segments.push({
          a: point(entity.coords[0], entity.coords[1]),
          b: point(entity.coords[2], entity.coords[3]),
        });
      }
      break;
    case "rectangle":
      if (entity.coords.length >= 4) {
        const [x, y, w, h] = entity.coords;
        const p0 = point(x, y);
        const p1 = point(x + w, y);
        const p2 = point(x + w, y + h);
        const p3 = point(x, y + h);
        segments.push(
          { a: p0, b: p1 },
          { a: p1, b: p2 },
          { a: p2, b: p3 },
          { a: p3, b: p0 },
        );
      }
      break;
    case "polygon":
    case "polyline": {
      const pts = pointsFromCoords(entity.coords);
      for (let i = 1; i < pts.length; i++) {
        segments.push({ a: pts[i - 1], b: pts[i] });
      }
      const closed =
        entity.type === "polygon"
          ? entity.properties?.closed !== false
          : entity.closed === true;
      if (closed && pts.length >= 2) {
        segments.push({ a: pts[pts.length - 1], b: pts[0] });
      }
      break;
    }
    case "circle":
      if (entity.coords.length >= 3) {
        circles.push({
          cx: entity.coords[0],
          cy: entity.coords[1],
          r: entity.coords[2],
        });
      }
      break;
    case "arc":
      if (entity.coords.length >= 5) {
        arcs.push({
          cx: entity.coords[0],
          cy: entity.coords[1],
          r: entity.coords[2],
          startAngle: entity.coords[3],
          endAngle: entity.coords[4],
        });
      }
      break;
    default:
      break;
  }

  return { segments, circles, arcs };
}

function collectLineBoundaryHits(
  p1: Point2D,
  p2: Point2D,
  boundaries: readonly Entity2D[],
): Array<{ point: Point2D; t: number }> {
  const hits: Array<{ point: Point2D; t: number }> = [];
  for (const boundary of boundaries) {
    const prims = extractBoundaryPrimitives(boundary);
    for (const seg of prims.segments) {
      const hit = segmentIntersection(p1, p2, seg.a, seg.b);
      if (hit && hit.u >= -EPS && hit.u <= 1 + EPS) {
        hits.push({ point: hit.point, t: hit.t });
      }
    }
    for (const circle of prims.circles) {
      for (const hit of lineCircleIntersections(p1, p2, circle.cx, circle.cy, circle.r)) {
        hits.push(hit);
      }
    }
    for (const arc of prims.arcs) {
      for (const hit of lineArcIntersections(
        p1,
        p2,
        arc.cx,
        arc.cy,
        arc.r,
        arc.startAngle,
        arc.endAngle,
      )) {
        hits.push(hit);
      }
    }
  }
  hits.sort((a, b) => a.t - b.t);
  const deduped: Array<{ point: Point2D; t: number }> = [];
  for (const h of hits) {
    if (deduped.length === 0 || Math.abs(h.t - deduped[deduped.length - 1].t) > 1e-7) {
      deduped.push(h);
    }
  }
  return deduped;
}

function collectCircleBoundaryPoints(
  cx: number,
  cy: number,
  r: number,
  boundaries: readonly Entity2D[],
): Point2D[] {
  const pts: Point2D[] = [];
  for (const boundary of boundaries) {
    const prims = extractBoundaryPrimitives(boundary);
    for (const seg of prims.segments) {
      for (const hit of lineCircleIntersections(seg.a, seg.b, cx, cy, r)) {
        if (hit.t >= -EPS && hit.t <= 1 + EPS) {
          pts.push(hit.point);
        }
      }
    }
    for (const c of prims.circles) {
      pts.push(...circleCircleIntersections(cx, cy, r, c.cx, c.cy, c.r));
    }
    for (const a of prims.arcs) {
      for (const p of circleCircleIntersections(cx, cy, r, a.cx, a.cy, a.r)) {
        const ang = Math.atan2(p.y - a.cy, p.x - a.cx);
        if (angleOnArc(ang, a.startAngle, a.endAngle)) {
          pts.push(p);
        }
      }
    }
  }
  return pts;
}

function projectParamOnSegment(p1: Point2D, p2: Point2D, pick: Point2D): number {
  const v = sub(p2, p1);
  const lenSq = dot(v, v);
  if (lenSq <= 1e-12) {
    return 0;
  }
  return dot(sub(pick, p1), v) / lenSq;
}

function resolveLineTrimEnd(
  line: LineEntity,
  intersection: Point2D,
): { far: Point2D; nearIsStart: boolean; unitDir: Point2D; availableLen: number } {
  const p1 = point(line.coords[0], line.coords[1]);
  const p2 = point(line.coords[2], line.coords[3]);
  const d1 = distance(intersection, p1);
  const d2 = distance(intersection, p2);
  if (Math.max(d1, d2) <= 1e-9) {
    throw new Error(`Degenerate line segment: ${line.id}`);
  }
  const nearIsStart = d1 < d2;
  const far = nearIsStart ? p2 : p1;
  const availableLen = nearIsStart ? d2 : d1;
  const unitDir = normalize(sub(far, intersection));
  return { far, nearIsStart, unitDir, availableLen };
}

export const ADVANCED_2D_TOOL_NAMES = [
  "create_ellipse",
  "create_spline",
  "trim",
  "extend",
  "fillet_2d",
  "chamfer_2d",
] as const;

export function registerAdvanced2dTools(
  server: McpServer,
  session: CadSession,
): void {
  const sceneGraph = session.sceneGraph;

  server.registerTool(
    "create_ellipse",
    {
      description:
        "Create a 2D ellipse with centre (cx, cy), radii (rx, ry), and rotation angle in **radians** (counterclockwise from +X). Lengths use `unit` (default mm); defaults to layer \"0\" and creates missing layers.",
      inputSchema: {
        cx: z.number(),
        cy: z.number(),
        rx: z.number().positive(),
        ry: z.number().positive(),
        rotation: z.number().default(0),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const unit = normalizeLengthUnit(args.unit);
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.addEntity({
          type: "ellipse",
          coords: [
            toMillimetres(args.cx, unit),
            toMillimetres(args.cy, unit),
            toMillimetres(args.rx, unit),
            toMillimetres(args.ry, unit),
            args.rotation,
          ],
          layer,
        } as never);
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_spline",
    {
      description:
        "Create a control-point B-spline entity. `degree` must be strictly less than `controlPoints.length` (defaults to min(3, controlPoints.length - 1)). Defaults to layer \"0\" and creates missing layers.",
      inputSchema: {
        controlPoints: z.array(pointSchema).min(2),
        degree: z.number().int().positive().optional(),
        layer: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const degree = args.degree ?? Math.min(3, args.controlPoints.length - 1);
        if (degree >= args.controlPoints.length) {
          return mcpJson({
            success: false,
            error: `Spline degree (${degree}) must be less than controlPoints count (${args.controlPoints.length})`,
          });
        }
        const unit = normalizeLengthUnit(args.unit);
        const coords = args.controlPoints.flatMap((p) => [
          toMillimetres(p.x, unit),
          toMillimetres(p.y, unit),
        ]);
        const layer = ensureLayerForCreate(sceneGraph, args.layer);
        const id = sceneGraph.addEntity({
          type: "spline",
          coords,
          layer,
          properties: { degree },
        } as never);
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "trim",
    {
      description:
        "Trim a 2D entity (line, arc, circle, polyline, or rectangle) to the nearest real geometric intersection with the specified cutting entities.",
      inputSchema: {
        entity_id: z.string().min(1),
        cutting_entities: z.array(z.string().min(1)).optional(),
        pick_point: pointSchema.optional(),
      },
    },
    async (args) => {
      try {
        const entity = sceneGraph.getEntity(args.entity_id);
        if (!entity || !is2dEntity(entity)) {
          return mcpJson({
            success: false,
            error: `2D entity not found: ${args.entity_id}`,
          });
        }
        assertLayerUnlocked(sceneGraph, entity.layer);
        const cutterIds = args.cutting_entities ?? [];
        if (cutterIds.length === 0) {
          return mcpJson({
            success: false,
            error: "cutting_entities must contain at least one existing entity id",
          });
        }
        const cutters: Entity2D[] = [];
        for (const cid of cutterIds) {
          const cutter = sceneGraph.getEntity(cid);
          if (!cutter || !is2dEntity(cutter)) {
            return mcpJson({
              success: false,
              error: `Cutting entity not found: ${cid}`,
            });
          }
          cutters.push(cutter);
        }

        if (entity.type === "line") {
          const p1 = point(entity.coords[0], entity.coords[1]);
          const p2 = point(entity.coords[2], entity.coords[3]);
          const hits = collectLineBoundaryHits(p1, p2, cutters).filter(
            (h) => h.t > EPS && h.t < 1 - EPS,
          );
          if (hits.length === 0) {
            return mcpJson({
              success: false,
              error: "No intersection found between line and cutting entities",
            });
          }
          let newCoords: number[];
          let trimPoint: Point2D;
          if (args.pick_point) {
            const tPick = projectParamOnSegment(p1, p2, args.pick_point);
            if (tPick <= hits[0].t) {
              trimPoint = hits[0].point;
              newCoords = [trimPoint.x, trimPoint.y, p2.x, p2.y];
            } else {
              trimPoint = hits[hits.length - 1].point;
              newCoords = [p1.x, p1.y, trimPoint.x, trimPoint.y];
            }
          } else {
            trimPoint = hits[hits.length - 1].point;
            newCoords = [p1.x, p1.y, trimPoint.x, trimPoint.y];
          }
          sceneGraph.replaceEntity({
            ...entity,
            coords: newCoords,
            properties: {
              ...(entity.properties ?? {}),
              trimmedBy: cutterIds,
            },
          });
          return mcpJson({
            success: true,
            entity_ids: [args.entity_id],
            data: { intersection: trimPoint, coords: newCoords },
          });
        }

        if (entity.type === "arc") {
          const [cx, cy, r, startAngle, endAngle] = entity.coords;
          const sweep = arcSweepAngle(startAngle, endAngle);
          const pts = collectCircleBoundaryPoints(cx, cy, r, cutters);
          const alphas: number[] = [];
          for (const p of pts) {
            const ang = Math.atan2(p.y - cy, p.x - cx);
            const alpha = normalizeAngle(ang - startAngle);
            if (alpha > EPS && alpha < sweep - EPS) {
              alphas.push(alpha);
            }
          }
          alphas.sort((a, b) => a - b);
          if (alphas.length === 0) {
            return mcpJson({
              success: false,
              error: "No intersection found between arc and cutting entities",
            });
          }
          let nextStart = startAngle;
          let nextEnd = startAngle + alphas[alphas.length - 1];
          if (args.pick_point) {
            const pickAlpha = normalizeAngle(
              Math.atan2(args.pick_point.y - cy, args.pick_point.x - cx) - startAngle,
            );
            if (pickAlpha <= alphas[0]) {
              nextStart = startAngle + alphas[0];
              nextEnd = endAngle;
            }
          }
          const newCoords = [cx, cy, r, nextStart, nextEnd];
          sceneGraph.replaceEntity({
            ...entity,
            coords: newCoords,
            properties: { ...(entity.properties ?? {}), trimmedBy: cutterIds },
          });
          return mcpJson({
            success: true,
            entity_ids: [args.entity_id],
            data: { coords: newCoords },
          });
        }

        if (entity.type === "circle") {
          const [cx, cy, r] = entity.coords;
          const pts = collectCircleBoundaryPoints(cx, cy, r, cutters);
          const angles = pts
            .map((p) => normalizeAngle(Math.atan2(p.y - cy, p.x - cx)))
            .sort((a, b) => a - b);
          const unique: number[] = [];
          for (const a of angles) {
            if (unique.length === 0 || Math.abs(a - unique[unique.length - 1]) > 1e-6) {
              unique.push(a);
            }
          }
          if (unique.length < 2) {
            return mcpJson({
              success: false,
              error: "Trimming a circle requires at least 2 distinct intersection points",
            });
          }
          // Keep the longer arc between the first two intersections (or opposite pick_point)
          let startAng = unique[0];
          let endAng = unique[1];
          if (args.pick_point) {
            const pickAng = normalizeAngle(
              Math.atan2(args.pick_point.y - cy, args.pick_point.x - cx),
            );
            if (angleOnArc(pickAng, startAng, endAng)) {
              startAng = unique[1];
              endAng = unique[0];
            }
          } else if (arcSweepAngle(startAng, endAng) < Math.PI) {
            startAng = unique[1];
            endAng = unique[0];
          }
          const newCoords = [cx, cy, r, startAng, endAng];
          sceneGraph.replaceEntity({
            id: entity.id,
            type: "arc",
            layer: entity.layer,
            coords: newCoords,
            properties: { ...(entity.properties ?? {}), trimmedBy: cutterIds },
          });
          return mcpJson({
            success: true,
            entity_ids: [args.entity_id],
            data: { type: "arc", coords: newCoords },
          });
        }

        if (entity.type === "polyline" || entity.type === "rectangle") {
          const pts =
            entity.type === "rectangle"
              ? [
                  point(entity.coords[0], entity.coords[1]),
                  point(entity.coords[0] + entity.coords[2], entity.coords[1]),
                  point(
                    entity.coords[0] + entity.coords[2],
                    entity.coords[1] + entity.coords[3],
                  ),
                  point(entity.coords[0], entity.coords[1] + entity.coords[3]),
                  point(entity.coords[0], entity.coords[1]),
                ]
              : pointsFromCoords(entity.coords);
          if (pts.length < 2) {
            return mcpJson({ success: false, error: "Entity has insufficient vertices" });
          }
          // Find intersection on segments, starting from the last segment backward
          let cutSegIdx = -1;
          let cutPoint: Point2D | null = null;
          for (let i = pts.length - 2; i >= 0; i--) {
            const hits = collectLineBoundaryHits(pts[i], pts[i + 1], cutters).filter(
              (h) => h.t > EPS && h.t < 1 - EPS,
            );
            if (hits.length > 0) {
              cutSegIdx = i;
              cutPoint = hits[hits.length - 1].point;
              break;
            }
          }
          if (cutSegIdx === -1 || !cutPoint) {
            return mcpJson({
              success: false,
              error: "No intersection found between entity and cutting entities",
            });
          }
          const nextPts = [...pts.slice(0, cutSegIdx + 1), cutPoint];
          const newCoords = coordsFromPoints(nextPts);
          sceneGraph.replaceEntity({
            id: entity.id,
            type: "polyline",
            layer: entity.layer,
            coords: newCoords,
            closed: false,
            properties: { ...(entity.properties ?? {}), trimmedBy: cutterIds },
          });
          return mcpJson({
            success: true,
            entity_ids: [args.entity_id],
            data: { intersection: cutPoint, coords: newCoords },
          });
        }

        return mcpJson({
          success: false,
          error: `trim is not supported for entity type: ${entity.type}`,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "extend",
    {
      description:
        "Extend a 2D entity (line, arc, or open polyline) to the nearest real geometric intersection with the specified boundary entities.",
      inputSchema: {
        entity_id: z.string().min(1),
        boundary_entities: z.array(z.string().min(1)).optional(),
        pick_point: pointSchema.optional(),
      },
    },
    async (args) => {
      try {
        const entity = sceneGraph.getEntity(args.entity_id);
        if (!entity || !is2dEntity(entity)) {
          return mcpJson({
            success: false,
            error: `2D entity not found: ${args.entity_id}`,
          });
        }
        assertLayerUnlocked(sceneGraph, entity.layer);
        const boundaryIds = args.boundary_entities ?? [];
        if (boundaryIds.length === 0) {
          return mcpJson({
            success: false,
            error: "boundary_entities must contain at least one existing entity id",
          });
        }
        const boundaries: Entity2D[] = [];
        for (const bid of boundaryIds) {
          const b = sceneGraph.getEntity(bid);
          if (!b || !is2dEntity(b)) {
            return mcpJson({
              success: false,
              error: `Boundary entity not found: ${bid}`,
            });
          }
          boundaries.push(b);
        }

        if (entity.type === "line") {
          const p1 = point(entity.coords[0], entity.coords[1]);
          const p2 = point(entity.coords[2], entity.coords[3]);
          const hits = collectLineBoundaryHits(p1, p2, boundaries);
          const forwardHits = hits.filter((h) => h.t > 1 + EPS);
          const backwardHits = hits.filter((h) => h.t < -EPS);
          if (forwardHits.length === 0 && backwardHits.length === 0) {
            return mcpJson({
              success: false,
              error: "No boundary intersection found along extension path",
            });
          }
          const preferStart =
            args.pick_point !== undefined &&
            projectParamOnSegment(p1, p2, args.pick_point) < 0.5;
          let newCoords: number[];
          let extPoint: Point2D;
          if (preferStart && backwardHits.length > 0) {
            extPoint = backwardHits[backwardHits.length - 1].point;
            newCoords = [extPoint.x, extPoint.y, p2.x, p2.y];
          } else if (forwardHits.length > 0) {
            extPoint = forwardHits[0].point;
            newCoords = [p1.x, p1.y, extPoint.x, extPoint.y];
          } else {
            extPoint = backwardHits[backwardHits.length - 1].point;
            newCoords = [extPoint.x, extPoint.y, p2.x, p2.y];
          }
          sceneGraph.replaceEntity({
            ...entity,
            coords: newCoords,
            properties: {
              ...(entity.properties ?? {}),
              extendedTo: boundaryIds,
            },
          });
          return mcpJson({
            success: true,
            entity_ids: [args.entity_id],
            data: { intersection: extPoint, coords: newCoords },
          });
        }

        if (entity.type === "arc") {
          const [cx, cy, r, startAngle, endAngle] = entity.coords;
          const sweep = arcSweepAngle(startAngle, endAngle);
          const pts = collectCircleBoundaryPoints(cx, cy, r, boundaries);
          const outsideDeltas: number[] = [];
          for (const p of pts) {
            const ang = Math.atan2(p.y - cy, p.x - cx);
            const alpha = normalizeAngle(ang - startAngle);
            if (alpha > sweep + EPS && alpha < Math.PI * 2 - EPS) {
              outsideDeltas.push(alpha);
            }
          }
          if (outsideDeltas.length === 0) {
            return mcpJson({
              success: false,
              error: "No boundary intersection found along arc extension path",
            });
          }
          outsideDeltas.sort((a, b) => a - b);
          const nextEnd = startAngle + outsideDeltas[0];
          const newCoords = [cx, cy, r, startAngle, nextEnd];
          sceneGraph.replaceEntity({
            ...entity,
            coords: newCoords,
            properties: { ...(entity.properties ?? {}), extendedTo: boundaryIds },
          });
          return mcpJson({
            success: true,
            entity_ids: [args.entity_id],
            data: { coords: newCoords },
          });
        }

        if (entity.type === "polyline") {
          if (entity.closed) {
            return mcpJson({
              success: false,
              error: "Cannot extend a closed polyline",
            });
          }
          const pts = pointsFromCoords(entity.coords);
          if (pts.length < 2) {
            return mcpJson({ success: false, error: "Polyline has insufficient vertices" });
          }
          const lastStart = pts[pts.length - 2];
          const lastEnd = pts[pts.length - 1];
          const forwardHits = collectLineBoundaryHits(lastStart, lastEnd, boundaries).filter(
            (h) => h.t > 1 + EPS,
          );
          if (forwardHits.length > 0) {
            const extPoint = forwardHits[0].point;
            const nextPts = [...pts.slice(0, pts.length - 1), extPoint];
            const newCoords = coordsFromPoints(nextPts);
            sceneGraph.replaceEntity({
              ...entity,
              coords: newCoords,
              properties: { ...(entity.properties ?? {}), extendedTo: boundaryIds },
            });
            return mcpJson({
              success: true,
              entity_ids: [args.entity_id],
              data: { intersection: extPoint, coords: newCoords },
            });
          }
          const firstStart = pts[0];
          const firstEnd = pts[1];
          const backwardHits = collectLineBoundaryHits(firstStart, firstEnd, boundaries).filter(
            (h) => h.t < -EPS,
          );
          if (backwardHits.length > 0) {
            const extPoint = backwardHits[backwardHits.length - 1].point;
            const nextPts = [extPoint, ...pts.slice(1)];
            const newCoords = coordsFromPoints(nextPts);
            sceneGraph.replaceEntity({
              ...entity,
              coords: newCoords,
              properties: { ...(entity.properties ?? {}), extendedTo: boundaryIds },
            });
            return mcpJson({
              success: true,
              entity_ids: [args.entity_id],
              data: { intersection: extPoint, coords: newCoords },
            });
          }
          return mcpJson({
            success: false,
            error: "No boundary intersection found along polyline extension path",
          });
        }

        return mcpJson({
          success: false,
          error: `extend is not supported for entity type: ${entity.type}`,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "fillet_2d",
    {
      description:
        "Create a tangent arc fillet between two non-parallel lines and trim both source lines to the tangent points.",
      inputSchema: {
        line_id_a: z.string().min(1),
        line_id_b: z.string().min(1),
        radius: z.number().positive(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        if (args.line_id_a === args.line_id_b) {
          return mcpJson({
            success: false,
            error: "fillet_2d requires two distinct lines",
          });
        }
        const a = getLine(session, args.line_id_a);
        const b = getLine(session, args.line_id_b);
        assertLayerUnlocked(sceneGraph, a.layer);
        assertLayerUnlocked(sceneGraph, b.layer);

        const unit = normalizeLengthUnit(args.unit);
        const radius = toMillimetres(args.radius, unit);

        const intersection = lineIntersection(
          { a: point(a.coords[0], a.coords[1]), b: point(a.coords[2], a.coords[3]) },
          { a: point(b.coords[0], b.coords[1]), b: point(b.coords[2], b.coords[3]) },
        );
        if (!intersection) {
          return mcpJson({
            success: false,
            error: "Cannot fillet parallel or collinear lines",
          });
        }

        const trimA = resolveLineTrimEnd(a, intersection);
        const trimB = resolveLineTrimEnd(b, intersection);
        const cosTheta = Math.max(-1, Math.min(1, dot(trimA.unitDir, trimB.unitDir)));
        const theta = Math.acos(cosTheta);
        if (theta <= 1e-6 || Math.PI - theta <= 1e-6) {
          return mcpJson({
            success: false,
            error: "Cannot fillet collinear lines",
          });
        }

        const halfTheta = theta / 2;
        const tangentDist = radius / Math.tan(halfTheta);
        if (
          tangentDist > trimA.availableLen + 1e-5 ||
          tangentDist > trimB.availableLen + 1e-5
        ) {
          return mcpJson({
            success: false,
            error: "Fillet radius is too large for the given line segments",
          });
        }

        const tangentA = add(intersection, scale(trimA.unitDir, tangentDist));
        const tangentB = add(intersection, scale(trimB.unitDir, tangentDist));
        const bisector = normalize(add(trimA.unitDir, trimB.unitDir));
        const centerDist = radius / Math.sin(halfTheta);
        const center = add(intersection, scale(bisector, centerDist));

        const angA = Math.atan2(tangentA.y - center.y, tangentA.x - center.x);
        const angB = Math.atan2(tangentB.y - center.y, tangentB.x - center.x);
        const ccwAtoB = normalizeAngle(angB - angA);
        const startAngle = ccwAtoB <= Math.PI ? angA : angB;
        const endAngle = ccwAtoB <= Math.PI ? angB : angA;

        const nextA: LineEntity = {
          ...a,
          coords: trimA.nearIsStart
            ? [tangentA.x, tangentA.y, trimA.far.x, trimA.far.y]
            : [trimA.far.x, trimA.far.y, tangentA.x, tangentA.y],
        };
        const nextB: LineEntity = {
          ...b,
          coords: trimB.nearIsStart
            ? [tangentB.x, tangentB.y, trimB.far.x, trimB.far.y]
            : [trimB.far.x, trimB.far.y, tangentB.x, tangentB.y],
        };

        sceneGraph.replaceEntities([nextA, nextB]);
        const id = sceneGraph.addEntity({
          type: "arc",
          coords: [center.x, center.y, radius, startAngle, endAngle],
          layer: a.layer ?? DEFAULT_LAYER,
          properties: { filletOf: [args.line_id_a, args.line_id_b] },
        } as never);
        return mcpJson({
          success: true,
          entity_ids: [id],
          data: {
            arc_id: id,
            center,
            radius,
            startAngle,
            endAngle,
            tangent_a: tangentA,
            tangent_b: tangentB,
            trimmed_lines: [args.line_id_a, args.line_id_b],
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "chamfer_2d",
    {
      description:
        "Create a chamfer line between two non-parallel lines along their real directions and trim both source lines to the chamfer endpoints.",
      inputSchema: {
        line_id_a: z.string().min(1),
        line_id_b: z.string().min(1),
        dist1: z.number().positive(),
        dist2: z.number().positive(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        if (args.line_id_a === args.line_id_b) {
          return mcpJson({
            success: false,
            error: "chamfer_2d requires two distinct lines",
          });
        }
        const a = getLine(session, args.line_id_a);
        const b = getLine(session, args.line_id_b);
        assertLayerUnlocked(sceneGraph, a.layer);
        assertLayerUnlocked(sceneGraph, b.layer);

        const unit = normalizeLengthUnit(args.unit);
        const dist1 = toMillimetres(args.dist1, unit);
        const dist2 = toMillimetres(args.dist2, unit);

        const intersection = lineIntersection(
          { a: point(a.coords[0], a.coords[1]), b: point(a.coords[2], a.coords[3]) },
          { a: point(b.coords[0], b.coords[1]), b: point(b.coords[2], b.coords[3]) },
        );
        if (!intersection) {
          return mcpJson({
            success: false,
            error: "Cannot chamfer parallel or collinear lines",
          });
        }

        const trimA = resolveLineTrimEnd(a, intersection);
        const trimB = resolveLineTrimEnd(b, intersection);
        if (dist1 > trimA.availableLen + 1e-5 || dist2 > trimB.availableLen + 1e-5) {
          return mcpJson({
            success: false,
            error: "Chamfer distance exceeds available line length",
          });
        }

        const ptA = add(intersection, scale(trimA.unitDir, dist1));
        const ptB = add(intersection, scale(trimB.unitDir, dist2));

        const nextA: LineEntity = {
          ...a,
          coords: trimA.nearIsStart
            ? [ptA.x, ptA.y, trimA.far.x, trimA.far.y]
            : [trimA.far.x, trimA.far.y, ptA.x, ptA.y],
        };
        const nextB: LineEntity = {
          ...b,
          coords: trimB.nearIsStart
            ? [ptB.x, ptB.y, trimB.far.x, trimB.far.y]
            : [trimB.far.x, trimB.far.y, ptB.x, ptB.y],
        };

        sceneGraph.replaceEntities([nextA, nextB]);
        const id = sceneGraph.addEntity({
          type: "line",
          coords: [ptA.x, ptA.y, ptB.x, ptB.y],
          layer: a.layer ?? DEFAULT_LAYER,
          properties: { chamferOf: [args.line_id_a, args.line_id_b] },
        });
        return mcpJson({
          success: true,
          entity_ids: [id],
          data: {
            chamfer_id: id,
            point_a: ptA,
            point_b: ptB,
            trimmed_lines: [args.line_id_a, args.line_id_b],
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
