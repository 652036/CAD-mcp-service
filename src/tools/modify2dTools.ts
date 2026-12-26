import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SceneGraph } from "../core/SceneGraph.js";
import type { Entity2D, NewEntity2D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { assertLayerUnlocked, capEntityIds, capNotFoundIds, createLengthUnitSchema, createPointSchema, formatUnknownEntityIdsWarning, lengthUnitSchema, toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import {
  coordsFromPoints, mirrorPointAcrossLine, normalizeAngle, offsetPolylinePoints,
  offsetSegment, point, pointsFromCoords, rotatePointAround, signedPolygonArea, type Point2D,
} from "../utils/math2d.js";
import { mcpJson, type ToolPayload } from "./mcpJson.js";
import { normalizeLengthUnit, toMillimetres } from "./units.js";

const offsetSideSchema = z.enum(["left", "right", "inside", "outside", "inward", "outward"]);
type OffsetSide = z.infer<typeof offsetSideSchema>;

const TRANSLATE_PAIR_TYPES = new Set([
  "point", "line", "polygon", "polyline", "spline",
  "text", "mtext", "symbol", "table", "viewport", "leader", "multileader", "dimension",
]);

const withCoords = (entity: Entity2D, coords: number[]): NewEntity2D =>
  ({ ...entity, id: undefined, coords }) as NewEntity2D;
const rectangleToPoints = ({ coords: [x, y, w, h] }: Entity2D): Point2D[] =>
  [point(x, y), point(x + w, y), point(x + w, y + h), point(x, y + h)];
const asPolygonFromPoints = (source: Entity2D, pts: Point2D[], closed = true): NewEntity2D => ({
  type: "polygon", coords: coordsFromPoints(pts), layer: source.layer,
  properties: { ...(source.properties ?? {}), closed, sourceType: source.type },
});
const transformPointCoords = (coords: readonly number[], fn: (p: Point2D) => Point2D): number[] =>
  coordsFromPoints(pointsFromCoords(coords).map(fn));

export function translateEntity2D(entity: Entity2D, dx: number, dy: number): NewEntity2D {
  const c = entity.coords;
  if (TRANSLATE_PAIR_TYPES.has(entity.type)) {
    return withCoords(entity, c.map((v, i) => (i % 2 === 0 ? v + dx : v + dy)));
  }
  switch (entity.type) {
    case "circle": return withCoords(entity, [c[0] + dx, c[1] + dy, c[2]]);
    case "arc": return withCoords(entity, [c[0] + dx, c[1] + dy, c[2], c[3], c[4]]);
    case "ellipse": return withCoords(entity, [c[0] + dx, c[1] + dy, c[2], c[3], c[4] ?? 0]);
    case "rectangle": return withCoords(entity, [c[0] + dx, c[1] + dy, c[2], c[3]]);
    default: throw new Error(`Unsupported 2D entity type for translation: ${(entity as Entity2D).type}`);
  }
}

export function rotateEntity2D(entity: Entity2D, center: Point2D, angle: number): NewEntity2D {
  const rot = (p: Point2D) => rotatePointAround(p, center, angle);
  const c = entity.coords;
  switch (entity.type) {
    case "point": case "line": case "polygon": case "polyline": case "spline":
      return withCoords(entity, transformPointCoords(c, rot));
    case "circle": {
      const p = rot(point(c[0], c[1]));
      return withCoords(entity, [p.x, p.y, c[2]]);
    }
    case "arc": {
      const p = rot(point(c[0], c[1]));
      return withCoords(entity, [p.x, p.y, c[2], normalizeAngle(c[3] + angle), normalizeAngle(c[4] + angle)]);
    }
    case "ellipse": {
      const p = rot(point(c[0], c[1]));
      return withCoords(entity, [p.x, p.y, c[2], c[3], normalizeAngle((c[4] ?? 0) + angle)]);
    }
    case "rectangle": return asPolygonFromPoints(entity, rectangleToPoints(entity).map(rot), true);
    default: throw new Error(`Unsupported 2D entity type for rotation: ${entity.type}`);
  }
}

export function mirrorEntity2D(entity: Entity2D, axisStart: Point2D, axisEnd: Point2D): NewEntity2D {
  const mir = (p: Point2D) => mirrorPointAcrossLine(p, axisStart, axisEnd);
  const c = entity.coords;
  switch (entity.type) {
    case "point": case "line": case "polygon": case "polyline": case "spline":
      return withCoords(entity, transformPointCoords(c, mir));
    case "circle": {
      const p = mir(point(c[0], c[1]));
      return withCoords(entity, [p.x, p.y, c[2]]);
    }
    case "arc": {
      const ctr = mir(point(c[0], c[1]));
      const mStart = mir(point(c[0] + c[2] * Math.cos(c[3]), c[1] + c[2] * Math.sin(c[3])));
      const mEnd = mir(point(c[0] + c[2] * Math.cos(c[4]), c[1] + c[2] * Math.sin(c[4])));
      return withCoords(entity, [
        ctr.x, ctr.y, c[2],
        normalizeAngle(Math.atan2(mEnd.y - ctr.y, mEnd.x - ctr.x)),
        normalizeAngle(Math.atan2(mStart.y - ctr.y, mStart.x - ctr.x)),
      ]);
    }
    case "ellipse": {
      const [cx, cy, rx, ry, rot = 0] = c;
      const ctr = mir(point(cx, cy));
      const tip = mir(point(cx + rx * Math.cos(rot), cy + rx * Math.sin(rot)));
      return withCoords(entity, [ctr.x, ctr.y, rx, ry, normalizeAngle(Math.atan2(tip.y - ctr.y, tip.x - ctr.x))]);
    }
    case "rectangle": return asPolygonFromPoints(entity, rectangleToPoints(entity).map(mir), true);
    default: throw new Error(`Unsupported 2D entity type for mirroring: ${entity.type}`);
  }
}

function closedRadialDelta(side: OffsetSide, distanceMm: number, label: string): number {
  if (side === "inside" || side === "inward") return -distanceMm;
  if (side === "outside" || side === "outward") return distanceMm;
  throw new Error(`${label} offset requires inside/outside or inward/outward`);
}

function signedOffsetForClosedShape(points: Point2D[], distanceMm: number, side: OffsetSide): number {
  const ccw = signedPolygonArea(points) >= 0;
  if (side === "left") return distanceMm;
  if (side === "right") return -distanceMm;
  return (side === "outward" || side === "outside") ? (ccw ? -distanceMm : distanceMm) : (ccw ? distanceMm : -distanceMm);
}

export function offsetEntity2D(entity: Entity2D, distanceMm: number, side: OffsetSide): NewEntity2D {
  const c = entity.coords;
  switch (entity.type) {
    case "line": {
      if (side !== "left" && side !== "right") throw new Error("Line offset requires side left or right");
      const seg = offsetSegment(point(c[0], c[1]), point(c[2], c[3]), side === "left" ? distanceMm : -distanceMm);
      return withCoords(entity, [seg.a.x, seg.a.y, seg.b.x, seg.b.y]);
    }
    case "circle": {
      const r = c[2] + closedRadialDelta(side, distanceMm, "Circle");
      if (r <= 0) throw new Error("Offset would make circle radius non-positive");
      return withCoords(entity, [c[0], c[1], r]);
    }
    case "arc": {
      const r = c[2] + closedRadialDelta(side, distanceMm, "Arc");
      if (r <= 0) throw new Error("Offset would make arc radius non-positive");
      return withCoords(entity, [c[0], c[1], r, c[3], c[4]]);
    }
    case "rectangle": {
      const d = closedRadialDelta(side, distanceMm, "Rectangle");
      const [w, h] = [c[2] + d * 2, c[3] + d * 2];
      if (w <= 0 || h <= 0) throw new Error("Offset would make rectangle width or height non-positive");
      return withCoords(entity, [c[0] - d, c[1] - d, w, h]);
    }
    case "ellipse": {
      const d = closedRadialDelta(side, distanceMm, "Ellipse");
      const [rx, ry] = [c[2] + d, c[3] + d];
      if (rx <= 0 || ry <= 0) throw new Error("Offset would make ellipse radii non-positive");
      return withCoords(entity, [c[0], c[1], rx, ry, c[4] ?? 0]);
    }
    case "polygon": case "polyline": {
      const pts = pointsFromCoords(c);
      const closed = entity.type === "polygon" ? entity.properties?.closed !== false : entity.closed === true;
      let signedDist: number;
      if (closed) signedDist = signedOffsetForClosedShape(pts, distanceMm, side);
      else if (side === "left" || side === "right") signedDist = side === "left" ? distanceMm : -distanceMm;
      else throw new Error("Open polyline offset requires side left or right");
      return withCoords(entity, coordsFromPoints(offsetPolylinePoints(pts, signedDist, closed)));
    }
    case "spline": {
      if (side !== "left" && side !== "right") throw new Error("Spline offset requires side left or right");
      return withCoords(entity, coordsFromPoints(offsetPolylinePoints(pointsFromCoords(c), side === "left" ? distanceMm : -distanceMm, false)));
    }
    default: throw new Error(`Offset is not supported for entity type: ${entity.type}`);
  }
}

function collectUnlocked2D(sceneGraph: SceneGraph, ids: readonly string[], dedupeMissing: boolean) {
  const candidates: Entity2D[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const entity = sceneGraph.getEntity(id);
    if (!entity || !is2dEntity(entity)) {
      if (!dedupeMissing || !missing.includes(id)) missing.push(id);
      continue;
    }
    assertLayerUnlocked(sceneGraph, entity.layer);
    candidates.push(entity);
  }
  return { candidates, missing };
}

export const MODIFY_2D_TOOL_NAMES = ["mirror_2d", "array_rectangular", "array_polar", "offset"] as const;

export const ARRAY_2D_LIMITS = Object.freeze({
  maxDimension: 1_000,
  maxPolarCount: 1_000,
  maxCreatedEntities: 10_000,
});

function exceedsArrayEntityCap(copiesPerEntity: number, candidateCount: number): boolean {
  if (copiesPerEntity <= 0 || candidateCount <= 0) return false;
  return copiesPerEntity > Math.floor(ARRAY_2D_LIMITS.maxCreatedEntities / candidateCount);
}

export function registerModify2dTools(server: McpServer, session: CadSession): void {
  const { sceneGraph } = session;
  const run = (fn: () => ToolPayload) => {
    try { return mcpJson(fn()); } catch (err) { return toolError(err); }
  };
  const toMmPt = (p: Point2D, unit?: z.infer<typeof lengthUnitSchema>) => {
    const u = normalizeLengthUnit(unit);
    return { x: toMillimetres(p.x, u), y: toMillimetres(p.y, u) };
  };
  const batchReply = (toCreate: NewEntity2D[], missing: string[], extra?: Record<string, unknown>) => {
    const created = toCreate.map((next) => sceneGraph.addEntity(next));
    return {
      success: true,
      ...capEntityIds(created),
      data: { created_count: created.length, ...extra, ...capNotFoundIds(missing) },
      warnings: missing.length > 0 ? [formatUnknownEntityIdsWarning(missing)] : undefined,
    };
  };

  server.registerTool(
    "mirror_2d",
    {
      description: "Create mirrored copies of one or more entities across an axis line.",
      inputSchema: {
        entity_ids: z.array(z.string()).min(1).describe("Entity IDs of 2D entities to mirror."),
        axis_start: createPointSchema("Start point ({x, y}) of the mirror axis line."),
        axis_end: createPointSchema("End point ({x, y}) of the mirror axis line."),
        unit: createLengthUnitSchema("Length unit for axis coordinates (default mm)."),
      },
    },
    async ({ entity_ids, axis_start, axis_end, unit }) => run(() => {
      const [aStart, aEnd] = [toMmPt(axis_start, unit), toMmPt(axis_end, unit)];
      const { candidates, missing } = collectUnlocked2D(sceneGraph, entity_ids, false);
      return batchReply(candidates.map((e) => mirrorEntity2D(e, aStart, aEnd)), missing);
    }),
  );

  server.registerTool(
    "array_rectangular",
    {
      description: "Create rectangular array copies using row and column spacing in the current units.",
      inputSchema: {
        entity_ids: z.array(z.string()).min(1).describe("Entity IDs of 2D entities to replicate."),
        rows: z.number().int().positive().max(ARRAY_2D_LIMITS.maxDimension).describe(`Number of rows (1–${ARRAY_2D_LIMITS.maxDimension}).`),
        cols: z.number().int().positive().max(ARRAY_2D_LIMITS.maxDimension).describe(`Number of columns (1–${ARRAY_2D_LIMITS.maxDimension}).`),
        dx: z.number().describe("Column spacing along X."),
        dy: z.number().describe("Row spacing along Y."),
        unit: createLengthUnitSchema("Length unit for dx and dy spacing (default mm)."),
      },
    },
    async ({ entity_ids, rows, cols, dx, dy, unit }) => run(() => {
      const u = normalizeLengthUnit(unit);
      const [dxMm, dyMm] = [toMillimetres(dx, u), toMillimetres(dy, u)];
      const { candidates, missing } = collectUnlocked2D(sceneGraph, entity_ids, true);
      const copiesPerEntity = rows * cols - 1;
      if (exceedsArrayEntityCap(copiesPerEntity, candidates.length)) {
        return {
          success: false,
          error: `Rectangular array exceeds the maximum of ${ARRAY_2D_LIMITS.maxCreatedEntities} created entities (${copiesPerEntity} copies x ${candidates.length} source entities)`,
        };
      }
      const toCreate: NewEntity2D[] = [];
      for (let r = 0; r < rows; r++) {
        for (let col = 0; col < cols; col++) {
          if (r === 0 && col === 0) continue;
          for (const e of candidates) toCreate.push(translateEntity2D(e, dxMm * col, dyMm * r));
        }
      }
      return batchReply(toCreate, missing, { rows, cols });
    }),
  );

  server.registerTool(
    "array_polar",
    {
      description: "Create polar array copies around a center. Angle is in radians and includes the source entity.",
      inputSchema: {
        entity_ids: z.array(z.string()).min(1).describe("Entity IDs of 2D entities to replicate around the center."),
        center: createPointSchema("Center of rotation ({x, y})."),
        count: z.number().int().positive().max(ARRAY_2D_LIMITS.maxPolarCount).describe(`Total number of instances including source (1–${ARRAY_2D_LIMITS.maxPolarCount}).`),
        angle: z.number().optional().describe("Total sweep angle in radians (default 2π)."),
        unit: createLengthUnitSchema("Length unit for center coordinates (default mm)."),
      },
    },
    async ({ entity_ids, center, count, angle, unit }) => run(() => {
      const ctr = toMmPt(center, unit);
      const totalAngle = angle ?? Math.PI * 2;
      if (count > 1 && Math.abs(totalAngle) <= 1e-9) {
        return { success: false, error: "Polar array angle must be non-zero when count > 1" };
      }
      const fullCircle = Math.abs(Math.abs(totalAngle) - Math.PI * 2) < 1e-9;
      const step = count <= 1 ? 0 : fullCircle ? totalAngle / count : totalAngle / (count - 1);
      const { candidates, missing } = collectUnlocked2D(sceneGraph, entity_ids, true);
      const copiesPerEntity = count - 1;
      if (exceedsArrayEntityCap(copiesPerEntity, candidates.length)) {
        return {
          success: false,
          error: `Polar array exceeds the maximum of ${ARRAY_2D_LIMITS.maxCreatedEntities} created entities (${copiesPerEntity} copies x ${candidates.length} source entities)`,
        };
      }
      const toCreate: NewEntity2D[] = [];
      for (let i = 1; i < count; i++) {
        for (const e of candidates) toCreate.push(rotateEntity2D(e, ctr, step * i));
      }
      return batchReply(toCreate, missing, { count, angle: totalAngle });
    }),
  );

  server.registerTool(
    "offset",
    {
      description: "Create an offset copy of a supported 2D entity. Use left/right for open curves and inside/outside or inward/outward for closed curves.",
      inputSchema: {
        entity_id: z.string().min(1).describe("Entity ID of the 2D entity to offset."),
        distance: z.number().positive().describe("Positive offset distance."),
        side: z.enum(["left", "right", "inside", "outside", "inward", "outward"]).describe("Offset direction: left/right for open curves, inside/outside/inward/outward for closed curves."),
        unit: createLengthUnitSchema("Length unit for offset distance (default mm)."),
      },
    },
    async ({ entity_id, distance: dist, side, unit }) => run(() => {
      const entity = sceneGraph.getEntity(entity_id);
      if (!entity) return { success: false, error: `Entity not found: ${entity_id}` };
      if (!is2dEntity(entity)) return { success: false, error: `Offset only supports 2D entities: ${entity_id}` };
      const distanceMm = toMillimetres(dist, normalizeLengthUnit(unit));
      const created = sceneGraph.addEntity(offsetEntity2D(entity, distanceMm, side));
      return { success: true, entity_ids: [created], data: { source_entity_id: entity_id, side, distance_mm: distanceMm } };
    }),
  );
}
